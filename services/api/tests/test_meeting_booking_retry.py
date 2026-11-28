"""Booking after a failure, through respond_to_proposal, on an in-memory task table.

Either person may press "Try booking again" on a failed booking; the proposer's receipt must still name the proposer
and the person who accepted. A calendar read that fails must not leave an event behind that the row cannot remove.
"""
from copy import deepcopy

import pytest

import config
from agent import receipts
from services import meetings

ALEX, JORDAN = "u-alex", "u-jordan"
NAMES = {ALEX: "Alex Morgan", JORDAN: "Jordan Reed"}


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, store, op, patch=None):
        self.store, self.op, self.patch, self.id = store, op, patch, None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, column, value):
        if column == "id":
            self.id = value
        return self

    def execute(self):
        row = self.store.get(self.id)
        if row is None:
            return _Result([])
        if self.op == "update":
            row.update(deepcopy(self.patch))
        return _Result([deepcopy(row)])


class _Table:
    def __init__(self, store):
        self.store = store

    def select(self, *_args, **_kwargs):
        return _Query(self.store, "select")

    def update(self, patch):
        return _Query(self.store, "update", patch)


class _Database:
    def __init__(self, store):
        self.store = store

    def table(self, _name):
        return _Table(self.store)


@pytest.fixture
def world(monkeypatch):
    monkeypatch.setattr(config, "FEATURE_S12_INTROS", False)
    store = {
        "t1": {
            "id": "t1", "thread_id": "th1", "type": "meeting", "status": "proposed",
            "initiator_user_id": JORDAN, "recipient_user_id": ALEX,
            "payload": {"title": "Demo", "start_time": "2026-12-01T08:30:00Z", "end_time": "2026-12-01T09:00:00Z"},
            "history": [{"at": "x", "actor_user_id": JORDAN, "action": "proposed"}],
            "calendar_event_ids": None,
        }
    }
    state = {"calendars": {ALEX, JORDAN}, "refuse": set(), "created": [], "receipts": [], "reads": 0, "fail_read": None}

    def create(user_id, row, other_name):
        if user_id in state["refuse"]:
            return {"success": False, "conflict": True, "error": "overlap"}
        state["created"].append(user_id)
        return {"success": True, "event_id": f"ev-{user_id}"}

    def has_calendar(user_id):
        state["reads"] += 1
        if state["fail_read"] == state["reads"]:
            raise RuntimeError("upstream timeout")
        return user_id in state["calendars"]

    monkeypatch.setattr(meetings, "_supabase", lambda: _Database(store))
    monkeypatch.setattr(meetings, "_broadcast", lambda *args, **kwargs: None)
    monkeypatch.setattr(meetings, "_participant_name", lambda user_id: NAMES[user_id])
    monkeypatch.setattr(meetings, "_create_event_for", create)
    monkeypatch.setattr(meetings, "_delete_event_for", lambda user_id, event_id: {"success": True})
    monkeypatch.setattr(meetings, "_has_calendar", has_calendar)
    monkeypatch.setattr(receipts, "record", lambda user_id, **kw: state["receipts"].append((user_id, kw["what"], kw["detail"])))
    return state


def test_the_proposer_retrying_a_failed_booking_gets_the_proposers_receipt(world):
    world["refuse"] = {JORDAN}
    assert meetings.respond_to_proposal(task_id="t1", actor_user_id=ALEX, action="accept")["status"] == "book_failed"

    world["refuse"] = set()
    row = meetings.respond_to_proposal(task_id="t1", actor_user_id=JORDAN, action="accept")

    assert row["status"] == "scheduled"
    booked = [r for r in world["receipts"] if r[1].startswith("Put ")]
    assert booked == [(JORDAN, "Put “Demo” with Alex Morgan on your calendar", "proposed it, and Alex Morgan accepted")]


def test_the_accepter_retrying_names_the_same_people(world):
    world["refuse"] = {JORDAN}
    meetings.respond_to_proposal(task_id="t1", actor_user_id=ALEX, action="accept")
    world["refuse"] = set()

    meetings.respond_to_proposal(task_id="t1", actor_user_id=ALEX, action="accept")

    booked = [r for r in world["receipts"] if r[1].startswith("Put ")]
    assert booked == [(JORDAN, "Put “Demo” with Alex Morgan on your calendar", "proposed it, and Alex Morgan accepted")]


def test_a_calendar_read_that_fails_creates_no_event(world):
    world["fail_read"] = 2

    row = meetings.respond_to_proposal(task_id="t1", actor_user_id=ALEX, action="accept")

    assert row["status"] == "book_failed"
    assert world["created"] == []


@pytest.mark.parametrize(
    ("given", "stored"),
    [
        ("2026-12-02T15:00:00", "2026-12-02T15:00:00Z"),
        ("2026-12-02T15:00:00Z", "2026-12-02T15:00:00Z"),
        ("2026-12-02T20:30:00+05:30", "2026-12-02T15:00:00Z"),
    ],
)
def test_meeting_times_are_stored_as_utc_instants(given, stored):
    payload = meetings._clean_payload({"title": "Demo", "start_time": given, "end_time": given})
    assert payload["start_time"] == stored


def test_a_time_that_is_not_iso_is_refused():
    with pytest.raises(meetings.MeetingError, match="ISO 8601"):
        meetings._clean_payload({"title": "Demo", "start_time": "next tuesday", "end_time": "2026-12-02T15:00:00Z"})
