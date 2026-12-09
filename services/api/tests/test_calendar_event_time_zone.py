"""
Regression: an owner in Asia/Calcutta asked for 3 pm and the event landed at 8:30 pm.

The agent sends wall-clock times without an offset plus the owner's `time_zone`. The time used to be read as UTC and
sent to Google with a +00:00 offset, and Google lets an explicit offset win over `timeZone`, so 15:00 became 15:00 UTC.
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from agent import engine_pydantic, orchestrator
from api.groups import _create_event_with_attendees
from mcp.tools.google import calendar
from mcp.tools.scheduling import _format_group_meeting_line


def _service_that_records_inserts() -> MagicMock:
    service = MagicMock()
    service.events.return_value.list.return_value.execute.return_value = {"items": []}
    service.events.return_value.insert.return_value.execute.return_value = {"id": "evt1", "htmlLink": "https://x"}
    return service


def _inserted_body(service: MagicMock) -> dict:
    return service.events.return_value.insert.call_args.kwargs["body"]


@pytest.fixture
def service(monkeypatch):
    fake = _service_that_records_inserts()
    monkeypatch.setattr(calendar, "_get_service", lambda user_id: fake)
    return fake


def test_a_time_without_an_offset_is_read_in_the_owners_time_zone(service):
    result = calendar.create_event(
        "u1", "Playdeck demo review", "2026-12-11T15:00:00", "2026-12-11T15:30:00", time_zone="Asia/Calcutta",
    )

    assert result["success"] is True
    body = _inserted_body(service)
    assert body["start"] == {"dateTime": "2026-12-11T15:00:00+05:30", "timeZone": "Asia/Calcutta"}
    assert body["end"] == {"dateTime": "2026-12-11T15:30:00+05:30", "timeZone": "Asia/Calcutta"}


def test_the_conflict_check_looks_at_the_owners_hour_not_the_utc_one(service):
    calendar.create_event("u1", "Review", "2026-12-11T15:00:00", "2026-12-11T15:30:00", time_zone="Asia/Calcutta")

    window = service.events.return_value.list.call_args.kwargs
    assert window["timeMin"] == "2026-12-11T15:00:00+05:30"
    assert window["timeMax"] == "2026-12-11T15:30:00+05:30"


def test_a_time_with_an_offset_keeps_its_instant(service):
    calendar.create_event("u1", "Review", "2026-12-11T09:30:00Z", "2026-12-11T10:00:00Z", time_zone="Asia/Calcutta")

    body = _inserted_body(service)
    assert body["start"]["dateTime"] == "2026-12-11T09:30:00+00:00"
    assert body["end"]["dateTime"] == "2026-12-11T10:00:00+00:00"


def test_a_time_without_an_offset_and_no_time_zone_stays_utc(service):
    calendar.create_event("u1", "Review", "2026-12-11T15:00:00")

    body = _inserted_body(service)
    assert body["start"] == {"dateTime": "2026-12-11T15:00:00+00:00", "timeZone": "UTC"}
    assert body["end"]["dateTime"] == "2026-12-11T16:00:00+00:00"


def test_an_unknown_time_zone_is_refused_rather_than_guessed(service):
    result = calendar.create_event("u1", "Review", "2026-12-11T15:00:00", time_zone="Mars/Olympus")

    assert result.get("success") is not True
    service.events.return_value.insert.assert_not_called()


def test_a_group_meeting_reads_a_time_without_an_offset_in_the_given_time_zone(service):
    result = _create_event_with_attendees(
        user_id="u1",
        summary="Sync",
        start_time="2026-12-11T15:00:00",
        end_time="2026-12-11T15:30:00",
        description="",
        location="",
        time_zone="Asia/Calcutta",
        attendees=[{"email": "a@example.com"}],
    )

    assert result["success"] is True
    body = _inserted_body(service)
    assert body["start"]["dateTime"] == "2026-12-11T15:00:00+05:30"
    assert body["end"]["dateTime"] == "2026-12-11T15:30:00+05:30"


def test_the_group_confirmation_quotes_the_hour_the_event_was_booked_at():
    line = _format_group_meeting_line(
        title="Sync",
        start_time="2026-12-11T15:00:00",
        end_time="2026-12-11T15:30:00",
        time_zone="Asia/Calcutta",
        attendee_count=0,
    )

    assert "3:00 PM–3:30 PM IST" in line


def _owner_turn(time_zone: str | None) -> engine_pydantic._Turn:
    return engine_pydantic._Turn(
        user_id="u1",
        message="put a block on my calendar",
        conversation_id="c-1",
        is_external=False,
        sender_agent_id=None,
        history=[],
        prior_messages=[],
        system_prompt="",
        tool_specs=[],
        external_allowlist=None,
        time_zone=time_zone,
    )


@pytest.fixture
def calendar_tool_schema(monkeypatch):
    capabilities = {"tools": [{"name": "create_calendar_event", "parameters": [
        {"name": "user_id"}, {"name": "start_time"}, {"name": "time_zone"},
    ]}]}
    monkeypatch.setattr(orchestrator.mcp_server, "get_capabilities", lambda: capabilities)


def test_the_owners_time_zone_is_filled_in_when_the_model_leaves_it_out(calendar_tool_schema):
    arguments = {"start_time": "2026-12-11T15:00:00"}

    engine_pydantic._inject_context_arguments(_owner_turn("Asia/Calcutta"), "create_calendar_event", arguments)

    assert arguments["time_zone"] == "Asia/Calcutta"


def test_a_time_zone_the_model_chose_is_kept(calendar_tool_schema):
    arguments = {"start_time": "2026-12-11T09:30:00", "time_zone": "UTC"}

    engine_pydantic._inject_context_arguments(_owner_turn("Asia/Calcutta"), "create_calendar_event", arguments)

    assert arguments["time_zone"] == "UTC"


def test_no_time_zone_is_invented_when_the_turn_has_none(calendar_tool_schema):
    arguments = {"start_time": "2026-12-11T15:00:00"}

    engine_pydantic._inject_context_arguments(_owner_turn(None), "create_calendar_event", arguments)

    assert "time_zone" not in arguments
