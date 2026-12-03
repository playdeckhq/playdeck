"""The Pydantic AI engine, against scripted models and no network: a turn on it looks to the app, the owner's
record and the conversation exactly as the same turn on the classic loop does."""

import asyncio
import contextlib
import json
from copy import deepcopy
from typing import Any
from uuid import uuid4

import httpx2
import pytest
from pydantic_ai.messages import ModelResponse, TextPart
from pydantic_ai.models.function import AgentInfo, DeltaThinkingPart, DeltaToolCall, FunctionModel

import config
from agent import engine_pydantic, orchestrator, receipts

USER_ID = "00000000-0000-0000-0000-000000000123"
REAL_OPEN_MODEL = engine_pydantic._open_model
OTHER_AGENT = "concordium:JyP9YJXsY5RunpKRBn7WL"


def thinking(text):
    return {0: DeltaThinkingPart(content=text)}


def tool_call(name, arguments, call_id="call-1", index=1):
    return {index: DeltaToolCall(name=name, json_args=json.dumps(arguments), tool_call_id=call_id)}


class Script:
    """The model's replies, in order. Each reply is what it streams: text, thinking, tool calls."""

    def __init__(self, *replies, finish=None):
        self.replies = list(replies)
        self.finish = finish
        self.tools_offered: list[list[str]] = []
        self.requests: list[list] = []

    def next_reply(self):
        assert self.replies, "the model was asked more often than the script allows"
        return self.replies.pop(0)

    # ── as a Pydantic AI model ──
    def model(self):
        async def stream(messages, info: AgentInfo):
            self.tools_offered.append([tool.name for tool in info.function_tools])
            self.requests.append(messages)
            for item in self.next_reply():
                yield item

        def answer(messages, info: AgentInfo):
            self.requests.append(messages)
            return ModelResponse(parts=[TextPart(self.finish or "")])

        return FunctionModel(function=answer, stream_function=stream)

    # ── as a classic provider, answering the way OpenAIProvider does ──
    def _classic_reply(self, tools):
        self.tools_offered.append([tool["name"] for tool in tools])
        raw, calls, events = "", [], []
        for item in self.next_reply():
            if isinstance(item, str):
                raw += item
                events.append({"type": "text", "delta": item})
                continue
            for delta in item.values():
                if isinstance(delta, DeltaThinkingPart):
                    raw += f"<think>{delta.content}</think>"
                    events.append({"type": "thinking", "delta": delta.content})
                else:
                    events.append({"type": "tool_call_start", "id": delta.tool_call_id, "name": delta.name})
                    events.append({"type": "tool_call_args", "id": delta.tool_call_id, "args_delta": delta.json_args})
                    calls.append({"id": delta.tool_call_id, "name": delta.name, "arguments": json.loads(delta.json_args)})
        events += [{"type": "tool_call_end", **call} for call in calls]
        return raw, calls or None, events

    def chat_with_tools_stream(self, messages, tools):
        raw, calls, events = self._classic_reply(tools)
        yield from events
        yield {"type": "turn_done", "text": raw, "tool_calls": calls}

    def chat_with_tools(self, messages, tools):
        raw, calls, _events = self._classic_reply(tools)
        return raw, calls

    def build_assistant_tool_message(self, text, calls):
        return {"role": "assistant", "content": text, "tool_calls": calls}

    def build_tool_result_message(self, call_id, content, tool_name=None):
        return {"role": "tool", "tool_call_id": call_id, "content": content}


