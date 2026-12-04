"""
The API's client for an agent's channels in the body (BUILD-PLAN-COMPUTER.md, section 4.10): the agent's own Telegram
bot, the shared Discord application's /ask, and the shared Slack app in one workspace.

    telegram_status(name)                    GET    /internal/agents/:name/telegram
    start_telegram_link(name, owner_id)      POST   /internal/agents/:name/telegram/link
    unlink_telegram(name)                    DELETE /internal/agents/:name/telegram
    discord_status(name)                     GET    /internal/agents/:name/discord
    slack_status(name)                       GET    /internal/agents/:name/slack
    start_slack_link(name)                   POST   /internal/agents/:name/slack/link
    unlink_slack(name)                       DELETE /internal/agents/:name/slack
    deliver(name, channel, conversation, text, reply_to)
                                             POST   /internal/agents/:name/<channel>/deliver

Every call goes through agent/body_client.py's request helper, so it carries AGENTS_BODY_KEY, follows no redirect and
raises the same errors (NoAgent, BodyRefused and its kinds, BodyUnavailable). One difference: the channel routes answer
503 with a reason when the channel is not set up in the body or Telegram's manager bot cannot be used. Those are the
body's answer, not a body that is down, so they come back as BodyRefused with that reason (CONFIG_REFUSALS) and a route
can tell the owner what they mean.

No token (a bot's, a Slack install's, a Discord interaction's) ever comes back from the body; nothing here could pass
one on.
"""

from __future__ import annotations

import logging
import re
import time

import httpx

from agent import body_client

logger = logging.getLogger(__name__)

CHANNELS = ("telegram", "discord", "slack")

NOT_CONFIGURED = "not_configured"
# The body's 503s that are an answer, not an outage (services/agents/src/telegram.ts): Telegram is not set up in the
# body, the manager bot cannot be reached, or Bot Management Mode is off for it. Asking again at once changes nothing.
CONFIG_REFUSALS = frozenset({NOT_CONFIGURED, "manager_unavailable", "manager_not_ready"})

# A link asks Telegram for the manager bot's getMe, and an unlink removes the bot's webhook; the body waits at most
# 10 s for Telegram (src/telegram-api.ts, TELEGRAM_TIMEOUT_MS), so 15 s covers it and the body's own work.
_TELEGRAM_CALL_SECONDS = 15.0
# A delivery may wait up to 10 s for its turn, then sends up to four messages 3 s apart, each waiting at most 10 s on
# Telegram (src/channels.ts, MAX_SEND_WAIT_MS, SEND_GAP_MS, MAX_PARTS).
_DELIVER_SECONDS = 45.0
# The body's longest delivery is three full Telegram messages, counted in UTF-16 units (src/channels.ts,
# MAX_DELIVER_UNITS). Replies are cut shorter than that here, so a long answer still reads as a few messages.
MAX_REPLY_UNITS = 8000
# A Discord answer is one message of at most 2000 characters (src/discord-channel.ts, DISCORD_CONTENT_UNITS); cut here
# so the "…" falls where this side chooses. Slack posts one message too, and takes the same 8000 as Telegram.
_REPLY_UNITS = {"telegram": MAX_REPLY_UNITS, "discord": 2000, "slack": MAX_REPLY_UNITS}
# When the bot's send queue is full the body says how long to wait. Waited for once, if it is this short.
_MAX_RATE_WAIT_MS = 15_000
_RATE_LIMITED = frozenset({"rate_limited", "telegram_rate_limited", "discord_rate_limited", "slack_rate_limited"})
# Reading a Discord or Slack status and starting a Slack link touch no outside service; unlinking Slack calls
# auth.revoke, which the body waits on at most 10 s (src/slack-api.ts, SLACK_TIMEOUT_MS).
_CHANNEL_CALL_SECONDS = 15.0

