"""
Facts an owner proves about themselves, carried by their persona (Concordium Verify and Access V1).

The owner proves, in their own wallet and with zero knowledge, that they are an adult, an EU resident or an EU
national. No value leaves the wallet: the proof says that the birth date lies in a range, never the date. The gate
(services/gateway/src/ownerproof.ts) builds the request, which names the persona's badge, checks the wallet's
answer against Concordium and anchors both on chain. This module keeps the result and serves it.

Verified by Concordium, and checkable by anyone with `linkgate verify-proof <address>` against a node: the proof,
the credential behind it, the two anchors, that the request names this badge, and that the account that proved
holds the badge. Asserted by Playdeck: nothing in the public record. The row's status and the list the app shows
are Playdeck's bookkeeping. A proof is "proved on <date>": it does not say the fact is still true today.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone

import httpx
from postgrest.exceptions import APIError

import config
from agent import receipts
from agent.concordium import registration, service

logger = logging.getLogger(__name__)

# The fact names x402 Doctor uses in `extra.buyerProof` (x402 issue 4182), so another team's agent reads ours.
FACTS = ("adult", "eu-residence", "eu-nationality")
_FACT_WORDS = {"adult": "an adult", "eu-residence": "an EU resident", "eu-nationality": "an EU national"}
# The registry metadata key the proof is pinned under. Must match OWNER_PROOF_METADATA_KEY in
# packages/agent/src/ownerproof.ts.
PIN_KEY = "owner-proof"
# Two anchors each wait for the chain to make them final, a few seconds apiece. This leaves room for a slow node.
_TIMEOUT_SECONDS = 60.0
# PostgREST's answers for a table that does not exist: Postgres' own code, and the schema cache's.
_MISSING_TABLE = ("42P01", "PGRST205")
# A Concordium transaction hash: SHA-256 in hex, 64 characters.
_TRANSACTION = re.compile(r"^[0-9a-f]{64}$")
# What the pin holds: the record anchor's transaction hash, then the request's anchor hash, 32 bytes each in hex.
_PIN_VALUE = re.compile(r"^[0-9a-f]{128}$")
_LISTED = "id, badge, owner_account, facts, proves, status, request_tx, record_tx, pin_tx, proved_at, created_at"


class OwnerProofError(RuntimeError):
    """A proof could not be started, finished or pinned. The message is one a person can read."""

    def __init__(self, message: str, status: int = 409, check: dict | None = None):
        super().__init__(message)
        self.status = status
        self.check = check


def _table():
    return config.get_supabase().table("owner_proofs")


def _missing(error: APIError) -> bool:
    return getattr(error, "code", None) in _MISSING_TABLE


def _owned_persona(user_id: str, owner: str) -> dict:
    """The persona's registry record, if `owner` is the account that owns it on chain. Otherwise a refusal."""
    registration.account_bytes(owner)
    record = registration.load_record(user_id) or {}
    if not record.get("badge") or record.get("status") not in ("registered", "pinned"):
        raise OwnerProofError("Register your persona on Concordium first. A proof is made for its badge.")
    if record.get("owner_account") != owner:
        raise OwnerProofError("Prove with the account that owns this persona. Switch to it in your wallet, then try again.")
    return record


def _gate(step: str, body: dict) -> dict:
    base = config.CONCORDIUM_GATEWAY_URL.rstrip("/")
    if not base or not config.CONCORDIUM_GATE_KEY:
        raise OwnerProofError("This server has no gate set up to check proofs.", status=503)
    try:
        response = httpx.post(
            f"{base}/internal/owner-proof/{step}",
            headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY},
            json=body,
            timeout=_TIMEOUT_SECONDS,
        )
        answer = response.json()
    except (httpx.HTTPError, ValueError) as error:
        logger.warning("[owner-proof] the gate could not be reached for %s: %s", step, error)
        raise OwnerProofError("The gate that checks proofs could not be reached. Nothing was kept. Try again.", status=502) from error
    if response.status_code == 200 and isinstance(answer, dict):
        return answer
    detail = answer.get("detail") if isinstance(answer, dict) else None
    check = answer.get("check") if isinstance(answer, dict) and isinstance(answer.get("check"), dict) else None
    if response.status_code == 422:
        raise OwnerProofError(f"The proof did not check out: {detail or 'no reason given'}.", status=422, check=check)
    if response.status_code == 400:
        raise OwnerProofError(str(detail or "The gate did not take the request."), status=400)
    logger.warning("[owner-proof] the gate answered %s for %s: %s", response.status_code, step, detail)
    raise OwnerProofError("Concordium could not be reached to check the proof. Nothing was kept. Try again.", status=502)


