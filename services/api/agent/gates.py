"""
Gate URLs: the Playdeck door put in front of any agent, with no code on the owner's side.

An owner names an address (an A2A agent, an MCP server, or a plain web or JSON endpoint) and who
may pass: agents with a verified owner on Concordium, or anyone, counted per caller. They get
https://gate.playdeck.co/g/<slug>. The gateway (services/gateway/src/gateurl.ts) checks each
caller the way it checks callers of a Playdeck, writes the decision into its hash-chained record,
and sends what it lets through on to the address with a secret header, so the owner's agent can
refuse everything that did not come through the gate.

The secret is shown to the owner once. The gateway has to send it as it is, so it is kept
encrypted the way a peer's outbound token is (services/token_crypto.py), and a gate is not made
on a server that has no encryption key.

Rows live in `agent_gates` (packages/db persona migration 0022_agent_gates). Before that
migration has run, every read here finds no gates and every write says so.
"""

from __future__ import annotations

import logging
import os
import secrets
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import config
from agent.agent_peers import MISSING_TABLE
from services import token_crypto

logger = logging.getLogger(__name__)

KINDS = ("a2a", "mcp", "web")
VERIFIED = "verified"
PUBLIC = "public"
ACCESS = (VERIFIED, PUBLIC)

# Where gate URLs are served. The gateway answers on this name through the forwarder in front of it.
GATE_URL_BASE = os.getenv("PLAYDECK_GATE_URL", "https://gate.playdeck.co").rstrip("/")

# Secrets start with this, so one pasted in the wrong place is recognisable to a person and a scanner.
SECRET_PREFIX = "pd_gate_"
_SECRET_BYTES = 32
_HINT_CHARS = 4
# Lower-case letters and digits without the ones that read alike (l, o, 0, 1), so a slug read aloud is typed right.
# Twelve of 32 symbols is 60 bits: a gate cannot be found by guessing its address.
_SLUG_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"
_SLUG_CHARS = 12

MAX_NAME = 80
MAX_GATES = 20
DEFAULT_PER_MINUTE = 10
MAX_PER_MINUTE = 600
# A price is stored and shown, not charged yet. Same bounds as a persona's call price (migration 0021).
MAX_PRICE_MICRO = 1_000_000_000

_TABLE = "agent_gates"
_NOT_SET_UP = "Gates are not set up on this server yet."


class GatesUnavailable(RuntimeError):
    """The gates table is not there yet, or a gate could not be saved."""


class SecretsUnprotected(RuntimeError):
    """This server has no key to encrypt a gate's secret with, so it makes no gates."""


class TooManyGates(ValueError):
    """The owner already has as many gates as one owner may have."""


@dataclass(frozen=True)
class Gate:
    id: str
    user_id: str
    slug: str
    name: str
    kind: str
    target_url: str
    card_url: str | None
    access: str
    public_per_minute: int
    price_micro_ccd: int | None
    secret_hint: str
    enabled: bool
    created_at: str | None = None

    @property
    def url(self) -> str:
        return url_of(self.slug)

    def public_view(self) -> dict[str, Any]:
        """What the owner's app is shown. Never the secret."""
        return {
            "id": self.id,
            "slug": self.slug,
            "url": self.url,
            "name": self.name,
            "kind": self.kind,
            "target_url": self.target_url,
            "card_url": url_of(self.slug) + "/.well-known/agent-card.json" if self.kind == "a2a" else None,
            "access": self.access,
            "public_per_minute": self.public_per_minute,
            # Shown so the owner sees what they set. Charging for a gate is still being built.
            "price": None if self.price_micro_ccd is None else {"micro_ccd": str(self.price_micro_ccd), "charged": False},
            "secret_hint": self.secret_hint,
            "enabled": self.enabled,
            "created_at": self.created_at,
        }


def url_of(slug: str) -> str:
    return f"{GATE_URL_BASE}/g/{slug}"


def new_slug() -> str:
    return "".join(secrets.choice(_SLUG_ALPHABET) for _ in range(_SLUG_CHARS))


def new_secret() -> str:
    return SECRET_PREFIX + secrets.token_urlsafe(_SECRET_BYTES)


def _table():
    return config.get_supabase().table(_TABLE)


def _code(error: Exception) -> str | None:
    code = getattr(error, "code", None)
    return code if isinstance(code, str) else None


def _gate(row: dict) -> Gate:
    price = row.get("price_micro_ccd")
    return Gate(
        id=str(row["id"]),
        user_id=str(row["user_id"]),
        slug=str(row["slug"]),
        name=str(row.get("name") or ""),
        kind=str(row.get("kind") or "web"),
        target_url=str(row.get("target_url") or ""),
        card_url=row.get("card_url") or None,
        access=str(row.get("access") or VERIFIED),
        public_per_minute=int(row.get("public_per_minute") or DEFAULT_PER_MINUTE),
        price_micro_ccd=int(price) if price is not None else None,
        secret_hint=str(row.get("secret_hint") or ""),
        enabled=bool(row.get("enabled", True)),
        created_at=row.get("created_at"),
    )


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _sealed(user_id: str, gate_slug: str, secret: str) -> str:
    sealed = token_crypto.encrypt(secret, user_id=user_id, provider=f"agent_gate:{gate_slug}", field="secret")
    if sealed is None or sealed == secret:
        raise SecretsUnprotected("This server cannot keep a gate's secret safe yet, so it makes no gates.")
    return sealed


