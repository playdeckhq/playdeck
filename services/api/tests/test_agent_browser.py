"""
The owner's hand-off to their agent's remote browser (api/agent_browser.py): a live-view link made for the signed-in
owner only, for their own agent only. The body is a fake that stands in for httpx, so nothing leaves the machine.
"""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, power, receipts
from api import agent_browser
from api.auth import get_current_user

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
NO_AGENT_USER = "5b2e8f10-7c3d-4e9a-9b1f-0a1b2c3d4e5f"
BODY_URL = "https://agents.example"
LIVE = "https://live.browser.run/ui/view?mode=tab&wss=x&jwt=y"
HANDOFF = {"name": "ada", "live_view_url": LIVE, "expires_at": 1764720300000, "idle_limit_ms": 600000}


class _Body:
    def __init__(self):
        self.sent: list[tuple[str, str]] = []
        self.level = power.FACTS
        self.reply: httpx.Response | Exception = httpx.Response(200, json=HANDOFF)

    def request(self, method, url, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path))
        if path.startswith("/internal/agents/by-user/"):
            if path.endswith(NO_AGENT_USER):
                return httpx.Response(404)
            return httpx.Response(200, json={"name": "ada", "state": "active"})
        if (method, path) == ("GET", "/internal/agents/ada/browser/handoff"):
            if isinstance(self.reply, Exception):
                raise self.reply
            return self.reply
        return httpx.Response(404)

    def handoffs(self) -> list[tuple[str, str]]:
        return [sent for sent in self.sent if sent[1].endswith("/browser/handoff")]


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "api-calls-the-body-with-this")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    monkeypatch.setattr(power, "level_of", lambda _user_id, **_kwargs: fake.level)
    return fake


@pytest.fixture
def written(monkeypatch) -> list[dict]:
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def _client(user_id: str | None = USER) -> TestClient:
    app = FastAPI()
    app.include_router(agent_browser.router, prefix="/api/agent")
    if user_id is not None:
        app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


def _handoff(user_id: str | None = USER) -> httpx.Response:
    return _client(user_id).get("/api/agent/browser/handoff")


def test_the_owner_gets_a_live_view_link_that_nothing_may_keep(body, written):
    response = _handoff()
    assert response.status_code == 200
    assert response.json() == {"live_view_url": LIVE, "expires_at": 1764720300000, "idle_limit_ms": 600000}
    assert response.headers["cache-control"] == "no-store"
    assert body.sent == [("GET", f"/internal/agents/by-user/{USER}"), ("GET", "/internal/agents/ada/browser/handoff")]
    [receipt] = written
    assert (receipt["kind"], receipt["decided_by"], receipt["outcome"]) == ("action", "you", "done")
    assert receipt["what"] == "Opened a live view of your agent's browser"
    assert LIVE not in str(receipt)


def test_without_a_sign_in_nothing_is_asked():
    # The real sign-in check runs: with no token there is no owner, and the body is never asked.
    assert _handoff(user_id=None).status_code in (401, 403)


def test_an_owner_with_no_agent_gets_404(body, written):
    response = _handoff(NO_AGENT_USER)
    assert response.status_code == 404
    assert body.handoffs() == [] and written == []


@pytest.mark.parametrize(("level", "status"), [(power.VERIFIED, 403), (power.VISITOR, 403), (power.OFF, 410), ("admin", 403)])
def test_below_facts_the_body_is_never_asked(body, written, level, status):
    body.level = level
    response = _handoff()
    assert response.status_code == status
    assert body.sent == [] and written == []


def test_without_a_body_it_says_so(body, written, monkeypatch):
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "")
    assert _handoff().status_code == 503
    assert body.sent == []


@pytest.mark.parametrize(
    ("reply", "status", "words"),
    [
        (httpx.Response(409, json={"error": "no_session"}), 409, "10 minutes"),
        (httpx.Response(409, json={"error": "handoff_unavailable"}), 409, "cannot be made"),
        (httpx.Response(429, json={"error": "busy"}), 409, "middle of a step"),
        (httpx.Response(403, json={"error": "level"}), 403, "could not be confirmed"),
        (httpx.Response(423, json={"error": "stopped"}), 423, ""),
        (httpx.Response(410, json={"error": "off"}), 410, ""),
        (httpx.Response(503, json={"error": "browser_unavailable"}), 503, ""),
        (httpx.ReadTimeout("slow"), 503, ""),
    ],
)
def test_the_bodys_refusals_are_plain_answers_with_no_link_and_no_receipt(body, written, reply, status, words):
    body.reply = reply
    response = _handoff()
    assert response.status_code == status
    assert words in response.json()["detail"]
    assert "live.browser.run" not in response.text
    assert written == []


@pytest.mark.parametrize("link", ["https://evil.example/ui/view?jwt=y", "http://live.browser.run/ui/view?jwt=y"])
def test_a_link_to_anywhere_but_the_live_view_is_never_passed_on(body, written, link):
    body.reply = httpx.Response(200, json={**HANDOFF, "live_view_url": link})
    response = _handoff()
    assert response.status_code == 503
    assert link not in response.text
    assert written == []


def test_the_owner_words_never_name_a_vendor_or_say_persona():
    for words in (
        agent_browser._NEEDS_FACTS,
        agent_browser._SWITCHED_OFF,
        agent_browser._NOT_CONFIRMED,
        agent_browser._NO_SESSION,
        agent_browser._UNAVAILABLE,
        agent_browser._BUSY,
    ):
        lowered = words.lower()
        for banned in ("cloudflare", "puppeteer", "playwright", "persona", "claude", "anthropic", "zynd"):
            assert banned not in lowered
