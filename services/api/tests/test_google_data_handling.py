"""What the API does with a person's Google data: the grant is revoked at Google when they leave,
tokens and calendar content stay out of logs and out of what the other side of a meeting reads,
and a refreshed token keeps the scopes it was granted with."""

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock
from urllib.parse import parse_qs

import httpx
import pytest

import config
from agent import daily_brief, persona_manager, smart_scheduling
from api import connections
from mcp.tools.google import calendar, common
from services import google_revoke, meetings

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
REFRESH_TOKEN = "1//refresh-token-for-tests"
ACCESS_TOKEN = "ya29.access-token-for-tests"


def _google(monkeypatch, tokens, handler):
    """Stored Google tokens for USER, and Google's revoke endpoint answering with `handler`."""
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    monkeypatch.setattr(google_revoke, "get_tokens", lambda user_id, provider: tokens if (user_id, provider) == (USER, "google") else None)
    monkeypatch.setattr(google_revoke, "_client", lambda: httpx.Client(transport=httpx.MockTransport(answer)))
    return seen


def _revoked_token(request: httpx.Request) -> str:
    return parse_qs(request.content.decode())["token"][0]


def test_the_refresh_token_is_revoked_at_google(monkeypatch):
    seen = _google(monkeypatch, {"access_token": ACCESS_TOKEN, "refresh_token": REFRESH_TOKEN}, lambda request: httpx.Response(200))

    assert google_revoke.revoke_google_access(USER) == "revoked"

    assert [(request.method, str(request.url)) for request in seen] == [("POST", google_revoke.REVOKE_URL)]
    assert seen[0].headers["content-type"] == "application/x-www-form-urlencoded"
    assert _revoked_token(seen[0]) == REFRESH_TOKEN


def test_the_access_token_is_revoked_when_no_refresh_token_was_stored(monkeypatch):
    seen = _google(monkeypatch, {"access_token": ACCESS_TOKEN, "refresh_token": None}, lambda request: httpx.Response(200))

    assert google_revoke.revoke_google_access(USER) == "revoked"
    assert _revoked_token(seen[0]) == ACCESS_TOKEN


def test_nothing_is_sent_to_google_without_a_stored_token(monkeypatch):
    seen = _google(monkeypatch, None, lambda request: pytest.fail("google was asked"))

    assert google_revoke.revoke_google_access(USER) == "not_connected"
    assert seen == []


@pytest.mark.parametrize("handler", [
    lambda request: httpx.Response(503),
    lambda request: (_ for _ in ()).throw(httpx.ConnectError("connection refused")),
], ids=["refused", "unreachable"])
def test_a_failed_revocation_is_logged_without_the_token(monkeypatch, caplog, handler):
    _google(monkeypatch, {"access_token": ACCESS_TOKEN, "refresh_token": REFRESH_TOKEN}, handler)

    assert google_revoke.revoke_google_access(USER) == "failed"

    assert "revoking the Google access" in caplog.text
    assert REFRESH_TOKEN not in caplog.text and ACCESS_TOKEN not in caplog.text


def test_a_token_google_already_dropped_counts_as_revoked(monkeypatch):
    _google(
        monkeypatch,
        {"access_token": ACCESS_TOKEN, "refresh_token": REFRESH_TOKEN},
        lambda request: httpx.Response(400, json={"error": "invalid_token", "error_description": "Token expired or revoked"}),
    )

    assert google_revoke.revoke_google_access(USER) == "revoked"


def test_error_logs_leave_out_the_addresses_google_quotes(caplog):
    from mcp.tools.error_utils import friendly_error

    friendly_error("search your emails", RuntimeError("<HttpError 500 when requesting https://gmail.googleapis.com/gmail/v1/users/me/messages?q=salary+review returned>"))

    assert "salary" not in caplog.text
    assert "<url>" in caplog.text


def _stored_google_connection(monkeypatch) -> list[str]:
    """A Google connection whose row is deleted by the route, with the order of events kept."""
    order: list[str] = []
    monkeypatch.setattr(connections, "list_connected_providers", lambda user_id: [{"provider": "google"}])
    monkeypatch.setattr(connections, "delete_tokens", lambda user_id, provider: order.append(f"delete {provider}"))
    monkeypatch.setattr(connections.receipts, "record_connection", lambda *args: None)
    monkeypatch.setattr(connections.google_revoke, "revoke_google_access", lambda user_id: order.append("revoke") or "revoked")
    return order


