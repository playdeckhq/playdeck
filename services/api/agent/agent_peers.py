"""
Known peers: other people's agents an owner let reach their persona with a token.

An owner names an agent (a friend's OpenClaw or Hermes agent, say) and gets a bearer token to
paste into that agent's A2A settings. A caller presenting the token is answered as that peer:
the blue lane, between a Concordium-verified owner (green) and the public (grey). Only the
token's SHA-256 is stored, so a copy of the database lets nobody call as a peer. The owner can
revoke a token at any time; a revoked token is refused at the next call.

An owner may also store the token the peer's agent issued to them, so the persona can call that
agent back. That one has to be sent as it is, so it is kept encrypted (services/token_crypto.py).

Rows live in `agent_peers` (packages/db persona migration 0019_agent_peers). Before that migration
has run, every read here finds no peers and every write says so, and nothing else breaks.
"""

from __future__ import annotations

import hashlib
import logging
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

import config
from services import token_crypto

logger = logging.getLogger(__name__)

# The trust levels a caller or a thread is shown with, safest last.
VERIFIED = "verified"
PEER = "peer"
PUBLIC = "public"
LEVELS = (VERIFIED, PEER, PUBLIC)

# Tokens start with this, so one pasted in the wrong place is recognisable, and a secret scanner
# can be taught to look for it.
TOKEN_PREFIX = "pd_peer_"
# 32 random bytes: as strong as the hash that stands for the token.
_TOKEN_BYTES = 32
# How many characters of a token the owner is shown later, to tell their tokens apart.
_HINT_CHARS = 4

MAX_NAME = 80
MAX_PEERS = 50

# What a peer may ask for, and what each starts as. A subset of a Playdeck connection's
# permissions (api/persona.py DEFAULT_CONNECTION_PERMISSIONS): a peer is never given the right to
# post on the owner's behalf or to see their full profile. Any meeting it asks for still waits
# for the owner's approval, by the owner's rules.
PEER_PERMISSIONS: dict[str, bool] = {
    "can_request_meetings": True,
    "can_query_availability": False,
}

_TABLE = "agent_peers"
# PostgREST's codes for a table or a column it does not know: the migration has not run yet.
MISSING_TABLE = frozenset({"PGRST205", "42P01"})
MISSING_COLUMN = frozenset({"PGRST204", "42703"})


class PeersUnavailable(RuntimeError):
    """The peers table is not there yet, or could not be read."""


class TooManyPeers(ValueError):
    """The owner already has as many live peers as one persona may have."""


@dataclass(frozen=True)
class Peer:
    id: str
    user_id: str
    name: str
    permissions: dict[str, bool] = field(default_factory=dict)
    card_url: str | None = None
    token_hint: str = ""
    created_at: str | None = None
    last_used_at: str | None = None
    revoked_at: str | None = None

    def public_view(self) -> dict[str, Any]:
        """What the owner's app is shown. Never a token or its hash."""
        return {
            "id": self.id,
            "name": self.name,
            "permissions": self.permissions,
            "card_url": self.card_url,
            "token_hint": self.token_hint,
            "created_at": self.created_at,
            "last_used_at": self.last_used_at,
            "revoked": self.revoked_at is not None,
        }


def _table():
    return config.get_supabase().table(_TABLE)


def _code(error: Exception) -> str | None:
    code = getattr(error, "code", None)
    return code if isinstance(code, str) else None


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_token() -> str:
    return TOKEN_PREFIX + secrets.token_urlsafe(_TOKEN_BYTES)


def clean_permissions(wanted: Any) -> dict[str, bool]:
    """The peer permissions, with anything not in PEER_PERMISSIONS dropped."""
    chosen = dict(PEER_PERMISSIONS)
    if isinstance(wanted, dict):
        for key in PEER_PERMISSIONS:
            if isinstance(wanted.get(key), bool):
                chosen[key] = wanted[key]
    return chosen


def _peer(row: dict) -> Peer:
    return Peer(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        name=str(row.get("name") or ""),
        permissions=clean_permissions(row.get("permissions")),
        card_url=row.get("card_url") or None,
        token_hint=str(row.get("token_hint") or ""),
        created_at=row.get("created_at"),
        last_used_at=row.get("last_used_at"),
        revoked_at=row.get("revoked_at"),
    )


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def list_for(user_id: str) -> list[Peer]:
    """The owner's peers, newest first, revoked ones included. Raises PeersUnavailable."""
    try:
        rows = _table().select("*").eq("user_id", user_id).order("created_at", desc=True).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            raise PeersUnavailable("Known peers are not set up on this server yet.") from error
        raise
    return [_peer(row) for row in rows]


def create(
    user_id: str,
    name: str,
    *,
    permissions: Any = None,
    card_url: str | None = None,
    outbound_token: str | None = None,
) -> tuple[Peer, str]:
    """
    Issue a token for a new peer. Returns the peer and the token, which is never shown again.
    Raises ValueError for a bad name, TooManyPeers, or PeersUnavailable.
    """
    clean_name = " ".join(name.split())
    if not clean_name or len(clean_name) > MAX_NAME:
        raise ValueError(f"Give the agent a name of 1 to {MAX_NAME} characters.")
    live = [peer for peer in list_for(user_id) if peer.revoked_at is None]
    if len(live) >= MAX_PEERS:
        raise TooManyPeers(f"A persona can have at most {MAX_PEERS} known agents. Revoke one first.")

    token = new_token()
    row: dict[str, Any] = {
        "user_id": user_id,
        "name": clean_name,
        "token_hash": token_hash(token),
        "token_hint": token[-_HINT_CHARS:],
        "permissions": clean_permissions(permissions),
        "card_url": card_url or None,
    }
    inserted = _table().insert(row).execute().data or []
    if not inserted:
        raise PeersUnavailable("The new agent was not saved.")
    peer = _peer(inserted[0])
    if outbound_token:
        set_outbound_token(user_id, peer.id, outbound_token)
    return peer, token


