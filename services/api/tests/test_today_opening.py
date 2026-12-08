"""What the opening of Today is built from: the owner's calendar for their own day, and no empty morning brief."""

from __future__ import annotations

import asyncio

from agent import daily_brief
from api import connections

OWNER = {"id": "user-1"}


def _google(monkeypatch, connected: bool) -> None:
    rows = [{"provider": "google"}] if connected else []
    monkeypatch.setattr(connections, "list_connected_providers", lambda _user_id: rows)


def test_calendar_is_left_out_when_google_is_not_connected(monkeypatch):
    _google(monkeypatch, connected=False)

    assert connections.calendar_today(tz="Asia/Kolkata", user=OWNER) == {"available": False, "events": []}


def test_calendar_reads_the_owners_day_in_their_zone(monkeypatch):
    _google(monkeypatch, connected=True)
    asked: dict = {}

    def events(**kwargs):
        asked.update(kwargs)
        return {
            "success": True,
            "events": [
                {"id": "a", "summary": "Offsite", "start": "2026-11-21", "end": "2026-11-22"},
                {"id": "b", "summary": "Call with Clara", "start": "2026-11-21T15:00:00+05:30", "end": "2026-11-21T15:30:00+05:30"},
            ],
        }

    monkeypatch.setattr(connections, "list_events", events)
    answer = connections.calendar_today(tz="Asia/Kolkata", user=OWNER)

    assert asked["time_min"].endswith("T00:00:00+05:30")
    assert asked["time_max"].endswith("T00:00:00+05:30")
    assert answer["available"] is True
    assert [(e["title"], e["all_day"]) for e in answer["events"]] == [("Offsite", True), ("Call with Clara", False)]


def test_a_meeting_the_owner_declined_is_left_out(monkeypatch):
    _google(monkeypatch, connected=True)
    monkeypatch.setattr(
        connections,
        "list_events",
        lambda **_kwargs: {
            "success": True,
            "events": [
                {"id": "a", "summary": "Standup", "start": "2026-12-10T07:30:00+01:00", "end": "2026-12-10T08:30:00+01:00", "declined": True},
                {"id": "b", "summary": "Review", "start": "2026-12-10T10:00:00+01:00", "end": "2026-12-10T10:30:00+01:00", "declined": False},
            ],
        },
    )

    answer = connections.calendar_today(tz="Asia/Kolkata", user=OWNER)

    assert [e["title"] for e in answer["events"]] == ["Review"]


def test_list_events_marks_only_the_owners_own_no():
    from mcp.tools.google.calendar import _declined_by_owner

    assert _declined_by_owner({"attendees": [{"self": True, "responseStatus": "declined"}]}) is True
    assert _declined_by_owner({"attendees": [{"self": False, "responseStatus": "declined"}, {"self": True, "responseStatus": "accepted"}]}) is False
    assert _declined_by_owner({}) is False


def test_unknown_zone_falls_back_to_utc(monkeypatch):
    _google(monkeypatch, connected=True)
    asked: dict = {}

    def events(**kwargs):
        asked.update(kwargs)
        return {"success": True, "events": []}

    monkeypatch.setattr(connections, "list_events", events)
    connections.calendar_today(tz="Not/AZone", user=OWNER)

    assert asked["time_min"].endswith("+00:00")


def test_the_calendar_page_reads_the_coming_days_up_to_two_weeks(monkeypatch):
    _google(monkeypatch, connected=True)
    asked: list[dict] = []

    def events(**kwargs):
        asked.append(kwargs)
        return {"success": True, "events": []}

    monkeypatch.setattr(connections, "list_events", events)
    connections.calendar_today(tz="UTC", days=7, user=OWNER)
    connections.calendar_today(tz="UTC", days=90, user=OWNER)

    def span(kw: dict) -> int:
        from datetime import datetime

        return (datetime.fromisoformat(kw["time_max"]) - datetime.fromisoformat(kw["time_min"])).days

    assert [span(kw) for kw in asked] == [7, 14]
    assert asked[0]["max_results"] == 50


def test_unreadable_calendar_is_not_called_clear(monkeypatch):
    _google(monkeypatch, connected=True)
    monkeypatch.setattr(connections, "list_events", lambda **_kwargs: {"success": False, "error": "token expired"})

    assert connections.calendar_today(tz="UTC", user=OWNER)["available"] is False


def test_an_empty_day_sends_no_brief(monkeypatch):
    async def nothing(*_args, **_kwargs):
        return []

    async def no_memory(_user_id):
        return None

    monkeypatch.setattr(daily_brief, "_fetch_today_events", nothing)
    monkeypatch.setattr(daily_brief, "_get_memory_snapshot", no_memory)
    monkeypatch.setattr(daily_brief, "_get_pending_actions", nothing)
    monkeypatch.setattr(daily_brief, "_get_todos", nothing)

    assert asyncio.run(daily_brief.generate_morning_brief("user-1", "Asia/Kolkata")) is None


def test_a_day_with_a_meeting_sends_a_brief(monkeypatch):
    async def one_event(*_args, **_kwargs):
        return [{"title": "Call with Clara", "start": "3:00 PM", "participants": []}]

    async def nothing(*_args, **_kwargs):
        return []

    async def no_memory(_user_id):
        return None

    monkeypatch.setattr(daily_brief, "_fetch_today_events", one_event)
    monkeypatch.setattr(daily_brief, "_get_memory_snapshot", no_memory)
    monkeypatch.setattr(daily_brief, "_get_pending_actions", nothing)
    monkeypatch.setattr(daily_brief, "_get_todos", nothing)

    brief = asyncio.run(daily_brief.generate_morning_brief("user-1", "Asia/Kolkata"))
    assert brief is not None and "Call with Clara" in brief


def test_persona_is_told_it_cannot_post_without_the_linkedin_permission():
    from agent.orchestrator import _provider_names

    names = _provider_names([
        {"provider": "google", "scopes": "calendar"},
        {"provider": "linkedin", "scopes": "openid profile"},
    ])
    allowed = _provider_names([{"provider": "linkedin", "scopes": "email,openid,profile,w_member_social"}])

    assert names[0].startswith("google (Calendar connected")
    assert names[1].startswith("linkedin (") and "post_to_linkedin" in names[1]
    assert allowed == ["linkedin"]
