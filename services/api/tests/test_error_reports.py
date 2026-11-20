"""What an error report may carry: the error, never the person's content."""

from __future__ import annotations

import config
from services import error_reports


def test_nothing_starts_without_a_dsn(monkeypatch):
    monkeypatch.setattr(config, "SENTRY_DSN", "")

    assert error_reports.start() is False


def test_a_report_loses_the_request_content_and_the_user():
    event = {
        "request": {
            "url": "https://api.playdeck.co/api/chat",
            "method": "POST",
            "data": {"message": "my private plan"},
            "cookies": {"session": "x"},
            "headers": {"Authorization": "Bearer x"},
            "query_string": "q=private",
        },
        "user": {"id": "user-1", "email": "a@b.c"},
        "exception": {"values": [{"type": "ValueError"}]},
    }

    cleaned = error_reports._without_content(event, {})

    assert cleaned["request"] == {"url": "https://api.playdeck.co/api/chat", "method": "POST"}
    assert "user" not in cleaned
    assert cleaned["exception"]["values"][0]["type"] == "ValueError"
