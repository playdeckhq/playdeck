"""
The body wakes the brain (api/agent_events.py): a due schedule from the agents' body becomes one turn of the owner's
agent. The body, the level, the database and the model are stand-ins, so nothing leaves the machine.
"""

from __future__ import annotations

import asyncio
import uuid
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import BackgroundTasks, FastAPI, Response
from fastapi.testclient import TestClient

import config
from agent import body_client, orchestrator, power, receipts
from api import agent_events

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
SCHEDULE_ID = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f"
SERVICE_KEY = "supabase-service-key-for-tests"
OTHER_SERVICE_KEY = "another-service-calls-the-api-with-this"
BODY_KEY_IN_API = "agents-body-calls-the-api-with-this"
TASK = "Send me the weather for Pune"


def _fired_at(behind: timedelta = timedelta(seconds=1)) -> str:
    moment = datetime.now(timezone.utc) - behind
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _event(**overrides) -> dict:
    return {
        "user_id": USER,
        "name": "ada",
        "kind": "schedule",
        "schedule_id": SCHEDULE_ID,
        "task": TASK,
        "fired_at": _fired_at(),
        **overrides,
    }


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_events.internal_router, prefix="/internal/agents")
    return app


class _Receipts:
    """The receipts table as the duplicate check reads it: the sources written so far, and whether reading fails."""

    def __init__(self):
        self.sources: set[tuple[str, str]] = set()
        self.down = False
        self._filters: dict[str, str] = {}

    def table(self, name):
        assert name == "persona_receipts"
        self._filters = {}
        return self

    def select(self, *_args):
        return self

    def eq(self, key, value):
        self._filters[key] = value
        return self

    def limit(self, _count):
        return self

    def execute(self):
        if self.down:
            raise RuntimeError("database down")
        found = (self._filters.get("user_id"), self._filters.get("source")) in self.sources
        return SimpleNamespace(data=[{"id": 1}] if found else [])


@pytest.fixture
def world(monkeypatch):
    """A verified owner whose agent "ada" holds the schedule; every run is kept instead of run."""
    state = SimpleNamespace(
        level=power.VERIFIED,
        level_fails=False,
        agent="ada",
        schedules=[{"id": SCHEDULE_ID, "task": TASK}],
        body_down=False,
        runs=[],
        receipts=_Receipts(),
        asked_body=0,
    )
    monkeypatch.setattr(config, "SUPABASE_SERVICE_KEY", SERVICE_KEY)
    monkeypatch.setattr(config, "INTERNAL_SERVICE_KEYS", [OTHER_SERVICE_KEY])
    monkeypatch.setattr(config, "AGENTS_BODY_API_KEYS", [BODY_KEY_IN_API])
    monkeypatch.setattr(config, "get_supabase", lambda: state.receipts)

    def current_level(_user_id):
        if state.level_fails:
            raise RuntimeError("registry down")
        return state.level

    def name_for_user(_user_id):
        state.asked_body += 1
        if state.body_down:
            raise body_client.BodyUnavailable("down")
        return state.agent

    def list_schedules(_name):
        return deepcopy(state.schedules)

    async def run(event):
        state.runs.append(event)

    monkeypatch.setattr(power, "current_level", current_level)
    monkeypatch.setattr(body_client, "name_for_user", name_for_user)
    monkeypatch.setattr(body_client, "list_schedules", list_schedules)
    monkeypatch.setattr(agent_events, "run_scheduled", run)
    monkeypatch.setattr(agent_events, "_claims", agent_events._Claims())
    return state


def _send(event: dict | None = None, key: str | None = BODY_KEY_IN_API):
    headers = {"Authorization": f"Bearer {key}"} if key is not None else {}
    return TestClient(_app()).post("/internal/agents/events", json=event if event is not None else _event(), headers=headers)


# ── Who may send an event ─────────────────────────────────────────────


@pytest.mark.parametrize("key", [None, "", "wrong-key", SERVICE_KEY, OTHER_SERVICE_KEY, "eyJhbGciOiJIUzI1NiJ9.a-users-token.sig"])
def test_only_the_bodys_own_key_reaches_the_route(world, key):
    # The keys that let a service act for any user do not reach it either: waking an agent is the body's alone.
    answer = _send(key=key)
    assert answer.status_code == 401
    assert world.runs == [] and world.asked_body == 0


