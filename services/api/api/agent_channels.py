"""
The owner's channels for their agent (BUILD-PLAN-COMPUTER.md, section 4.10).

    GET    /api/agent/channels                  which channels the agent has: its own Telegram bot, linked or not;
                                                Discord's /ask and the link that adds the app to a server; Slack,
                                                in a workspace or not
    POST   /api/agent/channels/telegram/link    a link the owner opens in Telegram to make the agent's own bot
    DELETE /api/agent/channels/telegram         unlink the bot: its webhook goes and the body forgets its token
    POST   /api/agent/channels/slack/link       a link the owner opens to add the app to one Slack workspace
    DELETE /api/agent/channels/slack            take the agent out of Slack: the token is revoked and forgotten

The body keeps every channel (services/agents/src/channels.ts). A Telegram link is made through Telegram's Managed
Bots: the owner opens the link, confirms in Telegram, and the new bot is the agent's. Only the Telegram account the
owner linked to the shared bot can complete it, so this asks for that account first. Discord needs nothing from the
owner: anyone in a server that added the shared application asks with /ask. A Slack link is Slack's own OAuth page;
one workspace belongs to one agent at a time. On Discord and Slack everyone, the owner too, gets public answers only.

Every route acts on the signed-in owner's own agent, which the body's directory names, never one named in the request;
each refusal is answered in plain words (agent_body.ask_body), and a receipt is written for a link started and a
channel unlinked.
"""

from __future__ import annotations

import re
from collections.abc import Callable

from fastapi import APIRouter, Depends, HTTPException

from agent import body_client, channel_client, power, receipts
from api.agent_body import ask_body, own_agent_name, require_body
from api.auth import get_current_user
from services import telegram_store

router = APIRouter()

# A Telegram user id, used with fullmatch: a positive whole number with no leading zero. The shared bot keeps the
# owner's private chat id, which is their own user id; a group's id is negative, so it never matches.
_TELEGRAM_USER_ID = re.compile(r"[1-9][0-9]{0,15}")

_VERIFY_FIRST = "Verify yourself as the owner first. A Telegram bot for your agent needs a verified owner."
_SWITCHED_OFF = "Your agent is switched off for good, so it can take no new channels."
_TELEGRAM_FIRST = (
    "Connect your own Telegram on the Vault page first. Only that Telegram account can make your agent's bot."
)
_ALREADY_LINKED = "Your agent already has a Telegram bot. Unlink it first to make a new one."
_TELEGRAM_OFF = "Telegram bots for agents are not switched on here yet."
_TELEGRAM_DOWN = "Telegram could not be reached just now, so nothing changed. Try again in a minute."
_SETTING_UP = "Your agent is still being set up. Try again in a minute."
_NOT_STARTED = "Your Telegram link could not be made just now. Try again in a minute."
_VERIFY_FIRST_SLACK = "Verify yourself as the owner first. Adding your agent to Slack needs a verified owner."
_SLACK_ALREADY = "Your agent is already in a Slack workspace. Remove it there first to add it to another."
_SLACK_OFF = "Slack for agents is not switched on here yet."
_SLACK_NOT_STARTED = "Your Slack link could not be made just now. Try again in a minute."

# The body's reasons (services/agents/src/telegram.ts) beyond the ones every owner route shares (agent_body.ask_body:
# not ready, off, stopped). The owner's Telegram account is checked here first, so owner_telegram_id_invalid means the
# two sides disagree on its form; the owner is still told what to do.
_LINK_REFUSALS = {
    "already_linked": (409, _ALREADY_LINKED),
    "owner_telegram_id_invalid": (409, _TELEGRAM_FIRST),
    "level": (403, _VERIFY_FIRST),
    channel_client.NOT_CONFIGURED: (503, _TELEGRAM_OFF),
    "manager_not_ready": (503, _TELEGRAM_OFF),
    "manager_unavailable": (503, _TELEGRAM_DOWN),
}
# Reading and unlinking need no level: unlinking only ever takes power away, so it works while the agent is stopped.
# An agent switched off for good is not found here at all (own_agent_name names live agents only); the body removes
# its bot itself instead (services/agents/src/telegram.ts, droppedForGood and removeBotOfOffAgent).
_READ_REFUSALS = {"not_ready": (409, _SETTING_UP)}
_UNLINK_REFUSALS = {"not_ready": (409, _SETTING_UP), channel_client.NOT_CONFIGURED: (503, _TELEGRAM_OFF)}
# The body's reasons for Slack (services/agents/src/slack.ts). origin_not_https means the body was reached on an
# address Slack would not send the owner back to: a setup fault, so the owner hears that Slack is not on yet.
_SLACK_LINK_REFUSALS = {
    "already_linked": (409, _SLACK_ALREADY),
    "level": (403, _VERIFY_FIRST_SLACK),
    channel_client.NOT_CONFIGURED: (503, _SLACK_OFF),
    "origin_not_https": (503, _SLACK_OFF),
}
_SLACK_UNLINK_REFUSALS = {"not_ready": (409, _SETTING_UP), channel_client.NOT_CONFIGURED: (503, _SLACK_OFF)}

_NOT_AVAILABLE = {"available": False, "linked": False, "bot_username": None, "linked_at": None, "pending_expires_at": None}
_DISCORD_NOT_AVAILABLE = {"available": False, "command": None, "install_url": None}
_SLACK_NOT_AVAILABLE = {
    "available": False,
    "linked": False,
    "team_name": None,
    "linked_at": None,
    "pending_expires_at": None,
}


