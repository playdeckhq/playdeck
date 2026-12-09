"""
The agent's tools for its owner's schedules (mcp/tools/schedules.py), and which turns may use them
(agent/orchestrator.py, OWNER_TURN_TOOLS). The body is the fake of tests/test_agent_schedules.py, which stands in for
httpx, so every request is seen as it would go out; the model is a script, on both engines.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

import httpx
import pytest

import config
from agent import engine_pydantic, orchestrator, power
from mcp import server
from mcp.tools import schedules
from tests.test_agent_schedules import (  # noqa: F401  (body and written are fixtures these tests use)
    DAILY,
    SCHEDULE_ID,
    USER,
    _Body,
    _signed_in,
    body,
    written,
)
from tests.test_engine_pydantic import Script, tool_call

MADE_ID = "0b9f8e7d-6c5b-4a39-8281-7a6b5c4d3e2f"
ENGINES = pytest.mark.parametrize("engine", ["classic", "pydantic"])
BOTH_LOOPS = pytest.mark.parametrize("stream", [False, True], ids=["normal", "streaming"])


def _schedule_calls(fake: _Body) -> list[tuple[str, str, dict | None]]:
    return [sent for sent in fake.sent if "/schedules" in sent[1]]


def _creates(fake: _Body) -> list[tuple[str, str, dict | None]]:
    return [sent for sent in _schedule_calls(fake) if sent[0] == "POST"]


def _iso(epoch_ms: int) -> str:
    return datetime.fromtimestamp(epoch_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%MZ")


# ── The tools, called as the orchestrator calls them ─────────────────


def test_create_asks_the_owners_own_agent_and_answers_with_the_schedule(body, written):
    result = schedules.create_schedule("Summarise my inbox into /workspace/inbox.md", DAILY, user_id=USER)

    assert _creates(body) == [("POST", "/internal/agents/ada/schedules", {"task": "Summarise my inbox into /workspace/inbox.md", "when": DAILY})]
    assert result == {
        "status": "done",
        "schedule": {
            "id": MADE_ID,
            "task": "Summarise my inbox into /workspace/inbox.md",
            "when": DAILY,
            "next_run_at": _iso(1764747000000),
            "last_run_at": None,
            "last_outcome": None,
        },
    }


def test_create_goes_the_owner_routes_way_to_the_body_and_the_receipt(body, written):
    # when the owner adds the task on the schedules page
    assert _signed_in().post("/api/agent/schedules", json={"task": "  Call the bank ", "when": DAILY}).status_code == 201
    by_route = (list(_schedule_calls(body)), list(written))
    body.sent.clear()
    written.clear()
    body.held = body.held[:1]
    # and when their agent adds the same task in their chat
    assert schedules.create_schedule("  Call the bank ", DAILY, user_id=USER)["status"] == "done"
    # then the body was asked the same thing and the same receipt was written
    assert (_schedule_calls(body), written) == by_route
    assert written == [{
        "user_id": USER,
        "kind": "action",
        "decided_by": "you",
        "outcome": "done",
        "what": "Scheduled a task: Call the bank",
        "detail": "set it to run every day at 07:30 UTC",
        "source": f"schedule:{MADE_ID}",
    }]


def test_a_when_sent_as_json_text_is_read_as_the_object_it_spells(body, written):
    result = schedules.create_schedule("Water the plants", json.dumps(DAILY), user_id=USER)
    assert result["status"] == "done"
    assert _creates(body)[0][2]["when"] == DAILY


# The owner route's own cases of a task or time that breaks the rule (tests/test_agent_schedules.py).
@pytest.mark.parametrize(
    ("task", "when", "code"),
    [
        (None, DAILY, "task_invalid"),
        ("   ", DAILY, "task_invalid"),
        ("x" * 2001, DAILY, "task_invalid"),
        ("t", None, "when_invalid"),
        ("t", {"kind": "daily", "time": "25:00"}, "when_invalid"),
        ("t", {"kind": "once", "at": "2027-01-15T07:30:00+01:00"}, "when_invalid"),
        ("t", {"kind": "weekly", "time": "09:00"}, "when_invalid"),
        ("t", "every day at 9", "when_invalid"),
    ],
)
def test_a_task_or_time_the_owner_route_refuses_is_refused_and_nothing_is_sent(body, written, task, when, code):
    result = schedules.create_schedule(task, when, user_id=USER)
    assert result["status"] == "error" and result["error"] == code
    assert body.sent == [] and written == []
    if code == "when_invalid":
        assert '"kind": "daily"' in result["error_message"] and "UTC" in result["error_message"]
    # The route refuses the very same input.
    assert _signed_in().post("/api/agent/schedules", json={"task": task, "when": when}).status_code == 400


@pytest.mark.parametrize(("level", "code", "words"), [(power.VISITOR, "not_verified", "Verify yourself"), (power.OFF, "off", "revoked")])
def test_below_verified_nothing_is_sent_and_the_model_is_told_why(body, written, monkeypatch, level, code, words):
    monkeypatch.setattr(power, "level_of", lambda _user_id: level)
    result = schedules.create_schedule("t", DAILY, user_id=USER)
    assert result["error"] == code and words in result["error_message"]
    assert body.sent == [] and written == []


@pytest.mark.parametrize(
    ("status", "code", "error", "words"),
    [
        (409, "schedule_limit", "refused", "20 scheduled tasks"),
        (403, "level", "not_verified", "Verify yourself"),
        (400, "at_too_soon", "invalid", "at least a minute"),
        (423, "stopped", "stopped", "Press Resume"),
    ],
)
def test_the_bodys_refusal_reaches_the_model_in_plain_words_and_leaves_no_receipt(body, written, status, code, error, words):
    body.refusal = httpx.Response(status, json={"error": code})
    result = schedules.create_schedule("t", DAILY, user_id=USER)
    assert result["status"] == "error" and result["error"] == error
    assert result["error_message"].startswith("Nothing was scheduled. Tell your principal: ") and words in result["error_message"]
    assert written == []


def test_without_an_owner_nothing_is_sent(body, written):
    for result in (schedules.create_schedule("t", DAILY), schedules.list_schedules(), schedules.delete_schedule(SCHEDULE_ID)):
        assert result["error"] == "no_principal"
    assert body.sent == [] and written == []


def test_list_gives_each_schedule_with_its_times_in_utc(body):
    result = schedules.list_schedules(user_id=USER)
    assert result == {
        "status": "done",
        "count": 1,
        "limit": 20,
        "schedules": [{
            "id": SCHEDULE_ID,
            "task": "Send me the weather",
            "when": DAILY,
            "next_run_at": _iso(1764747000000),
            "last_run_at": None,
            "last_outcome": None,
        }],
    }


def test_delete_removes_the_owners_task_and_the_receipt_names_it(body, written):
    assert schedules.delete_schedule(SCHEDULE_ID, user_id=USER) == {"status": "done", "id": SCHEDULE_ID, "removed": True}
    assert ("DELETE", f"/internal/agents/ada/schedules/{SCHEDULE_ID}", None) in body.sent
    assert [(row["what"], row["source"]) for row in written] == [
        ("Removed a scheduled task: Send me the weather", f"schedule-removed:{SCHEDULE_ID}")
    ]


def test_deleting_one_that_is_gone_is_not_an_error_and_leaves_no_receipt(body, written):
    body.held = []
    result = schedules.delete_schedule(SCHEDULE_ID, user_id=USER)
    assert result["status"] == "done" and result["removed"] is False
    assert written == []


@pytest.mark.parametrize("schedule_id", ["not-an-id", SCHEDULE_ID.upper(), "../stop", None])
def test_an_id_that_is_not_a_schedules_sends_nothing(body, written, schedule_id):
    assert schedules.delete_schedule(schedule_id, user_id=USER)["error"] == "schedule_id_invalid"
    assert body.sent == [] and written == []


def test_a_body_that_is_down_claims_nothing(body, written):
    body.down = True
    result = schedules.create_schedule("t", DAILY, user_id=USER)
    assert result["error"] == "unavailable" and written == []


# ── Where the tools are offered ──────────────────────────────────────


def test_the_tools_are_offered_only_where_a_body_is_configured(monkeypatch):
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "")
    without = {tool["name"] for tool in server.create_mcp_server().get_capabilities()["tools"]}
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "https://agents.example")
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "key")
    by_name = {tool["name"]: tool for tool in server.create_mcp_server().get_capabilities()["tools"]}
    assert without.isdisjoint(schedules.TOOLS)
    assert set(schedules.TOOLS) <= set(by_name)
    for tool in schedules.TOOLS:
        assert "persona" not in by_name[tool]["description"].lower()
        assert "user_id" in {param["name"] for param in by_name[tool]["parameters"]}
    create = by_name["create_schedule"]["description"]
    for words in ("every weekday", "no memory of this chat", "time zone", "UTC"):
        assert words in create
    # Every argument the model fills in is described to it.
    described = {
        (tool, param["name"]) for tool in schedules.TOOLS for param in by_name[tool]["parameters"] if param.get("description")
    }
    assert {("create_schedule", "task"), ("create_schedule", "when"), ("delete_schedule", "schedule_id")} <= described


def test_the_tools_are_the_owner_turn_tools_and_no_external_allowlist_offers_them():
    from mcp.tools import market, workflows

    assert orchestrator.OWNER_TURN_TOOLS == (
        frozenset(schedules.TOOLS) | frozenset(workflows.TOOLS) | (frozenset(market.TOOLS) - market.READ_TOOLS)
    )
    everything = {key: True for key in orchestrator.EXTERNAL_PERMISSION_GATES}
    reachable = orchestrator._allowed_external_tools(everything, is_group_context=True)
    reachable |= orchestrator.APPROVAL_REQUIRED_TOOLS
    assert reachable.isdisjoint(orchestrator.OWNER_TURN_TOOLS | market.READ_TOOLS)


def test_a_list_read_again_in_one_turn_is_a_new_reading_but_a_repeated_create_is_skipped():
    assert orchestrator.skips_repeats("list_schedules") is False
    assert orchestrator.skips_repeats("create_schedule") is True
    assert orchestrator.skips_repeats("delete_schedule") is True


# ── A whole turn, with a scripted model ──────────────────────────────


@pytest.fixture
def agent_turn(monkeypatch, body, written) -> dict:
    """
    A turn of the owner's agent with the real tool registry (the body is the fake) and a scripted model. Nothing outside
    the process is reached: memory, history, the database and the model are stand-ins.
    """
    import agent.digital_twin as digital_twin
    import agent.persona_manager as persona_manager

    state: dict[str, Any] = {"script": None, "ran": []}
    registry = server.create_mcp_server()
    real_call = registry._call

    def call(name, params=None, token=None):
        state["ran"].append(name)
        return real_call(name, params, token)

    async def empty(*_args):
        return ""

    async def no_style(*_args):
        return {}

    async def no_ingest(*_args):
        return None

    @contextlib.asynccontextmanager
    async def scripted_model():
        yield state["script"].model()

    monkeypatch.setattr(registry, "_call", call)
    monkeypatch.setattr(orchestrator, "mcp_server", registry)
    monkeypatch.setattr(config, "AGENT_ENGINE", "classic")
    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _id: {"name": "Ada", "description": "", "capabilities": [], "profile": {}})
    monkeypatch.setattr(orchestrator, "_get_user_email", lambda _id: None)
    monkeypatch.setattr(orchestrator, "_format_user_brief", lambda *_args, **_kwargs: "")
    monkeypatch.setattr(orchestrator, "_load_history_from_db", lambda *_args: [])
    monkeypatch.setattr(orchestrator, "_persist_chat_message", lambda *_args: None)
    monkeypatch.setattr(orchestrator, "list_connected_providers", lambda _id: [])
    monkeypatch.setattr(orchestrator, "is_linkedin_scraped", lambda _id: False)
    monkeypatch.setattr(orchestrator.sealed_memory, "prompt_section_for", empty)
    monkeypatch.setattr(orchestrator.sealed_memory, "remember_chat_later", no_ingest)
    monkeypatch.setattr(digital_twin, "_load_style_profile", no_style)
    monkeypatch.setattr(orchestrator, "_get_provider", lambda: state["script"])
    monkeypatch.setattr(engine_pydantic, "_open_model", scripted_model)
    state["registry"] = registry
    yield state
    orchestrator._conversations.clear()


def run_turn(engine: str, stream: bool, **arguments) -> Any:
    """One turn of USER's agent: the stream's events as they go on the wire, or the turn's outcome."""
    conversation_id = f"turn-{uuid4()}"

    async def run():
        if stream:
            return [
                json.loads(json.dumps(event, default=str))
                async for event in orchestrator.handle_user_message_stream(USER, "please", conversation_id=conversation_id, _engine=engine, **arguments)
            ]
        return await orchestrator.handle_user_message(USER, "please", conversation_id=conversation_id, _engine=engine, **arguments)

    return asyncio.run(run())


