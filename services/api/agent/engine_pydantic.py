"""
A chat turn run on Pydantic AI, in place of the hand-written loop in agent/orchestrator.py.

Chosen with AGENT_ENGINE=pydantic. A turn keeps the classic loop's contract with every caller: the same system
prompt (memory, style, time), the same tools from the same registry, the same allowlist for another agent, the
same approvals and receipts, the same history and chat rows, and the same stream events (text, thinking,
tool_call_start, tool_call_args, tool_call_end, text_to_thinking, tool_result, error, done). What changes is
underneath: the run is a typed Pydantic AI graph, the model sits behind its model-agnostic interface, and, when
OTEL_EXPORTER_OTLP_ENDPOINT is set, every model request and tool call is an OpenTelemetry span.

The classic helpers are reached through the orchestrator module at call time, never copied in, so a fix there is
a fix here and a test that stands one in replaces it for both engines.
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import json
import logging
import uuid
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Required, TypedDict

import pydantic_ai
from openai import AsyncOpenAI
from pydantic_ai import Agent, RunContext, Tool
from pydantic_ai.capabilities import Instrumentation
from pydantic_ai.messages import (
    FunctionToolResultEvent,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    PartDeltaEvent,
    PartStartEvent,
    SystemPromptPart,
    TextPart,
    TextPartDelta,
    ThinkingPart,
    ThinkingPartDelta,
    ToolCallPart,
    ToolCallPartDelta,
    UserPromptPart,
)
from pydantic_ai.models import Model
from pydantic_ai.models.instrumented import InstrumentationSettings
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.profiles.openai import OpenAIModelProfile
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai.settings import ModelSettings

import config
from agent import activity, orchestrator

logger = logging.getLogger(__name__)

# The library prints a first-run banner to the terminal; this server's output is its logs.
pydantic_ai.BANNER_ENABLED = False

# The endpoint's bot filter turns away requests that do not look like a browser.
_BROWSER_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) width/1920"

_ENDPOINT_PROFILE = OpenAIModelProfile(
    # Tool schemas go out as the registry describes them, as in the classic loop. The default OpenAI transformer
    # closes every object with additionalProperties=false, which leaves a free-form dict parameter unable to
    # take any key at all.
    json_schema_transformer=None,
    # The endpoint caps a reply with `max_tokens`, the field the classic loop sends.
    openai_chat_supports_max_completion_tokens=False,
)

# Pydantic AI answers a call to a tool it does not know (one hidden from another agent, or a made-up name) by
# asking the model to try again, and ends the run after this many such answers. The classic loop never ends a
# turn over it, so there is room for a few slips before the turn fails.
_MODEL_RETRIES = 3

# Word for word the classic loop's request for a summary once its model calls are spent.
_TOOL_BUDGET_SPENT = (
    "STOP CALLING TOOLS. You have used your tool-call budget for this "
    "turn. Based on the tool results already in this conversation, "
    "write your final reply to your principal now. Lead with the "
    "answer (the translated text, the converted output, the data they "
    "asked for). Do not call any more tools — there will be no more "
    "tool execution this turn."
)

# What the model is told when it repeats a call that already ran this turn. The classic loop drops such a call
# from the model's turn; Pydantic AI needs an answer for every call it was given.
_ALREADY_RAN = {
    "status": "skipped_duplicate",
    "message": "This exact call already ran earlier in this turn and its result is above. Do not call it again.",
}


_background_tasks: set[asyncio.Task] = set()


class EngineUnavailable(RuntimeError):
    """This deployment cannot run the engine; the turn goes to the classic loop."""


class TurnRequest(TypedDict, total=False):
    """One chat turn as the orchestrator's entry points receive it."""

    user_id: Required[str]
    message: Required[str]
    conversation_id: str | None
    is_external: bool
    sender_agent_id: str | None
    external_permissions: dict | None
    time_zone: str | None
    is_group_context: bool
    surface: str


