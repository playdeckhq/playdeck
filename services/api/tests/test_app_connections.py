"""Connecting an app: where each flow sends a person back, and what a server with no app registered does."""

from __future__ import annotations

import asyncio
from urllib.parse import parse_qs, urlsplit

import pytest

import config
from api import connections, oauth_routes

APP = "http://127.0.0.1:3000"


def _where(response) -> tuple[str, dict[str, list[str]]]:
    """The address a redirect points at, without its query, and the query on its own."""
    target = urlsplit(response.headers["location"])
    return f"{target.scheme}://{target.netloc}{target.path}", parse_qs(target.query)


@pytest.fixture
def signed_in(monkeypatch):
    """Someone starting a connection, with nothing behind the route: no database and no provider."""
    stored: list[tuple] = []

    async def someone(_code, _token):
        return {"id": "user-1"}

    monkeypatch.setattr(config, "FRONTEND_URL", APP)
    monkeypatch.setattr(oauth_routes, "_authorize_user", someone)
    monkeypatch.setattr(oauth_routes, "_store_pending_state", lambda *args, **_kwargs: stored.append(args))
    return stored


def test_github_return_address_follows_the_frontend_by_default(monkeypatch):
    monkeypatch.setattr(config, "FRONTEND_URL", "https://app.example")
    monkeypatch.setattr(config, "GITHUB_REDIRECT_URI", "")

    assert oauth_routes._oauth_redirect_uri("github") == "https://app.example/api/oauth/github/callback"


def test_github_return_address_set_outright_wins(monkeypatch):
    monkeypatch.setattr(config, "FRONTEND_URL", APP)
    monkeypatch.setattr(config, "GITHUB_REDIRECT_URI", "http://localhost:8000/api/oauth/github/callback")

    assert oauth_routes._oauth_redirect_uri("github") == "http://localhost:8000/api/oauth/github/callback"


def test_notion_refusal_is_shown_on_the_vault_page(monkeypatch):
    monkeypatch.setattr(config, "FRONTEND_URL", APP)

    address, query = _where(asyncio.run(oauth_routes.notion_callback(error="access_denied")))

    assert address == f"{APP}/dashboard/vault"
    assert query == {"oauth": ["notion"], "status": ["error"], "detail": ["access_denied"]}


@pytest.mark.parametrize("provider, setting, start", [
    ("google", "GOOGLE_CLIENT_ID", lambda: oauth_routes.google_authorize(code="c")),
    ("linkedin", "LINKEDIN_CLIENT_ID", lambda: oauth_routes.linkedin_authorize(None, code="c")),
    ("github", "GITHUB_CLIENT_ID", lambda: oauth_routes.github_authorize(code="c")),
    ("notion", "NOTION_CLIENT_ID", lambda: oauth_routes.notion_authorize(code="c")),
])
def test_an_app_the_server_has_not_registered_turns_the_person_back(monkeypatch, signed_in, provider, setting, start):
    monkeypatch.setattr(config, setting, "")

    address, query = _where(asyncio.run(start()))

    assert address == f"{APP}/dashboard/vault"
    assert query == {"oauth": [provider], "status": ["error"], "detail": [oauth_routes.NOT_SET_UP]}
    assert signed_in == []


def test_a_registered_app_sends_the_person_to_its_provider(monkeypatch, signed_in):
    monkeypatch.setattr(config, "NOTION_CLIENT_ID", "notion-app")
    monkeypatch.setattr(config, "NOTION_REDIRECT_URI", "http://localhost:8000/api/oauth/notion/callback")

    address, query = _where(asyncio.run(oauth_routes.notion_authorize(code="c")))

    assert address == "https://api.notion.com/v1/oauth/authorize"
    assert query["client_id"] == ["notion-app"]
    assert query["redirect_uri"] == ["http://localhost:8000/api/oauth/notion/callback"]
    assert [(user, provider) for _state, user, provider in signed_in] == [("user-1", "notion")]


def test_the_api_says_which_apps_it_can_connect(monkeypatch):
    for name in ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET",
                 "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "NOTION_CLIENT_ID", "NOTION_CLIENT_SECRET", "TELEGRAM_BOT_TOKEN",
                 "APIFY_API_TOKEN"):
        monkeypatch.setattr(config, name, "")
    monkeypatch.setattr(config, "NOTION_CLIENT_ID", "id")
    monkeypatch.setattr(config, "NOTION_CLIENT_SECRET", "secret")
    # An id with no secret cannot finish the exchange, so it does not count.
    monkeypatch.setattr(config, "GOOGLE_CLIENT_ID", "id")

    assert connections.apps_set_up() == {
        "google": False, "linkedin": False, "github": False, "notion": True, "telegram": False, "twitter": False,
        "linkedin_profile": False,
    }


def test_calendar_asks_google_only_for_events_on_own_calendars_and_free_busy(monkeypatch, signed_in):
    from services import token_store

    monkeypatch.setattr(config, "GOOGLE_CLIENT_ID", "google-app")
    monkeypatch.setattr(config, "GOOGLE_REDIRECT_URI", "http://localhost:8000/api/oauth/google/callback")
    monkeypatch.setattr(token_store, "get_tokens", lambda **_kwargs: None)

    _address, query = _where(asyncio.run(oauth_routes.google_authorize(features="calendar", code="c")))

    assert set(query["scope"][0].split()) == {
        "openid",
        "email",
        "profile",
        "https://www.googleapis.com/auth/calendar.events.owned",
        "https://www.googleapis.com/auth/calendar.freebusy",
    }


@pytest.mark.parametrize("posting, scopes", [
    (False, {"openid", "profile"}),
    (True, {"openid", "profile", "w_member_social"}),
])
def test_linkedin_asks_to_post_only_when_the_person_chose_it(monkeypatch, signed_in, posting, scopes):
    monkeypatch.setattr(config, "LINKEDIN_CLIENT_ID", "linkedin-app")
    monkeypatch.setattr(config, "LINKEDIN_REDIRECT_URI", "http://localhost:8000/api/oauth/linkedin/callback")

    _address, query = _where(asyncio.run(oauth_routes.linkedin_authorize(None, code="c", posting=posting)))

    # The email is never asked for: nothing reads it.
    assert set(query["scope"][0].split()) == scopes
