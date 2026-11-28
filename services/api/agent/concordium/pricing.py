"""
What a call to a persona costs, and the record of being paid for one.

An owner can put a price on calls to their persona, in CCD, in EUDemo (a test euro token,
agent/concordium/tokens.py), or in both. The gateway asks a calling agent for it before it passes
the call on (the x402 way), offering each unit the owner set, and the payment goes straight to
the persona's `agentWallet` in Concordium's Agent Registry, read from the chain for each price
(the registry sets it to the owner's account at register; the owner can move it). A buyer that
checks the 402 against the registry, as Playdeck's own buyers do, finds the same account. This
API never holds the money and never signs anything for it.

Only a persona with a verified owner can have a price. Without an owner account on chain
there is nobody to pay.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone

import config
from agent import receipts
from agent.concordium import registration, sellers, tokens

# The largest price the database accepts, in either unit: 1,000 CCD or 1,000 EUDemo. Above that is a slip of the hand.
MAX_PRICE_MICRO_CCD = 1_000_000_000
# The database column of each unit's price. price_eudemo arrives with persona migration 0021_eudemo; a row read
# before it simply has no EUDemo price.
_COLUMNS = {tokens.CCD: "price_micro_ccd", tokens.EUDEMO: "price_eudemo"}

# A badge is a token address in base58: the digits and letters without 0, O, I and l.
_BADGE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{10,60}$")
# A Concordium transaction hash: SHA-256 in hex, exactly 64 characters, each 0 to 9 or a to f.
_TRANSACTION = re.compile(r"^[0-9a-f]{64}$")


class PriceError(RuntimeError):
    """The price cannot be set as asked. The message is one a person can read."""


class _Unchanged:
    """Marks a unit's price that set_price leaves as it is."""


UNCHANGED = _Unchanged()


@dataclass(frozen=True)
class Price:
    # Micro CCD, or None when calls cannot be paid in CCD.
    micro_ccd: int | None
    # The Concordium account that is paid: the persona's agentWallet, as the Agent Registry records it.
    pay_to: str
    # The persona's badge, so a buyer can look the wallet up without trusting this answer.
    badge: str | None = None
    # Millionths of EUDemo, or None when calls cannot be paid in EUDemo.
    eudemo: int | None = None

    def amounts(self) -> list[tuple[str, int]]:
        """Each unit a call may be paid in, with its amount, CCD first."""
        return [(unit, amount) for unit, amount in ((tokens.CCD, self.micro_ccd), (tokens.EUDEMO, self.eudemo)) if amount is not None]


def _amount(record: dict | None, unit: str) -> int | None:
    value = (record or {}).get(_COLUMNS[unit])
    return None if value is None else int(value)


def _payable(record: dict | None) -> bool:
    """True when the persona has an owner on chain that a payment can go to."""
    return bool(record and record.get("badge") and record.get("owner_account") and record.get("status") != "revoked")


def asks_price(user_id: str) -> bool:
    """Whether the owner has put a price on calls. Reads only the API's record, never the chain."""
    record = registration.load_record(user_id)
    return any(_amount(record, unit) is not None for unit in _COLUMNS) and _payable(record)


def price_of(user_id: str) -> Price | None:
    """
    What a call to this user's persona costs, or None when calls are free. The account to pay is read from the
    chain, never from this database. Raises service.RegistryError when the registry cannot say: the gateway then
    passes no call on, since nobody can say whether it is free or whom to pay.
    """
    record = registration.load_record(user_id)
    micro_ccd, eudemo = _amount(record, tokens.CCD), _amount(record, tokens.EUDEMO)
    # A price set before the owner revoked the persona is not asked for any more.
    if (micro_ccd is None and eudemo is None) or not _payable(record) or not record.get("token_id"):
        return None
    wallet = sellers.registered_wallet(str(record["token_id"]))
    # No wallet on chain: the agent was revoked or transferred since the record was read. Nobody is asked to pay.
    if wallet is None:
        return None
    return Price(micro_ccd=micro_ccd, pay_to=wallet, badge=record.get("badge"), eudemo=eudemo)