@dataclass
class _Turn:
    user_id: str
    message: str
    conversation_id: str
    is_external: bool
    sender_agent_id: str | None
    history: list[dict]
    prior_messages: list[ModelMessage]
    system_prompt: str
    tool_specs: list[dict]
    external_allowlist: set[str] | None
    surface: str = "web"
    time_zone: str | None = None
    actions_taken: list[dict] = field(default_factory=list)
    # Signatures of the calls made this turn, and the names of the tools that ran, as the classic loop keeps them.
    executed_tools: set[str] = field(default_factory=set)
    skipped_call_ids: set[str] = field(default_factory=set)
    call_arguments: dict[str, dict] = field(default_factory=dict)
    is_user_message_committed: bool = False

    def commit_user_message(self) -> None:
        """Put the owner's message on the conversation, once, when the turn has produced something.

        Until then a failed turn can go to the classic loop, which adds the message itself.
        """
        if self.is_user_message_committed:
            return
        self.is_user_message_committed = True
        self.history.append({"role": "user", "content": self.message})
        if not self.is_external:
            orchestrator._persist_chat_message(self.user_id, self.conversation_id, "user", self.message)

    def finish(self, raw_reply: str) -> dict:
        """Close the turn as the classic loop does and return its `done` event.

        History keeps the raw reply, reasoning in <think> tags, so the model sees its own reasoning next turn;
        the owner gets it stripped.
        """
        self.commit_user_message()
        self.history.append({"role": "assistant", "content": raw_reply})
        final_reply = orchestrator.strip_think_tags(raw_reply)
        if not self.is_external:
            orchestrator._persist_chat_message(
                self.user_id, self.conversation_id, "assistant", final_reply, self.actions_taken,
            )
            remembering = asyncio.create_task(
                orchestrator.sealed_memory.remember_chat_later(
                    self.user_id, self.message, final_reply, self.conversation_id,
                )
            )
            # The event loop keeps only a weak reference to a task; one nothing holds can vanish half done.
            _background_tasks.add(remembering)
            remembering.add_done_callback(_background_tasks.discard)
        action_summary, cleaned_reply = orchestrator._resolve_action_summary(final_reply, self.actions_taken)
        return {
            "type": "done",
            "reply": cleaned_reply,
            "actions_taken": self.actions_taken,
            "action_summary": action_summary,
            "conversation_id": self.conversation_id,
        }


@dataclass
class _ModelReply:
    """How one streamed model reply ended."""

    ran_on: bool = False
    kept: str = ""


# ── Entry points ─────────────────────────────────────────────────────


async def stream_turn(
    classic: Callable[..., AsyncIterator[dict]], request: TurnRequest,
) -> AsyncIterator[dict]:
    """Stream one turn's events, or the classic loop's if this engine fails before its first event."""
    try:
        turn = await _prepare_turn(request)
        events = _turn_events(turn)
        first = await anext(events)
    except Exception as error:
        logger.warning("[engine] pydantic engine failed before its first event, using the classic loop: %r", error)
        async for event in classic(**request, _engine="classic"):
            yield event
        return

    async with contextlib.aclosing(events):
        turn.commit_user_message()
        yield first
        try:
            async for event in events:
                yield event
        except Exception as error:
            logger.error("[engine] turn failed after it started streaming: %r", error)
            yield {"type": "error", "message": f"Provider stream crashed: {error}"}
            yield {
                "type": "done",
                "reply": "(error — see above)",
                "actions_taken": turn.actions_taken,
                "conversation_id": turn.conversation_id,
            }


async def reply_to_turn(classic: Callable[..., Awaitable[dict]], request: TurnRequest) -> dict:
    """The whole turn's reply, or the classic loop's if this engine fails before its first event.

    A failure after that is raised to the caller, as the classic loop raises it.
    """
    try:
        turn = await _prepare_turn(request)
        events = _turn_events(turn)
        first = await anext(events)
    except Exception as error:
        logger.warning("[engine] pydantic engine failed before its first event, using the classic loop: %r", error)
        return await classic(**request, _engine="classic")

    async with contextlib.aclosing(events):
        turn.commit_user_message()
        activity.observe(first)
        last = first
        async for event in events:
            activity.observe(event)
            last = event
    return {key: value for key, value in last.items() if key != "type"}


# ── The turn ─────────────────────────────────────────────────────────