@pytest.fixture
def persona(monkeypatch):
    """A persona with no outside services: the model, the tools, the database and the ledger are stand-ins."""
    import agent.digital_twin as digital_twin
    import agent.persona_manager as persona_manager

    state = {"script": None, "result": {"status": "success"}, "ran": [], "written": [], "persisted": [], "remembered": []}

    async def empty_memory(*_args):
        return ""

    async def empty_style(*_args):
        return {}

    async def remember(*args):
        state["remembered"].append(args)

    def run_tool(name, args):
        state["ran"].append((name, deepcopy(args)))
        return deepcopy(state["result"])

    @contextlib.asynccontextmanager
    async def scripted_model():
        yield state["script"].model()

    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _id: {"name": "Test Principal", "description": "", "capabilities": [], "profile": {}})
    monkeypatch.setattr(orchestrator, "_get_user_email", lambda _id: None)
    monkeypatch.setattr(orchestrator, "_format_user_brief", lambda *_args, **_kwargs: "")
    monkeypatch.setattr(orchestrator, "_load_history_from_db", lambda *_args: [])
    monkeypatch.setattr(orchestrator, "_persist_chat_message", lambda *args: state["persisted"].append(args))
    monkeypatch.setattr(orchestrator, "list_connected_providers", lambda _id: [{"provider": "google"}])
    monkeypatch.setattr(orchestrator, "is_linkedin_scraped", lambda _id: False)
    monkeypatch.setattr(orchestrator.sealed_memory, "prompt_section_for", empty_memory)
    monkeypatch.setattr(orchestrator.sealed_memory, "remember_chat_later", remember)
    monkeypatch.setattr(digital_twin, "_load_style_profile", empty_style)
    monkeypatch.setattr(orchestrator, "_get_provider", lambda: state["script"])
    monkeypatch.setattr(orchestrator.mcp_server, "_call", run_tool)
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: state["written"].append({"user_id": user_id, **fields}))
    monkeypatch.setattr(engine_pydantic, "_open_model", scripted_model)
    monkeypatch.setattr(config, "AGENT_ENGINE", "pydantic")
    yield state
    orchestrator._conversations.clear()


def _turn(engine, stream=True, conversation_id=None, **arguments) -> Any:
    conversation_id = conversation_id or f"turn-{uuid4()}"

    async def run():
        if stream:
            # Each event as it goes on the wire at the moment it is yielded (api/chat.py), not as it looks later.
            return [
                json.loads(json.dumps(event, default=str))
                async for event in orchestrator.handle_user_message_stream(USER_ID, "please", conversation_id=conversation_id, _engine=engine, **arguments)
            ]
        return await orchestrator.handle_user_message(USER_ID, "please", conversation_id=conversation_id, _engine=engine, **arguments)

    return asyncio.run(run())


def _both_engines(persona, make_script, **arguments):
    """The same scripted turn on the classic loop and on the pydantic engine, with what each left behind."""
    outcomes = {}
    conversation_id = f"turn-{uuid4()}"
    for engine in ("classic", "pydantic"):
        persona.update(script=make_script(), ran=[], written=[], persisted=[], remembered=[])
        orchestrator._conversations.clear()
        events = _turn(engine, conversation_id=conversation_id, **arguments)
        outcomes[engine] = {
            "events": events,
            "ran": persona["ran"],
            "written": persona["written"],
            "persisted": [row[2:] for row in persona["persisted"]],
            "history": orchestrator._conversations[conversation_id],
            "tools_offered": persona["script"].tools_offered,
        }
    return outcomes["classic"], outcomes["pydantic"]


def _types(events):
    return [event["type"] for event in events]


def test_the_flag_runs_the_pydantic_engine(persona, monkeypatch):
    persona["script"] = Script(["Hello from the engine."])
    classic_called = []
    monkeypatch.setattr(orchestrator, "_get_provider", lambda: classic_called.append(True))

    events = _turn(None)

    assert _types(events) == ["text", "done"]
    assert events[-1]["reply"] == "Hello from the engine."
    assert classic_called == []


def test_classic_runs_when_the_flag_is_not_set(persona, monkeypatch):
    persona["script"] = Script(["Hello from classic."])
    monkeypatch.setattr(config, "AGENT_ENGINE", "classic")
    monkeypatch.setattr(engine_pydantic, "_open_model", None)

    events = _turn(None)

    assert events[-1]["reply"] == "Hello from classic."