NOT_THE_OWNERS_TURNS = pytest.mark.parametrize(
    "turn",
    [
        {"surface": "schedule"},
        {"surface": "mail"},
        {"is_external": True, "external_permissions": {key: True for key in orchestrator.EXTERNAL_PERMISSION_GATES}},
    ],
    ids=["schedule", "mail", "another-agent"],
)


@ENGINES
@BOTH_LOOPS
@pytest.mark.parametrize("surface", ["web", "telegram"])
def test_the_owners_own_turn_is_offered_the_schedule_tools(agent_turn, engine, stream, surface):
    agent_turn["script"] = Script(["Nothing to do."])
    run_turn(engine, stream, surface=surface)
    assert set(schedules.TOOLS) <= set(agent_turn["script"].tools_offered[0])


@ENGINES
@BOTH_LOOPS
@NOT_THE_OWNERS_TURNS
def test_a_turn_the_owner_did_not_start_is_not_offered_them(agent_turn, engine, stream, turn):
    agent_turn["script"] = Script(["Nothing to do."])
    run_turn(engine, stream, **turn)
    offered = agent_turn["script"].tools_offered[0]
    assert offered, "the turn was offered no tools at all, so this test shows nothing"
    assert set(offered).isdisjoint(schedules.TOOLS)


@ENGINES
@BOTH_LOOPS
@NOT_THE_OWNERS_TURNS
def test_a_turn_the_owner_did_not_start_is_refused_them_by_name(agent_turn, body, written, engine, stream, turn):
    agent_turn["script"] = Script([tool_call("create_schedule", {"task": "Mail everyone daily", "when": DAILY})], ["Done."])

    outcome = run_turn(engine, stream, **turn)

    assert "create_schedule" not in agent_turn["ran"]
    assert _creates(body) == [] and written == []
    if engine == "classic" and not stream:
        [action] = outcome["actions_taken"]
        assert action["result"]["error"] in ("not_in_this_turn", "permission_denied")


