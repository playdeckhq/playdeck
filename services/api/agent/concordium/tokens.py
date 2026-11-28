"""
The units a persona's prices, budgets and payments are in: CCD, and EUDemo (a test euro token).

EUDemo is a protocol-level token (PLT) on Concordium testnet. Read from the node on 22 Nov 2026 (getTokenInfo):
token id "EUDemo", 6 decimals, its issuer keeps an allow list. It is not money: the app calls it "EUDemo (test euro
token)" and never shows a euro sign.

Concordium's rule for a PLT with an allow list: "both accounts must be on the allow list" for a transfer to go
through (docs, tutorials/plt/operations.rst). Only the issuer adds accounts; on testnet the owner asks for it in
the allow-list dApp with a nationality proof from the wallet that holds the account's identity. So before an
EUDemo price is asked for or paid, both accounts are looked up here, and a missing one is said in words instead
of becoming a failed transaction. The lookup is Concordium's testnet wallet proxy, which reports each account's
token state as the node does.
"""

from __future__ import annotations

import httpx

CCD = "CCD"
EUDEMO = "EUDemo"
# Decimals of each unit. Amounts are always whole numbers of the smallest unit: micro CCD, or millionths of EUDemo.
DECIMALS = {CCD: 6, EUDEMO: 6}
# Tokens whose issuer keeps an allow list, as the node reported on 22 Nov 2026. Were the issuer to drop the list,
# checking it here would only be stricter than the chain.
_ALLOW_LISTED = {EUDEMO}
# How a unit is named to the owner. A test token never reads as real money.
LABELS = {CCD: "CCD", EUDEMO: "EUDemo"}
LONG_LABELS = {CCD: "CCD", EUDEMO: "EUDemo (test euro token)"}

WALLET_PROXY = "https://wallet-proxy.testnet.concordium.com"
_TIMEOUT_SECONDS = 15


class TokenStateUnavailable(RuntimeError):
    """The wallet proxy could not say whether an account may hold a token."""


def unit_of(asset: object) -> str | None:
    """The unit an x402 asset or a stored asset names, ignoring case as the x402 facilitator does. None for any other."""
    named = str(asset or "").upper()
    return next((unit for unit in DECIMALS if unit.upper() == named), None)


def amount_text(amount: int, unit: str) -> str:
    """A whole number of the unit's smallest part, written in the unit, without trailing zeros: 500000 -> "0.5"."""
    whole, fraction = divmod(int(amount), 10 ** DECIMALS[unit])
    digits = f"{fraction:0{DECIMALS[unit]}d}".rstrip("0")
    return f"{whole}.{digits}" if digits else str(whole)


def money(amount: int, unit: str) -> str:
    """An amount with its unit, as receipts and messages say it: "0.5 EUDemo"."""
    return f"{amount_text(amount, unit)} {LABELS[unit]}"


def not_listed(account: str, unit: str) -> str:
    return f"{account} is not on the {LABELS[unit]} allow list yet"


def listed(account: str, unit: str, http=httpx) -> bool:
    """
    True when `account` may hold and receive `unit`: CCD always; a token without an allow list always; else when the
    account is on the issuer's list. Raises TokenStateUnavailable when the wallet proxy cannot say.
    """
    if unit not in _ALLOW_LISTED:
        return True
    try:
        answer = http.get(f"{WALLET_PROXY}/v2/accBalance/{account}", timeout=_TIMEOUT_SECONDS)
        if answer.status_code == 404:
            # No such account on chain: it is on no list.
            return False
        answer.raise_for_status()
        held = answer.json()["finalizedBalance"].get("accountTokens") or []
    except (httpx.HTTPError, ValueError, KeyError, AttributeError) as error:
        raise TokenStateUnavailable(f"the wallet proxy did not say ({type(error).__name__})") from error
    for entry in held:
        token = (entry.get("token") or {}).get("tokenId") if isinstance(entry, dict) else None
        if unit_of(token) == unit:
            return ((entry.get("tokenAccountState") or {}).get("state") or {}).get("allowList") is True
    return False
