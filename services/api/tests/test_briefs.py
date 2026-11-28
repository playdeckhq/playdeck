"""The owner's schedule of briefs: what is kept, what the loop sends when, and the brief sent on request."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent import brief_settings, daily_brief, proactive_loop, receipts
from api import briefs as briefs_api
from api.auth import get_current_user
from services import telegram_store

USER = "user-1"
KOLKATA = ZoneInfo("Asia/Kolkata")


class _Query:
    """Just enough of the database client: one table, one row, selects and updates."""

    def __init__(self, store: dict, table: str):
        self._store, self._table, self._patch = store, table, None

    def select(self, *_columns):
        return self

    def update(self, patch):
        self._patch = patch
        return self

    def eq(self, *_pair):
        return self

    def limit(self, _count):
        return self

    def execute(self):
        rows = self._store.setdefault(self._table, [])
        if self._patch is not None:
            for row in rows:
                row.update(self._patch)
        return type("Result", (), {"data": [dict(row) for row in rows]})()


class _Database:
    def __init__(self, store: dict):
        self._store = store

    def table(self, name: str):
        return _Query(self._store, name)


@pytest.fixture
def store(monkeypatch):
    data = {
        "persona_agents": [
            {
                "user_id": USER,
                "active": True,
                "profile": {"timezone": "Asia/Kolkata", "rules": {"mail": "never"}, "avatar_url": "a.png"},
            }
        ]
    }
    monkeypatch.setattr(brief_settings.config, "get_supabase", lambda: _Database(data))
    return data


@pytest.fixture
def linked(monkeypatch):
    chats: dict[str, str] = {USER: "chat-7"}
    monkeypatch.setattr(telegram_store, "get_chat_id_for_user", lambda user_id: chats.get(user_id))
    return chats


@pytest.fixture
def client(store, linked, monkeypatch):
    monkeypatch.setattr(briefs_api, "_last_test_at", {})
    monkeypatch.setattr(briefs_api, "_time_zone", lambda user_id: "Asia/Kolkata")
    app = FastAPI()
    app.include_router(briefs_api.router, prefix="/api/briefs")
    app.dependency_overrides[get_current_user] = lambda: {"id": USER}
    return TestClient(app)


def _schedule(**changes) -> dict:
    schedule = brief_settings.defaults()
    for key, value in changes.items():
        schedule[key] = value
    return schedule


# ── What is kept ──────────────────────────────────────────────────────


def test_until_the_owner_changes_it_the_schedule_is_the_one_the_persona_always_kept(client):
    answer = client.get("/api/briefs/").json()
    assert answer == {
        "paused": False,
        "morning": {"on": True, "hour": 8},
        "nudges": {"on": True, "hour": 12},
        "evening": {"on": True, "hour": 19},
        "telegram_linked": True,
        "time_zone": "Asia/Kolkata",
    }


def test_a_saved_schedule_reads_back_and_leaves_the_rest_of_the_profile_alone(client, store):
    wanted = _schedule(paused=True, morning={"on": False, "hour": 7}, evening={"on": True, "hour": 22})

    saved = client.put("/api/briefs/", json=wanted)

    assert saved.status_code == 200
    assert client.get("/api/briefs/").json() == {**wanted, "telegram_linked": True, "time_zone": "Asia/Kolkata"}
    profile = store["persona_agents"][0]["profile"]
    assert profile["rules"] == {"mail": "never"}
    assert profile["timezone"] == "Asia/Kolkata"
    assert profile["avatar_url"] == "a.png"
    assert profile["briefs"] == wanted


@pytest.mark.parametrize("hour", [24, -1, 7.5, "8", True, None])
def test_an_hour_outside_the_day_is_refused_and_nothing_is_saved(client, store, hour):
    wanted = _schedule(morning={"on": True, "hour": hour})

    answer = client.put("/api/briefs/", json=wanted)

    assert answer.status_code == 422
    assert "briefs" not in store["persona_agents"][0]["profile"]


def test_a_schedule_with_a_kind_left_out_is_refused(client):
    wanted = _schedule()
    del wanted["nudges"]
    assert client.put("/api/briefs/", json=wanted).status_code == 422


@pytest.mark.parametrize(
    "stored",
    [None, "off", {"paused": "yes"}, {"morning": "off"}, {"morning": {"on": 1, "hour": 30}}, {"evening": {"hour": True}}],
)
def test_damaged_schedules_read_as_the_default(stored):
    assert brief_settings.clean(stored) == brief_settings.defaults()


def test_without_a_persona_there_is_no_schedule(client, store):
    store["persona_agents"].clear()
    assert client.get("/api/briefs/").status_code == 404
    assert client.put("/api/briefs/", json=_schedule()).status_code == 404


def test_the_night_window_reads_as_the_default_then_as_the_owner_set_it(client, store):
    assert client.get("/api/briefs/night").json() == brief_settings.DEFAULT_NIGHT

    saved = client.put("/api/briefs/night", json={"on": True, "start": 23, "end": 4})

    assert saved.status_code == 200
    assert client.get("/api/briefs/night").json() == {"on": True, "start": 23, "end": 4}
    assert client.get("/api/briefs/").json()["morning"] == {"on": True, "hour": 8}


@pytest.mark.parametrize("night", [{"on": True, "start": 2, "end": 2}, {"on": True, "start": 24, "end": 4}, {"on": "yes", "start": 1, "end": 5}])
def test_a_night_with_no_length_or_a_bad_hour_is_refused(client, store, night):
    assert client.put("/api/briefs/night", json=night).status_code == 422
    assert "night" not in store["persona_agents"][0]["profile"].get("briefs", {})


def test_without_a_persona_there_is_no_night_window(client, store):
    store["persona_agents"].clear()
    assert client.get("/api/briefs/night").status_code == 404


# ── When the loop sends ───────────────────────────────────────────────


def _at(hour: int, minute: int = 0, day: int = 21) -> datetime:
    return datetime(2026, 11, day, hour, minute, tzinfo=KOLKATA)


@pytest.fixture
def loop(monkeypatch):
    """The loop for one owner in Kolkata, with the owner's schedule, its sends and its stored times in hand."""
    state: dict = {"schedule": brief_settings.defaults(), "sent": [], "stored": {}}

    def load(user_id):
        return state["schedule"]

    async def last_sent(user_id, name):
        return state["stored"].get(name, 0.0)

    async def keep_sent(user_id, name, ts):
        state["stored"][name] = ts

    def run(kind):
        async def record(self, user_id, time_zone):
            state["sent"].append(kind)

        return record

    monkeypatch.setattr(brief_settings, "load", load)
    monkeypatch.setattr(proactive_loop, "_get_last_sent", last_sent)
    monkeypatch.setattr(proactive_loop, "_set_last_sent", keep_sent)
    monkeypatch.setattr(proactive_loop, "_last_sent", {})
    monkeypatch.setattr(proactive_loop.ProactiveAgent, "_run_morning_brief", run("morning"))
    monkeypatch.setattr(proactive_loop.ProactiveAgent, "_run_nudge_scan", run("nudges"))
    monkeypatch.setattr(proactive_loop.ProactiveAgent, "_run_evening_recap", run("evening"))

    def check(moment: datetime) -> list[str]:
        state["sent"].clear()
        asyncio.run(proactive_loop.ProactiveAgent()._check_user(USER, "Asia/Kolkata", now=moment.astimezone(timezone.utc)))
        return list(state["sent"])

    state["check"] = check
    return state


