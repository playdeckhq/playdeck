"""
Receipts — one row for each thing an owner or their persona decided.

An approval given or declined, an app connected or removed, something the persona did by a
rule: each becomes a row in `persona_receipts`. The rows of one owner form a chain. Each row
carries the hash of the row before it, so none can be changed or dropped without every later
hash breaking.

What a receipt says stays in this database. Its hash is handed to the gateway
(agent/concordium/gate.py), whose record is anchored on Concordium every hour. So an owner can
show later what was decided and when, without anyone else having read it.

How a hash is made, so that anyone holding a row can check it:

    SHA-256( previous hash  +  JSON list [owner, at, kind, decided_by, outcome, what, detail, app] )

with the list written without spaces, the owner as their user id, the time as UTC with
milliseconds ("2026-11-19T02:36:46.123Z"), and 64 zeros as the previous hash of an owner's first
receipt. The owner is part of the hash, so a receipt cannot be passed off as someone else's and
two owners deciding the same thing in the same instant still get different hashes.
"""

from __future__ import annotations

import hashlib
import json
import logging
from datetime import datetime, timezone

import config
from agent.concordium import gate

logger = logging.getLogger(__name__)

# What an owner's first receipt names as the one before it: 32 zero bytes, in hex.
CHAIN_START = "0" * 64

KINDS = ("decision", "permission", "action")
DECIDERS = ("you", "rule")
OUTCOMES = ("done", "declined", "refused", "failed")

# A receipt is one line. Longer text is cut, so a pasted document never ends up in the chain.
_MAX_LINE = 300
# Two writers can read the same last receipt. The table lets only one of them take the next
# place, and the other reads again. This many rounds is far more than any real overlap needs.
_WRITE_ATTEMPTS = 5
# Postgres' code for breaking a unique constraint.
_UNIQUE_VIOLATION = "23505"
# How many receipts that the gateway has not vouched for yet are retried in one go.
_WITNESS_BATCH = 50


class ReceiptError(RuntimeError):
    """A receipt could not be written."""


def _table():
    return config.get_supabase().table("persona_receipts")


