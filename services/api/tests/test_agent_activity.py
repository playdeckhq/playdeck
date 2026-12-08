"""
The owner's live activity feed (agent/activity.py) and its route (api/agent_activity.py): what a turn leaves on it, on
both engines and both loops, and what the app can read back.
"""

from __future__ import annotations

import logging

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent import activity
from api import agent_activity
from api.auth import get_current_user
from tests.test_agent_schedule_tools import (  # noqa: F401  (agent_turn, body and written are fixtures these tests use)
    BOTH_LOOPS,
    ENGINES,
    agent_turn,
    body,
    run_turn,
    written,
)
from tests.test_agent_schedules import DAILY, USER
from tests.test_engine_pydantic import Script, tool_call

OTHER = "9d2f5d0e-41a8-4b7e-9a51-6f1f3c7b2a10"


@pytest.fixture(autouse=True)
def fresh_feed(monkeypatch) -> activity._Feed:
    """Each test starts with an empty feed whose ids start at 1."""
    feed = activity._Feed()
    monkeypatch.setattr(activity, "_feed", feed)
    return feed


def _record(user_id: str, count: int, conversation_id: str = "c1") -> None:
    feed = activity.TurnFeed(user_id, conversation_id, "web")
    for number in range(count):
        feed.start(f"request {number}")


def _all(user_id: str) -> list[dict]:
    return activity.page(user_id, 0, 10_000)


def _client(user_id: str | None = USER) -> TestClient:
    app = FastAPI()
    app.include_router(agent_activity.router, prefix="/api/agent")
    if user_id is not None:
        app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


# ── The feed ─────────────────────────────────────────────────────────


def test_each_owner_keeps_their_last_300_events_and_ids_keep_rising():
    _record(USER, 305)
    events = _all(USER)
    assert len(events) == activity.EVENTS_PER_OWNER == 300
    assert [event["id"] for event in events] == list(range(6, 306))
    assert events[0]["text"] == "request 5"


def test_one_owners_events_are_never_anothers():
    _record(USER, 2)
    _record(OTHER, 3, conversation_id="c2")
    assert [event["text"] for event in _all(USER)] == ["request 0", "request 1"]
    assert {event["conversation_id"] for event in _all(OTHER)} == {"c2"}
    assert [event["id"] for event in _all(OTHER)] == [3, 4, 5]


def test_the_owner_unused_longest_is_dropped_past_500_owners():
    owners = [f"owner-{number}" for number in range(activity.MAX_OWNERS)]
    for owner in owners:
        _record(owner, 1)
    # The first owner's app is polling, so the second is now the one unused longest.
    activity.page(owners[0], 0, 1)
    _record("one-more", 1)
    assert _all(owners[0]) != []
    assert _all(owners[1]) == []
    assert _all("one-more") != []


def test_paging_reads_after_a_cursor_oldest_first_up_to_a_limit():
    _record(USER, 5)
    assert [event["id"] for event in activity.page(USER, 0, 2)] == [1, 2]
    assert [event["id"] for event in activity.page(USER, 2, 2)] == [3, 4]
    assert [event["id"] for event in activity.page(USER, 4, 100)] == [5]
    assert activity.page(USER, 5, 100) == []


def test_an_event_has_exactly_the_agreed_fields():
    activity.TurnFeed(USER, "c1", "schedule").start("Scheduled task: water the plants")
    [event] = _all(USER)
    assert set(event) == {"id", "conversation_id", "surface", "type", "tool", "args", "result", "text", "at"}
    assert event["type"] == "turn_start" and event["surface"] == "schedule"
    assert event["tool"] is None and event["args"] is None and event["result"] is None
    assert event["at"].endswith("Z") and "T" in event["at"]


def test_texts_and_values_are_cut():
    feed = activity.TurnFeed(USER, "c1", "web")
    feed.start("q" * 1000)
    feed.observe({"type": "tool_call_end", "id": "x", "name": "write_file", "arguments": {"content": "c" * 5000, "deep": {"list": ["d" * 4500]}}})
    feed.observe({"type": "tool_result", "id": "x", "name": "write_file", "result": {"items": list(range(150)), "nan": float("nan"), "when": object}})
    feed.observe({"type": "done", "reply": "r" * 1000})
    start, call, result, end = _all(USER)
    assert len(start["text"]) == activity.START_TEXT_CHARS == 300
    assert len(call["args"]["content"]) == activity.VALUE_TEXT_CHARS == 4000
    assert len(call["args"]["deep"]["list"][0]) == 4000
    assert len(result["result"]["items"]) == 100 and result["result"]["nan"] == "nan"
    assert isinstance(result["result"]["when"], str)
    assert end["type"] == "turn_end" and len(end["text"]) == activity.END_TEXT_CHARS == 600


def test_a_turn_ends_once():
    feed = activity.TurnFeed(USER, "c1", "web")
    feed.observe({"type": "done", "reply": "first"})
    feed.end(None)
    assert [(event["type"], event["text"]) for event in _all(USER)] == [("turn_end", "first")]


def test_stream_events_other_than_calls_results_and_the_end_are_not_kept():
    feed = activity.TurnFeed(USER, "c1", "web")
    for kind in ("text", "thinking", "tool_call_start", "tool_call_args", "text_to_thinking", "error"):
        feed.observe({"type": kind, "delta": "x"})
    assert _all(USER) == []