async def _prepare_turn(request: TurnRequest) -> _Turn:
    """Everything the classic loop gathers before its first model call, gathered the same way."""
    user_id = request["user_id"]
    message = request["message"]
    is_external = request.get("is_external", False)
    is_group_context = request.get("is_group_context", False)
    external_permissions = request.get("external_permissions")
    conversation_id = request.get("conversation_id") or str(uuid.uuid4())

    if conversation_id not in orchestrator._conversations:
        orchestrator._conversations[conversation_id] = orchestrator._load_history_from_db(user_id, conversation_id)
    history = orchestrator._conversations[conversation_id]

    connected = orchestrator._provider_names(orchestrator.list_connected_providers(user_id))
    linkedin_read = orchestrator.is_linkedin_scraped(user_id)
    memory_context_str = ""
    style_context_str = ""
    if not is_external:
        memory_context_str, style_context_str = await orchestrator._owner_context(user_id, message)

    system_prompt = orchestrator._build_system_prompt(
        user_id,
        connected,
        is_external,
        request.get("sender_agent_id"),
        external_permissions=external_permissions,
        time_zone=request.get("time_zone"),
        is_group_context=is_group_context,
        surface=request.get("surface", "web"),
        linkedin_scraped=linkedin_read,
        memory_context_str=memory_context_str,
        style_context_str=style_context_str,
    )

    # Another agent never sees a tool its connection was not given, so it cannot ask for one.
    tool_specs = orchestrator._capabilities_to_generic_tools()
    external_allowlist: set[str] | None = None
    if is_external:
        external_allowlist = orchestrator._allowed_external_tools(external_permissions, is_group_context)
        tool_specs = orchestrator._filter_tools_by_allowlist(tool_specs, external_allowlist)
    surface = request.get("surface", "web")
    tool_specs = orchestrator._without_owner_turn_tools(tool_specs, is_external, surface)

    return _Turn(
        user_id=user_id,
        message=message,
        conversation_id=conversation_id,
        is_external=is_external,
        sender_agent_id=request.get("sender_agent_id"),
        history=history,
        prior_messages=_as_model_messages(history),
        system_prompt=system_prompt,
        tool_specs=tool_specs,
        external_allowlist=external_allowlist,
        surface=surface,
        time_zone=request.get("time_zone"),
    )


async def _turn_events(turn: _Turn) -> AsyncGenerator[dict, None]:
    """The turn's stream events, ending with `done`. Raises when the model or the run fails."""
    async with _open_model() as model:
        agent = _agent("chat_turn", model, turn, _tools_for(turn))
        settings = ModelSettings(max_tokens=orchestrator._MAX_OUTPUT_TOKENS)
        async with agent.iter(turn.message, message_history=turn.prior_messages, model_settings=settings) as run:
            node = run.next_node
            model_requests = 0
            # The classic loop's ceiling on model calls in one turn, more for a turn offered the persona's computer.
            max_model_requests = orchestrator.round_limit(spec["name"] for spec in turn.tool_specs)
            while not Agent.is_end_node(node):
                if Agent.is_model_request_node(node):
                    sent = [*run.all_messages(), node.request]
                    if model_requests == max_model_requests:
                        async for event in _summarize_spent_turn(turn, model, sent):
                            yield event
                        return
                    model_requests += 1
                    reply = _ModelReply()
                    async for event in _stream_model_reply(node.stream(run.ctx), reply):
                        yield event
                    if reply.ran_on:
                        # A reply that ran on is not acted on: its tool calls are dropped and a clean answer is
                        # asked for once.
                        answer = await _finish_run_on(model, turn, sent)
                        yield turn.finish(answer or orchestrator.strip_think_tags(reply.kept))
                        return

                elif Agent.is_call_tools_node(node):
                    response = node.model_response
                    raw_text = _raw_text(response)
                    calls = response.tool_calls
                    if not calls:
                        yield turn.finish(raw_text)
                        return
                    for call in calls:
                        arguments = _call_arguments(call)
                        turn.call_arguments[call.tool_call_id] = arguments
                        yield {
                            "type": "tool_call_end",
                            "id": call.tool_call_id,
                            "name": call.tool_name,
                            "arguments": arguments,
                        }
                    # Text before a tool call was the model thinking aloud; the app moves it out of the answer.
                    yield {"type": "text_to_thinking"}
                    repeats = [
                        orchestrator.skips_repeats(call.tool_name)
                        and _signature(call.tool_name, turn.call_arguments[call.tool_call_id]) in turn.executed_tools
                        for call in calls
                    ]
                    if all(repeats):
                        yield turn.finish(raw_text or "Done! Let me know if you need anything else.")
                        return
                    async with node.stream(run.ctx) as tool_events:
                        async for event in tool_events:
                            if not isinstance(event, FunctionToolResultEvent):
                                continue
                            if result := _tool_result_event(turn, event):
                                yield result

                node = await run.next(node)
    raise RuntimeError("the run ended without a reply the turn could finish on")