def list_for(user_id: str) -> list[Gate]:
    """The owner's gates, newest first. Raises GatesUnavailable before the migration has run."""
    try:
        rows = _table().select("*").eq("user_id", user_id).order("created_at", desc=True).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            raise GatesUnavailable(_NOT_SET_UP) from error
        raise
    return [_gate(row) for row in rows]


def create(
    user_id: str,
    *,
    name: str,
    kind: str,
    target_url: str,
    card_url: str | None,
    access: str,
    public_per_minute: int | None = None,
    price_micro_ccd: int | None = None,
) -> tuple[Gate, str]:
    """
    Make a gate. Returns it and its secret, which is never shown again. The target must already
    have been checked by the caller (api/gates.py). Raises ValueError, TooManyGates,
    SecretsUnprotected or GatesUnavailable.
    """
    clean_name = " ".join(name.split())
    if not clean_name or len(clean_name) > MAX_NAME:
        raise ValueError(f"Give the gate a name of 1 to {MAX_NAME} characters.")
    if kind not in KINDS:
        raise ValueError("Choose an A2A agent, an MCP server or a web address.")
    if access not in ACCESS:
        raise ValueError("Choose who may pass: agents with a verified owner, or the public with limits.")
    per_minute = DEFAULT_PER_MINUTE if public_per_minute is None else public_per_minute
    if not 1 <= per_minute <= MAX_PER_MINUTE:
        raise ValueError(f"Choose between 1 and {MAX_PER_MINUTE} calls a minute for each caller.")
    if price_micro_ccd is not None and not 1 <= price_micro_ccd <= MAX_PRICE_MICRO:
        raise ValueError("Choose a price between 0.000001 and 1000 CCD, or none.")
    if len(list_for(user_id)) >= MAX_GATES:
        raise TooManyGates(f"An owner can have at most {MAX_GATES} gates. Delete one first.")

    slug = new_slug()
    secret = new_secret()
    row: dict[str, Any] = {
        "user_id": user_id,
        "slug": slug,
        "name": clean_name,
        "kind": kind,
        "target_url": target_url,
        "card_url": card_url,
        "access": access,
        "public_per_minute": per_minute,
        "price_micro_ccd": price_micro_ccd,
        "secret": _sealed(user_id, slug, secret),
        "secret_hint": secret[-_HINT_CHARS:],
        "enabled": True,
    }
    try:
        inserted = _table().insert(row).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            raise GatesUnavailable(_NOT_SET_UP) from error
        raise
    if not inserted:
        raise GatesUnavailable("The new gate was not saved.")
    return _gate(inserted[0]), secret


def by_id(user_id: str, gate_id: str) -> Gate | None:
    try:
        rows = _table().select("*").eq("user_id", user_id).eq("id", gate_id).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            return None
        raise
    return _gate(rows[0]) if rows else None


def set_enabled(user_id: str, gate_id: str, enabled: bool) -> Gate | None:
    """Switch one of the owner's gates on or off. None when the owner has no such gate."""
    try:
        updated = _table().update({"enabled": enabled, "updated_at": _now()}).eq("id", gate_id).eq("user_id", user_id).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            raise GatesUnavailable(_NOT_SET_UP) from error
        raise
    return _gate(updated[0]) if updated else None


def delete(user_id: str, gate_id: str) -> Gate | None:
    """Delete one of the owner's gates. None when the owner has no such gate."""
    try:
        deleted = _table().delete().eq("id", gate_id).eq("user_id", user_id).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            raise GatesUnavailable(_NOT_SET_UP) from error
        raise
    return _gate(deleted[0]) if deleted else None


def for_gateway(slug: str) -> dict[str, Any] | None:
    """
    A switched-on gate as the gateway needs it, secret included, or None. Only ever answered to
    the gateway, over the gate key.
    """
    try:
        rows = _table().select("*").eq("slug", slug).eq("enabled", True).execute().data or []
    except Exception as error:
        if _code(error) in MISSING_TABLE:
            return None
        raise
    if not rows:
        return None
    row = rows[0]
    gate = _gate(row)
    try:
        secret = token_crypto.decrypt(row.get("secret"), user_id=gate.user_id, provider=f"agent_gate:{gate.slug}", field="secret")
    except token_crypto.TokenUnreadable:
        secret = None
    if not secret or not secret.startswith(SECRET_PREFIX):
        # A gate whose secret cannot be read would send requests the target refuses. It is not served.
        logger.error("[gates] the secret of gate %s could not be read", gate.id)
        return None
    return {
        "id": gate.id,
        "slug": gate.slug,
        "name": gate.name,
        "kind": gate.kind,
        "target_url": gate.target_url,
        "card_url": gate.card_url,
        "access": gate.access,
        "public_per_minute": gate.public_per_minute,
        "secret": secret,
    }
