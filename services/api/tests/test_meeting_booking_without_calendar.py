"""An accepted meeting is confirmed even when one side, or both, has no calendar connected.

It goes onto every calendar that is connected; a side without one is noted on the ticket, so the app can offer
that person the event to add by hand. A calendar that is connected but refuses the event still fails the booking.
"""
from unittest.mock import MagicMock

import pytest

import config
from agent import action_receipts
from services import meetings

ALEX = "00000000-0000-0000-0000-0000000000a1"
JORDAN = "00000000-0000-0000-0000-0000000000b2"
ROW = {
    "id": "task-1",
    "thread_id": "thread-1",
    "initiator_user_id": JORDAN,
    "recipient_user_id": ALEX,
    "status": "accepted",
    "history": [],
    "payload": {"title": "Concordium demo walkthrough", "start_time": "2026-12-01T08:30:00Z", "end_time": "2026-12-01T09:00:00Z"},
}
EVENTS_OWNED = "https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/calendar.freebusy"


@pytest.fixture
def booking(monkeypatch):
    monkeypatch.setattr(config, "FEATURE_S12_INTROS", False)
    sb = MagicMock()
    sb.table.return_value.update.side_effect = lambda patch: MagicMock(
        eq=lambda *_: MagicMock(execute=lambda: MagicMock(data=[{**ROW, **patch}]))
    )
    monkeypatch.setattr(meetings, "_supabase", lambda: sb)
    monkeypatch.setattr(meetings, "_broadcast", lambda *args, **kw: None)
    monkeypatch.setattr(meetings, "_participant_name", lambda user_id: {ALEX: "Alex Morgan", JORDAN: "Jordan Reed"}[user_id])
    state = {"calendars": set(), "created": [], "deleted": [], "refuse": set()}

    def create(user_id, row, other_name):
        if user_id in state["refuse"]:
            return {"success": False, "conflict": True, "error": "Requested time overlaps existing event(s)"}
        state["created"].append(user_id)
        return {"success": True, "event_id": f"event-{user_id[-2:]}"}

    monkeypatch.setattr(meetings, "_create_event_for", create)
    monkeypatch.setattr(meetings, "_delete_event_for", lambda user_id, event_id: state["deleted"].append(event_id) or {"success": True})
    monkeypatch.setattr(meetings, "_has_calendar", lambda user_id: user_id in state["calendars"])
    return state


def _last_history(row: dict) -> dict:
    return row["history"][-1]


def test_both_calendars_get_the_event(booking):
    booking["calendars"] = {ALEX, JORDAN}

    row = meetings.book_accepted_meeting(dict(ROW))

    assert row["status"] == "scheduled"
    assert booking["created"] == [JORDAN, ALEX]
    assert row["calendar_event_ids"] == {"initiator": "event-b2", "recipient": "event-a1"}
    assert "without_calendar" not in _last_history(row)


def test_no_calendar_on_either_side_still_confirms_the_meeting(booking):
    row = meetings.book_accepted_meeting(dict(ROW))

    assert row["status"] == "scheduled"
    assert booking["created"] == []
    assert row["calendar_event_ids"] == {}
    assert _last_history(row)["without_calendar"] == ["initiator", "recipient"]


def test_only_the_connected_side_gets_the_event(booking):
    booking["calendars"] = {ALEX}

    row = meetings.book_accepted_meeting(dict(ROW))

    assert row["status"] == "scheduled"
    assert booking["created"] == [ALEX]
    assert row["calendar_event_ids"] == {"recipient": "event-a1"}
    assert _last_history(row)["without_calendar"] == ["initiator"]


def test_a_connected_calendar_that_refuses_still_fails_and_rolls_back(booking):
    booking["calendars"] = {ALEX, JORDAN}
    booking["refuse"] = {ALEX}

    row = meetings.book_accepted_meeting(dict(ROW))

    assert row["status"] == "book_failed"
    assert _last_history(row)["reason"] == "recipient calendar: the time is no longer free"
    assert booking["deleted"] == ["event-b2"]


@pytest.mark.parametrize(
    ("tokens", "expected"),
    [
        (None, False),
        ({"scope": "openid email https://www.googleapis.com/auth/gmail.send"}, False),
        ({"scope": f"openid {EVENTS_OWNED}"}, True),
        ({"scope": "https://www.googleapis.com/auth/calendar.events"}, True),
        ({"scope": "https://www.googleapis.com/auth/calendar"}, True),
        ({"scope": ""}, False),
    ],
)
def test_a_calendar_counts_only_when_its_write_scope_was_granted(monkeypatch, tokens, expected):
    from services import token_store

    monkeypatch.setattr(token_store, "get_tokens", lambda user_id, provider: tokens)
    assert meetings._has_calendar(ALEX) is expected


def test_the_proposers_receipt_says_where_the_meeting_is(monkeypatch):
    written = []
    monkeypatch.setattr(action_receipts.receipts, "record", lambda user_id, **kw: written.append(kw))

    action_receipts.record_meeting_booked(JORDAN, "Concordium demo walkthrough", "Alex Morgan")
    action_receipts.record_meeting_booked(JORDAN, "Concordium demo walkthrough", "Alex Morgan", on_calendar=False)

    assert written[0]["what"].startswith("Put ") and written[0]["what"].endswith(" on your calendar")
    assert written[1]["what"].startswith("Confirmed ")
    assert "calendar" in written[1]["detail"] and "not on" in written[1]["detail"]