def test_text_streams_as_text_and_the_turn_is_kept_like_classic(persona):
    classic, engine = _both_engines(persona, lambda: Script(["The answer ", "is 42."]))

    assert engine["events"] == classic["events"]
    assert [e["delta"] for e in engine["events"] if e["type"] == "text"] == ["The answer ", "is 42."]
    assert engine["persisted"] == classic["persisted"]
    assert engine["history"] == classic["history"] == [
        {"role": "user", "content": "please"}, {"role": "assistant", "content": "The answer is 42."},
    ]


def test_thinking_streams_as_thinking_and_never_reaches_the_answer(persona):
    classic, engine = _both_engines(persona, lambda: Script([thinking("Which is bigger? 9.9."), "9.9 is bigger."]))

    assert engine["events"] == classic["events"]
    assert _types(engine["events"]) == ["thinking", "text", "done"]
    assert engine["events"][-1]["reply"] == "9.9 is bigger."
    assert engine["history"][-1] == {"role": "assistant", "content": "<think>Which is bigger? 9.9.</think>9.9 is bigger."}
    assert [row[1] for row in engine["persisted"]] == ["please", "9.9 is bigger."]


def test_a_tool_runs_through_the_registry_with_the_owner_filled_in(persona):
    script = lambda: Script(  # noqa: E731
        [thinking("Make the doc."), tool_call("create_google_doc", {"title": "Pilot plan"})],
        ["Made it."],
    )
    classic, engine = _both_engines(persona, script)

    assert engine["ran"] == [("create_google_doc", {"title": "Pilot plan", "user_id": USER_ID})]
    assert engine["events"] == classic["events"]
    assert _types(engine["events"]) == [
        "thinking", "tool_call_start", "tool_call_args", "tool_call_end", "text_to_thinking", "tool_result", "text", "done",
    ]
    done = engine["events"][-1]
    assert done["actions_taken"] == [{"tool": "create_google_doc", "args": {"title": "Pilot plan", "user_id": USER_ID}, "result": {"status": "success"}}]
    assert engine["written"] == classic["written"] and len(engine["written"]) == 1
    assert engine["persisted"] == classic["persisted"]


def test_a_commitment_from_another_agent_is_held_for_the_owner_as_on_classic(persona, monkeypatch):
    staged_rows = []

    class Table:
        def insert(self, row):
            staged_rows.append(row)
            return self

        def execute(self):
            return type("Result", (), {"data": [{"id": "approval-1"}]})()

    monkeypatch.setattr(orchestrator, "_is_seeded_user", lambda _id: False)
    monkeypatch.setattr(orchestrator.owner_rules, "mode_for_tool", lambda *_args: "ask")
    monkeypatch.setattr(orchestrator, "_asker_in_words", lambda _id: "Dana Park's persona")
    monkeypatch.setattr(orchestrator, "_ping_telegram_approval", lambda *_args: None)
    monkeypatch.setattr(config, "get_supabase", lambda: type("Supabase", (), {"table": lambda self, _name: Table()})())
    email = {"to": "sam@example.com", "subject": "Hello", "body": "Hi"}
    script = lambda: Script([tool_call("send_gmail_email", email)], ["Staged with my principal."])  # noqa: E731

    classic, engine = _both_engines(
        persona, script, is_external=True, sender_agent_id=OTHER_AGENT, external_permissions={"can_post_on_my_behalf": True},
    )

    assert classic["ran"] == engine["ran"] == []
    assert classic["written"] == engine["written"] == []
    assert engine["events"] == classic["events"]
    held = next(e for e in engine["events"] if e["type"] == "tool_result")["result"]
    assert held["status"] == "queued_for_approval" and held["approval_id"] == "approval-1"
    assert staged_rows[0] == staged_rows[1]
    assert staged_rows[1]["tool_args"] == {**email, "user_id": USER_ID}
    # A turn from another agent is not written to the owner's chat.
    assert engine["persisted"] == []