# A Telegram user id as the body takes the owner's: a positive whole number with no leading zero, at most 16 digits.
_TELEGRAM_USER_ID = re.compile(r"[1-9][0-9]{0,15}")
# A conversation or message id as the channel event contract carries it: letters, digits and "_ . : -", at most 128.
_CHANNEL_REF = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
# A Telegram bot username: a letter, then letters, digits and "_", 5 to 32 characters.
_BOT_USERNAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{4,31}")
# The newbot link the body builds: https://t.me/newbot/<manager>/<suggested username>, then ?name=<agent's name>.
_NEWBOT_LINK = re.compile(r"https://t\.me/newbot/[A-Za-z][A-Za-z0-9_]{4,31}/[a-z][a-z0-9_]{4,31}\?name=[a-z0-9-]{3,30}")
# The link that adds the Discord application to a server, exactly as the body builds it: Discord's OAuth2 page for one
# application id (a snowflake), its commands only, as a server install.
_DISCORD_INSTALL_LINK = re.compile(
    r"https://discord\.com/oauth2/authorize\?client_id=[1-9][0-9]{0,19}&scope=applications\.commands&integration_type=0"
)
# Slack's OAuth v2 authorize page followed by a query of URL-encoded characters only (letters, digits, "%", "&", "=",
# "+", ".", "_", "~", "-"), so nothing but Slack's own page can be handed to the owner.
_SLACK_AUTHORIZE_LINK = re.compile(r"https://slack\.com/oauth/v2/authorize\?[A-Za-z0-9%&=+._~-]{1,2000}")
# A Slack workspace id: capitals and digits.
_SLACK_TEAM_ID = re.compile(r"[A-Z0-9]{2,32}")
# The body cleans a workspace's name and cuts it to 64 characters (src/channels.ts, cleanDisplayName).
_MAX_TEAM_NAME_CHARS = 64


def telegram_status(name: str) -> dict:
    """Whether the agent has its own Telegram bot, the bot's username, and an open link's end. Never the token."""
    asked = f"describe the Telegram bot of {name}"
    answer = _answer(body_client._send("GET", _path(name, "telegram"), timeout=_TELEGRAM_CALL_SECONDS), asked)
    linked = answer.get("linked")
    username = answer.get("bot_username")
    if not isinstance(linked, bool) or (linked and not _is_username(username)):
        raise body_client.BodyUnavailable(f"The agents' body did not answer as agreed when asked to {asked}.")
    return {
        "linked": linked,
        "bot_username": username if linked else None,
        "linked_at": _moment(answer.get("linked_at")) if linked else None,
        "pending_expires_at": _moment(answer.get("pending_expires_at")) if not linked else None,
    }


def start_telegram_link(name: str, owner_telegram_id: str) -> dict:
    """
    Start a link: the body answers with the newbot link the owner opens in Telegram. Only the Telegram account
    `owner_telegram_id` (the owner's own, as linked to the shared bot) can complete it.
    """
    if not isinstance(owner_telegram_id, str) or not _TELEGRAM_USER_ID.fullmatch(owner_telegram_id):
        raise ValueError("not a Telegram user id")
    asked = f"start a Telegram link for {name}"
    response = body_client._send(
        "POST", _path(name, "telegram/link"), {"owner_telegram_id": owner_telegram_id}, timeout=_TELEGRAM_CALL_SECONDS
    )
    answer = _answer(response, asked)
    link = answer.get("link")
    expires_at = _moment(answer.get("expires_at"))
    if not isinstance(link, str) or not _NEWBOT_LINK.fullmatch(link) or expires_at is None:
        raise body_client.BodyUnavailable(f"The agents' body did not answer with a link when asked to {asked}.")
    return {"link": link, "expires_at": expires_at}


