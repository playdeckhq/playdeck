"""
The API's client for an agent's channels in the body (agent/channel_client.py). The body is a fake that stands in for
httpx, so every request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

import httpx
import pytest

import config
from agent import body_client, channel_client

BODY_URL = "https://agents.example"
BODY_KEY = "api-calls-the-body-with-this"
LINK = "https://t.me/newbot/makers_hub_bot/ada_abc234_bot?name=ada"


class _Body:
    """Answers each request with the next of `answers`, keeping every request it was sent."""

    def __init__(self):
        self.sent: list[dict] = []
        self.answers: list[httpx.Response] = []

    def request(self, method, url, json=None, headers=None, timeout=None, follow_redirects=None, **_kwargs):
        self.sent.append(
            {"method": method, "path": url.removeprefix(BODY_URL), "json": json, "headers": headers, "timeout": timeout, "follow": follow_redirects}
        )
        return self.answers.pop(0)


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", BODY_KEY)
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    return fake


@pytest.fixture
def slept(monkeypatch) -> list[float]:
    waits: list[float] = []
    monkeypatch.setattr(channel_client.time, "sleep", waits.append)
    return waits


def test_status_reads_the_bot_with_the_bodys_key_and_never_passes_on_anything_else(body):
    body.answers.append(
        httpx.Response(
            200,
            json={
                "name": "ada",
                "linked": True,
                "bot_id": "7700002",
                "bot_username": "ada_helper_bot",
                "linked_at": 1764720000000,
                "pending_expires_at": None,
                # Anything the body might add later is not handed on.
                "token": "7700002:AAHnot-to-be-passed-on-0123456789",
            },
        )
    )
    assert channel_client.telegram_status("ada") == {
        "linked": True,
        "bot_username": "ada_helper_bot",
        "linked_at": 1764720000000,
        "pending_expires_at": None,
    }
    [sent] = body.sent
    assert sent["method"] == "GET" and sent["path"] == "/internal/agents/ada/telegram"
    assert sent["headers"] == {"Authorization": f"Bearer {BODY_KEY}"}
    assert sent["follow"] is False


def test_status_while_a_link_is_open(body):
    body.answers.append(httpx.Response(200, json={"linked": False, "bot_username": None, "pending_expires_at": 1764721800000}))
    assert channel_client.telegram_status("ada") == {
        "linked": False,
        "bot_username": None,
        "linked_at": None,
        "pending_expires_at": 1764721800000,
    }


@pytest.mark.parametrize("answer", [{"linked": "yes"}, {"linked": True, "bot_username": "x y"}, {}])
def test_a_status_not_in_the_agreed_form_is_not_trusted(body, answer):
    body.answers.append(httpx.Response(200, json=answer))
    with pytest.raises(body_client.BodyUnavailable):
        channel_client.telegram_status("ada")


@pytest.mark.parametrize("code", ["not_configured", "manager_unavailable", "manager_not_ready"])
def test_a_503_with_a_configuration_reason_is_the_bodys_answer(body, code):
    body.answers.append(httpx.Response(503, json={"error": code}))
    with pytest.raises(body_client.BodyRefused) as raised:
        channel_client.telegram_status("ada")
    assert raised.value.code == code and raised.value.status == 503


@pytest.mark.parametrize("answer", [httpx.Response(503, json={"error": "telegram_unavailable"}), httpx.Response(503, text="<html>")])
def test_any_other_503_means_try_again(body, answer):
    body.answers.append(answer)
    with pytest.raises(body_client.BodyUnavailable):
        channel_client.telegram_status("ada")


def test_a_link_carries_the_owners_telegram_account_and_comes_back_checked(body):
    body.answers.append(httpx.Response(200, json={"name": "ada", "link": LINK, "suggested_username": "ada_abc234_bot", "expires_at": 1764721800000}))
    assert channel_client.start_telegram_link("ada", "5550001") == {"link": LINK, "expires_at": 1764721800000}
    [sent] = body.sent
    assert sent["method"] == "POST" and sent["path"] == "/internal/agents/ada/telegram/link"
    assert sent["json"] == {"owner_telegram_id": "5550001"}


@pytest.mark.parametrize("owner", ["", "0123", "-100200", "12a", "1" * 17])
def test_a_link_for_something_that_is_not_a_telegram_account_is_never_sent(body, owner):
    with pytest.raises(ValueError):
        channel_client.start_telegram_link("ada", owner)
    assert body.sent == []


@pytest.mark.parametrize(
    "link",
    [
        "https://evil.example/newbot/makers_hub_bot/ada_abc234_bot?name=ada",
        "https://t.me/newbot/makers_hub_bot/ada_abc234_bot?name=ada&x=1",
        "javascript:alert(1)",
        None,
    ],
)
def test_a_link_that_is_not_a_telegram_newbot_link_is_not_handed_to_the_owner(body, link):
    body.answers.append(httpx.Response(200, json={"link": link, "expires_at": 1764721800000}))
    with pytest.raises(body_client.BodyUnavailable):
        channel_client.start_telegram_link("ada", "5550001")


def test_a_refused_link_keeps_the_bodys_reason(body):
    body.answers.append(httpx.Response(409, json={"error": "already_linked"}))
    with pytest.raises(body_client.BodyRefused) as raised:
        channel_client.start_telegram_link("ada", "5550001")
    assert raised.value.code == "already_linked"


def test_unlink(body):
    body.answers.append(httpx.Response(200, json={"name": "ada", "unlinked": True, "bot_username": "ada_helper_bot", "webhook_removed": True}))
    assert channel_client.unlink_telegram("ada") == {"unlinked": True, "bot_username": "ada_helper_bot", "webhook_removed": True}
    assert body.sent[0]["method"] == "DELETE" and body.sent[0]["path"] == "/internal/agents/ada/telegram"


def test_deliver_sends_to_the_channels_route_with_the_reply_it_answers(body, slept):
    body.answers.append(httpx.Response(200, json={"name": "ada", "sent": True, "parts": 1, "message_ids": [901]}))
    assert channel_client.deliver("ada", "telegram", "5550002", "Hello!", "42") == {"sent": True, "parts": 1}
    [sent] = body.sent
    assert sent["path"] == "/internal/agents/ada/telegram/deliver"
    assert sent["json"] == {"conversation": "5550002", "text": "Hello!", "reply_to": "42"}
    assert sent["timeout"] == 45.0
    assert slept == []


def test_deliver_cuts_a_long_reply_the_way_the_body_counts(body, slept):
    body.answers.append(httpx.Response(200, json={"sent": True, "parts": 2}))
    channel_client.deliver("ada", "telegram", "5550002", "😀" * 6000)
    text = body.sent[0]["json"]["text"]
    assert len(text.encode("utf-16-le")) // 2 <= channel_client.MAX_REPLY_UNITS
    assert text.endswith("…") and text[:-1] == "😀" * len(text[:-1])
    assert "reply_to" not in body.sent[0]["json"]


def test_deliver_waits_once_when_the_bots_queue_is_full_and_nothing_went(body, slept):
    body.answers.append(httpx.Response(429, json={"error": "rate_limited", "retry_after_ms": 4000, "parts_sent": 0}))
    body.answers.append(httpx.Response(200, json={"sent": True, "parts": 1}))
    assert channel_client.deliver("ada", "telegram", "5550002", "Hello!")["sent"] is True
    assert slept == [4.0]
    assert len(body.sent) == 2


@pytest.mark.parametrize(
    "answer",
    [
        # Part of the reply went: sending it again would repeat that part.
        {"error": "telegram_rate_limited", "retry_after_ms": 3000, "parts_sent": 1},
        # Too long to wait in a turn.
        {"error": "rate_limited", "retry_after_ms": 60_000, "parts_sent": 0},
        {"error": "cap", "retry_after_ms": 1000, "parts_sent": 0},
    ],
)
def test_deliver_does_not_try_again_when_it_would_repeat_or_wait_too_long(body, slept, answer):
    body.answers.append(httpx.Response(429, json=answer))
    with pytest.raises(body_client.BodyRefused):
        channel_client.deliver("ada", "telegram", "5550002", "Hello!")
    assert slept == [] and len(body.sent) == 1


@pytest.mark.parametrize(
    "args",
    [
        ("ada", "email", "5550002", "hi", None),
        ("ada", "telegram", "chat id", "hi", None),
        ("ada", "telegram", "5550002", "   ", None),
        ("ada", "telegram", "5550002", "hi", "../42"),
        ("Not A Name", "telegram", "5550002", "hi", None),
    ],
)
def test_deliver_refuses_what_is_not_in_the_agreed_form_before_sending(body, args):
    with pytest.raises(ValueError):
        channel_client.deliver(*args)
    assert body.sent == []


def test_a_delivery_the_body_did_not_confirm_is_not_trusted(body):
    body.answers.append(httpx.Response(200, json={"sent": False}))
    with pytest.raises(body_client.BodyUnavailable):
        channel_client.deliver("ada", "telegram", "5550002", "Hello!")


# ── Discord and Slack ────────────────────────────────────────────────

DISCORD_INSTALL = "https://discord.com/oauth2/authorize?client_id=1300000000000000001&scope=applications.commands&integration_type=0"
SLACK_LINK = (
    "https://slack.com/oauth/v2/authorize?client_id=1111111111.2222222222&scope=app_mentions%3Aread%2Cim%3Ahistory"
    "%2Cchat%3Awrite&redirect_uri=https%3A%2F%2Fagents.example%2Fslack%2Foauth%2Fcallback&state=ada.abc_DEF-123"
)


def test_discord_status_gives_the_command_and_discords_own_install_link(body):
    body.answers.append(httpx.Response(200, json={"name": "ada", "available": True, "command": "/ask", "install_url": DISCORD_INSTALL}))
    assert channel_client.discord_status("ada") == {"command": "/ask", "install_url": DISCORD_INSTALL}
    [sent] = body.sent
    assert sent["method"] == "GET" and sent["path"] == "/internal/agents/ada/discord"
    assert sent["headers"] == {"Authorization": f"Bearer {BODY_KEY}"} and sent["follow"] is False


@pytest.mark.parametrize(
    "answer",
    [
        {"available": True, "command": "/ask", "install_url": "https://discord.com.evil.example/oauth2/authorize?client_id=1"},
        {"available": True, "command": "/ask", "install_url": f"{DISCORD_INSTALL}&permissions=8"},
        {"available": True, "command": "/admin", "install_url": DISCORD_INSTALL},
        {"available": False, "command": "/ask", "install_url": DISCORD_INSTALL},
    ],
)
def test_a_discord_status_not_in_the_agreed_form_is_not_trusted(body, answer):
    body.answers.append(httpx.Response(200, json=answer))
    with pytest.raises(body_client.BodyUnavailable):
        channel_client.discord_status("ada")


def test_slack_status_names_the_workspace_and_never_passes_on_a_token(body):
    body.answers.append(
        httpx.Response(
            200,
            json={
                "name": "ada",
                "linked": True,
                "team_id": "T0TEAM0001",
                "team_name": "Ada's Lab",
                "linked_at": 1764720000000,
                "pending_expires_at": None,
                "token": "xoxb-not-to-be-passed-on",
            },
        )
    )
    assert channel_client.slack_status("ada") == {
        "linked": True,
        "team_name": "Ada's Lab",
        "linked_at": 1764720000000,
        "pending_expires_at": None,
    }
    assert body.sent[0]["path"] == "/internal/agents/ada/slack"
    body.answers.append(httpx.Response(200, json={"linked": False, "team_id": None, "pending_expires_at": 1764721800000}))
    assert channel_client.slack_status("ada") == {
        "linked": False,
        "team_name": None,
        "linked_at": None,
        "pending_expires_at": 1764721800000,
    }


@pytest.mark.parametrize("answer", [{"linked": "yes"}, {"linked": True, "team_id": "../t"}, {"linked": True}])
def test_a_slack_status_not_in_the_agreed_form_is_not_trusted(body, answer):
    body.answers.append(httpx.Response(200, json=answer))
    with pytest.raises(body_client.BodyUnavailable):
        channel_client.slack_status("ada")


def test_a_workspace_name_not_in_the_bodys_form_is_dropped(body):
    body.answers.append(httpx.Response(200, json={"linked": True, "team_id": "T0TEAM0001", "team_name": "x" * 65}))
    assert channel_client.slack_status("ada")["team_name"] is None


def test_a_slack_link_comes_back_only_when_it_is_slacks_own_page(body):
    body.answers.append(httpx.Response(200, json={"name": "ada", "link": SLACK_LINK, "expires_at": 1764721800000}))
    assert channel_client.start_slack_link("ada") == {"link": SLACK_LINK, "expires_at": 1764721800000}
    assert body.sent[0]["method"] == "POST" and body.sent[0]["path"] == "/internal/agents/ada/slack/link"
    for link in ["https://slack.com.evil.example/oauth/v2/authorize?x=1", "https://slack.com/oauth/v2/authorize?a=<b>", "javascript:alert(1)"]:
        body.answers.append(httpx.Response(200, json={"link": link, "expires_at": 1764721800000}))
        with pytest.raises(body_client.BodyUnavailable):
            channel_client.start_slack_link("ada")


@pytest.mark.parametrize("code", ["not_configured", "already_linked", "origin_not_https"])
def test_a_refused_slack_link_keeps_the_bodys_reason(body, code):
    body.answers.append(httpx.Response(503 if code == "not_configured" else 409, json={"error": code}))
    with pytest.raises(body_client.BodyRefused) as raised:
        channel_client.start_slack_link("ada")
    assert raised.value.code == code


def test_unlink_slack(body):
    body.answers.append(httpx.Response(200, json={"name": "ada", "unlinked": True, "team_name": "Ada's Lab", "revoked": True}))
    assert channel_client.unlink_slack("ada") == {"unlinked": True, "team_name": "Ada's Lab", "revoked": True}
    assert body.sent[0]["method"] == "DELETE" and body.sent[0]["path"] == "/internal/agents/ada/slack"


def test_deliver_cuts_a_discord_answer_to_one_message(body, slept):
    body.answers.append(httpx.Response(200, json={"name": "ada", "sent": True, "parts": 1}))
    channel_client.deliver("ada", "discord", "1310000000000000001", "word " * 1000, "1310000000000000001")
    [sent] = body.sent
    assert sent["path"] == "/internal/agents/ada/discord/deliver"
    assert len(sent["json"]["text"].encode("utf-16-le")) // 2 <= 2000
    assert sent["json"]["text"].endswith("…")


@pytest.mark.parametrize("channel, code", [("discord", "discord_rate_limited"), ("slack", "slack_rate_limited")])
def test_deliver_waits_once_for_discord_and_slack_rate_limits(body, slept, channel, code):
    body.answers.append(httpx.Response(429, json={"error": code, "retry_after_ms": 2000, "parts_sent": 0}))
    body.answers.append(httpx.Response(200, json={"sent": True, "parts": 1}))
    assert channel_client.deliver("ada", channel, "C0CHANNEL1:1765000000.000100", "Hello!")["sent"] is True
    assert slept == [2.0]