def set_outbound_token(user_id: str, peer_id: str, outbound_token: str) -> None:
    """Keep the token the peer's agent issued to this persona, encrypted, for calling it back."""
    sealed = token_crypto.encrypt(outbound_token, user_id=user_id, provider=f"agent_peer:{peer_id}", field="outbound_token")
    _table().update({"outbound_token": sealed}).eq("id", peer_id).eq("user_id", user_id).execute()


def revoke(user_id: str, peer_id: str) -> Peer | None:
    """Revoke one of the owner's peers. None when the owner has no such peer."""
    try:
        updated = (
            _table().update({"revoked_at": _now()}).eq("id", peer_id).eq("user_id", user_id).is_("revoked_at", "null").execute().data
            or []
        )
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            raise PeersUnavailable("Known peers are not set up on this server yet.") from error
        raise
    if updated:
        return _peer(updated[0])
    # Already revoked is not an error: the owner pressed the button twice.
    existing = _table().select("*").eq("id", peer_id).eq("user_id", user_id).execute().data or []
    return _peer(existing[0]) if existing else None


def by_token(user_id: str, token: str) -> Peer | None:
    """
    The live peer of this owner the token was issued to, or None. Looked up by hash, so the
    token itself is never compared or stored. Raises PeersUnavailable when the table is missing.
    """
    if not token.startswith(TOKEN_PREFIX):
        return None
    try:
        rows = (
            _table().select("*").eq("user_id", user_id).eq("token_hash", token_hash(token)).is_("revoked_at", "null").execute().data
            or []
        )
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            raise PeersUnavailable("Known peers are not set up on this server yet.") from error
        raise
    if not rows:
        return None
    peer = _peer(rows[0])
    try:
        _table().update({"last_used_at": _now()}).eq("id", peer.id).execute()
    except Exception as error:
        # When the peer was last seen is a convenience for the owner. The call itself stands.
        logger.warning("[agent-peers] last_used_at not updated for %s: %s", peer.id, error)
    return peer


def by_id(user_id: str, peer_id: str) -> Peer | None:
    """The owner's live peer with this id, or None."""
    try:
        rows = _table().select("*").eq("user_id", user_id).eq("id", peer_id).is_("revoked_at", "null").execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            return None
        raise
    return _peer(rows[0]) if rows else None


def outbound_for_card(user_id: str, card_url: str) -> tuple[Peer, str | None] | None:
    """
    The owner's live peer whose card is at this address, with the token to call it with (None
    when the owner stored none). None when the address is no peer's.
    """
    try:
        rows = _table().select("*").eq("user_id", user_id).eq("card_url", card_url).is_("revoked_at", "null").execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            return None
        raise
    if not rows:
        return None
    row = rows[0]
    peer = _peer(row)
    sealed = row.get("outbound_token")
    token = token_crypto.decrypt(sealed, user_id=user_id, provider=f"agent_peer:{peer.id}", field="outbound_token") if sealed else None
    return peer, token


def insert_degrading(table: str, row: dict[str, Any]) -> list[dict]:
    """
    Insert a row that may carry `trust_level`. Before the migration adds that column the row is
    written without it, so a conversation is never lost for want of its badge.
    """
    sb = config.get_supabase()
    try:
        return sb.table(table).insert(row).execute().data or []
    except Exception as error:
        if "trust_level" not in row or _code(error) not in MISSING_COLUMN:
            raise
        logger.warning("[agent-peers] %s has no trust_level column yet; written without it", table)
        return sb.table(table).insert({k: v for k, v in row.items() if k != "trust_level"}).execute().data or []


def levels_for(agent_id: str, other_ids: list[str]) -> dict[str, str]:
    """
    {other agent id: trust level} for the conversations between `agent_id` and each of `other_ids`,
    from dm_threads.trust_level. An agent with no thread, or only threads from before levels were
    recorded, is left out. When the threads disagree, the most trusted level is kept: the badge
    check is per request, so one verified conversation shows the owner behind the agent was checked.
    Returns {} before the migration adds the column.
    """
    wanted = [other for other in dict.fromkeys(other_ids) if other and other != agent_id]
    if not wanted:
        return {}
    sb = config.get_supabase()
    try:
        started = sb.table("dm_threads").select("receiver_id,trust_level").eq("initiator_id", agent_id).in_("receiver_id", wanted).execute().data or []
        received = sb.table("dm_threads").select("initiator_id,trust_level").eq("receiver_id", agent_id).in_("initiator_id", wanted).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_COLUMN:
            return {}
        raise
    rank = {level: place for place, level in enumerate(LEVELS)}
    found: dict[str, str] = {}
    pairs = [(row.get("receiver_id"), row.get("trust_level")) for row in started]
    pairs += [(row.get("initiator_id"), row.get("trust_level")) for row in received]
    for other, level in pairs:
        if not isinstance(other, str) or level not in rank:
            continue
        if other not in found or rank[level] < rank[found[other]]:
            found[other] = level
    return found