def test_each_kind_goes_out_at_its_default_hour(loop):
    assert loop["check"](_at(7, 55)) == []
    assert loop["check"](_at(8, 5)) == ["morning"]
    assert loop["check"](_at(12, 30)) == ["nudges"]
    assert loop["check"](_at(19, 0)) == ["evening"]


def test_a_kind_goes_out_once_a_day_even_after_a_restart(loop, monkeypatch):
    assert loop["check"](_at(8, 5)) == ["morning"]
    assert loop["check"](_at(9, 5)) == []
    # A restart empties the in-memory cache; the stored time still holds.
    monkeypatch.setattr(proactive_loop, "_last_sent", {})
    assert loop["check"](_at(10, 5)) == []
    assert loop["check"](_at(8, 5, day=22)) == ["morning"]


def test_a_kind_missed_at_its_hour_is_sent_late_inside_its_window_but_not_after_it(loop, monkeypatch):
    assert loop["check"](_at(10, 50)) == ["morning"]
    assert loop["check"](_at(8, 5, day=22)) == ["morning"]
    loop["stored"].clear()
    monkeypatch.setattr(proactive_loop, "_last_sent", {})
    assert loop["check"](_at(11, 0, day=22)) == []


def test_paused_sends_nothing(loop):
    loop["schedule"] = _schedule(paused=True)
    assert loop["check"](_at(8, 5)) == []
    assert loop["check"](_at(12, 5)) == []
    assert loop["check"](_at(19, 5)) == []


def test_a_kind_switched_off_is_not_sent_and_the_others_still_are(loop):
    loop["schedule"] = _schedule(morning={"on": False, "hour": 8})
    assert loop["check"](_at(8, 5)) == []
    assert loop["check"](_at(12, 5)) == ["nudges"]


def test_a_moved_hour_is_followed(loop):
    loop["schedule"] = _schedule(morning={"on": True, "hour": 6}, evening={"on": True, "hour": 21})
    assert loop["check"](_at(5, 59)) == []
    assert loop["check"](_at(6, 0)) == ["morning"]
    assert loop["check"](_at(20, 0)) == []
    assert loop["check"](_at(21, 15)) == ["evening"]


def test_moving_the_hour_later_on_a_day_it_was_sent_waits_for_tomorrow(loop):
    assert loop["check"](_at(8, 5)) == ["morning"]
    loop["schedule"] = _schedule(morning={"on": True, "hour": 10})
    assert loop["check"](_at(10, 5)) == []
    assert loop["check"](_at(10, 5, day=22)) == ["morning"]