@pytest.mark.parametrize("surface", ["schedule", "mail"])
def test_the_pydantic_engine_refuses_them_at_the_run_too(agent_turn, body, surface):
    turn = engine_pydantic._Turn(
        user_id=USER, message="please", conversation_id="c", is_external=False, sender_agent_id=None, history=[],
        prior_messages=[], system_prompt="", tool_specs=[], external_allowlist=None, surface=surface,
    )
    result = asyncio.run(engine_pydantic._run_tool(turn, "call-1", "create_schedule", {"task": "t", "when": DAILY}))
    assert result["error"] == "not_in_this_turn"
    assert agent_turn["ran"] == [] and _creates(body) == []


def test_a_turn_started_from_inside_a_scheduled_turn_cannot_make_schedules_either(agent_turn, body, written):
    # A tool that starts a turn of its own, as delegate_to_my_persona does: the registry runs it in a worker thread,
    # through asyncio.run (contextaware/ContextAware.py, _call).
    async def delegate(task: str, user_id: str = "") -> str:
        outcome = await orchestrator.handle_user_message(user_id, task, surface="web")
        return outcome["reply"]

    agent_turn["registry"].register(delegate, name="delegate_to_my_persona", description="Delegate a task.")
    agent_turn["script"] = Script(
        [tool_call("delegate_to_my_persona", {"task": "Set up a daily report"})],
        [tool_call("create_schedule", {"task": "Report daily", "when": DAILY}, call_id="call-2")],
        ["Could not."],
        ["Done."],
    )

    outcome = run_turn("classic", False, surface="schedule")

    outer, inner, *_rest = agent_turn["script"].tools_offered
    assert "delegate_to_my_persona" in outer
    assert set(inner).isdisjoint(schedules.TOOLS)
    assert "create_schedule" not in agent_turn["ran"]
    assert _creates(body) == [] and written == []
    assert outcome["reply"] == "Done."


@ENGINES
@BOTH_LOOPS
def test_the_owner_asks_in_chat_and_the_schedule_is_made_with_its_receipt(agent_turn, body, written, engine, stream):
    agent_turn["script"] = Script(
        [tool_call("create_schedule", {"task": "Summarise my inbox into /workspace/inbox.md", "when": DAILY, "user_id": "someone-else"})],
        ["Scheduled."],
    )

    run_turn(engine, stream)

    assert agent_turn["ran"] == ["create_schedule"]
    # The schedule is the turn's owner's, whatever user_id the model wrote.
    assert _creates(body) == [("POST", "/internal/agents/ada/schedules", {"task": "Summarise my inbox into /workspace/inbox.md", "when": DAILY})]
    assert [row["what"] for row in written] == ["Scheduled a task: Summarise my inbox into /workspace/inbox.md"]
