"""
What a call to a persona costs, and the record of being paid for one.

An owner can put a price on calls to their persona. The gateway asks a calling agent for that
amount, in CCD, before it passes the call on (the x402 way), and the payment goes straight to
the owner's Concordium account: the account the persona's key is bound to on chain. This API
never holds the money and never signs anything for it.

Only a persona with a verified owner can have a price. Without an owner account on chain
there is nobody to pay.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone

import config
from agent import receipts
from agent.concordium import payments, registration

# The largest price the database accepts: 1,000 CCD. Above that is a slip of the hand.
MAX_PRICE_MICRO_CCD = 1_000_000_000

# A badge is a token address in base58: the digits and letters without 0, O, I and l.
_BADGE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{10,60}$")
# A Concordium transaction hash: SHA-256 in hex, exactly 64 characters, each 0 to 9 or a to f.
_TRANSACTION = re.compile(r"^[0-9a-f]{64}$")


class PriceError(RuntimeError):
    """The price cannot be set as asked. The message is one a person can read."""


@dataclass(frozen=True)
class Price:
    micro_ccd: int
    # The Concordium account that is paid: the persona's owner.
    pay_to: str


def _payable(record: dict | None) -> bool:
    """True when the persona has an owner on chain that a payment can go to."""
    return bool(record and record.get("badge") and record.get("owner_account") and record.get("status") != "revoked")


def price_of(user_id: str) -> Price | None:
    """What a call to this user's persona costs, or None when calls are free."""
    record = registration.load_record(user_id)
    amount = (record or {}).get("price_micro_ccd")
    # A price set before the owner revoked the persona is not asked for any more.
    if amount is None or not _payable(record):
        return None
    return Price(micro_ccd=int(amount), pay_to=record["owner_account"])


def set_price(user_id: str, micro_ccd: int | None) -> Price | None:
    """Set what a call costs, in micro CCD. None makes calls free again."""
    record = registration.load_record(user_id)
    if micro_ccd is not None:
        if not _payable(record):
            raise PriceError("Only a persona with a verified owner can be paid. Register it on Concordium first.")
        if not 1 <= micro_ccd <= MAX_PRICE_MICRO_CCD:
            raise PriceError(f"A price is between 0.000001 and {payments.format_ccd(MAX_PRICE_MICRO_CCD)} CCD.")
    elif record is None:
        # Nothing to clear: a persona with no record has no price.
        return None
    config.get_supabase().table("persona_concordium").update(
        {"price_micro_ccd": micro_ccd, "updated_at": datetime.now(timezone.utc).isoformat()}
    ).eq("user_id", user_id).execute()
    return price_of(user_id)


def _short(badge: str) -> str:
    return badge if len(badge) <= 9 else f"{badge[:4]}…{badge[-4:]}"


def record_payment(user_id: str, badge: str, micro_ccd: int, transaction: str) -> bool:
    """
    Write the receipt for one call that was paid for. The gateway reports it once the transfer
    is final. Reporting the same transfer twice writes one receipt.

    False when the receipt could not be written, so the gateway can report it again.
    """
    if not _BADGE.match(badge) or not _TRANSACTION.match(transaction) or not 1 <= micro_ccd <= MAX_PRICE_MICRO_CCD:
        raise PriceError("That is not a payment the gateway could have settled.")
    written = receipts.record(
        user_id,
        kind="action",
        decided_by="rule",
        outcome="done",
        what=f"Was paid {payments.format_ccd(micro_ccd)} CCD by agent {_short(badge)} for a call",
        detail="your price for a call",
        # The transfer itself is on Concordium. This names it, and makes a second report harmless.
        source=f"payment:{transaction}",
    )
    return written is not None