def test_a_late_hour_keeps_its_window_past_midnight(loop):
    loop["schedule"] = _schedule(evening={"on": True, "hour": 23})
    assert loop["check"](_at(0, 30, day=22)) == ["evening"]
    assert loop["check"](_at(1, 30, day=22)) == []
    assert loop["check"](_at(23, 10, day=22)) == ["evening"]


def test_an_owner_whose_persona_is_gone_is_skipped(loop, monkeypatch):
    def gone(user_id):
        raise brief_settings.NoPersona(user_id)

    monkeypatch.setattr(brief_settings, "load", gone)
    assert loop["check"](_at(8, 5)) == []


def test_a_zone_that_is_not_known_reads_as_utc():
    moment = datetime(2026, 11, 21, 8, 30, tzinfo=timezone.utc)
    assert proactive_loop._local_time(moment, "Mars/Olympus").hour == 8
    assert proactive_loop._local_time(moment, "Asia/Kolkata").hour == 14


# ── A brief on request ────────────────────────────────────────────────


@pytest.fixture
def telegram(monkeypatch):
    sent: list[tuple[str, str]] = []

    async def send(chat_id, text):
        sent.append((chat_id, text))

    async def write(user_id, time_zone, opening=None):
        heading = "**Morning brief for today**\n\n"
        return heading + (f"{opening}\n\n" if opening else "") + f"- coffee with Ada ({time_zone})"

    monkeypatch.setattr(daily_brief, "_send_telegram_message", send)
    monkeypatch.setattr(daily_brief, "generate_morning_brief", write)
    monkeypatch.setattr(briefs_api, "_time_zone", lambda user_id: "Asia/Kolkata")
    return sent


@pytest.fixture
def written(monkeypatch):
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def test_without_telegram_the_owner_is_told_to_link_it_first(client, linked, telegram, written):
    linked.clear()

    answer = client.post("/api/briefs/test")

    assert answer.status_code == 409
    assert answer.json()["detail"] == "Link Telegram first."
    assert telegram == [] and written == []


def test_a_brief_on_request_goes_to_the_owners_own_chat_and_leaves_a_receipt(client, telegram, written):
    answer = client.post("/api/briefs/test")

    assert answer.status_code == 200
    assert telegram == [("chat-7", "**Morning brief for today**\n\n- coffee with Ada (Asia/Kolkata)")]
    assert len(written) == 1
    assert written[0]["user_id"] == USER
    assert written[0]["decided_by"] == "you" and written[0]["app"] == "telegram"


def test_a_brief_on_request_opens_with_what_last_night_prepared(client, store, telegram):
    today = daily_brief._local_now("Asia/Kolkata").date().isoformat()
    report = {
        "for_day": today,
        "window": "01:00–05:00",
        "drafts": [{"to": "Dana Park", "subject": "Re: Pilot terms", "thread_id": "t1", "blanks": 0}],
        "meetings": [],
        "follow_ups": [],
    }
    store["persona_agents"][0]["profile"]["briefs"] = {**brief_settings.defaults(), "night_report": report}

    assert client.post("/api/briefs/test").status_code == 200

    lines = telegram[0][1].split("\n")
    assert lines[:4] == ["**Morning brief for today**", "", "### While you slept", "Worked 01:00–05:00. Nothing was sent, booked or paid."]
    assert any(line.startswith("  - Dana Park: Re: Pilot terms") for line in lines)
    assert lines[-1] == "- coffee with Ada (Asia/Kolkata)"


def test_a_report_from_an_earlier_night_is_left_out_of_a_brief_on_request(client, store, telegram):
    report = {"for_day": "2020-01-01", "window": "01:00–05:00", "drafts": [{"to": "A", "subject": "B", "thread_id": "t", "blanks": 0}]}
    store["persona_agents"][0]["profile"]["briefs"] = {**brief_settings.defaults(), "night_report": report}

    assert client.post("/api/briefs/test").status_code == 200
    assert "While you slept" not in telegram[0][1]


def test_an_empty_day_still_sends_a_brief_so_the_owner_sees_one_arrive(client, telegram, monkeypatch):
    async def nothing(user_id, time_zone, opening=None):
        return None

    monkeypatch.setattr(daily_brief, "generate_morning_brief", nothing)

    assert client.post("/api/briefs/test").status_code == 200
    assert "Nothing on your calendar" in telegram[0][1]


def test_a_second_request_within_a_minute_is_held_back(client, telegram):
    assert client.post("/api/briefs/test").status_code == 200
    assert client.post("/api/briefs/test").status_code == 429
    assert len(telegram) == 1


def test_when_telegram_refuses_the_owner_is_told_and_can_try_again_at_once(client, telegram, written, monkeypatch):
    async def refuse(chat_id, text):
        raise RuntimeError("Telegram answered 400")

    monkeypatch.setattr(daily_brief, "_send_telegram_message", refuse)

    assert client.post("/api/briefs/test").status_code == 502
    assert written == []
    monkeypatch.setattr(daily_brief, "_send_telegram_message", lambda chat_id, text: asyncio.sleep(0))
    assert client.post("/api/briefs/test").status_code == 200