def set_price(user_id: str, micro_ccd: int | None | _Unchanged, eudemo: int | None | _Unchanged = UNCHANGED) -> Price | None:
    """
    Set what a call costs: in micro CCD, in millionths of EUDemo, or both. None stops that unit being taken;
    UNCHANGED leaves it as it is. With neither unit left, calls are free again.
    """
    record = registration.load_record(user_id)
    asked = {unit: amount for unit, amount in ((tokens.CCD, micro_ccd), (tokens.EUDEMO, eudemo)) if not isinstance(amount, _Unchanged)}
    if not asked:
        return price_of(user_id)
    if any(amount is not None for amount in asked.values()):
        if not _payable(record):
            raise PriceError("Only a persona with a verified owner can be paid. Register it on Concordium first.")
        for unit, amount in asked.items():
            if amount is not None and not 1 <= amount <= MAX_PRICE_MICRO_CCD:
                raise PriceError(f"A price is between 0.000001 and {tokens.money(MAX_PRICE_MICRO_CCD, unit)}.")
        if asked.get(tokens.EUDEMO) is not None:
            _can_receive_eudemo(record)
    elif record is None:
        # Nothing to clear: a persona with no record has no price.
        return None
    changes: dict = {_COLUMNS[unit]: amount for unit, amount in asked.items()}
    try:
        config.get_supabase().table("persona_concordium").update({**changes, "updated_at": datetime.now(timezone.utc).isoformat()}).eq("user_id", user_id).execute()
    except Exception as error:
        # Before migration 0021_eudemo the column is not there; CCD prices keep working.
        if _COLUMNS[tokens.EUDEMO] in str(error) and tokens.EUDEMO in asked:
            raise PriceError("Prices in EUDemo need the database update 0021_eudemo first. CCD prices work now.") from error
        raise
    return price_of(user_id)


def _can_receive_eudemo(record: dict) -> None:
    """
    Refuses, in words, an EUDemo price that nobody could pay: the token keeps an allow list, and the account calls
    are paid to must be on it (a payer's must be too, which the payer's side checks).
    """
    wallet = sellers.registered_wallet(str(record.get("token_id") or "")) if record.get("token_id") else None
    if wallet is None:
        raise PriceError("Concordium shows no wallet for this persona's agent, so nobody could be paid. Nothing was changed.")
    try:
        listed = tokens.listed(wallet, tokens.EUDEMO)
    except tokens.TokenStateUnavailable as error:
        raise PriceError(f"Concordium could not say whether {wallet} is on the EUDemo allow list ({error}). Try again shortly.") from error
    if not listed:
        raise PriceError(
            f"The account calls are paid to, {tokens.not_listed(wallet, tokens.EUDEMO)}. Ask for EUDemo for it at "
            "allowlist.testnet.concordium.com from the wallet that holds it, then set the price again."
        )


def _short(badge: str) -> str:
    return badge if len(badge) <= 9 else f"{badge[:4]}…{badge[-4:]}"


def record_payment(user_id: str, badge: str, micro_ccd: int, transaction: str, asset: str = tokens.CCD) -> bool:
    """
    Write the receipt for one call that was paid for. The gateway reports it once the transfer
    is final. Reporting the same transfer twice writes one receipt.

    False when the receipt could not be written, so the gateway can report it again.
    """
    unit = tokens.unit_of(asset)
    if unit is None or not _BADGE.match(badge) or not _TRANSACTION.match(transaction) or not 1 <= micro_ccd <= MAX_PRICE_MICRO_CCD:
        raise PriceError("That is not a payment the gateway could have settled.")
    written = receipts.record(
        user_id,
        kind="action",
        decided_by="rule",
        outcome="done",
        what=f"Was paid {tokens.money(micro_ccd, unit)} by agent {_short(badge)} for a call",
        detail="your price for a call",
        # The transfer itself is on Concordium. This names it, and makes a second report harmless.
        source=f"payment:{transaction}",
    )
    return written is not None