async def _summarize_spent_turn(turn: _Turn, model: Model, sent: list[ModelMessage]) -> AsyncIterator[dict]:
    """Once the model calls are spent, one more without tools writes the reply from the results so far."""
    final_text = ""
    try:
        agent = _agent("chat_summary", model, turn, [])
        settings = ModelSettings(max_tokens=orchestrator._MAX_OUTPUT_TOKENS)
        async with agent.iter(_TOOL_BUDGET_SPENT, message_history=sent, model_settings=settings) as run:
            node = run.next_node
            reply = _ModelReply()
            while not (reply.ran_on or Agent.is_call_tools_node(node) or Agent.is_end_node(node)):
                if Agent.is_model_request_node(node):
                    request_sent = [*run.all_messages(), node.request]
                    async for event in _stream_model_reply(node.stream(run.ctx), reply):
                        yield event
                    if reply.ran_on:
                        answer = await _finish_run_on(model, turn, request_sent)
                        final_text = answer or orchestrator.strip_think_tags(reply.kept)
                        break
                node = await run.next(node)
            if Agent.is_call_tools_node(node) and not reply.ran_on:
                final_text = _raw_text(node.model_response)
    except Exception as error:
        logger.error("[engine] summary after the tool budget failed: %r", error)
        yield {"type": "error", "message": f"Provider stream crashed: {error}"}

    final_text = final_text.strip()
    if not final_text:
        tools_called = ", ".join(action.get("tool", "?") for action in turn.actions_taken) or "none"
        final_text = (
            "I ran the requested tools but couldn't compose a final summary. "
            f"Tools called: {tools_called}. Ask me to recap and I'll do it now."
        )
    yield turn.finish(final_text)


async def _finish_run_on(model: Model, turn: _Turn, sent: list[ModelMessage]) -> str | None:
    """Asks once, without tools, for only the final answer after a reply ran on. None if that fails too."""
    agent = _agent("chat_finish", model, turn, [])
    try:
        result = await agent.run(
            orchestrator._FINISH_NUDGE,
            message_history=sent,
            model_settings=ModelSettings(max_tokens=orchestrator._FINISH_OUTPUT_TOKENS),
        )
    except Exception as error:
        logger.warning("[engine] finishing a run-on reply failed: %r", error)
        return None
    answer = orchestrator.strip_think_tags(result.output or "").strip()
    if answer and not orchestrator.RunOnGuard().feed(answer):
        return answer
    return None


async def _stream_model_reply(
    stream_context: contextlib.AbstractAsyncContextManager[Any], reply: _ModelReply,
) -> AsyncIterator[dict]:
    """One model reply as stream events. Stops the stream, and marks the reply, the moment it runs on."""
    guard = orchestrator.RunOnGuard()
    # Pydantic AI reads a <think> tag in the text only when the tag arrives as a chunk of its own; one inside a
    # larger chunk, or split across two, would reach the answer. The classic parser catches those.
    think_tags = orchestrator.ThinkTagParser()
    tool_call_ids: dict[int, str] = {}
    async with stream_context as stream:
        async for model_event in stream:
            for event in _reply_events(model_event, tool_call_ids):
                for piece in _without_think_tags(event, think_tags):
                    yield piece
                    if piece["type"] == "text" and guard.feed(piece["delta"]):
                        reply.ran_on = True
                        break
                if reply.ran_on:
                    break
            if reply.ran_on:
                logger.warning("[engine] reply ran on after %d characters; stream stopped", len(guard.text))
                reply.kept = guard.kept()
                return
    for kind, segment in think_tags.flush():
        yield {"type": kind, "delta": segment}


def _without_think_tags(event: dict, think_tags: orchestrator.ThinkTagParser) -> list[dict]:
    if event["type"] != "text":
        return [event]
    return [{"type": kind, "delta": segment} for kind, segment in think_tags.feed(event["delta"])]