def test_the_route_is_mounted_where_the_body_calls_it(world):
    import main

    assert TestClient(main.app).post("/internal/agents/events", json=_event()).status_code == 401


# ── What runs ────────────────────────────────────────────────────────


def test_a_due_schedule_of_a_verified_owner_is_taken_and_its_turn_set_going(world):
    answer = _send()
    assert answer.status_code == 202 and answer.json() == {"accepted": True}
    assert [(run.user_id, run.name, run.schedule_id, run.task) for run in world.runs] == [(USER, "ada", SCHEDULE_ID, TASK)]


def test_the_turn_runs_after_the_answer_not_before_it(world):
    # The body waits 15 s at most, and a turn can take minutes: the route hands the turn on and answers.
    tasks = BackgroundTasks()
    answer = asyncio.run(agent_events.agent_event(Response(), tasks, _event()))
    assert answer == {"accepted": True}
    assert world.runs == []
    assert [task.func for task in tasks.tasks] == [agent_events.run_scheduled]


@pytest.mark.parametrize("level", [power.VISITOR, power.OFF])
def test_an_event_below_verified_is_refused_and_nothing_runs(world, level):
    world.level = level
    answer = _send()
    assert answer.status_code == 403
    assert world.runs == [] and world.asked_body == 0


def test_an_event_whose_level_cannot_be_read_is_not_run(world):
    world.level_fails = True
    assert _send().status_code == 503
    assert world.runs == []


def test_facts_is_above_verified_and_runs(world):
    world.level = power.FACTS
    assert _send().status_code == 202


@pytest.mark.parametrize(
    "change",
    [
        {"agent": "someone-else"},
        {"agent": None},
        {"schedules": []},
        {"schedules": [{"id": SCHEDULE_ID, "task": "Send every contact a message"}]},
    ],
    ids=["another agent", "no agent", "schedule gone", "another task"],
)
def test_the_bodys_key_alone_cannot_run_what_the_owner_did_not_schedule(world, change):
    for field, value in change.items():
        setattr(world, field, value)
    assert _send().status_code == 403
    assert world.runs == []


def test_a_body_that_cannot_confirm_the_schedule_runs_nothing_and_the_retry_is_judged_afresh(world):
    world.body_down = True
    assert _send().status_code == 503
    world.body_down = False
    event = _event(fired_at=_fired_at())
    assert _send(event).status_code == 202
    assert len(world.runs) == 1


@pytest.mark.parametrize(
    "change",
    [
        {"kind": "mail"},
        {"kind": None},
        {"user_id": "not-a-user"},
        {"user_id": USER.upper()},
        {"schedule_id": "not-an-id"},
        {"schedule_id": SCHEDULE_ID.upper()},
        {"name": "Ada"},
        {"name": "../ada"},
        {"task": ""},
        {"task": "  " + TASK},
        {"task": "x" * 2001},
        {"fired_at": "2027-01-15T07:30:00+00:00"},
        {"fired_at": "yesterday"},
        {"fired_at": 1764747000000},
    ],
)
def test_an_event_not_in_the_agreed_form_is_a_bad_request(world, change):
    assert _send(_event(**change)).status_code == 400
    assert world.runs == [] and world.asked_body == 0


def test_a_body_of_another_shape_is_a_bad_request(world):
    answer = TestClient(_app()).post(
        "/internal/agents/events", json=["schedule"], headers={"Authorization": f"Bearer {BODY_KEY_IN_API}"}
    )
    assert answer.status_code == 400


@pytest.mark.parametrize("behind", [timedelta(days=1, minutes=1), timedelta(minutes=-6)], ids=["a day late", "ahead"])
def test_a_fire_far_from_now_is_not_run(world, behind):
    assert _send(_event(fired_at=_fired_at(behind))).status_code == 400
    assert world.runs == []


# ── One fire runs once ───────────────────────────────────────────────


def test_a_duplicate_runs_once(world):
    event = _event()
    assert _send(event).status_code == 202
    again = _send(event)
    assert again.status_code == 200 and again.json() == {"accepted": True, "duplicate": True}
    assert len(world.runs) == 1


