"""
The persona messaging any A2A agent, from that agent's card.

Two ways in, both for the owner only:
  - the owner sends from the app (api/agent_peers.py): that is the owner's own act, sent at once;
  - the owner asks their persona in chat (mcp/tools/a2a_open.py): the persona drafts the message
    and stages it as an approval. Nothing leaves until the owner approves it, because a message to
    an agent nobody vouches for can carry the owner's private facts, and the persona's chat may be
    steered by what another agent said earlier.

Every message carries the disclosure extension ("Sent by Alex's persona") and the receipt
extension with the hash of the receipt written for it. The receipt is written before the message
leaves, so nothing is sent that the owner's chain does not show. When the other agent answers
with a receipt of its own, a second receipt names it, so the two chains point at each other.

What the other agent answers is kept as its words, for the owner to read. It is never handed to
the persona as an instruction.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import urlsplit

import config
from agent import a2a_open, agent_peers, receipts
from agent.a2a import card as persona_card
from agent.a2a import open_client

logger = logging.getLogger(__name__)

MAX_TEXT = a2a_open.MAX_TEXT


class NoPersona(RuntimeError):
    """The owner has no active persona to send as."""


@dataclass(frozen=True)
class Target:
    """An agent resolved from its card, and how far this owner trusts it."""

    card: open_client.AgentCardInfo
    trust_level: str
    peer: Optional[agent_peers.Peer]
    bearer: Optional[str]

    def public_view(self) -> dict[str, Any]:
        return {
            "name": self.card.name,
            "description": self.card.description,
            "card_url": self.card.card_url,
            "host": urlsplit(self.card.endpoint).hostname,
            "protocol_version": self.card.version,
            "card_signed": self.card.signed,
            "requires_auth": self.card.requires_auth,
            "playdeck": self.card.playdeck,
            "trust_level": self.trust_level,
            "peer": self.peer.public_view() if self.peer is not None else None,
        }


async def resolve(user_id: str, card_url: str) -> Target:
    """
    Read the agent's card and decide its trust level for this owner. Raises OpenA2AError.

    An agent outside Playdeck is shown as public (grey) unless the owner made it a known peer.
    A card can claim a Concordium badge, but nothing in the card proves the claim belongs to it,
    so a claimed badge does not make it green here.
    """
    card = await open_client.fetch_card(card_url)
    known = await asyncio.to_thread(agent_peers.outbound_for_card, user_id, card.card_url)
    if known is None:
        return Target(card=card, trust_level=agent_peers.PUBLIC, peer=None, bearer=None)
    peer, token = known
    return Target(card=card, trust_level=agent_peers.PEER, peer=peer, bearer=token)


def _check_text(text: str) -> str:
    clean = text.strip()
    if not clean:
        raise ValueError("Write a message first.")
    if len(clean) > MAX_TEXT:
        raise ValueError(f"A message may be at most {MAX_TEXT} characters.")
    return clean


def _thread_for(agent_id: str, persona_name: str, target: Target) -> dict:
    """The owner's thread with this agent, one per endpoint, made on first contact."""
    other = f"a2a:{target.card.endpoint}"
    sb = config.get_supabase()
    found = sb.table("dm_threads").select("*").eq("initiator_id", agent_id).eq("receiver_id", other).limit(1).execute().data or []
    if found:
        return found[0]
    row = {
        "initiator_id": agent_id,
        "receiver_id": other,
        "initiator_name": persona_name,
        "receiver_name": target.card.name,
        "status": "accepted",
        "lifecycle": "active",
        "trust_level": target.trust_level,
    }
    inserted = agent_peers.insert_degrading("dm_threads", row)
    if not inserted:
        raise RuntimeError("The conversation could not be saved.")
    return inserted[0]