def test_another_agent_is_not_shown_tools_its_connection_was_not_given(persona):
    script = lambda: Script([tool_call("create_google_doc", {"title": "x"})], ["I can't do that."])  # noqa: E731
    classic, engine = _both_engines(persona, script, is_external=True, sender_agent_id=OTHER_AGENT, external_permissions={})

    offered = engine["tools_offered"][0]
    assert offered == classic["tools_offered"][0]
    assert "create_google_doc" not in offered and "get_current_time" in offered
    assert engine["ran"] == []
    refused = next(e for e in engine["events"] if e["type"] == "tool_result")
    assert refused["result"]["error"] == "permission_denied"
    assert engine["events"][-1]["actions_taken"][0]["result"]["error"] == "permission_denied"


def test_a_reply_that_runs_on_is_cut_and_replaced_by_a_clean_answer(persona):
    loop = "No em dashes, use plain punctuation. Write it. Also mention the caveat sentence about search. "
    persona["script"] = Script([loop] * 400 + [tool_call("create_google_doc", {"title": "never"})], finish="9.9 is bigger.")

    events = _turn(None)

    streamed = "".join(e["delta"] for e in events if e["type"] == "text")
    assert len(streamed) < 20 * len(loop)
    assert events[-1]["type"] == "done" and events[-1]["reply"] == "9.9 is bigger."
    assert persona["ran"] == []
    assert "tool_call_start" not in _types(events)
    # The clean answer was asked for with the classic loop's nudge, after what ran on was sent.
    assert orchestrator._FINISH_NUDGE in str(persona["script"].requests[-1])


def test_a_run_on_with_no_clean_answer_keeps_the_text_up_to_the_repeat(persona):
    loop = "Write it. Also cite addresses as required by search guidance, citing sources is the ask anyway. "
    persona["script"] = Script([loop] * 400, finish=loop * 400)

    events = _turn(None)

    assert events[-1]["reply"].startswith("Write it.")
    assert len(events[-1]["reply"]) < 4 * len(loop)


def test_repeated_calls_run_once(persona):
    arguments = {"title": "Pilot plan"}
    persona["script"] = Script(
        [tool_call("create_google_doc", arguments, "call-1", 1), tool_call("create_google_doc", arguments, "call-2", 2)],
        [tool_call("create_google_doc", arguments, "call-3")],
    )

    events = _turn(None)

    assert [name for name, _ in persona["ran"]] == ["create_google_doc"]
    assert [e["id"] for e in events if e["type"] == "tool_result"] == ["call-1"]
    # A reply made only of calls that already ran ends the turn, as on classic.
    assert events[-1]["reply"] == "Done! Let me know if you need anything else."


def test_a_turn_that_spends_its_model_calls_ends_with_a_summary(persona):
    calls = [[tool_call("calculate", {"expression": f"{n}+1"}, f"call-{n}")] for n in range(orchestrator.TURN_ROUNDS)]
    persona["script"] = Script(*calls, ["Here is everything."])

    events = _turn(None)

    assert len(persona["ran"]) == orchestrator.TURN_ROUNDS
    assert events[-1]["reply"] == "Here is everything."
    assert persona["script"].tools_offered[-1] == []
    assert engine_pydantic._TOOL_BUDGET_SPENT in str(persona["script"].requests[-1])


# ── Rounds in one turn: more for a turn that can use the persona's computer ──


def _calculations(count: int) -> list:
    return [[tool_call("calculate", {"expression": f"{n}+1"}, f"call-{n}")] for n in range(count)]


@pytest.fixture
def computer_offered(monkeypatch):
    """The registry as it will be once the body's tools arrive: run_command offered beside the others."""
    registry = orchestrator._capabilities_to_generic_tools

    def with_the_computer():
        tools = registry()
        calculate = next(tool for tool in tools if tool["name"] == "calculate")
        return [*tools, {**calculate, "name": "run_command"}]

    monkeypatch.setattr(orchestrator, "_capabilities_to_generic_tools", with_the_computer)


def test_a_turn_gets_16_rounds_and_40_once_it_is_offered_a_computer_tool():
    assert orchestrator.round_limit([]) == orchestrator.TURN_ROUNDS == 16
    assert orchestrator.round_limit(["calculate", "send_gmail_email"]) == 16
    assert orchestrator.round_limit(iter(["calculate", "run_command"])) == orchestrator.COMPUTER_TURN_ROUNDS == 40
    assert all(orchestrator.round_limit([tool]) == 40 for tool in orchestrator.COMPUTER_TOOLS)