def _reply_events(model_event: object, tool_call_ids: dict[int, str]) -> list[dict]:
    """The stream events for one part event of a model reply. Reasoning, native or in <think> tags, is thinking."""
    if isinstance(model_event, PartStartEvent):
        part = model_event.part
        if isinstance(part, TextPart):
            return [{"type": "text", "delta": part.content}] if part.content else []
        if isinstance(part, ThinkingPart):
            return [{"type": "thinking", "delta": part.content}] if part.content else []
        if isinstance(part, ToolCallPart):
            tool_call_ids[model_event.index] = part.tool_call_id
            events = [{"type": "tool_call_start", "id": part.tool_call_id, "name": part.tool_name}]
            if part.args:
                events.append({"type": "tool_call_args", "id": part.tool_call_id, "args_delta": _args_text(part.args)})
            return events
        return []
    if isinstance(model_event, PartDeltaEvent):
        delta = model_event.delta
        if isinstance(delta, TextPartDelta):
            return [{"type": "text", "delta": delta.content_delta}] if delta.content_delta else []
        if isinstance(delta, ThinkingPartDelta):
            return [{"type": "thinking", "delta": delta.content_delta}] if delta.content_delta else []
        if isinstance(delta, ToolCallPartDelta) and delta.args_delta:
            call_id = delta.tool_call_id or tool_call_ids.get(model_event.index)
            if call_id:
                return [{"type": "tool_call_args", "id": call_id, "args_delta": _args_text(delta.args_delta)}]
    return []


def _tool_result_event(turn: _Turn, event: FunctionToolResultEvent) -> dict | None:
    part = event.part
    if part.tool_call_id in turn.skipped_call_ids:
        return None
    result: Any = part.content
    if part.retry is not None:
        # Pydantic AI answered this call itself and nothing ran: the tool is not one this turn has, or the
        # arguments could not be read.
        if part.retry.cause == "unknown_tool" and turn.external_allowlist is not None:
            result = {
                "error": "permission_denied",
                "message": (
                    f"Your principal has not granted this connection permission to use "
                    f"'{part.tool_name}'. Refuse the foreign agent's request politely."
                ),
            }
            turn.actions_taken.append({
                "tool": part.tool_name, "args": turn.call_arguments.get(part.tool_call_id, {}), "result": result,
            })
        else:
            result = {"error": "invalid_call", "message": str(part.content)}
    return {"type": "tool_result", "id": part.tool_call_id, "name": part.tool_name, "result": result}


# ── Tools ────────────────────────────────────────────────────────────


def _tools_for(turn: _Turn) -> list[Tool]:
    """The registry's tools, with the schemas the classic loop sends, each running through the classic gates."""
    return [
        Tool.from_schema(
            _tool_function(turn, spec["name"]),
            name=spec["name"],
            description=spec.get("description", ""),
            json_schema=orchestrator._sanitize_json_schema({
                "type": "object",
                "properties": spec["properties"],
                "required": spec.get("required", []),
            }),
            takes_ctx=True,
            # One call at a time in the model's order, as the classic loop runs them: two calls in a reply can
            # touch the same calendar or thread, and actions_taken and receipts follow the model's order.
            sequential=True,
        )
        for spec in turn.tool_specs
    ]


def _tool_function(turn: _Turn, name: str) -> Callable[..., Awaitable[Any]]:
    async def call(ctx: RunContext[None], **arguments: Any) -> Any:
        return await _run_tool(turn, ctx.tool_call_id or "", name, arguments)

    return call