def unlink_telegram(name: str) -> dict:
    """Remove the agent's Telegram bot: its webhook goes, and the body forgets its token."""
    asked = f"unlink the Telegram bot of {name}"
    answer = _answer(body_client._send("DELETE", _path(name, "telegram"), timeout=_TELEGRAM_CALL_SECONDS), asked)
    unlinked = answer.get("unlinked")
    username = answer.get("bot_username")
    if not isinstance(unlinked, bool):
        raise body_client.BodyUnavailable(f"The agents' body did not answer as agreed when asked to {asked}.")
    return {
        "unlinked": unlinked,
        "bot_username": username if _is_username(username) else None,
        "webhook_removed": answer.get("webhook_removed") is True,
    }


def discord_status(name: str) -> dict:
    """How people ask the agent on Discord, and the link that adds the application to a server. Never a token."""
    asked = f"describe Discord for {name}"
    answer = _answer(body_client._send("GET", _path(name, "discord"), timeout=_CHANNEL_CALL_SECONDS), asked)
    command = answer.get("command")
    install_url = answer.get("install_url")
    if answer.get("available") is not True or command != "/ask":
        raise body_client.BodyUnavailable(f"The agents' body did not answer as agreed when asked to {asked}.")
    if not isinstance(install_url, str) or not _DISCORD_INSTALL_LINK.fullmatch(install_url):
        raise body_client.BodyUnavailable(f"The agents' body did not answer with a Discord link when asked to {asked}.")
    return {"command": command, "install_url": install_url}


def slack_status(name: str) -> dict:
    """Whether the agent is in a Slack workspace, the workspace's name, and an open link's end. Never the token."""
    asked = f"describe Slack for {name}"
    answer = _answer(body_client._send("GET", _path(name, "slack"), timeout=_CHANNEL_CALL_SECONDS), asked)
    linked = answer.get("linked")
    team_id = answer.get("team_id")
    team_ok = isinstance(team_id, str) and _SLACK_TEAM_ID.fullmatch(team_id) is not None
    if not isinstance(linked, bool) or (linked and not team_ok):
        raise body_client.BodyUnavailable(f"The agents' body did not answer as agreed when asked to {asked}.")
    return {
        "linked": linked,
        "team_name": _team_name(answer.get("team_name")) if linked else None,
        "linked_at": _moment(answer.get("linked_at")) if linked else None,
        "pending_expires_at": _moment(answer.get("pending_expires_at")) if not linked else None,
    }


def start_slack_link(name: str) -> dict:
    """Start adding the agent to a Slack workspace: the body answers with Slack's authorize link, single use."""
    asked = f"start a Slack link for {name}"
    answer = _answer(body_client._send("POST", _path(name, "slack/link"), {}, timeout=_CHANNEL_CALL_SECONDS), asked)
    link = answer.get("link")
    expires_at = _moment(answer.get("expires_at"))
    if not isinstance(link, str) or not _SLACK_AUTHORIZE_LINK.fullmatch(link) or expires_at is None:
        raise body_client.BodyUnavailable(f"The agents' body did not answer with a link when asked to {asked}.")
    return {"link": link, "expires_at": expires_at}


def unlink_slack(name: str) -> dict:
    """Take the agent out of its Slack workspace: the body revokes the token with Slack, then forgets it."""
    asked = f"unlink Slack for {name}"
    answer = _answer(body_client._send("DELETE", _path(name, "slack"), timeout=_CHANNEL_CALL_SECONDS), asked)
    unlinked = answer.get("unlinked")
    if not isinstance(unlinked, bool):
        raise body_client.BodyUnavailable(f"The agents' body did not answer as agreed when asked to {asked}.")
    return {
        "unlinked": unlinked,
        "team_name": _team_name(answer.get("team_name")),
        "revoked": answer.get("revoked") is True,
    }