@pytest.mark.parametrize(("engine", "stream"), [("classic", True), ("classic", False), ("pydantic", True)])
def test_without_a_computer_tool_a_turn_still_stops_at_16_rounds(persona, engine, stream):
    persona["script"] = Script(*_calculations(orchestrator.TURN_ROUNDS), ["Here is everything."])

    _turn(engine, stream=stream)

    # The last call to the model is the request for a summary, which offers no tools.
    assert len(persona["ran"]) == orchestrator.TURN_ROUNDS
    assert persona["script"].tools_offered[-1] == []


@pytest.mark.parametrize(("engine", "stream"), [("classic", True), ("classic", False), ("pydantic", True)])
def test_a_turn_offered_the_computer_may_take_more_than_16_rounds(persona, computer_offered, engine, stream):
    # given a build that takes more steps than an ordinary turn has rounds
    rounds = orchestrator.TURN_ROUNDS + 4
    persona["script"] = Script(*_calculations(rounds), ["Built and tested."])
    # when the turn runs
    result = _turn(engine, stream=stream)
    # then every step ran and the model finished on its own, not on a request for a summary
    assert len(persona["ran"]) == rounds
    assert "run_command" in persona["script"].tools_offered[-1]
    assert (result[-1] if stream else result)["reply"] == "Built and tested."


def test_a_turn_offered_the_computer_still_stops_at_40_rounds(persona, computer_offered):
    persona["script"] = Script(*_calculations(orchestrator.COMPUTER_TURN_ROUNDS), ["Here is everything."])

    _turn(None)

    assert len(persona["ran"]) == orchestrator.COMPUTER_TURN_ROUNDS
    assert persona["script"].tools_offered[-1] == []


def test_only_the_computer_tools_run_again_when_repeated():
    assert not any(orchestrator.skips_repeats(tool) for tool in orchestrator.COMPUTER_TOOLS)
    assert orchestrator.skips_repeats("create_google_doc") and orchestrator.skips_repeats("calculate")


@pytest.mark.parametrize(("engine", "stream"), [("classic", True), ("classic", False), ("pydantic", True)])
def test_the_same_command_runs_again_after_a_fix(persona, computer_offered, engine, stream):
    # given a model that runs the tests, changes something, and runs the very same command again
    run_tests = {"expression": "npm test"}
    persona["script"] = Script(
        [tool_call("run_command", run_tests, "call-1")],
        [tool_call("calculate", {"expression": "1+1"}, "call-2")],
        [tool_call("run_command", run_tests, "call-3")],
        ["All tests pass now."],
    )
    # when the turn runs
    result = _turn(engine, stream=stream)
    # then the second run is a new run, not a repeat skipped as already done
    assert [name for name, _ in persona["ran"]] == ["run_command", "calculate", "run_command"]
    assert (result[-1] if stream else result)["reply"] == "All tests pass now."


@pytest.fixture
def computer_registered(persona, monkeypatch):
    """The registry as a deployment with an agents' body has it, every tool answering as the persona fixture's do."""
    from mcp import server

    monkeypatch.setattr(config, "AGENTS_BODY_URL", "https://agents.example")
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "body-key-for-tests")
    registry = server.create_mcp_server()
    monkeypatch.setattr(registry, "_call", orchestrator.mcp_server._call)
    monkeypatch.setattr(orchestrator, "mcp_server", registry)


@pytest.mark.parametrize(("engine", "stream"), [("classic", True), ("classic", False), ("pydantic", True)])
def test_the_computer_is_always_the_turns_own_owners(persona, computer_registered, engine, stream):
    # given a model that names another owner, as a prompt or a page it read could make it do
    someone_else = "9d2f5d0e-41a8-4b7e-9a51-6f1f3c7b2a10"
    persona["script"] = Script(
        [tool_call("run_command", {"cmd": "whoami", "user_id": someone_else})],
        ["Done."],
    )
    # when the turn runs the tool
    _turn(engine, stream=stream)
    # then it runs for the owner whose turn it is
    assert persona["ran"] == [("run_command", {"cmd": "whoami", "user_id": USER_ID})]
    assert "run_command" in persona["script"].tools_offered[0]