def test_the_next_fire_of_the_same_schedule_runs(world):
    assert _send(_event(fired_at=_fired_at(timedelta(hours=2)))).status_code == 202
    assert _send(_event(fired_at=_fired_at())).status_code == 202
    assert len(world.runs) == 2


def test_a_fire_whose_receipt_is_written_is_not_run_again_after_a_restart(world):
    event = _event()
    moment = datetime.fromisoformat(event["fired_at"])
    world.receipts.sources.add((USER, f"schedule-run:{SCHEDULE_ID}:{moment.isoformat(timespec='milliseconds')}"))
    answer = _send(event)
    assert answer.status_code == 200 and answer.json()["duplicate"] is True
    assert world.runs == []


def test_earlier_runs_that_cannot_be_read_mean_nothing_runs(world):
    world.receipts.down = True
    assert _send().status_code == 503
    assert world.runs == []


def test_a_refused_fire_is_not_held_as_taken(world):
    world.level = power.VISITOR
    event = _event()
    assert _send(event).status_code == 403
    world.level = power.VERIFIED
    assert _send(event).status_code == 202


# ── The run ──────────────────────────────────────────────────────────


OWNERS_CHAT = "conv-owner"


class _LatestChat:
    """chat_messages as a read of the owner's newest row finds it: the owner last talked in OWNERS_CHAT."""

    def table(self, name):
        assert name == "chat_messages"
        return self

    def select(self, *_args):
        return self

    def eq(self, *_args):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, _count):
        return self

    def execute(self):
        return SimpleNamespace(data=[{"conversation_id": OWNERS_CHAT}])


@pytest.fixture
def run_world(monkeypatch):
    """A turn that answers in words, a receipts writer and Telegram that keep what they were given."""
    state = SimpleNamespace(turns=[], written=[], telegram=[], reply="Sunny, 31°C.", actions=[], fail=False, linked=True)

    async def handle_user_message(user_id, message, **kwargs):
        state.turns.append({"user_id": user_id, "message": message, **kwargs})
        if state.fail:
            raise RuntimeError("model down")
        return {"reply": state.reply, "actions_taken": state.actions, "conversation_id": kwargs["conversation_id"]}

    async def notify_user(user_id, text, **_kwargs):
        state.telegram.append(text)
        return state.linked

    monkeypatch.setattr(orchestrator, "handle_user_message", handle_user_message)
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: state.written.append({"user_id": user_id, **fields}))
    monkeypatch.setattr(agent_events.telegram_notify, "notify_user", notify_user)
    monkeypatch.setattr(config, "get_supabase", lambda: _LatestChat())
    monkeypatch.setattr(agent_events, "_time_zone", lambda _user_id: "Asia/Kolkata")
    return state


def _scheduled(fired_at: str = "2026-12-03T07:30:00.000Z") -> agent_events.ScheduleEvent:
    return agent_events.ScheduleEvent(
        user_id=USER, name="ada", schedule_id=SCHEDULE_ID, task=TASK, fired_at=datetime.fromisoformat(fired_at)
    )


def test_a_run_is_one_owner_turn_with_the_task_in_a_chat_of_its_own(run_world):
    asyncio.run(agent_events.run_scheduled(_scheduled()))
    assert len(run_world.turns) == 1
    turn = run_world.turns[0]
    conversation_id = turn.pop("conversation_id")
    assert turn == {
        "user_id": USER,
        "message": f"Scheduled task: {TASK}",
        "is_external": False,
        "time_zone": "Asia/Kolkata",
        "surface": "schedule",
    }
    # Never the owner's latest chat, where a turn of their own may be running at this moment.
    assert conversation_id != OWNERS_CHAT
    assert str(uuid.UUID(conversation_id)) == conversation_id


def test_each_run_has_a_chat_of_its_own(run_world):
    asyncio.run(agent_events.run_scheduled(_scheduled("2026-12-03T07:30:00.000Z")))
    asyncio.run(agent_events.run_scheduled(_scheduled("2026-12-04T07:30:00.000Z")))
    conversations = [turn["conversation_id"] for turn in run_world.turns]
    assert len(set(conversations)) == 2 and OWNERS_CHAT not in conversations