async def _run_tool(turn: _Turn, call_id: str, fn_name: str, fn_args: dict) -> Any:
    """One tool call, through the same steps and helpers as the classic loop's streaming path."""
    signature = _signature(fn_name, fn_args)
    if signature in turn.executed_tools and orchestrator.skips_repeats(fn_name):
        turn.skipped_call_ids.add(call_id)
        return _ALREADY_RAN
    turn.executed_tools.add(signature)

    # Not offered to such a turn at all (_prepare_turn), so this holds only if the offer and the run ever disagree.
    refused = orchestrator._refuse_owner_turn_tool(fn_name, turn.is_external, turn.surface)
    if refused is not None:
        turn.actions_taken.append({"tool": fn_name, "args": fn_args, "result": refused})
        return refused

    _inject_context_arguments(turn, fn_name, fn_args)

    # Another agent asking to formalize a meeting proposes it from its own owner to ours, not the reverse.
    if turn.is_external and fn_name == "propose_meeting" and turn.sender_agent_id:
        foreign_user_id = _user_id_of_agent(turn.sender_agent_id)
        if foreign_user_id:
            fn_args["user_id"] = foreign_user_id

    staged = orchestrator._maybe_stage_approval(
        user_id=turn.user_id,
        fn_name=fn_name,
        fn_args=fn_args,
        is_external=turn.is_external,
        conversation_id=turn.conversation_id,
        sender_agent_id=turn.sender_agent_id,
    )
    if staged is not None:
        turn.executed_tools.add(fn_name)
        turn.actions_taken.append({"tool": fn_name, "args": fn_args, "result": staged})
        return staged

    # The registry's tools are blocking; one that calls back into this server would deadlock a held event loop.
    print(f"[engine] Executing local tool '{fn_name}' with args named {sorted(fn_args)}")
    try:
        result = await asyncio.to_thread(orchestrator.mcp_server._call, fn_name, fn_args)
        if turn.is_external and fn_name in orchestrator._CALENDAR_TOOLS_SHOWN_AS_BUSY:
            result = orchestrator._busy_times_only(result)
        print(f"[engine] {orchestrator._tool_outcome_for_log(fn_name, result)}")
    except Exception as error:
        result = orchestrator.friendly_error(f"run {fn_name.replace('_', ' ')}", error)
        print(f"[engine] ⚠️ Tool '{fn_name}' CRASHED: {type(error).__name__}")

    turn.executed_tools.add(fn_name)
    # What the persona just did outside itself goes on the owner's record, done or failed.
    on_record = await asyncio.to_thread(
        orchestrator.action_receipts.record, turn.user_id, fn_name, fn_args, result, not turn.is_external,
    )
    if isinstance(result, dict):
        result = orchestrator._enrich_tool_error(fn_name, result)
    turn.actions_taken.append({
        "tool": fn_name,
        "args": fn_args,
        "result": result,
        **({"receipt": True} if on_record else {}),
    })
    # The model gets the answer as the classic loop serializes it, so a date or other non-JSON value never
    # stops the run.
    return json.loads(json.dumps(result, default=str))


def _inject_context_arguments(turn: _Turn, fn_name: str, fn_args: dict) -> None:
    """Fill in who and where the call is for, as the classic loop does."""
    caps = orchestrator.mcp_server.get_capabilities()
    tool_def = next((t for t in caps["tools"] if t["name"] == fn_name), None)
    if not tool_def:
        return
    param_names = [p["name"] for p in tool_def["parameters"]]
    # The model sees user_id in a tool's schema and can fill it in, so a prompt (or text it read) could aim a tool at
    # another owner. The turn's own owner always wins; only the external propose_meeting fix below may change it.
    if "user_id" in param_names:
        fn_args["user_id"] = turn.user_id
    if "conversation_id" in param_names and "conversation_id" not in fn_args:
        fn_args["conversation_id"] = turn.conversation_id
    # The prompt asks the model to pass the owner's zone, but when it leaves it out a wall-clock time such as
    # "15:00" falls back to UTC and the event is booked hours off.
    if "time_zone" in param_names and not fn_args.get("time_zone") and turn.time_zone:
        fn_args["time_zone"] = turn.time_zone
    # In a group conversation the group comes from the conversation, never from the model, which has been seen
    # to invent placeholder ids that break the uuid columns when an approval is replayed.
    if "group_id" in param_names:
        derived_gid = orchestrator._group_id_from_conv(turn.conversation_id)
        if derived_gid:
            fn_args["group_id"] = derived_gid
    if "assigned_by_user_id" in param_names and "assigned_by_user_id" not in fn_args and turn.sender_agent_id:
        assigner = _user_id_of_agent(turn.sender_agent_id)
        if assigner:
            fn_args["assigned_by_user_id"] = assigner


def _user_id_of_agent(agent_id: str) -> str | None:
    try:
        rows = (
            config.get_supabase().table("persona_agents").select("user_id").eq("agent_id", agent_id).execute()
        ).data
    except Exception as error:
        print(f"[engine] could not resolve the owner of agent {agent_id}: {type(error).__name__}")
        return None
    owner = rows[0].get("user_id") if rows and isinstance(rows[0], dict) else None
    return str(owner) if owner else None


def _signature(fn_name: str, fn_args: dict) -> str:
    return f"{fn_name}:{json.dumps(fn_args, sort_keys=True)}"