@router.get("/channels")
def list_channels(user: dict = Depends(get_current_user)) -> dict:
    """The agent's channels, and whether the owner's own Telegram is connected so they can make its bot."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    status = ask_body(lambda: _telegram_status(name), user_id, "read their channels", refusals=_READ_REFUSALS)
    telegram = _NOT_AVAILABLE if status is None else {"available": True, **status}
    discord = ask_body(
        lambda: _optional(channel_client.discord_status, name), user_id, "read their channels", refusals=_READ_REFUSALS
    )
    slack = ask_body(
        lambda: _optional(channel_client.slack_status, name), user_id, "read their channels", refusals=_READ_REFUSALS
    )
    return {
        "name": name,
        "telegram": telegram,
        "owner_telegram_connected": owner_telegram_id(user_id) is not None,
        "discord": _DISCORD_NOT_AVAILABLE if discord is None else {"available": True, **discord},
        "slack": _SLACK_NOT_AVAILABLE if slack is None else {"available": True, **slack},
    }


@router.post("/channels/telegram/link")
def start_telegram_link(user: dict = Depends(get_current_user)) -> dict:
    """A link to make the agent's own Telegram bot. Only a verified owner's agent gets one."""
    user_id = user["id"]
    require_body()
    level = power.level_of(user_id)
    if level == power.OFF:
        raise HTTPException(status_code=410, detail=_SWITCHED_OFF)
    if level not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=403, detail=_VERIFY_FIRST)
    owner = owner_telegram_id(user_id)
    if owner is None:
        raise HTTPException(status_code=409, detail=_TELEGRAM_FIRST)
    name = own_agent_name(user_id)
    link = ask_body(
        lambda: channel_client.start_telegram_link(name, owner),
        user_id,
        "start a Telegram link",
        refusals=_LINK_REFUSALS,
        unreachable=_NOT_STARTED,
    )
    # A link runs out at its own moment, so the source is this link's alone.
    receipts.record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what="Started making a Telegram bot for your agent",
        detail="asked for a link to make your agent's own Telegram bot",
        app="telegram",
        source=f"telegram-link:{name}:{link['expires_at']}",
    )
    return {"name": name, "link": link["link"], "expires_at": link["expires_at"]}


@router.delete("/channels/telegram")
def unlink_telegram(user: dict = Depends(get_current_user)) -> dict:
    """Unlink the agent's Telegram bot. Unlinking one that is already gone is not an error."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    outcome = ask_body(
        lambda: channel_client.unlink_telegram(name), user_id, "unlink their Telegram bot", refusals=_UNLINK_REFUSALS
    )
    if outcome["unlinked"]:
        username = outcome["bot_username"]
        receipts.record(
            user_id,
            kind="permission",
            decided_by="you",
            outcome="done",
            what=f"Unlinked your agent's Telegram bot @{username}" if username else "Unlinked your agent's Telegram bot",
            detail="removed your agent's own Telegram bot",
            app="telegram",
        )
    return {"name": name, "unlinked": outcome["unlinked"], "bot_username": outcome["bot_username"]}


@router.post("/channels/slack/link")
def start_slack_link(user: dict = Depends(get_current_user)) -> dict:
    """Slack's own page to add the agent to one workspace. Only a verified owner's agent gets one."""
    user_id = user["id"]
    require_body()
    level = power.level_of(user_id)
    if level == power.OFF:
        raise HTTPException(status_code=410, detail=_SWITCHED_OFF)
    if level not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=403, detail=_VERIFY_FIRST_SLACK)
    name = own_agent_name(user_id)
    link = ask_body(
        lambda: channel_client.start_slack_link(name),
        user_id,
        "start a Slack link",
        refusals=_SLACK_LINK_REFUSALS,
        unreachable=_SLACK_NOT_STARTED,
    )
    receipts.record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what="Started adding your agent to Slack",
        detail="asked for a link to add your agent to a Slack workspace",
        app="slack",
        source=f"slack-link:{name}:{link['expires_at']}",
    )
    return {"name": name, "link": link["link"], "expires_at": link["expires_at"]}


@router.delete("/channels/slack")
def unlink_slack(user: dict = Depends(get_current_user)) -> dict:
    """Take the agent out of its Slack workspace. Unlinking when it is in none is not an error."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    outcome = ask_body(
        lambda: channel_client.unlink_slack(name), user_id, "unlink Slack", refusals=_SLACK_UNLINK_REFUSALS
    )
    if outcome["unlinked"]:
        team = outcome["team_name"]
        receipts.record(
            user_id,
            kind="permission",
            decided_by="you",
            outcome="done",
            what=f"Removed your agent from the Slack workspace {team}" if team else "Removed your agent from Slack",
            detail="removed your agent from Slack",
            app="slack",
        )
    return {"name": name, "unlinked": outcome["unlinked"], "team_name": outcome["team_name"]}


def owner_telegram_id(user_id: str) -> str | None:
    """The owner's own Telegram account, as linked to the shared bot in a private chat, or None."""
    linked = telegram_store.get_chat_id_for_user(user_id)
    chat = str(linked) if linked is not None else ""
    return chat if _TELEGRAM_USER_ID.fullmatch(chat) else None


def _telegram_status(name: str) -> dict | None:
    """The bot's status, or None when Telegram is not set up in the body."""
    try:
        return channel_client.telegram_status(name)
    except body_client.BodyRefused as error:
        if error.code == channel_client.NOT_CONFIGURED:
            return None
        raise


def _optional(read: Callable[[str], dict], name: str) -> dict | None:
    """
    A Discord or Slack status, or None when that channel is not set up in the body. A body from before these channels
    has no such route and answers 404; the Telegram read just before found the agent, so a 404 here is that, not a
    missing agent.
    """
    try:
        return read(name)
    except body_client.NoAgent:
        return None
    except body_client.BodyRefused as error:
        if error.code == channel_client.NOT_CONFIGURED:
            return None
        raise