def test_a_run_writes_one_receipt_with_the_task_when_and_outcome_and_never_the_reply(run_world):
    asyncio.run(agent_events.run_scheduled(_scheduled()))
    assert run_world.written == [{
        "user_id": USER,
        "kind": "action",
        "decided_by": "you",
        "outcome": "done",
        "what": f"Ran a scheduled task: {TASK}",
        "detail": "scheduled it for 2026-12-03 07:30 UTC",
        "source": f"schedule-run:{SCHEDULE_ID}:2026-12-03T07:30:00.000+00:00",
    }]
    assert "Sunny" not in str(run_world.written)


def test_a_failed_turn_leaves_a_receipt_that_says_so_and_tells_the_owner(run_world):
    run_world.fail = True
    asyncio.run(agent_events.run_scheduled(_scheduled()))
    assert [row["outcome"] for row in run_world.written] == ["failed"]
    assert run_world.written[0]["what"] == f"A scheduled task did not finish: {TASK}"
    assert run_world.telegram == [f"Your scheduled task did not finish: {TASK}"]


def test_the_answer_goes_to_telegram_under_the_task_when_linked(run_world):
    asyncio.run(agent_events.run_scheduled(_scheduled()))
    assert run_world.telegram == [f"*Your scheduled task:* {TASK}", "Sunny, 31°C."]


def test_without_telegram_the_answer_stays_in_the_chat(run_world):
    run_world.linked = False
    asyncio.run(agent_events.run_scheduled(_scheduled()))
    assert run_world.telegram == [f"*Your scheduled task:* {TASK}"]


def test_a_long_task_is_shortened_in_the_receipt_and_on_telegram(run_world):
    event = agent_events.ScheduleEvent(
        user_id=USER, name="ada", schedule_id=SCHEDULE_ID, task="word " * 100, fired_at=datetime.now(timezone.utc)
    )
    asyncio.run(agent_events.run_scheduled(event))
    assert len(run_world.written[0]["what"]) <= len("Ran a scheduled task: ") + 80


def test_two_schedules_due_together_take_turns(run_world, monkeypatch):
    inside = {"now": 0, "most": 0}

    async def slow_turn(user_id, message, **kwargs):
        inside["now"] += 1
        inside["most"] = max(inside["most"], inside["now"])
        await asyncio.sleep(0.01)
        inside["now"] -= 1
        return {"reply": "done", "actions_taken": [], "conversation_id": kwargs["conversation_id"]}

    monkeypatch.setattr(orchestrator, "handle_user_message", slow_turn)

    async def both():
        await asyncio.gather(agent_events.run_scheduled(_scheduled()), agent_events.run_scheduled(_scheduled()))

    asyncio.run(both())
    assert inside["most"] == 1
    assert agent_events._owner_turns == {}


# ── Nobody is watching, and nothing is loosened for it ───────────────


class _OneSend:
    """A model that asks to send a mail in the owner's name, then answers in words."""

    def __init__(self):
        self.turns = 0
        self.seen: list[list[dict]] = []

    def chat_with_tools(self, messages, tools):
        self.turns += 1
        self.seen.append([dict(message) for message in messages])
        if self.turns == 1:
            args = {"to": "sam@example.com", "subject": "Weather", "body": "Sunny."}
            return "", [{"id": "call-1", "name": "send_gmail_email", "arguments": args}]
        return "I drafted the mail for you to check.", []

    def build_assistant_tool_message(self, text, calls):
        return {"role": "assistant", "content": text, "tool_calls": calls}

    def build_tool_result_message(self, call_id, content, tool_name=None):
        return {"role": "tool", "tool_call_id": call_id, "content": content}


class _Approvals:
    """
    The database as an owner's turn meets it: no own-sends rule saved, a pending_approvals table to write to, and the
    owner's latest chat when `latest_chat` is set.
    """

    def __init__(self):
        self.inserted: list[dict] = []
        self.latest_chat: str | None = None
        self._row = None

    def table(self, name):
        self.name, self._row = name, None
        return self

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, *_args):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, _count):
        return self

    def insert(self, row):
        self._row = row
        return self

    def execute(self):
        if self._row is not None:
            self.inserted.append({"table": self.name, **self._row})
            return SimpleNamespace(data=[{"id": "approval-1", **self._row}])
        if self.name == "chat_messages" and self.latest_chat is not None:
            return SimpleNamespace(data=[{"conversation_id": self.latest_chat}])
        return SimpleNamespace(data=[])