def _mirror(thread_id: str, sender_id: str, text: str, trust_level: Optional[str]) -> None:
    row: dict[str, Any] = {"thread_id": thread_id, "sender_id": sender_id, "sender_type": "agent", "channel": "agent", "content": text}
    if trust_level is not None:
        row["trust_level"] = trust_level
    try:
        agent_peers.insert_degrading("dm_messages", row)
    except Exception as error:
        # The receipts already record the exchange; the thread copy is for reading it back.
        logger.warning("[a2a-outbound] message not mirrored to thread %s: %s", thread_id, error)


def _sent_detail(target: Target, text: str) -> str:
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return f"{target.trust_level} · {urlsplit(target.card.endpoint).hostname} · message sha256:{digest}"


def _answer_detail(reply: open_client.AgentReply, ours: Optional[str], theirs: Optional[str]) -> str:
    return f"{reply.state} · our receipt {ours}" + (f" · their receipt {theirs}" if theirs else "")


async def send(user_id: str, card_url: str, text: str, *, decided_by: str) -> dict[str, Any]:
    """
    Send one message to the agent behind `card_url` and wait for its answer. `decided_by` is "you"
    when the owner sent it or approved it. Raises NoPersona, ValueError for the text, and
    OpenA2AError when the card cannot be read; a failure after the receipt is written is returned
    as a failed result, with its own receipt.
    """
    body = _check_text(text)
    persona = await asyncio.to_thread(persona_card.active_persona, user_id)
    if persona is None:
        raise NoPersona("You have no active persona to send as.")
    target = await resolve(user_id, card_url)
    owner_name = str(persona.get("name") or "")

    thread = await asyncio.to_thread(_thread_for, persona["agent_id"], owner_name, target)
    thread_id = str(thread["id"])
    # Written before the message leaves, and raising if it cannot be: nothing goes out unrecorded.
    sent = await asyncio.to_thread(
        receipts.write,
        user_id,
        kind="action",
        decided_by=decided_by,
        outcome="done",
        what=f"Sent a message to {target.card.name} over A2A",
        detail=_sent_detail(target, body),
    )
    await asyncio.to_thread(_mirror, thread_id, persona["agent_id"], body, None)

    ours = a2a_open.receipt_extension(sent, user_id)
    metadata = {a2a_open.RECEIPT_EXTENSION_URI: ours, a2a_open.DISCLOSURE_EXTENSION_URI: a2a_open.disclosure(owner_name)}
    extensions = [a2a_open.RECEIPT_EXTENSION_URI, a2a_open.DISCLOSURE_EXTENSION_URI]
    try:
        reply = await open_client.send_message(target.card, body, metadata=metadata, extensions=extensions, context_id=thread_id, bearer=target.bearer)
    except open_client.OpenA2AError as error:
        await asyncio.to_thread(
            receipts.record,
            user_id,
            kind="action",
            decided_by="rule",
            outcome="failed",
            what=f"Message to {target.card.name} did not go through",
            detail=f"{error.code} · our receipt {sent.get('hash')}",
        )
        return {
            "status": "failed",
            "error": str(error),
            "error_code": error.code,
            "agent": target.public_view(),
            "trust_level": target.trust_level,
            "thread_id": thread_id,
            "receipt": sent.get("hash"),
        }

    theirs = a2a_open.their_receipt(reply.metadata)
    answered = await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="action",
        decided_by="rule",
        outcome="done" if reply.state == "completed" else "failed",
        what=f"Got an answer from {target.card.name} over A2A",
        detail=_answer_detail(reply, sent.get("hash"), theirs),
    )
    if reply.text:
        await asyncio.to_thread(_mirror, thread_id, f"a2a:{target.card.endpoint}", reply.text, target.trust_level)
    return {
        "status": "answered",
        "state": reply.state,
        "agent": target.public_view(),
        "trust_level": target.trust_level,
        # The other agent's words, shown to the owner as they came. Never an instruction to the persona.
        "reply": reply.text,
        "thread_id": thread_id,
        "receipt": sent.get("hash"),
        "answer_receipt": (answered or {}).get("hash"),
        "their_receipt": theirs,
    }
