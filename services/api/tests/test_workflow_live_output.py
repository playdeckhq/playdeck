"""
The live terminal (mcp/tools/computer.py, agent/activity.py): while run_command waits for a command, what it prints
reaches the owner's activity feed as tool_progress events, on both engines and both loops. The body is the fake of
tests/test_agent_workflows_routes.py, whose command prints piece by piece; the model is a script.
"""

from __future__ import annotations

import logging
import time

import pytest

from agent import activity
from mcp.tools import computer
from tests.test_agent_schedule_tools import BOTH_LOOPS, ENGINES, agent_turn, run_turn  # noqa: F401  (agent_turn is a fixture)
from tests.test_agent_workflows_routes import USER, Body, body, written  # noqa: F401  (body and written are fixtures)
from tests.test_engine_pydantic import Script, tool_call

PIECES = ["building\n", "12 tests passed\n"]


@pytest.fixture(autouse=True)
def fresh_feed(monkeypatch) -> activity._Feed:
    feed = activity._Feed()
    monkeypatch.setattr(activity, "_feed", feed)
    return feed


@pytest.fixture
def printing(monkeypatch, body: Body) -> Body:
    """A command that prints its pieces over a second, read every 50 ms."""
    monkeypatch.setattr(computer, "_OUTPUT_POLL_SECONDS", 0.05)
    body.output_pieces = list(PIECES)
    body.exec_seconds = 1.0
    return body


def _events(kind: str | None = None) -> list[dict]:
    events = activity.page(USER, 0, 10_000)
    return [event for event in events if kind is None or event["type"] == kind]


def _exec_payloads(fake: Body) -> list[dict]:
    return [payload for _method, path, payload in fake.sent if path.endswith("/computer/exec")]


def _output_reads(fake: Body) -> list[str]:
    return [path for _method, path, _payload in fake.sent if "/computer/output/" in path]


def test_progress_is_cut_into_events_of_at_most_4000_characters():
    feed = activity.TurnFeed(USER, "c1", "web")
    feed.progress("run_command", {"stream_id": "abcdefgh12"}, "x" * 9000)
    feed.progress("run_command", {"stream_id": "abcdefgh12"}, "")
    events = _events()
    assert [len(event["text"]) for event in events] == [4000, 4000, 1000]
    assert {(event["type"], event["tool"], event["result"]) for event in events} == {("tool_progress", "run_command", None)}
    assert events[0]["args"] == {"stream_id": "abcdefgh12"}
    assert set(events[0]) == {"id", "conversation_id", "surface", "type", "tool", "args", "result", "text", "at"}


@ENGINES
@BOTH_LOOPS
def test_a_running_commands_output_reaches_the_feed_between_its_call_and_its_result(agent_turn, printing, engine, stream):
    agent_turn["script"] = Script([tool_call("run_command", {"cmd": "make test"})], ["Tests pass."])

    run_turn(engine, stream, surface="web")

    [payload] = _exec_payloads(printing)
    stream_id = payload["stream_id"]
    assert computer.body_client.stream_ref(stream_id) == stream_id
    [call] = [event for event in _events("tool_call") if event["tool"] == "run_command"]
    [result] = [event for event in _events("tool_result") if event["tool"] == "run_command"]
    progress = _events("tool_progress")
    assert progress, "no output reached the feed while the command ran"
    assert all(call["id"] < event["id"] < result["id"] for event in progress)
    assert all(event["args"] == {"stream_id": stream_id} and event["tool"] == "run_command" for event in progress)
    assert {event["conversation_id"] for event in progress} == {call["conversation_id"]}
    assert {event["surface"] for event in progress} == {"web"}
    assert "".join(event["text"] for event in progress) == "".join(PIECES)
    # Nothing comes after the command's result, however late a reading would have been.
    time.sleep(0.2)
    assert len(_events("tool_progress")) == len(progress)


def test_a_workflow_runs_output_is_shown_under_its_own_surface(agent_turn, printing):
    agent_turn["script"] = Script([tool_call("run_command", {"cmd": "make test"})], ["Done."])
    run_turn("classic", False, surface="workflow_test")
    assert {event["surface"] for event in _events("tool_progress")} == {"workflow_test"}


def test_outside_a_turn_no_stream_is_asked_for_and_nothing_is_read(printing, written):
    result = computer.run_command("make test", user_id=USER)
    assert result["status"] == "done"
    [payload] = _exec_payloads(printing)
    assert "stream_id" not in payload
    assert _output_reads(printing) == [] and _events() == []


def test_output_that_cannot_be_read_never_touches_the_command(agent_turn, printing, caplog):
    printing.output_fails = True
    agent_turn["script"] = Script([tool_call("run_command", {"cmd": "make test"})], ["Tests pass."])

    with caplog.at_level(logging.WARNING, logger="mcp.tools.computer"):
        outcome = run_turn("classic", False, surface="web")

    [action] = outcome["actions_taken"]
    assert action["result"]["status"] == "done" and action["result"]["exit_code"] == 0
    assert action["result"]["output"]["stdout"] == "".join(PIECES)
    assert len(_output_reads(printing)) > 1
    assert _events("tool_progress") == []
    assert sum("live output" in record.getMessage() for record in caplog.records) == 1


def test_the_other_computer_tools_do_not_stream(agent_turn, printing):
    agent_turn["script"] = Script([tool_call("list_files", {})], ["Listed."])
    run_turn("classic", False, surface="web")
    assert "stream_id" not in _exec_payloads(printing)[0]
    assert _output_reads(printing) == []


def test_a_stream_the_body_does_not_hold_reads_as_nothing_new(body, monkeypatch):
    import httpx

    monkeypatch.setattr(
        computer.body_client.httpx, "request",
        lambda *_args, **_kwargs: httpx.Response(200, json={"text": "", "next": 0, "done": False}),
    )
    assert computer.body_client.command_output("ada", "abcdefgh12", 40) == {"text": "", "next": 40, "done": False}