# ── The route ────────────────────────────────────────────────────────


def test_nobody_signed_in_reads_nothing():
    _record(USER, 1)
    assert _client(None).get("/api/agent/activity").status_code == 401


def test_the_route_is_mounted_where_the_app_calls_it():
    import main

    assert TestClient(main.app).get("/api/agent/activity").status_code == 401


def test_the_owner_reads_only_their_own_events_with_a_cursor_and_the_boot():
    _record(USER, 3)
    _record(OTHER, 2)
    answer = _client().get("/api/agent/activity", params={"after": 1, "limit": 1})
    assert answer.status_code == 200
    body = answer.json()
    assert set(body) == {"cursor", "boot", "events"}
    assert [event["id"] for event in body["events"]] == [2] and body["cursor"] == 2
    assert body["boot"] == activity.BOOT
    everything = _client().get("/api/agent/activity").json()
    assert [event["id"] for event in everything["events"]] == [1, 2, 3]
    assert all(event["text"].startswith("request") for event in everything["events"])
    assert [event["id"] for event in _client(OTHER).get("/api/agent/activity").json()["events"]] == [4, 5]


def test_with_nothing_new_the_cursor_stays_where_the_app_put_it():
    _record(USER, 2)
    assert _client().get("/api/agent/activity", params={"after": 7}).json() == {"cursor": 7, "boot": activity.BOOT, "events": []}
    assert _client("nobody-yet").get("/api/agent/activity").json()["cursor"] == 0


@pytest.mark.parametrize("params", [{"limit": 0}, {"limit": 201}, {"after": -1}, {"after": "x"}])
def test_a_cursor_or_limit_out_of_range_is_refused(params):
    assert _client().get("/api/agent/activity", params=params).status_code == 422


def test_the_default_limit_is_100():
    _record(USER, 150)
    assert len(_client().get("/api/agent/activity").json()["events"]) == 100


# ── A turn on the feed ───────────────────────────────────────────────


@ENGINES
def test_a_streamed_turn_leaves_the_very_payloads_the_chat_stream_sent(agent_turn, engine):
    agent_turn["script"] = Script([tool_call("create_schedule", {"task": "Water the plants", "when": DAILY})], ["Scheduled it."])

    events = run_turn(engine, True)

    sent_call = next(event for event in events if event["type"] == "tool_call_end")
    sent_result = next(event for event in events if event["type"] == "tool_result")
    done = next(event for event in events if event["type"] == "done")
    start, call, result, end = _all(USER)
    assert (start["type"], start["text"], start["surface"]) == ("turn_start", "please", "web")
    assert (call["type"], call["tool"], call["args"]) == ("tool_call", "create_schedule", sent_call["arguments"])
    assert (result["type"], result["tool"], result["result"]) == ("tool_result", "create_schedule", sent_result["result"])
    assert result["result"]["status"] == "done"
    assert (end["type"], end["text"]) == ("turn_end", done["reply"])
    assert len({event["conversation_id"] for event in (start, call, result, end)}) == 1
    # What the model wrote, not what the turn added to it.
    assert "user_id" not in call["args"]


@ENGINES
def test_a_turn_with_no_stream_leaves_the_same_events(agent_turn, engine):
    agent_turn["script"] = Script([tool_call("create_schedule", {"task": "Water the plants", "when": DAILY})], ["Scheduled it."])

    outcome = run_turn(engine, False, surface="telegram")

    start, call, result, end = _all(USER)
    assert [event["type"] for event in (start, call, result, end)] == ["turn_start", "tool_call", "tool_result", "turn_end"]
    assert call["args"] == {"task": "Water the plants", "when": DAILY}
    assert result["result"] == outcome["actions_taken"][0]["result"]
    assert end["text"] == outcome["reply"] and start["surface"] == "telegram"
    assert start["conversation_id"] == outcome["conversation_id"]


@ENGINES
@BOTH_LOOPS
def test_a_turn_for_another_agent_is_shown_as_such(agent_turn, engine, stream):
    agent_turn["script"] = Script(["Hello."])
    run_turn(engine, stream, is_external=True)
    assert {event["surface"] for event in _all(USER)} == {activity.FROM_ANOTHER_AGENT}


@ENGINES
@BOTH_LOOPS
def test_a_feed_that_cannot_record_never_stops_a_turn(agent_turn, monkeypatch, caplog, engine, stream):
    def broken(*_args):
        raise RuntimeError("the feed is broken")

    monkeypatch.setattr(activity._feed, "add", broken)
    agent_turn["script"] = Script([tool_call("list_schedules", {})], ["Here they are."])

    with caplog.at_level(logging.ERROR, logger="agent.activity"):
        outcome = run_turn(engine, stream)

    reply = outcome[-1]["reply"] if stream else outcome["reply"]
    assert reply == "Here they are."
    assert agent_turn["ran"] == ["list_schedules"]
    assert any("[activity]" in record.getMessage() for record in caplog.records)


def test_a_turn_that_fails_still_ends_on_the_feed(agent_turn):
    class Broken:
        def chat_with_tools(self, messages, tools):
            raise RuntimeError("the model is down")

    agent_turn["script"] = Broken()
    with pytest.raises(RuntimeError):
        run_turn("classic", False, surface="schedule")
    start, end = _all(USER)
    assert (start["type"], end["type"], end["text"]) == ("turn_start", "turn_end", None)
    assert start["surface"] == "schedule"