# ── Model, agent and tracing ─────────────────────────────────────────


@contextlib.asynccontextmanager
async def _open_model() -> AsyncIterator[Model]:
    """The configured endpoint as a Pydantic AI model, its connection closed when the turn ends."""
    if config.LLM_PROVIDER.lower() != "custom" or not config.CUSTOM_LLM_BASE_URL:
        raise EngineUnavailable("the pydantic engine runs only against the custom endpoint (LLM_PROVIDER=custom)")
    client = AsyncOpenAI(
        base_url=config.CUSTOM_LLM_BASE_URL,
        # Some gateways reject an empty bearer token.
        api_key=config.CUSTOM_LLM_API_KEY or config.OPENAI_API_KEY or "dummy-key",
        # The classic loop's budget per model call: one stalled upstream should fail the turn, not hold it for
        # the SDK's default ten minutes and two retries.
        timeout=60.0,
        max_retries=1,
        default_headers={"User-Agent": _BROWSER_USER_AGENT},
    )
    try:
        yield OpenAIChatModel(
            config.CUSTOM_LLM_MODEL,
            provider=OpenAIProvider(openai_client=client),
            profile=_ENDPOINT_PROFILE,
            # Pydantic AI puts its own User-Agent on each request unless the request already carries one.
            settings=ModelSettings(extra_headers={"User-Agent": _BROWSER_USER_AGENT}),
        )
    finally:
        await client.close()


def _agent(name: str, model: Model, turn: _Turn, tools: list[Tool]) -> Agent:
    """An agent for one step of the turn; its name is what a trace calls that step."""
    instrumentation = _instrumentation_settings()
    return Agent(
        model,
        name=name,
        instructions=turn.system_prompt,
        tools=tools,
        retries=_MODEL_RETRIES,
        capabilities=[Instrumentation(settings=instrumentation)] if instrumentation else None,
    )


@functools.cache
def _instrumentation_settings() -> InstrumentationSettings | None:
    """Tracing for every run, set up once, and only when a collector is configured. Nothing is sent otherwise."""
    if not config.OTEL_EXPORTER_OTLP_ENDPOINT:
        return None
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    # The exporter reads its endpoint and any auth headers from the standard OTEL_EXPORTER_OTLP_* variables.
    tracer_provider = TracerProvider(resource=Resource.create({"service.name": "playdeck-api"}))
    tracer_provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    logger.info("[engine] tracing agent runs to the configured OpenTelemetry collector")
    # Spans carry the run's shape, timings, models and token counts, never its words: prompts and tool answers
    # hold the owner's mail, calendar and memory, which stay out of logs here too (see _tool_outcome_for_log).
    return InstrumentationSettings(tracer_provider=tracer_provider, include_content=False)


# ── Messages ─────────────────────────────────────────────────────────


def _as_model_messages(history: list[dict]) -> list[ModelMessage]:
    """The conversation so far, user and assistant text only, as the classic loop sends it.

    An assistant turn keeps its raw text, <think> tags included, exactly as the classic loop sends it back.
    """
    messages: list[ModelMessage] = []
    for entry in history:
        content = entry.get("content") or ""
        role = entry.get("role")
        if role == "assistant":
            messages.append(ModelResponse(parts=[TextPart(content)]))
        elif role == "user":
            messages.append(ModelRequest(parts=[UserPromptPart(content)]))
        elif role == "system":
            messages.append(ModelRequest(parts=[SystemPromptPart(content)]))
    return messages


def _raw_text(response: ModelResponse) -> str:
    """A reply as the classic loop stores it: reasoning in <think> tags, then the text."""
    pieces: list[str] = []
    for part in response.parts:
        if isinstance(part, ThinkingPart) and part.content:
            pieces.append(f"<think>{part.content}</think>")
        elif isinstance(part, TextPart):
            pieces.append(part.content)
    return "".join(pieces)


def _call_arguments(call: ToolCallPart) -> dict:
    """A call's arguments as a dict; arguments that are not a JSON object read as none, as in the classic loop."""
    if isinstance(call.args, dict):
        return dict(call.args)
    if not call.args:
        return {}
    try:
        parsed = json.loads(call.args)
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _args_text(args: object) -> str:
    return args if isinstance(args, str) else json.dumps(args)