@pytest.fixture
def owner_turn(monkeypatch):
    """The real turn of the orchestrator, with the model, the tools and the database standing in."""
    import agent.digital_twin as digital_twin
    import agent.persona_manager as persona_manager

    state = SimpleNamespace(ran=[], written=[], db=_Approvals(), calls=[], model=_OneSend())

    async def nothing(*_args):
        return ""

    async def empty_style(*_args):
        return {}

    real_turn = orchestrator.handle_user_message

    async def spy(*args, **kwargs):
        state.calls.append(kwargs)
        return await real_turn(*args, **kwargs)

    monkeypatch.setattr(config, "AGENT_ENGINE", "classic")
    monkeypatch.setattr(config, "get_supabase", lambda: state.db)
    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _id: {"name": "Ada", "description": "", "capabilities": [], "profile": {}})
    monkeypatch.setattr(orchestrator, "handle_user_message", spy)
    monkeypatch.setattr(orchestrator, "_get_user_email", lambda _id: None)
    monkeypatch.setattr(orchestrator, "_format_user_brief", lambda *_args, **_kwargs: "")
    monkeypatch.setattr(orchestrator, "_load_history_from_db", lambda *_args: [])
    monkeypatch.setattr(orchestrator, "_persist_chat_message", lambda *_args: None)
    monkeypatch.setattr(orchestrator, "list_connected_providers", lambda _id: [{"provider": "google"}])
    monkeypatch.setattr(orchestrator, "is_linkedin_scraped", lambda _id: False)
    monkeypatch.setattr(orchestrator.sealed_memory, "prompt_section_for", nothing)
    monkeypatch.setattr(orchestrator.sealed_memory, "remember_chat_later", nothing)
    monkeypatch.setattr(digital_twin, "_load_style_profile", empty_style)
    monkeypatch.setattr(orchestrator, "_get_provider", lambda: state.model)
    monkeypatch.setattr(orchestrator, "_is_seeded_user", lambda _id: False)
    monkeypatch.setattr(orchestrator, "_ping_telegram_approval", lambda *_args: None)
    monkeypatch.setattr(orchestrator, "_thread_id_from_conv", lambda _conv: None)
    monkeypatch.setattr(orchestrator.mcp_server, "_call", lambda name, args: state.ran.append(name) or {"status": "success"})
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: state.written.append({"user_id": user_id, **fields}))

    async def not_linked(*_args, **_kwargs):
        return False

    monkeypatch.setattr(agent_events.telegram_notify, "notify_user", not_linked)
    yield state
    orchestrator._conversations.clear()


def test_a_scheduled_send_in_the_owners_name_waits_for_their_yes(owner_turn):
    asyncio.run(agent_events.run_scheduled(_scheduled()))

    # The turn is the owner's own, with nothing passed that would loosen a gate.
    assert [call["is_external"] for call in owner_turn.calls] == [False]
    # The mail was shown to the owner first, as in their own chat, and never sent.
    assert [row["tool_name"] for row in owner_turn.db.inserted if row["table"] == "pending_approvals"] == ["send_gmail_email"]
    assert owner_turn.ran == []
    run_receipts = [row for row in owner_turn.written if row.get("source", "").startswith("schedule-run:")]
    assert [(row["outcome"], row["detail"]) for row in run_receipts] == [
        ("done", "scheduled it for 2026-12-03 07:30 UTC · 1 waiting for your yes")
    ]


def test_a_run_never_joins_a_turn_the_owner_has_in_flight(owner_turn):
    # The owner asked something in their latest chat a moment ago and that turn is still with the model: the request
    # is in the conversation's shared history (orchestrator._conversations) and not answered yet.
    owner_turn.db.latest_chat = "conv-owner"
    in_flight = [{"role": "user", "content": "Send Bob the deck"}]
    orchestrator._conversations["conv-owner"] = in_flight

    asyncio.run(agent_events.run_scheduled(_scheduled()))

    seen = [str(message.get("content")) for messages in owner_turn.model.seen for message in messages]
    assert any(TASK in content for content in seen)
    assert not any("Send Bob the deck" in content for content in seen)
    # The owner's own turn finds its history as it left it, with nothing of the scheduled run in between.
    assert orchestrator._conversations["conv-owner"] == [{"role": "user", "content": "Send Bob the deck"}]