def deliver(name: str, channel: str, conversation: str, text: str, reply_to: str | None = None) -> dict:
    """
    Send the agent's reply into one conversation of one of its channels. Blocking: call it off the event loop.

    The body sends only to a conversation that wrote to the agent lately (on Discord, a question whose 15 minutes are
    not over), splits long Telegram text and keeps to each channel's rate (src/channels.ts, src/discord-channel.ts,
    src/slack-channel.ts). When the queue is full and nothing was sent, this waits as long as the body says, once, if
    that is at most 15 s.
    """
    if channel not in CHANNELS:
        raise ValueError("not a channel")
    if not isinstance(conversation, str) or not _CHANNEL_REF.fullmatch(conversation):
        raise ValueError("not a conversation id")
    if reply_to is not None and (not isinstance(reply_to, str) or not _CHANNEL_REF.fullmatch(reply_to)):
        raise ValueError("not a message id")
    body = clip_reply(text, _REPLY_UNITS[channel])
    if not body.strip():
        raise ValueError("nothing to send")
    payload: dict = {"conversation": conversation, "text": body}
    if reply_to is not None:
        payload["reply_to"] = reply_to
    asked = f"deliver a {channel} reply for {name}"
    try:
        return _send_reply(name, channel, payload, asked)
    except body_client.BodyRefused as error:
        wait_ms = _rate_wait_ms(error)
        if wait_ms is None:
            raise
        logger.info("[channel_client] %s: %s queue full, waiting %d ms once", name, channel, wait_ms)
        time.sleep(wait_ms / 1000)
        return _send_reply(name, channel, payload, asked)


def clip_reply(text: str, limit: int = MAX_REPLY_UNITS) -> str:
    """`text` cut to `limit` UTF-16 units, the way the body counts, never inside a character."""
    if _utf16_units(text) <= limit:
        return text
    kept: list[str] = []
    used = 1  # the "…" that ends a cut reply
    for character in text:
        size = _utf16_units(character)
        if used + size > limit:
            break
        kept.append(character)
        used += size
    return "".join(kept).rstrip() + "…"


def _send_reply(name: str, channel: str, payload: dict, asked: str) -> dict:
    response = body_client._send("POST", _path(name, f"{channel}/deliver"), payload, timeout=_DELIVER_SECONDS)
    answer = _answer(response, asked)
    if answer.get("sent") is not True:
        raise body_client.BodyUnavailable(f"The agents' body did not say it sent when asked to {asked}.")
    parts = answer.get("parts")
    return {"sent": True, "parts": parts if isinstance(parts, int) and not isinstance(parts, bool) else None}


def _rate_wait_ms(error: body_client.BodyRefused) -> int | None:
    """How long to wait before the one retry, or None when it is not worth one."""
    if error.status != 429 or error.code not in _RATE_LIMITED:
        return None
    # Some of the reply went out already: sending it all again would repeat those messages.
    if error.answer.get("parts_sent") != 0:
        return None
    wait = error.answer.get("retry_after_ms")
    if not isinstance(wait, int) or isinstance(wait, bool) or not 0 <= wait <= _MAX_RATE_WAIT_MS:
        return None
    return wait


def _answer(response: httpx.Response, asked: str) -> dict:
    """body_client's reading of an answer, except that a 503 with a configuration reason is a refusal."""
    if response.status_code == 503:
        code = _error_code(response)
        if code in CONFIG_REFUSALS:
            raise body_client.BodyRefused(503, code, {"error": code}, asked)
    return body_client._answer(response, asked)


def _error_code(response: httpx.Response) -> str | None:
    try:
        answer = response.json()
    except ValueError:
        return None
    code = answer.get("error") if isinstance(answer, dict) else None
    return code if isinstance(code, str) else None


def _path(name: str, rest: str) -> str:
    return f"/internal/agents/{body_client._segment(name)}/{rest}"


def _is_username(value: object) -> bool:
    return isinstance(value, str) and bool(_BOT_USERNAME.fullmatch(value))


def _team_name(value: object) -> str | None:
    """A workspace's name as the body cleaned it, or None when there is none or it is not in that form."""
    if not isinstance(value, str) or not value.strip() or len(value) > _MAX_TEAM_NAME_CHARS or "\x00" in value:
        return None
    return value


def _moment(value: object) -> int | None:
    """A moment in Unix milliseconds, as the body writes them."""
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def _utf16_units(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2