def test_disconnecting_google_revokes_the_grant_before_the_tokens_are_deleted(monkeypatch):
    order = _stored_google_connection(monkeypatch)

    asyncio.run(connections.disconnect("google", user={"id": USER}))

    assert order == ["revoke", "delete google"]


def test_deleting_google_data_revokes_the_grant_before_the_tokens_are_deleted(monkeypatch):
    order = _stored_google_connection(monkeypatch)

    connections.delete_provider_data("google", user={"id": USER})

    assert order == ["revoke", "delete google"]


def test_disconnecting_another_app_does_not_ask_google(monkeypatch):
    order = _stored_google_connection(monkeypatch)

    asyncio.run(connections.disconnect("github", user={"id": USER}))

    assert order == ["delete github"]


def test_the_tokens_are_deleted_even_when_google_cannot_be_reached(monkeypatch):
    order: list[str] = []
    monkeypatch.setattr(connections, "list_connected_providers", lambda user_id: [{"provider": "google"}])
    monkeypatch.setattr(connections, "delete_tokens", lambda user_id, provider: order.append(f"delete {provider}"))
    monkeypatch.setattr(connections.receipts, "record_connection", lambda *args: None)
    _google(monkeypatch, {"access_token": ACCESS_TOKEN, "refresh_token": REFRESH_TOKEN},
            lambda request: (_ for _ in ()).throw(httpx.ConnectError("connection refused")))

    assert asyncio.run(connections.disconnect("google", user={"id": USER})) == {"status": "disconnected", "provider": "google"}
    assert order == ["delete google"]


def _purge(monkeypatch, outcome: str) -> tuple[list[str], dict]:
    order: list[str] = []
    database = MagicMock()
    database.table.return_value.select.return_value.eq.return_value.execute.return_value.data = []
    database.table.side_effect = lambda name: order.append(f"table {name}") or database.table.return_value
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)
    monkeypatch.setattr(google_revoke, "revoke_google_access", lambda user_id: order.append("revoke") or outcome)
    return order, asyncio.run(persona_manager.purge_user_account(USER))


def test_deleting_the_account_revokes_google_before_the_tokens_go(monkeypatch):
    order, result = _purge(monkeypatch, "revoked")

    assert order.index("revoke") < order.index("table api_tokens")
    assert "google access revoked at google" in result["steps"]
    assert result["warnings"] == []


def test_an_account_is_still_deleted_when_google_could_not_be_told(monkeypatch):
    order, result = _purge(monkeypatch, "failed")

    assert "table api_tokens" in order
    assert "api_tokens rows deleted" in result["steps"]
    assert any("could not be revoked" in warning for warning in result["warnings"])


def test_a_refreshed_token_keeps_the_scopes_it_was_granted_with(monkeypatch):
    scopes = "openid https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/calendar.freebusy"
    monkeypatch.setattr(common, "get_tokens", lambda user_id, provider: {"access_token": "old", "refresh_token": REFRESH_TOKEN, "scope": scopes})
    saved: list[dict] = []
    monkeypatch.setattr(common, "save_tokens", lambda user_id, provider, tokens: saved.append(tokens))

    def google_answers(self, request):
        self.token = "ya29.new"
        # google-auth sets expiry as a naive UTC datetime.
        self.expiry = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(hours=1)

    monkeypatch.setattr(common.Credentials, "refresh", google_answers)

    common.get_google_creds(USER).refresh(request=None)

    assert len(saved) == 1
    assert saved[0]["scope"] == scopes
    assert saved[0]["access_token"] == "ya29.new" and saved[0]["refresh_token"] == REFRESH_TOKEN
    assert 3500 <= saved[0]["expires_in"] <= 3600


def test_the_calendar_never_prints_the_access_token(monkeypatch, capsys):
    monkeypatch.setattr(calendar, "get_google_creds", lambda user_id: type("Creds", (), {"token": ACCESS_TOKEN})())
    monkeypatch.setattr(calendar, "build", lambda *args, **kwargs: object())

    calendar._get_service(USER)

    assert "ya29" not in capsys.readouterr().out


