"""
The persona's tool for messaging any A2A agent from its card (agent/a2a_outbound.py).

For the owner's own chat only: it must never be on an external allowlist, since it speaks as the
owner. Even in the owner's chat it sends nothing by itself. The first call reads the agent's card
and stages the message as an approval; the owner's yes (in the app or on Telegram) runs this tool
again with the staged arguments, and only then is the message sent.

The second run is told apart from the first by a release key: random, made when the message is
staged, kept only on the approval row, and never shown to the model. So nothing the model reads,
including another agent's answer, can make it send without the owner. The key opens only a row the
owner has just approved and whose result is not written yet: api/approvals.decide_approval claims
the row as approved before it runs the tool, and writes the result after, so the key sends once.
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import secrets
from urllib.parse import urlsplit

import config
from agent import a2a_outbound
from agent.a2a import open_client

logger = logging.getLogger(__name__)

TOOL_NAME = "message_a2a_agent"
# How much of the message the approval card quotes.
_PREVIEW_CHARS = 120


def _released(user_id: str, release_key: str) -> dict | None:
    """The owner's approval this release key was made for, approved and not yet run, or None."""
    rows = (
        config.get_supabase()
        .table("pending_approvals")
        .select("id,tool_args")
        .eq("user_id", user_id)
        .eq("tool_name", TOOL_NAME)
        .eq("status", "approved")
        .is_("result", "null")
        .execute()
        .data
        or []
    )
    for row in rows:
        stored = (row.get("tool_args") or {}).get("release_key")
        if isinstance(stored, str) and hmac.compare_digest(stored.encode(), release_key.encode()):
            return row
    return None


def _who(target: a2a_outbound.Target) -> str:
    """Who the approval card says stands behind the agent, in the owner's words."""
    if target.peer is not None:
        return "a known agent of yours"
    return "an agent whose owner is not verified"


def stage(user_id: str, target: a2a_outbound.Target, text: str, conversation_id: str = "") -> dict:
    """Stage a message as the owner's approval. Nothing is sent until they approve it."""
    preview = text if len(text) <= _PREVIEW_CHARS else text[: _PREVIEW_CHARS - 1] + "…"
    host = urlsplit(target.card.endpoint).hostname
    trust = _who(target)
    summary = f"Send a message to {target.card.name} ({host}), {trust}: “{preview}”"
    thread_id = conversation_id.split(":", 1)[1] if conversation_id.startswith("thread:") else None
    row = (
        config.get_supabase()
        .table("pending_approvals")
        .insert({
            "user_id": user_id,
            "thread_id": thread_id,
            "tool_name": TOOL_NAME,
            "tool_args": {"user_id": user_id, "card_url": target.card.card_url, "text": text, "release_key": secrets.token_urlsafe(32)},
            "summary": summary,
            "status": "pending",
        })
        .execute()
    )
    approval_id = row.data[0]["id"] if row.data else None
    # Imported here: the Telegram module pulls in the bot client, which only this path needs.
    from services.telegram_notify import push_approval

    push_approval(user_id, approval_id)
    return {"approval_id": approval_id, "summary": summary}


def message_a2a_agent(card_url: str, text: str, user_id: str = "", conversation_id: str = "", release_key: str = "") -> dict:
    """
    Message any A2A agent (outside Playdeck too) from its card address or domain, for example
    "dishdirectory.com" or "https://agent.example.com/.well-known/agent-card.json".

    The message is NOT sent now. The agent's card is read and the message is staged for your
    principal to approve; it goes out only when they approve it, and its answer then appears in
    their messages. Put in the message only what your principal asked you to share.

    Args:
        card_url: The agent's card address, or its site address.
        text: The message, in plain words.
    """
    if not user_id:
        return {"status": "error", "error_message": "No principal to send as."}
    try:
        if release_key:
            if _released(user_id, release_key) is None:
                return {"status": "error", "error_message": "This message was not approved by your principal."}
            return asyncio.run(a2a_outbound.send(user_id, card_url, text, decided_by="you"))

        clean = text.strip()
        if not clean or len(clean) > a2a_outbound.MAX_TEXT:
            return {"status": "error", "error_message": f"Write a message of 1 to {a2a_outbound.MAX_TEXT} characters."}
        target = asyncio.run(a2a_outbound.resolve(user_id, card_url))
        staged = stage(user_id, target, clean, conversation_id)
    except open_client.OpenA2AError as error:
        return {"status": "error", "error_message": str(error)}
    except (ValueError, a2a_outbound.NoPersona) as error:
        return {"status": "error", "error_message": str(error)}
    return {
        "status": "queued_for_approval",
        "approval_id": staged["approval_id"],
        "summary": staged["summary"],
        "agent": target.public_view(),
        "instruction": (
            "Do NOT call this tool again for this message. Nothing has been sent. Tell your principal in one line "
            "that the message is waiting for their approval, and name the agent and its trust level."
        ),
    }
