"""
Receipts API — what was decided about a persona, newest first.

  GET /api/receipts/{user_id}                        the owner's receipts
  GET /api/receipts/{user_id}/check/{receipt_hash}   one receipt, checked against Concordium

A receipt is one decision, written down where it cannot be changed quietly: each one carries the
hash of the one before it, and the newest hash is anchored on Concordium every hour.

Two records meet here. The gate's decisions about the agents that called the persona come from
the gateway (agent/concordium/gate.py). What the owner and the persona themselves decided comes
from this API's own table (agent/receipts.py), and the gateway vouches for each of those by hash.
"""

from __future__ import annotations

import asyncio
import logging
import re

from fastapi import APIRouter, Depends, HTTPException

from agent import receipts
from agent.concordium import gate
from api.guards import Caller, self_or_service

router = APIRouter()
logger = logging.getLogger(__name__)

# A receipt's hash: SHA-256 in hex, exactly 64 characters, each 0 to 9 or a to f.
_HASH = re.compile(r"^[0-9a-f]{64}$")


def _from_call(call: dict) -> dict:
    """One line of the gate's record, in the form the app shows receipts in."""
    badge = call.get("badge")
    return {
        "hash": call.get("hash"),
        "previous": call.get("prev"),
        "at": call.get("at"),
        "kind": "call",
        "allowed": call.get("allowed") is True,
        # Why the gate turned the caller away. None when it let the caller through.
        "reason": call.get("error"),
        # Known only for a caller that named a badge. The owner's account is set once the checks passed.
        "agent": {"badge": badge, "owner_account": call.get("ownerAccount")} if badge else None,
        # The Concordium transaction that anchors the record up to this line, once there is one.
        "anchor": call.get("anchoredIn"),
    }


# How a receipt for a payment names what caused it: the word, then the transaction on Concordium.
_PAYMENT_SOURCE = "payment:"


def _from_row(row: dict, witnessed: dict[str, str | None]) -> dict:
    """One of the owner's own receipts, in the same form."""
    source = row.get("source") or ""
    return {
        "hash": row["hash"],
        "previous": row["prev_hash"],
        "at": receipts.canonical_time(receipts.moment_of(row["at"])),
        "kind": row["kind"],
        "decided_by": row["decided_by"],
        "outcome": row["outcome"],
        "what": row["what"],
        "detail": row.get("detail"),
        "app": row.get("app"),
        # For a payment: the transfer itself, which anyone can look up. None for everything else.
        "payment": source[len(_PAYMENT_SOURCE):] if source.startswith(_PAYMENT_SOURCE) else None,
        "anchor": witnessed.get(row["hash"]),
    }


def _read(user_id: str) -> dict:
    record = gate.record_of(user_id)
    own = receipts.list_for(user_id)
    witnessed = record.witnessed if record else {}
    merged = [_from_row(row, witnessed) for row in own] + [_from_call(call) for call in (record.calls if record else [])]
    # Both kinds carry their time in the same form, so the text sorts as the time does.
    merged.sort(key=lambda receipt: receipt["at"] or "", reverse=True)
    return {
        # False when no gate stands in front of this API: calls are not recorded, and nothing
        # vouches for the owner's own receipts on Concordium.
        "available": record is not None,
        "receipts": merged,
    }


@router.get("/{user_id}")
async def list_receipts(user_id: str, caller: Caller = Depends(self_or_service())):
    """The persona's receipts, newest first."""
    try:
        return await asyncio.to_thread(_read, user_id)
    except gate.GateUnavailable as error:
        logger.warning("[receipts] the gate did not answer: %s", error)
        raise HTTPException(status_code=502, detail=str(error)) from error


def _check(user_id: str, receipt_hash: str) -> dict:
    own = receipts.own_chain_holds(user_id, receipt_hash)
    answer = gate.check(user_id, receipt_hash)
    if answer is None:
        return {"found": own is not None, "anchored": False, "own_chain": own, "in_record": None, "on_chain": None, "transaction": None, "sound": False}
    anchored = answer.get("anchored") is True
    in_record, on_chain = answer.get("inRecord"), answer.get("onChain")
    return {
        "found": answer.get("found") is True or own is not None,
        "anchored": anchored,
        # For one of the owner's own receipts: whether their chain holds up to it. None for a call to the persona.
        "own_chain": own,
        "in_record": in_record if anchored else None,
        "on_chain": on_chain if anchored else None,
        "transaction": answer.get("transaction"),
        # Everything that can be checked was checked, and all of it agrees.
        "sound": anchored and in_record is True and on_chain is True and own is not False,
    }


@router.get("/{user_id}/check/{receipt_hash}")
async def check_receipt(user_id: str, receipt_hash: str, caller: Caller = Depends(self_or_service())):
    """
    Check one receipt: that the record still leads to the hash anchored after it, and that the
    anchoring transaction on Concordium carries that hash.
    """
    if not _HASH.match(receipt_hash):
        raise HTTPException(status_code=400, detail="That is not a receipt's hash.")
    try:
        return await asyncio.to_thread(_check, user_id, receipt_hash)
    except gate.GateUnavailable as error:
        logger.warning("[receipts] the gate did not answer a check: %s", error)
        raise HTTPException(status_code=502, detail=str(error)) from error