def _calendar_with(monkeypatch, existing: list[dict]) -> None:
    service = MagicMock()
    service.events.return_value.list.return_value.execute.return_value = {"items": existing}
    monkeypatch.setattr(calendar, "_get_service", lambda user_id: service)


def test_a_new_event_and_its_conflicts_are_not_printed_by_title(monkeypatch, capsys):
    _calendar_with(monkeypatch, [{
        "id": "e1", "summary": "Interview at Northwind",
        "start": {"dateTime": "2026-11-20T10:00:00Z"}, "end": {"dateTime": "2026-11-20T11:00:00Z"},
    }])

    result = calendar.create_event(USER, "Board prep with Acme", "2026-11-20T10:30:00Z")

    assert result["conflict"] is True
    printed = capsys.readouterr().out
    assert "Northwind" not in printed and "Acme" not in printed


def _booking(monkeypatch, recipient_answer: dict) -> MagicMock:
    """Two people's calendars, the recipient's answering `recipient_answer`; the database is a stand-in."""
    database = MagicMock()
    monkeypatch.setattr(config, "FEATURE_S12_INTROS", False)
    monkeypatch.setattr(meetings, "_supabase", lambda: database)
    monkeypatch.setattr(meetings, "_supabase_anon", lambda: MagicMock())
    monkeypatch.setattr(meetings, "_participant_name", lambda user_id: "Someone")
    monkeypatch.setattr(meetings, "_has_calendar", lambda user_id: True)
    answers = {"u-initiator": {"success": True, "event_id": "evt-a"}, "u-recipient": recipient_answer}
    monkeypatch.setattr(calendar, "create_event", lambda user_id, **kwargs: answers[user_id])
    monkeypatch.setattr(calendar, "delete_event", lambda user_id, event_id: {"success": True})
    meetings.book_accepted_meeting({
        "id": "task-1", "thread_id": "t1", "initiator_user_id": "u-initiator", "recipient_user_id": "u-recipient",
        "history": [], "payload": {"title": "Intro", "start_time": "2026-11-20T10:00:00Z", "end_time": "2026-11-20T10:30:00Z"},
    })
    return database


def test_the_other_side_never_reads_the_titles_a_booking_clashed_with(monkeypatch):
    database = _booking(monkeypatch, {
        "success": False, "conflict": True,
        "conflicting_events": [{"id": "e1", "summary": "Interview at Northwind", "start": "2026-11-20T10:00:00Z", "end": "2026-11-20T11:00:00Z"}],
        "error": "Requested time overlaps existing event(s): \"Interview at Northwind\" (2026-11-20T10:00:00Z–2026-11-20T11:00:00Z).",
    })

    written = database.table.return_value.update.call_args[0][0]
    assert written["status"] == "book_failed"
    assert written["history"][-1]["reason"] == "recipient calendar: the time is no longer free"


def test_a_booking_that_failed_for_another_reason_still_says_why(monkeypatch):
    database = _booking(monkeypatch, {"success": False, "error": "Google isn't connected yet"})

    written = database.table.return_value.update.call_args[0][0]
    assert written["history"][-1]["reason"] == "recipient calendar: Google isn't connected yet"


def test_the_daily_brief_reads_the_start_time_list_events_gives(monkeypatch):
    now = datetime.now(timezone.utc).replace(microsecond=0)
    monkeypatch.setattr(calendar, "list_events", lambda **kwargs: {"success": True, "events": [
        {"id": "e1", "summary": "Standup", "start": now.isoformat(), "end": (now + timedelta(minutes=15)).isoformat()},
    ]})

    events = asyncio.run(daily_brief._fetch_today_events(USER, None))

    assert [event["title"] for event in events] == ["Standup"]


def test_scheduling_reads_the_busy_times_list_events_gives(monkeypatch):
    monkeypatch.setattr(calendar, "list_events", lambda **kwargs: {"success": True, "events": [
        {"id": "e1", "summary": "Standup", "start": "2026-11-20T10:00:00Z", "end": "2026-11-20T10:15:00Z"},
    ]})

    busy = asyncio.run(smart_scheduling._get_participant_availability(USER, "2026-11-20", "2026-11-20"))

    assert busy == [{"start": "2026-11-20T10:00:00Z", "end": "2026-11-20T10:15:00Z"}]