def test_an_engine_that_fails_before_its_first_event_hands_the_turn_to_classic(persona, monkeypatch, caplog):
    @contextlib.asynccontextmanager
    async def unreachable_model():
        raise engine_pydantic.EngineUnavailable("no endpoint")
        yield

    monkeypatch.setattr(engine_pydantic, "_open_model", unreachable_model)
    persona["script"] = Script(["Answered by classic."])
    conversation_id = f"turn-{uuid4()}"

    events = _turn(None, conversation_id=conversation_id)

    assert _types(events) == ["text", "done"] and events[-1]["reply"] == "Answered by classic."
    assert "using the classic loop" in caplog.text
    # The owner's message is on the conversation once, not once per engine.
    assert [row[3] for row in persona["persisted"]] == ["please", "Answered by classic."]
    assert orchestrator._conversations[conversation_id] == [
        {"role": "user", "content": "please"}, {"role": "assistant", "content": "Answered by classic."},
    ]


def test_the_reply_without_streaming_falls_back_too(persona, monkeypatch):
    @contextlib.asynccontextmanager
    async def unreachable_model():
        raise engine_pydantic.EngineUnavailable("no endpoint")
        yield

    monkeypatch.setattr(engine_pydantic, "_open_model", unreachable_model)
    persona["script"] = Script(["Answered by classic."])

    reply = _turn(None, stream=False)

    assert reply["reply"] == "Answered by classic."


def test_a_failure_after_the_first_event_is_reported_not_retried(persona, monkeypatch):
    async def breaks(messages, info):
        yield "Partial "
        raise RuntimeError("upstream went away")

    @contextlib.asynccontextmanager
    async def breaking_model():
        yield FunctionModel(stream_function=breaks)

    monkeypatch.setattr(engine_pydantic, "_open_model", breaking_model)

    events = _turn(None)

    assert _types(events) == ["text", "error", "done"]
    assert "upstream went away" in events[1]["message"]
    assert events[-1]["reply"] == "(error — see above)"
    assert [row[3] for row in persona["persisted"]] == ["please"]


def test_the_reply_without_streaming_matches_classic(persona):
    replies = {}
    for engine in ("classic", "pydantic"):
        persona["script"] = Script([tool_call("create_google_doc", {"title": "Pilot plan"})], ["Made it."])
        replies[engine] = _turn(engine, stream=False)
        replies[engine].pop("conversation_id")

    assert replies["pydantic"] == replies["classic"]
    assert replies["pydantic"]["reply"] == "Made it."


# ── The endpoint itself, behind a stand-in HTTP transport ────────────


def _sse(*chunks):
    def chunk(delta, finish=None):
        return {"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "m", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}

    body = "".join(f"data: {json.dumps(chunk(*c))}\n\n" for c in chunks) + "data: [DONE]\n\n"
    return httpx2.Response(200, content=body.encode(), headers={"content-type": "text/event-stream"})


def test_the_endpoint_model_streams_reasoning_fields_and_think_tags_as_thinking(persona, monkeypatch):
    sent = []

    def endpoint(request: httpx2.Request):
        sent.append((dict(request.headers), json.loads(request.content)))
        return _sse(
            # The endpoint sends each piece of reasoning twice, under both field names.
            ({"role": "assistant", "reasoning": "Compare ", "reasoning_content": "Compare "},),
            ({"reasoning": "decimals.", "reasoning_content": "decimals."},),
            ({"content": "<think>still</think>9.9 "},),
            ({"content": "is bigger."},),
            ({}, "stop"),
        )

    real_client = engine_pydantic.AsyncOpenAI
    monkeypatch.setattr(engine_pydantic, "AsyncOpenAI", lambda **kw: real_client(**kw, http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(endpoint))))
    monkeypatch.setattr(config, "LLM_PROVIDER", "custom")
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", "http://llm.test/v1")
    monkeypatch.setattr(config, "CUSTOM_LLM_API_KEY", "test-key")
    monkeypatch.setattr(config, "CUSTOM_LLM_MODEL", "test-model")
    monkeypatch.setattr(engine_pydantic, "_open_model", REAL_OPEN_MODEL)

    events = _turn(None)

    assert [(e["type"], e.get("delta")) for e in events[:-1]] == [
        ("thinking", "Compare "), ("thinking", "decimals."), ("thinking", "still"), ("text", "9.9 "), ("text", "is bigger."),
    ]
    assert events[-1]["reply"] == "9.9 is bigger."
    headers, body = sent[0]
    assert headers["user-agent"] == engine_pydantic._BROWSER_USER_AGENT
    assert body["max_tokens"] == orchestrator._MAX_OUTPUT_TOKENS and "max_completion_tokens" not in body
    assert body["messages"][0]["role"] == "system"
    doc_tool = next(t for t in body["tools"] if t["function"]["name"] == "create_google_doc")
    assert "additionalProperties" not in doc_tool["function"]["parameters"]