def start(user_id: str, owner: str, facts: list[str]) -> dict:
    """
    Begin a proof: the gate builds the request for the owner's wallet and anchors it on Concordium. Returns the
    proof's id and the request to hand to the wallet unchanged.
    """
    asked = [fact for fact in FACTS if fact in facts]
    if not asked or any(fact not in FACTS for fact in facts):
        raise OwnerProofError("Choose what to prove: that you are an adult, an EU resident or an EU national.", status=400)
    record = _owned_persona(user_id, owner)
    answer = _gate("start", {"badge": record["badge"], "facts": asked})
    request = answer.get("request")
    transaction = request.get("transactionRef") if isinstance(request, dict) else None
    if not isinstance(transaction, str) or not _TRANSACTION.match(transaction):
        raise OwnerProofError("The gate answered without an anchored request. Nothing was kept. Try again.", status=502)
    row = {
        "user_id": user_id,
        "network": registration.ENABLED_NETWORK,
        "badge": record["badge"],
        "owner_account": owner,
        "facts": asked,
        "status": "pending",
        "request": request,
        "request_tx": transaction,
    }
    try:
        saved = _table().insert(row).execute()
    except APIError as error:
        if _missing(error):
            raise OwnerProofError("Owner proofs are not switched on for this server yet.", status=503) from error
        raise
    return {"id": saved.data[0]["id"], "badge": record["badge"], "facts": asked, "request": request}


def _load(user_id: str, proof_id: str) -> dict:
    try:
        result = _table().select("*").eq("user_id", user_id).eq("id", proof_id).execute()
    except APIError as error:
        if _missing(error):
            raise OwnerProofError("Owner proofs are not switched on for this server yet.", status=503) from error
        raise
    if not result.data:
        raise OwnerProofError("There is no such proof.", status=404)
    return result.data[0]


def _shown(row: dict) -> dict:
    return {
        "id": row["id"],
        "badge": row["badge"],
        "owner_account": row["owner_account"],
        "facts": row.get("facts") or [],
        "proves": row.get("proves") or [],
        "status": row["status"],
        "request_transaction": row["request_tx"],
        "record_transaction": row.get("record_tx"),
        "pin_transaction": row.get("pin_tx"),
        "proved_at": row.get("proved_at"),
        "created_at": row.get("created_at"),
    }


def finish(user_id: str, proof_id: str, owner: str, presentation: dict) -> dict:
    """
    Take the wallet's answer to the gate. The gate checks it against Concordium, anchors the audit record and
    returns the whole round; only then is anything kept. What is kept holds statements and proofs, never a value.
    """
    row = _load(user_id, proof_id)
    if row["status"] != "pending":
        raise OwnerProofError("This proof is already finished.")
    if row["owner_account"] != owner:
        raise OwnerProofError("Finish the proof with the account that started it.")
    _owned_persona(user_id, owner)
    answer = _gate("finish", {"request": row["request"], "presentation": presentation, "account": owner})
    record, check, pin = answer.get("record"), answer.get("check"), answer.get("pin")
    record_tx = (record.get("anchors") or {}).get("record") if isinstance(record, dict) else None
    pin_value = pin.get("valueHex") if isinstance(pin, dict) else None
    if not isinstance(record_tx, str) or not _TRANSACTION.match(record_tx) or not isinstance(check, dict) or check.get("ok") is not True:
        raise OwnerProofError("The gate answered without an anchored record. Nothing was kept. Try again.", status=502)
    proves = [fact for fact in FACTS if fact in (check.get("proves") or [])]
    proved_at = check.get("provedOn") or datetime.now(timezone.utc).isoformat()
    saved = (
        _table()
        .update(
            {
                "status": "proved",
                "proves": proves,
                "record": record,
                "record_tx": record_tx,
                "pin_value": pin_value if isinstance(pin_value, str) and _PIN_VALUE.match(pin_value) else None,
                "proved_at": proved_at,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
        )
        .eq("id", proof_id)
        .eq("user_id", user_id)
        .execute()
    )
    words = ", ".join(_FACT_WORDS[fact] for fact in proves)
    receipts.record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"You proved that you are {words}, for your persona to carry",
        detail=f"proved in your wallet by {owner}, no value shown; request anchored in {row['request_tx']}, record anchored in {record_tx}",
        # One receipt for one proof, however often the app reports it.
        source=f"concordium:{record_tx}",
    )
    return _shown(saved.data[0] if saved.data else {**row, "status": "proved", "proves": proves, "record_tx": record_tx, "proved_at": proved_at})