def canonical_time(moment: datetime) -> str:
    """UTC with exactly three decimals and a Z: the one form of a time that goes into a hash."""
    utc = moment.astimezone(timezone.utc)
    return utc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{utc.microsecond // 1000:03d}Z"


def receipt_hash(
    previous: str,
    *,
    owner: str,
    at: str,
    kind: str,
    decided_by: str,
    outcome: str,
    what: str,
    detail: str | None,
    app: str | None,
) -> str:
    fields = [owner, at, kind, decided_by, outcome, what, detail, app]
    # No spaces and no escaping of non-ASCII letters: the same text JSON.stringify gives, so
    # the hash can be recomputed in a browser.
    payload = json.dumps(fields, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256((previous + payload).encode("utf-8")).hexdigest()


def holds(rows: list[dict]) -> bool:
    """True when the rows, oldest first, chain from the start and each carries its own hash."""
    previous = CHAIN_START
    for row in rows:
        expected = receipt_hash(
            previous,
            owner=row["user_id"],
            at=canonical_time(moment_of(row["at"])),
            kind=row["kind"],
            decided_by=row["decided_by"],
            outcome=row["outcome"],
            what=row["what"],
            detail=row.get("detail"),
            app=row.get("app"),
        )
        if row["prev_hash"] != previous or row["hash"] != expected:
            return False
        previous = row["hash"]
    return True


def moment_of(value: str | datetime) -> datetime:
    """A time as the database or a caller gives it, as a datetime."""
    if isinstance(value, datetime):
        return value
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _one_line(text: str) -> str:
    line = " ".join(text.split())
    return line if len(line) <= _MAX_LINE else line[: _MAX_LINE - 1] + "…"


def write(
    user_id: str,
    *,
    kind: str,
    decided_by: str,
    outcome: str,
    what: str,
    detail: str | None = None,
    app: str | None = None,
    source: str | None = None,
    now: datetime | None = None,
) -> dict:
    """
    Add one receipt to the owner's chain and return its row.

    `source` names what caused the receipt (for example "approval:<id>"). Writing the same
    source twice returns the first receipt and adds nothing.
    """
    if kind not in KINDS or decided_by not in DECIDERS or outcome not in OUTCOMES:
        raise ValueError(f"not a receipt: kind={kind!r} decided_by={decided_by!r} outcome={outcome!r}")
    line = _one_line(what)
    if not line:
        raise ValueError("a receipt has to say what was decided")
    detail = _one_line(detail) if detail else None

    for _ in range(_WRITE_ATTEMPTS):
        if source:
            written = _table().select("*").eq("user_id", user_id).eq("source", source).execute().data
            if written:
                return written[0]

        last = _table().select("seq,hash").eq("user_id", user_id).order("seq", desc=True).limit(1).execute().data
        previous = last[0]["hash"] if last else CHAIN_START
        at = canonical_time(now or datetime.now(timezone.utc))
        row = {
            "user_id": user_id,
            "seq": (int(last[0]["seq"]) if last else 0) + 1,
            "at": at,
            "kind": kind,
            "decided_by": decided_by,
            "outcome": outcome,
            "what": line,
            "detail": detail,
            "app": app,
            "source": source,
            "prev_hash": previous,
            "hash": receipt_hash(previous, owner=user_id, at=at, kind=kind, decided_by=decided_by, outcome=outcome, what=line, detail=detail, app=app),
        }
        try:
            inserted = _table().insert(row).execute().data
        except Exception as error:
            # Another writer took this place in the chain, or wrote this very source. Read again.
            if getattr(error, "code", None) == _UNIQUE_VIOLATION:
                continue
            raise
        saved = inserted[0] if inserted else row
        _witness(user_id, [saved])
        return saved

    raise ReceiptError(f"The receipt could not be given a place in the chain after {_WRITE_ATTEMPTS} tries.")


def record(user_id: str, **fields) -> dict | None:
    """
    Write a receipt from a place where the decision itself has already happened and must not be
    undone by a failure here. A failure is logged loudly and None is returned: a missing receipt
    is a fault to find, never a reason to tell the owner their decision did not count.
    """
    try:
        return write(user_id, **fields)
    except Exception:
        logger.exception("[receipts] no receipt written for user %s: %s", user_id, fields.get("what"))
        return None


# How each connectable app is named in a receipt, and the name its logo is filed under in the app.
_APPS = {
    "google": ("Google", "calendar"),
    "linkedin": ("LinkedIn", "linkedin"),
    "github": ("GitHub", "github"),
    "notion": ("Notion", "notion"),
    "telegram": ("Telegram", "telegram"),
    "twitter": ("X", "x"),
}


def record_connection(user_id: str, provider: str, connected: bool, scope: str = "") -> dict | None:
    """
    The receipt for giving the persona an app, or taking one away.

    `scope` is what a Google sign-in granted. Google is one sign-in for several apps, so the
    receipt names the ones the owner actually let the persona use.
    """
    name, app = _APPS.get(provider, (provider.capitalize(), None))
    if provider == "google" and scope:
        granted = [label for marker, label in (("calendar", "Google Calendar"), ("gmail", "Gmail")) if marker in scope]
        if granted:
            name = " and ".join(granted)
            app = "gmail" if granted == ["Gmail"] else "calendar"
    return record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Connected {name}" if connected else f"Removed {name}",
        detail="granted" if connected else "removed",
        app=app,
    )


def _witness(user_id: str, rows: list[dict]) -> None:
    """Hand each row's hash to the gateway, oldest first, and note which ones it took."""
    for row in rows:
        try:
            vouched = gate.witness(user_id, row["hash"])
        except gate.GateUnavailable as error:
            # The receipt is safe in the database. Its hash is handed over on a later write or read.
            logger.warning("[receipts] the gate has not vouched for %s yet: %s", row["hash"][:12], error)
            return
        if not vouched:
            return
        if row.get("id") is not None:
            _table().update({"witnessed_at": canonical_time(datetime.now(timezone.utc))}).eq("id", row["id"]).execute()


def own_chain_holds(user_id: str, receipt_hash: str) -> bool | None:
    """
    For one of the owner's own receipts: whether the owner's chain, from its start up to that
    receipt, still holds. None when the hash is not one of this owner's receipts.
    """
    found = _table().select("seq").eq("user_id", user_id).eq("hash", receipt_hash).execute().data
    if not found:
        return None
    rows = _table().select("*").eq("user_id", user_id).lte("seq", found[0]["seq"]).order("seq").execute().data or []
    return holds(rows)


def list_for(user_id: str, limit: int = 100) -> list[dict]:
    """The owner's newest receipts, newest first. Hashes the gateway has not taken yet are handed over first."""
    waiting = (
        _table().select("id,hash").eq("user_id", user_id).is_("witnessed_at", "null").order("seq").limit(_WITNESS_BATCH).execute().data
    )
    if waiting:
        _witness(user_id, waiting)
    return _table().select("*").eq("user_id", user_id).order("seq", desc=True).limit(limit).execute().data or []
