"""
The owner's channels for their agent (api/agent_channels.py). The body is a fake that stands in for httpx, so every
request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, power, receipts
from api import agent_channels
from api.auth import get_current_user
from services import telegram_store

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
BODY_URL = "https://agents.example"
OWNER_TG = "5550001"
LINK = "https://t.me/newbot/makers_hub_bot/ada_abc234_bot?name=ada"
DISCORD_INSTALL = "https://discord.com/oauth2/authorize?client_id=1300000000000000001&scope=applications.commands&integration_type=0"
SLACK_LINK = (
    "https://slack.com/oauth/v2/authorize?client_id=1111111111.2222222222&scope=app_mentions%3Aread%2Cim%3Ahistory"
    "%2Cchat%3Awrite&redirect_uri=https%3A%2F%2Fagents.example%2Fslack%2Foauth%2Fcallback&state=ada.abc"
)


class _Body:
    """The body with one agent, "ada", owned by USER. Keeps every request it was sent."""

    def __init__(self):
        self.sent: list[tuple[str, str, dict | None]] = []
        self.linked = False
        self.down = False
        # What the Telegram routes answer instead, when a test sets it.
        self.refusal: httpx.Response | None = None
        self.slack_linked = False
        # What the Discord or Slack routes answer instead, by channel, when a test sets it.
        self.channel_refusals: dict[str, httpx.Response] = {}

    def request(self, method, url, json=None, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path, json))
        if self.down:
            raise httpx.ConnectError("refused")
        if path == f"/internal/agents/by-user/{USER}":
            return httpx.Response(200, json={"name": "ada", "state": "active"})
        if path.startswith("/internal/agents/by-user/"):
            return httpx.Response(404, json={"error": "not_found"})
        if path.startswith("/internal/agents/ada/telegram") and self.refusal is not None:
            return self.refusal
        if path == "/internal/agents/ada/telegram" and method == "GET":
            return httpx.Response(
                200,
                json={
                    "name": "ada",
                    "linked": self.linked,
                    "bot_id": "7700002" if self.linked else None,
                    "bot_username": "ada_helper_bot" if self.linked else None,
                    "linked_at": 1764720000000 if self.linked else None,
                    "pending_expires_at": None,
                },
            )
        if path == "/internal/agents/ada/telegram/link" and method == "POST":
            return httpx.Response(200, json={"name": "ada", "link": LINK, "suggested_username": "ada_abc234_bot", "expires_at": 1764721800000})
        if path == "/internal/agents/ada/telegram" and method == "DELETE":
            was = self.linked
            self.linked = False
            return httpx.Response(
                200, json={"name": "ada", "unlinked": was, "bot_username": "ada_helper_bot" if was else None, "webhook_removed": was}
            )
        for channel, refusal in self.channel_refusals.items():
            if path.startswith(f"/internal/agents/ada/{channel}"):
                return refusal
        if path == "/internal/agents/ada/discord" and method == "GET":
            return httpx.Response(200, json={"name": "ada", "available": True, "command": "/ask", "install_url": DISCORD_INSTALL})
        if path == "/internal/agents/ada/slack" and method == "GET":
            return httpx.Response(200, json=self._slack_view())
        if path == "/internal/agents/ada/slack/link" and method == "POST":
            return httpx.Response(200, json={"name": "ada", "link": SLACK_LINK, "expires_at": 1764721800000})
        if path == "/internal/agents/ada/slack" and method == "DELETE":
            was = self.slack_linked
            self.slack_linked = False
            return httpx.Response(200, json={"name": "ada", "unlinked": was, "team_name": "Ada's Lab" if was else None, "revoked": was})
        return httpx.Response(404, json={"error": "not_found"})

    def _slack_view(self) -> dict:
        linked = self.slack_linked
        return {
            "name": "ada",
            "linked": linked,
            "team_id": "T0TEAM0001" if linked else None,
            "team_name": "Ada's Lab" if linked else None,
            "linked_at": 1764720000000 if linked else None,
            "pending_expires_at": None,
            # Anything the body might add later is not handed on.
            "token": "xoxb-not-to-be-passed-on" if linked else None,
        }


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "api-calls-the-body-with-this")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.VERIFIED)
    monkeypatch.setattr(telegram_store, "get_chat_id_for_user", lambda _user_id: OWNER_TG)
    return fake


@pytest.fixture
def written(monkeypatch) -> list[dict]:
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_channels.router, prefix="/api/agent")
    return app


def _signed_in(user_id: str = USER) -> TestClient:
    app = _app()
    app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


def _telegram_calls(body: _Body) -> list[tuple[str, str, dict | None]]:
    return [sent for sent in body.sent if "/telegram" in sent[1]]


def test_nobody_signed_in_can_read_link_or_unlink(body, written):
    client = TestClient(_app())
    assert client.get("/api/agent/channels").status_code == 401
    assert client.post("/api/agent/channels/telegram/link").status_code == 401
    assert client.delete("/api/agent/channels/telegram").status_code == 401
    assert body.sent == [] and written == []


# ── Reading ──────────────────────────────────────────────────────────


def test_the_owner_reads_their_own_agents_channels(body):
    answer = _signed_in().get("/api/agent/channels")
    assert answer.status_code == 200
    assert answer.json() == {
        "name": "ada",
        "telegram": {"available": True, "linked": False, "bot_username": None, "linked_at": None, "pending_expires_at": None},
        "owner_telegram_connected": True,
        "discord": {"available": True, "command": "/ask", "install_url": DISCORD_INSTALL},
        "slack": {"available": True, "linked": False, "team_name": None, "linked_at": None, "pending_expires_at": None},
    }
    body.linked = True
    assert _signed_in().get("/api/agent/channels").json()["telegram"] == {
        "available": True,
        "linked": True,
        "bot_username": "ada_helper_bot",
        "linked_at": 1764720000000,
        "pending_expires_at": None,
    }


def test_reading_says_when_telegram_is_not_set_up_in_the_body(body):
    body.refusal = httpx.Response(503, json={"error": "not_configured"})
    answer = _signed_in().get("/api/agent/channels")
    assert answer.status_code == 200
    assert answer.json()["telegram"]["available"] is False


def test_reading_names_the_slack_workspace_and_never_a_token(body):
    body.slack_linked = True
    answer = _signed_in().get("/api/agent/channels")
    assert answer.json()["slack"] == {
        "available": True,
        "linked": True,
        "team_name": "Ada's Lab",
        "linked_at": 1764720000000,
        "pending_expires_at": None,
    }
    assert "xoxb" not in answer.text


@pytest.mark.parametrize(
    "refusal",
    [
        httpx.Response(503, json={"error": "not_configured"}),
        # A body from before Discord and Slack has no such routes.
        httpx.Response(404, json={"error": "not_found"}),
    ],
)
def test_reading_says_when_discord_or_slack_is_not_set_up_in_the_body(body, refusal):
    body.channel_refusals = {"discord": refusal, "slack": refusal}
    answer = _signed_in().get("/api/agent/channels")
    assert answer.status_code == 200
    assert answer.json()["discord"] == {"available": False, "command": None, "install_url": None}
    assert answer.json()["slack"] == {
        "available": False,
        "linked": False,
        "team_name": None,
        "linked_at": None,
        "pending_expires_at": None,
    }
    assert answer.json()["telegram"]["available"] is True


def test_a_discord_link_that_is_not_discords_own_is_never_handed_to_the_owner(body):
    body.channel_refusals = {
        "discord": httpx.Response(200, json={"available": True, "command": "/ask", "install_url": "https://evil.example/add"})
    }
    assert _signed_in().get("/api/agent/channels").status_code == 503


def test_reading_says_when_the_owners_own_telegram_is_not_connected(body, monkeypatch):
    monkeypatch.setattr(telegram_store, "get_chat_id_for_user", lambda _user_id: None)
    assert _signed_in().get("/api/agent/channels").json()["owner_telegram_connected"] is False


def test_an_owner_with_no_agent_is_told_so(body):
    answer = _signed_in("0b9f8e7d-6c5b-4a39-8281-7a6b5c4d3e2f").get("/api/agent/channels")
    assert answer.status_code == 404


def test_a_body_that_cannot_be_reached_is_a_503(body):
    body.down = True
    assert _signed_in().get("/api/agent/channels").status_code == 503


# ── Linking ──────────────────────────────────────────────────────────


def test_a_verified_owner_gets_a_link_for_their_own_telegram_account_only(body, written):
    # Whatever the request says, the account sent is the one linked to the shared bot.
    answer = _signed_in().post("/api/agent/channels/telegram/link", json={"owner_telegram_id": "999999"})
    assert answer.status_code == 200
    assert answer.json() == {"name": "ada", "link": LINK, "expires_at": 1764721800000}
    assert _telegram_calls(body) == [("POST", "/internal/agents/ada/telegram/link", {"owner_telegram_id": OWNER_TG})]
    [receipt] = written
    assert receipt["kind"] == "permission" and receipt["decided_by"] == "you" and receipt["app"] == "telegram"
    assert receipt["source"] == "telegram-link:ada:1764721800000"


@pytest.mark.parametrize("level, status", [(power.VISITOR, 403), (power.OFF, 410)])
def test_a_link_needs_a_verified_owner(body, written, monkeypatch, level, status):
    monkeypatch.setattr(power, "level_of", lambda _user_id: level)
    assert _signed_in().post("/api/agent/channels/telegram/link").status_code == status
    assert _telegram_calls(body) == [] and written == []


@pytest.mark.parametrize("chat", [None, "", "-1009001", "0", "not-a-chat"])
def test_a_link_needs_the_owners_own_telegram_connected_in_a_private_chat(body, written, monkeypatch, chat):
    monkeypatch.setattr(telegram_store, "get_chat_id_for_user", lambda _user_id: chat)
    answer = _signed_in().post("/api/agent/channels/telegram/link")
    assert answer.status_code == 409
    assert answer.json()["detail"] == agent_channels._TELEGRAM_FIRST
    assert _telegram_calls(body) == [] and written == []


@pytest.mark.parametrize(
    "refusal, status, words",
    [
        (httpx.Response(409, json={"error": "already_linked"}), 409, agent_channels._ALREADY_LINKED),
        (httpx.Response(503, json={"error": "not_configured"}), 503, agent_channels._TELEGRAM_OFF),
        (httpx.Response(503, json={"error": "manager_not_ready"}), 503, agent_channels._TELEGRAM_OFF),
        (httpx.Response(503, json={"error": "manager_unavailable"}), 503, agent_channels._TELEGRAM_DOWN),
        (httpx.Response(403, json={"error": "level"}), 403, agent_channels._VERIFY_FIRST),
        (httpx.Response(503, text="<html>"), 503, agent_channels._NOT_STARTED),
    ],
)
def test_each_refusal_of_a_link_is_answered_in_plain_words(body, written, refusal, status, words):
    body.refusal = refusal
    answer = _signed_in().post("/api/agent/channels/telegram/link")
    assert answer.status_code == status
    assert answer.json()["detail"] == words
    assert written == []


# ── Unlinking ────────────────────────────────────────────────────────


def test_unlinking_removes_the_bot_and_writes_a_receipt(body, written):
    body.linked = True
    answer = _signed_in().delete("/api/agent/channels/telegram")
    assert answer.status_code == 200
    assert answer.json() == {"name": "ada", "unlinked": True, "bot_username": "ada_helper_bot"}
    [receipt] = written
    assert receipt["what"] == "Unlinked your agent's Telegram bot @ada_helper_bot"
    assert receipt["kind"] == "permission" and receipt["app"] == "telegram"


def test_unlinking_a_bot_that_is_already_gone_is_not_an_error_and_writes_nothing(body, written):
    answer = _signed_in().delete("/api/agent/channels/telegram")
    assert answer.status_code == 200 and answer.json()["unlinked"] is False
    assert written == []


def test_unlinking_works_while_stopped_or_without_a_level(body, written, monkeypatch):
    # Unlinking only takes power away, so it never asks for a level.
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.VISITOR)
    body.linked = True
    assert _signed_in().delete("/api/agent/channels/telegram").status_code == 200


# ── Slack ──────────────────────────────────────────────────────────


def _slack_calls(body: _Body) -> list[tuple[str, str, dict | None]]:
    return [sent for sent in body.sent if "/slack" in sent[1]]


def test_nobody_signed_in_can_add_or_remove_slack(body, written):
    client = TestClient(_app())
    assert client.post("/api/agent/channels/slack/link").status_code == 401
    assert client.delete("/api/agent/channels/slack").status_code == 401
    assert body.sent == [] and written == []


def test_a_verified_owner_gets_slacks_own_page_for_their_own_agent(body, written):
    answer = _signed_in().post("/api/agent/channels/slack/link", json={"name": "bob"})
    assert answer.status_code == 200
    assert answer.json() == {"name": "ada", "link": SLACK_LINK, "expires_at": 1764721800000}
    assert _slack_calls(body) == [("POST", "/internal/agents/ada/slack/link", {})]
    [receipt] = written
    assert receipt["kind"] == "permission" and receipt["decided_by"] == "you" and receipt["app"] == "slack"
    assert receipt["what"] == "Started adding your agent to Slack"
    assert receipt["source"] == "slack-link:ada:1764721800000"


@pytest.mark.parametrize("level, status", [(power.VISITOR, 403), (power.OFF, 410)])
def test_a_slack_link_needs_a_verified_owner(body, written, monkeypatch, level, status):
    monkeypatch.setattr(power, "level_of", lambda _user_id: level)
    assert _signed_in().post("/api/agent/channels/slack/link").status_code == status
    assert _slack_calls(body) == [] and written == []


@pytest.mark.parametrize(
    "refusal, status, words",
    [
        (httpx.Response(409, json={"error": "already_linked"}), 409, agent_channels._SLACK_ALREADY),
        (httpx.Response(503, json={"error": "not_configured"}), 503, agent_channels._SLACK_OFF),
        (httpx.Response(400, json={"error": "origin_not_https"}), 503, agent_channels._SLACK_OFF),
        (httpx.Response(403, json={"error": "level"}), 403, agent_channels._VERIFY_FIRST_SLACK),
        (httpx.Response(503, text="<html>"), 503, agent_channels._SLACK_NOT_STARTED),
        # Anything but Slack's own authorize page is not handed to the owner.
        (httpx.Response(200, json={"link": "https://evil.example/oauth", "expires_at": 1764721800000}), 503, agent_channels._SLACK_NOT_STARTED),
    ],
)
def test_each_refusal_of_a_slack_link_is_answered_in_plain_words(body, written, refusal, status, words):
    body.channel_refusals = {"slack": refusal}
    answer = _signed_in().post("/api/agent/channels/slack/link")
    assert answer.status_code == status
    assert answer.json()["detail"] == words
    assert written == []


def test_removing_slack_revokes_it_and_writes_a_receipt(body, written):
    body.slack_linked = True
    answer = _signed_in().delete("/api/agent/channels/slack")
    assert answer.status_code == 200
    assert answer.json() == {"name": "ada", "unlinked": True, "team_name": "Ada's Lab"}
    assert _slack_calls(body)[-1] == ("DELETE", "/internal/agents/ada/slack", None)
    [receipt] = written
    assert receipt["what"] == "Removed your agent from the Slack workspace Ada's Lab"
    assert receipt["kind"] == "permission" and receipt["app"] == "slack"


def test_removing_slack_when_it_is_not_there_is_not_an_error_and_works_without_a_level(body, written, monkeypatch):
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.VISITOR)
    answer = _signed_in().delete("/api/agent/channels/slack")
    assert answer.status_code == 200 and answer.json() == {"name": "ada", "unlinked": False, "team_name": None}
    assert written == []
    body.channel_refusals = {"slack": httpx.Response(503, json={"error": "not_configured"})}
    refused = _signed_in().delete("/api/agent/channels/slack")
    assert refused.status_code == 503 and refused.json()["detail"] == agent_channels._SLACK_OFF


def test_what_the_owner_is_told_names_no_vendor_or_model():
    words = [value for key, value in vars(agent_channels).items() if key.startswith("_") and isinstance(value, str) and " " in value]
    assert len(words) >= 8
    for line in words:
        for banned in ("Claude", "Anthropic", "AI-generated", "Zynd", "Cloudflare", "Fly", "Phala", "persona", "Persona"):
            assert banned not in line