def list_for(user_id: str) -> list[dict]:
    """The owner's proofs, newest first. Empty when there are none, or before the table exists."""
    try:
        result = _table().select(_LISTED).eq("user_id", user_id).order("created_at", desc=True).limit(50).execute()
    except APIError as error:
        if _missing(error):
            return []
        raise
    return [_shown(row) for row in result.data or []]


def _newest_proved(user_id: str, columns: str) -> dict | None:
    try:
        result = (
            _table()
            .select(columns)
            .eq("user_id", user_id)
            .eq("status", "proved")
            # Postgres puts nulls first in a descending order; an undated row must not stand in front of a dated one.
            .order("proved_at", desc=True, nullsfirst=False)
            .limit(1)
            .execute()
        )
    except APIError as error:
        if _missing(error):
            return None
        raise
    return result.data[0] if result.data else None


def public_record(user_id: str) -> dict | None:
    """
    The newest finished proof, whole: request, presentation and both anchors. Public on purpose. It holds no value
    of the owner, and its hash is anchored on Concordium, so a changed copy fails the check.
    """
    row = _newest_proved(user_id, "record")
    return row["record"] if row and isinstance(row.get("record"), dict) else None


def newest_checked_for(user_id: str, *, network: str, badge: str, owner_account: str, fact: str) -> dict | None:
    """
    The newest proof the gate checked (only a checked and anchored proof is ever "proved") that was made on this
    network, for this badge, by this owner account, and proves `fact`, with when it was proved. A later proof of other
    facts, or for another badge or account, does not hide it. None when there is none, or before the table exists.
    """
    try:
        result = (
            _table()
            .select("network, badge, owner_account, proves, proved_at")
            .eq("user_id", user_id)
            .eq("status", "proved")
            .eq("network", network)
            .eq("badge", badge)
            .eq("owner_account", owner_account)
            .contains("proves", [fact])
            # Postgres puts nulls first in a descending order. A row with no proved_at says nothing about its age, so
            # it must not stand in front of one that does.
            .order("proved_at", desc=True, nullsfirst=False)
            .limit(1)
            .execute()
        )
    except APIError as error:
        if _missing(error):
            return None
        raise
    return result.data[0] if result.data else None


def carried(user_id: str) -> list[dict]:
    """What the persona's public page says: each fact with the day it was proved and where to check it."""
    row = _newest_proved(user_id, _LISTED)
    if row is None:
        return []
    return [
        {"fact": fact, "proved_on": (row.get("proved_at") or "")[:10], "record_transaction": row.get("record_tx"), "pinned": bool(row.get("pin_tx"))}
        for fact in row.get("proves") or []
    ]


def build_pin(user_id: str, proof_id: str, owner: str) -> dict:
    """
    The registry call that pins a finished proof on the persona's own entry (`setMetadata`), for the owner to sign.
    With the pin on chain, a stranger who starts from the badge alone learns which record is the owner's.
    """
    row = _load(user_id, proof_id)
    record = _owned_persona(user_id, owner)
    if row["status"] != "proved" or not row.get("pin_value"):
        raise OwnerProofError("Finish the proof first. Only a checked and anchored proof is pinned.")
    try:
        transaction = service.call("build_set_metadata", token_id=record["token_id"], key=PIN_KEY, value_hex=row["pin_value"], sender=owner)
    except service.RegistryError as error:
        logger.warning("[owner-proof] the registry service could not build the pin: %s", error)
        raise OwnerProofError("Concordium's registry service could not build the pin. Try again.", status=502) from error
    return {"transaction": transaction, "key": PIN_KEY, "value_hex": row["pin_value"]}


def pinned(user_id: str, proof_id: str, *, transaction: str, owner: str, sponsor_account: str | None) -> dict:
    """Note the pin the owner sent, and write its receipt: who signed it and who paid the fee."""
    row = _load(user_id, proof_id)
    if row["status"] != "proved" or row["owner_account"] != owner or not _TRANSACTION.match(transaction):
        raise OwnerProofError("That is not a pin for this proof.", status=400)
    if sponsor_account is not None:
        registration.account_bytes(sponsor_account)
    _table().update({"pin_tx": transaction, "updated_at": datetime.now(timezone.utc).isoformat()}).eq("id", proof_id).eq("user_id", user_id).execute()
    paid_by = f"Playdeck paid the fee as sponsor ({sponsor_account})" if sponsor_account else "you paid the fee"
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="You pinned your proof on your persona's registry entry on Concordium",
        detail=f"signed in your wallet by {owner}; {paid_by}; transaction {transaction}",
        source=f"concordium:{transaction}",
    )
    return _shown({**row, "pin_tx": transaction})