def test_tracing_is_off_without_a_collector(monkeypatch):
    engine_pydantic._instrumentation_settings.cache_clear()
    monkeypatch.setattr(config, "OTEL_EXPORTER_OTLP_ENDPOINT", "")
    try:
        assert engine_pydantic._instrumentation_settings() is None
    finally:
        engine_pydantic._instrumentation_settings.cache_clear()


def test_tracing_with_a_collector_leaves_the_words_out(monkeypatch):
    engine_pydantic._instrumentation_settings.cache_clear()
    monkeypatch.setattr(config, "OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test:4318")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test:4318")
    try:
        settings = engine_pydantic._instrumentation_settings()
        assert settings is not None and settings.include_content is False
    finally:
        engine_pydantic._instrumentation_settings.cache_clear()


def test_words_before_a_tool_call_move_to_thinking_as_on_classic(persona):
    script = lambda: Script(["Let me check your calendar. ", tool_call("list_calendar_events", {"max_results": 5})], ["You are free."])  # noqa: E731
    classic, engine = _both_engines(persona, script)

    assert engine["events"] == classic["events"]
    types = _types(engine["events"])
    assert types.index("text_to_thinking") > types.index("text")
    assert engine["events"][-1]["reply"] == "You are free."
    assert engine["history"] == classic["history"]


def test_a_tool_that_crashes_is_explained_as_on_classic(persona, monkeypatch):
    def crash(_name, _args):
        raise TimeoutError("Google took too long")

    monkeypatch.setattr(orchestrator.mcp_server, "_call", crash)
    script = lambda: Script([tool_call("create_google_doc", {"title": "Pilot plan"})], ["It failed."])  # noqa: E731
    classic, engine = _both_engines(persona, script)

    assert engine["events"] == classic["events"]
    assert "error" in next(e for e in engine["events"] if e["type"] == "tool_result")["result"]
    assert [row["outcome"] for row in engine["written"]] == ["failed"]


def test_a_traced_turn_has_a_span_per_model_request_and_tool_call_and_none_of_the_words(persona, monkeypatch):
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
    from pydantic_ai.models.instrumented import InstrumentationSettings

    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(engine_pydantic, "_instrumentation_settings", lambda: InstrumentationSettings(tracer_provider=tracer_provider, include_content=False))
    persona["result"] = {"status": "success", "doc_title": "Secret pilot plan"}
    persona["script"] = Script([tool_call("create_google_doc", {"title": "Secret pilot plan"})], ["Made the Secret pilot plan."])

    _turn(None)

    spans = exporter.get_finished_spans()
    names = [span.name for span in spans]
    assert names.count("invoke_agent chat_turn") == 1
    assert names.count("execute_tool create_google_doc") == 1
    assert sum(name.startswith("chat ") for name in names) == 2
    recorded = json.dumps([dict(span.attributes or {}) for span in spans], default=str)
    assert "Secret pilot plan" not in recorded and "please" not in recorded
