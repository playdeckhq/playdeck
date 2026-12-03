"""
Spending inside limits: budgets, spend requests and passkey approvals.

The owner gives their persona a budget: a cap, the sellers it may pay, an end date (an open mandate). When the
persona wants to buy something it first asks the seller for the price without paying, then writes a spend
request: the exact amount, the payee and the budget it comes out of. The owner approves that request with a
passkey on their device. The passkey signs the hash of the request, so what was approved is exactly what can be
paid (a closed mandate). agent/concordium/payments.py then pays it from the persona's own account in the vault,
and the vault checks the passkey signature again before it signs the transfer.

The model mirrors Concordium's planned Enhanced Locks (protocol roadmap, March 2027), so a budget can move onto
one for mainnet without changing what the owner agreed to:

  * create: a budget is an amount, the destinations it may pay (sellers by host or account; empty means any) and
    an end date. Its terms are hashed and the hash is in the owner's receipt.
  * fund: the owner sends CCD to the persona's own account. A budget sets aside nothing on chain yet.
  * draw down: each spend request is one draw against one budget, of an exact amount to one destination.
  * cancel: revoking a budget releases what was not drawn, refuses its open draws, and nothing more is drawn.
  * every draw passes one allow/deny check, `allows` (on chain, the lock's rule contract returning true or
    false). It runs when the draw is asked for and again right before it is paid.

How a spend request is hashed, so the vault and anyone holding a receipt can repeat it:

    SHA-256( JSON of the request, keys sorted, no spaces, UTF-8 )

A budget is in one unit, CCD or EUDemo (a test euro token, agent/concordium/tokens.py), and pays only prices in
that unit. Amounts are whole numbers of the unit's smallest part everywhere: micro CCD, or millionths of EUDemo.
The `*_micro_ccd` names on rows and in spend requests are kept for both units, so hashes of requests made before
EUDemo still repeat. Until persona migration 0018_persona_budgets (packages/db) is run, reads answer empty and
writes say the feature is not set up, rather than failing.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import secrets
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import serialization
from webauthn import (
    generate_authentication_options,
    generate_registration_options,
    options_to_json,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import (
    base64url_to_bytes,
    bytes_to_base64url,
    decode_credential_public_key,
    decoded_public_key_to_cryptography,
)
from webauthn.helpers.cose import COSEAlgorithmIdentifier
from webauthn.helpers.exceptions import InvalidAuthenticationResponse, InvalidRegistrationResponse
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

import config
from agent import receipts
from agent.concordium import sellers, tokens
from services import vault_client

logger = logging.getLogger(__name__)

# Concordium testnet as CAIP-2 names it: "ccd:" and the start of the genesis block hash. The only network paid on.
TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27"
MICRO_CCD_PER_CCD = 1_000_000
# The most a budget may hold: 1,000 CCD. Above that is a slip of the hand, on testnet or not.
MAX_CAP_MICRO_CCD = 1_000_000_000
# A budget runs a year at most. A standing permission with no end is what this feature exists to avoid.
MAX_BUDGET_DAYS = 366
MAX_PAYEES = 20
# How long the owner has to tap. Long enough to reach a phone from a Telegram ping, short enough that the
# price the seller named is still its price.
SPEND_TTL = timedelta(minutes=10)
# A purchase may send a JSON body (a POST), as sellers that price a question in its body ask. Far above any paid call's
# arguments, and small enough to show the owner and to carry in the spend request the passkey signs.
MAX_BODY_BYTES = 4096
# Spends for one address looked at when matching one by its body: a persona does not keep more open for one address.
_SAME_ADDRESS_ROWS = 20
# A passkey registration has to be finished within this. WebAuthn's own timeout is shorter.
_CHALLENGE_SECONDS = 300
# The browser waits this long for a tap before it gives up.
_TAP_TIMEOUT_MS = 120_000

# A spend counts against its budget from the moment it is approved: two approvals cannot both take the last CCD.
_RESERVED = ("approved", "paying", "paid")
_OPEN = ("pending", "approved")
# Kinds of passkey taken: ES256 (most phones and laptops), EdDSA, RS256 (older Windows Hello). The vault checks
# these three itself.
_ALGORITHMS = [
    COSEAlgorithmIdentifier.ECDSA_SHA_256,
    COSEAlgorithmIdentifier.EDDSA,
    COSEAlgorithmIdentifier.RSASSA_PKCS1_v1_5_SHA_256,
]
# PostgREST's answers for a table that does not exist: Postgres' own code, and the schema cache's.
_MISSING_TABLE = ("42P01", "PGRST205")


class BudgetError(RuntimeError):
    """Something about a budget or a spend could not be done. The message is one a person can read."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def canonical(value) -> bytes:
    """The one way a spend request is written before hashing. Must match services/vault/vault.py canonical()."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def hash_of(value) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def format_ccd(micro_ccd: int) -> str:
    whole, fraction = divmod(int(micro_ccd), MICRO_CCD_PER_CCD)
    digits = f"{fraction:06d}".rstrip("0")
    return f"{whole}.{digits}" if digits else str(whole)


def unit_of_row(row: dict) -> str:
    """The unit of a budget or a spend. Rows written before EUDemo carry "CCD"."""
    return tokens.unit_of(row.get("asset")) or tokens.CCD


def _money(row: dict, field: str = "amount_micro_ccd") -> str:
    return tokens.money(int(row[field]), unit_of_row(row))


def short(account: str) -> str:
    return account if len(account) <= 13 else f"{account[:6]}…{account[-6:]}"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="seconds")


def _moment(value: str | datetime) -> datetime:
    return value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _table(name: str):
    return config.get_supabase().table(name)


def _missing(error: Exception) -> bool:
    return getattr(error, "code", None) in _MISSING_TABLE


def _unit_not_allowed(error: Exception) -> bool:
    """True when the database still holds budgets to CCD only (persona_budgets_asset_check before 0021_eudemo)."""
    return "persona_budgets_asset_check" in str(error)


def _not_set_up(error: Exception) -> BudgetError:
    logger.warning("[budgets] the budgets tables are not there yet: %s", error)
    return BudgetError("Spending is not set up on this server yet.", 503)


# ── Budgets ───────────────────────────────────────────────────────────


def _spent_by_budget(user_id: str) -> dict[str, int]:
    rows = _table("persona_spend_requests").select("budget_id,amount_micro_ccd").eq("user_id", user_id).in_("status", list(_RESERVED)).execute().data or []
    spent: dict[str, int] = {}
    for row in rows:
        if row.get("budget_id"):
            spent[row["budget_id"]] = spent.get(row["budget_id"], 0) + int(row["amount_micro_ccd"])
    return spent


def _with_totals(row: dict, spent: int, moment: datetime) -> dict:
    cap = int(row["cap_micro_ccd"])
    ended = _moment(row["ends_at"]) <= moment
    return {
        **row,
        "spent_micro_ccd": spent,
        "remaining_micro_ccd": max(cap - spent, 0),
        # What the owner sees: a budget past its end reads "ended" whatever its stored status.
        "state": "ended" if ended and row["status"] == "active" else row["status"],
    }


def list_budgets(user_id: str) -> list[dict]:
    try:
        rows = _table("persona_budgets").select("*").eq("user_id", user_id).order("created_at", desc=True).execute().data or []
        spent = _spent_by_budget(user_id)
    except Exception as error:
        if _missing(error):
            return []
        raise
    moment = _now()
    return [_with_totals(row, spent.get(row["id"], 0), moment) for row in rows]


def _budget(user_id: str, budget_id: str) -> dict:
    rows = _table("persona_budgets").select("*").eq("user_id", user_id).eq("id", budget_id).limit(1).execute().data
    if not rows:
        raise BudgetError("That budget could not be found.", 404)
    return rows[0]


def _clean_payees(payees: list[str]) -> list[str]:
    cleaned: list[str] = []
    for entry in payees:
        text = entry.strip()
        if not text:
            continue
        if len(text) > 253 or " " in text:
            raise BudgetError(f"“{text[:40]}” is not a seller's address or account.")
        # A host is written in lower case. An account address is base58, where case is part of the address.
        cleaned.append(text.lower() if "." in text else text)
    if len(cleaned) > MAX_PAYEES:
        raise BudgetError(f"A budget names at most {MAX_PAYEES} sellers.")
    return sorted(set(cleaned))


def create_budget(
    user_id: str,
    *,
    name: str,
    cap_micro_ccd: int,
    ends_at: datetime,
    payees: list[str],
    verified_only: bool = True,
    ask_above_micro_ccd: int = 0,
    task_id: str | None = None,
    asset: str = tokens.CCD,
) -> dict:
    """
    Give the persona a budget, in CCD or EUDemo. Amounts are in that unit's smallest part. The owner's own act, so
    it leaves a receipt in their words.
    """
    unit = tokens.unit_of(asset)
    if unit is None:
        raise BudgetError("A budget is in CCD or EUDemo (test euro token).")
    name = " ".join(name.split())
    if not 1 <= len(name) <= 80:
        raise BudgetError("Give the budget a name of up to 80 characters.")
    if not 1 <= cap_micro_ccd <= MAX_CAP_MICRO_CCD:
        raise BudgetError(f"A budget is between 0.000001 and {tokens.money(MAX_CAP_MICRO_CCD, unit)}.")
    if not 0 <= ask_above_micro_ccd <= cap_micro_ccd:
        raise BudgetError("The no-tap limit must be between zero and the budget itself.")
    moment = _now()
    ends_at = ends_at.astimezone(timezone.utc)
    if ends_at <= moment or ends_at > moment + timedelta(days=MAX_BUDGET_DAYS):
        raise BudgetError("A budget ends some time in the next year.")
    cleaned = _clean_payees(payees)
    terms = {
        "v": 1,
        "persona": user_id,
        "name": name,
        "task_id": task_id,
        "cap_micro_ccd": str(cap_micro_ccd),
        "asset": unit,
        "network": TESTNET,
        "destinations": cleaned,
        "verified_only": verified_only,
        "ask_above_micro_ccd": str(ask_above_micro_ccd),
        "ends_at": _iso(ends_at),
    }
    row = {
        "id": str(uuid.uuid4()),
        "user_id": user_id,
        "name": name,
        "task_id": task_id,
        "cap_micro_ccd": cap_micro_ccd,
        "asset": unit,
        "payees": cleaned,
        "verified_only": verified_only,
        "ask_above_micro_ccd": ask_above_micro_ccd,
        "ends_at": _iso(ends_at),
        "status": "active",
        "hash": hash_of(terms),
    }
    try:
        saved = (_table("persona_budgets").insert(row).execute().data or [row])[0]
    except Exception as error:
        if _missing(error):
            raise _not_set_up(error) from error
        if unit != tokens.CCD and _unit_not_allowed(error):
            raise BudgetError("Budgets in EUDemo need the database update 0021_eudemo first. CCD budgets work now.", 503) from error
        raise
    who = "any seller" if not cleaned else ", ".join(cleaned[:3]) + (" and more" if len(cleaned) > 3 else "")
    tap = "a tap for every spend" if ask_above_micro_ccd == 0 else f"a tap above {tokens.money(ask_above_micro_ccd, unit)}"
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what=f"Gave your persona a budget of {tokens.money(cap_micro_ccd, unit)} for {name}",
        detail=f"set it in the app: {who}{', verified agents only' if verified_only else ''}; {tap}; ends {ends_at:%d %b %Y}",
        source=f"budget:{saved['id']}",
    )
    push_no_tap_limit(user_id)
    return _with_totals(saved, 0, moment)


def set_budget_status(user_id: str, budget_id: str, status: str) -> dict:
    """
    Pause, resume or revoke a budget. Revoking is the lock's cancel and is final: what was not drawn is
    released, open draws are refused, and the budget pays nothing again.
    """
    if status not in ("active", "paused", "revoked"):
        raise BudgetError("A budget is active, paused or revoked.")
    budget = _budget(user_id, budget_id)
    if budget["status"] == "revoked":
        raise BudgetError("That budget was revoked and cannot be used again.", 409)
    if budget["status"] == status:
        return _with_totals(budget, _spent_by_budget(user_id).get(budget_id, 0), _now())
    updated = (
        _table("persona_budgets").update({"status": status, "updated_at": _iso(_now())}).eq("user_id", user_id).eq("id", budget_id).execute().data
        or [{**budget, "status": status}]
    )[0]
    detail = "did it in the app"
    if status == "revoked":
        for waiting in _OPEN:
            _table("persona_spend_requests").update({"status": "refused", "error": "its budget was revoked", "updated_at": _iso(_now())}).eq("user_id", user_id).eq("budget_id", budget_id).eq("status", waiting).execute()
        drawn = _spent_by_budget(user_id).get(budget_id, 0)
        released = max(int(budget["cap_micro_ccd"]) - drawn, 0)
        unit = unit_of_row(budget)
        detail += f"; {tokens.money(drawn, unit)} was drawn, the other {tokens.money(released, unit)} is released and cannot be spent from it"
    verb = {"active": "Resumed", "paused": "Paused", "revoked": "Revoked"}[status]
    receipts.record(user_id, kind="action", decided_by="you", outcome="done", what=f"{verb} the budget {budget['name']}", detail=detail, source=f"budget:{budget_id}:{status}:{int(time.time())}")
    push_no_tap_limit(user_id)
    return _with_totals(updated, _spent_by_budget(user_id).get(budget_id, 0), _now())


def push_no_tap_limit(user_id: str) -> None:
    """
    Tell the vault the largest spend that may go without a tap: the highest such limit of any active budget.
    The vault refuses a spend without a passkey above it, whatever this API says.
    """
    if not vault_client.configured():
        return
    moment = _now()
    live = [b for b in list_budgets(user_id) if b["status"] == "active" and _moment(b["ends_at"]) > moment]
    limit = max((int(b["ask_above_micro_ccd"]) for b in live if unit_of_row(b) == tokens.CCD), default=0)
    # Per token: the same no-tap limit, and a ceiling of the largest such budget, so the vault refuses any token
    # spend bigger than what the owner set aside in that token, whatever this API says.
    token_limits = {
        unit: {
            "no_tap": max((int(b["ask_above_micro_ccd"]) for b in live if unit_of_row(b) == unit), default=0),
            "max_spend": max((int(b["cap_micro_ccd"]) for b in live if unit_of_row(b) == unit), default=0),
        }
        for unit in tokens.DECIMALS
        if unit != tokens.CCD
    }
    try:
        vault_client.wallet_limits(user_id, limit, tokens=token_limits)
    except vault_client.VaultUnavailable as error:
        # The vault keeps its last limit, which can only be stricter or as strict: a lowered limit not pushed
        # yet still lets small spends through without a tap until it is pushed. Said loudly.
        logger.error("[budgets] the vault's no-tap limit for %s was not updated: %s", user_id, error)


# ── Sellers ───────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Offer:
    """What a seller asked for in its 402 answer (the x402 PAYMENT-REQUIRED header)."""

    # In the unit's smallest part: micro CCD, or millionths of EUDemo.
    amount_micro_ccd: int
    # "CCD" or "EUDemo" when it is a unit this wallet pays in; otherwise the asset as the seller named it.
    asset: str
    payee: str
    network: str
    fee_payer: str | None
    max_timeout_seconds: int
    # The requirement exactly as the seller sent it, handed back with the payment.
    accepted: dict
    resource: dict | None
    extensions: dict | None


def read_offers(header: str | None) -> list[Offer]:
    """Every way to pay a seller names in a PAYMENT-REQUIRED header, in its order. Empty when none can be read."""
    if not header:
        return []
    try:
        required = json.loads(base64.b64decode(header))
    except ValueError:
        return []
    if not isinstance(required, dict):
        return []
    accepts = [a for a in required.get("accepts") or [] if isinstance(a, dict)]
    return [offer for offer in (_offer(required, a) for a in accepts) if offer is not None]


def read_offer(header: str | None, unit: str | None = None) -> Offer | None:
    """
    The seller's price in `unit`, or, with no unit named, the first in a unit this wallet pays on testnet (else the
    first at all, so the refusal can name it). None when there is none, or it cannot be read.
    """
    offers = read_offers(header)
    if unit is not None:
        return next((o for o in offers if o.asset == unit and o.network == TESTNET), None)
    return next((o for o in offers if tokens.unit_of(o.asset) and o.network == TESTNET), offers[0] if offers else None)


def choose_offer(user_id: str, offers: list[Offer]) -> Offer | None:
    """
    Which of a seller's prices to ask the owner about: one in a unit some active budget is in, CCD first. With no
    such budget, the first payable one, so the refusal names a price the owner could have set a budget for.
    """
    payable = [o for o in offers if tokens.unit_of(o.asset) and o.network == TESTNET]
    budgeted = {unit_of_row(b) for b in list_budgets(user_id) if b["state"] == "active"}
    for unit in tokens.DECIMALS:
        match = next((o for o in payable if o.asset == unit and unit in budgeted), None)
        if match is not None:
            return match
    return payable[0] if payable else (offers[0] if offers else None)


def _offer(required: dict, chosen: dict) -> Offer | None:
    if not str(chosen.get("amount", "")).isdigit() or not isinstance(chosen.get("payTo"), str):
        return None
    extra = chosen.get("extra") if isinstance(chosen.get("extra"), dict) else {}
    return Offer(
        amount_micro_ccd=int(chosen["amount"]),
        asset=tokens.unit_of(chosen.get("asset") or tokens.CCD) or str(chosen.get("asset")).upper(),
        payee=chosen["payTo"],
        network=str(chosen.get("network", "")),
        fee_payer=extra.get("feePayer") if isinstance(extra.get("feePayer"), str) else None,
        max_timeout_seconds=int(chosen.get("maxTimeoutSeconds") or 60),
        accepted=chosen,
        resource=required.get("resource") if isinstance(required.get("resource"), dict) else None,
        extensions=required.get("extensions") if isinstance(required.get("extensions"), dict) else None,
    )


# ── Spend requests ────────────────────────────────────────────────────


# The rules of `allows`, in the order it applies them. A refusal from a later rule came closer to being allowed.
_RULES = ("state", "unit", "destination", "room", "verified")


def allows(budget: dict, *, host: str, payee: str, amount: int, verified: bool, unit: str = tokens.CCD) -> tuple[bool, str, str]:
    """
    The one allow/deny check for a draw against a budget (a budget from list_budgets, with its totals). Returns
    (allowed, the rule that refused, why in words). A budget pays only in its own unit: a CCD budget never pays an
    EUDemo price, nor the other way round. The network is checked before a budget is looked at. `verified` comes
    only from sellers.check: the payee is the registered agentWallet of an Active agent on Concordium.
    """
    if budget["state"] != "active":
        return False, "state", f"{budget['name']} is {budget['state']}"
    if unit_of_row(budget) != unit:
        return False, "unit", f"{budget['name']} pays in {tokens.LABELS[unit_of_row(budget)]}, not {tokens.LABELS[unit]}"
    listed = budget.get("payees") or []
    if listed and host not in listed and payee not in listed:
        return False, "destination", f"{budget['name']} does not pay {host}"
    if budget["remaining_micro_ccd"] < amount:
        return False, "room", f"only {tokens.amount_text(budget['remaining_micro_ccd'], unit)} of {_money(budget, 'cap_micro_ccd')} is left in {budget['name']}"
    if budget["verified_only"] and not verified:
        return False, "verified", f"{short(payee)} is not a verified agent on Concordium, and {budget['name']} pays verified agents only"
    return True, "", ""


def _fitting_budget(user_id: str, host: str, payee: str, amount: int, budget_id: str | None, verified: bool, unit: str = tokens.CCD) -> tuple[dict | None, str]:
    """The budget this draw comes out of, or None and the reason, in words, that none allows it."""
    budgets = [b for b in list_budgets(user_id) if b["state"] == "active"]
    if budget_id:
        budgets = [b for b in budgets if b["id"] == budget_id]
    if not budgets:
        return None, "you have no active budget for your persona to spend from"
    verdicts = [(b, *allows(b, host=host, payee=payee, amount=amount, verified=verified, unit=unit)) for b in budgets]
    allowed = [b for b, ok, _rule, _why in verdicts if ok]
    if allowed:
        # The budget that ends first is drawn first, so money set aside for longer stays there.
        return min(allowed, key=lambda b: _moment(b["ends_at"])), ""
    # The owner is told the refusal they can act on: from the budget that came closest, the roomiest among equals.
    _closest, _ok, rule, why = max(verdicts, key=lambda v: (_RULES.index(v[2]), v[0]["remaining_micro_ccd"]))
    if rule == "unit":
        return None, f"none of your active budgets is in {tokens.LONG_LABELS[unit]}"
    if rule == "destination":
        return None, f"none of your budgets lets your persona pay {host}"
    return None, why


def create_spend_request(
    user_id: str,
    url: str,
    offer: Offer,
    *,
    budget_id: str | None = None,
    seller: sellers.SellerCheck | None = None,
    payer: str | None = None,
    body: str | None = None,
) -> dict:
    """
    Write down what the persona wants to pay, before anything is paid. Refused here when no budget fits, or when
    Concordium shows the seller's price names an account that is not its registered wallet; the refusal is a
    receipt and a row in the ledger, and the owner is never asked to approve it.
    """
    host = urlsplit(url).hostname or ""
    spend_id = str(uuid.uuid4())
    moment = _now()
    if seller is None:
        seller = sellers.check(url, offer.accepted, offer.payee)
    verified = seller.verified
    unit = tokens.unit_of(offer.asset)
    if unit is None or offer.network != TESTNET:
        budget, reason = None, f"{host} asks to be paid in {offer.asset} on {offer.network or 'an unnamed network'}, and your persona pays CCD or EUDemo on Concordium testnet only"
    elif seller.refused:
        budget, reason = None, seller.reason
    else:
        budget, reason = None, not_on_allow_list(unit, offer.payee, payer)
        if not reason:
            budget, reason = _fitting_budget(user_id, host, offer.payee, offer.amount_micro_ccd, budget_id, verified, unit)
    unit = unit or tokens.CCD
    request = {
        "v": 1,
        "id": spend_id,
        "persona": user_id,
        "budget_id": budget["id"] if budget else None,
        "task": budget["name"] if budget else None,
        "url": url,
        "host": host,
        "payee": offer.payee,
        "asset": unit,
        "amount_micro_ccd": str(offer.amount_micro_ccd),
        "network": TESTNET,
        # What Concordium said about the payee when the price was read. The owner's tap signs this too.
        "seller": seller.terms(),
        "expires_at": _iso(moment + SPEND_TTL),
        # Two requests for the same thing at the same second still hash apart, so each approval is single use.
        "nonce": secrets.token_hex(8),
    }
    if body is not None:
        # The body is part of what is bought, so the passkey signs it too; its digest is what spends are matched by.
        request.update({"method": "POST", "body": body, "body_sha256": body_digest(body)})
    row = {
        "id": spend_id,
        "user_id": user_id,
        "budget_id": request["budget_id"],
        "url": url,
        "host": host,
        "payee": offer.payee,
        "asset": offer.asset,
        "amount_micro_ccd": offer.amount_micro_ccd,
        "request": request,
        "hash": hash_of(request),
        "status": "pending" if budget else "refused",
        "expires_at": request["expires_at"],
        "error": reason or None,
    }
    try:
        saved = (_table("persona_spend_requests").insert(row).execute().data or [row])[0]
    except Exception as error:
        if _missing(error):
            raise _not_set_up(error) from error
        raise
    if budget is None:
        receipts.record(
            user_id,
            kind="action",
            decided_by="rule",
            outcome="refused",
            what=f"Did not ask to pay {tokens.amount_text(offer.amount_micro_ccd, unit)} {offer.asset} to {short(offer.payee)} for {host}",
            detail=reason,
            source=f"spend:{spend_id}:refused",
        )
        raise BudgetError(f"Nothing was paid: {reason}.", 403)
    return {**saved, "budget": budget}


def not_on_allow_list(unit: str, payee: str, payer: str | None) -> str:
    """Why a token payment cannot go through: payer or payee is not on the token's allow list. Empty when both are."""
    try:
        for account in [a for a in (payer, payee) if a]:
            if not tokens.listed(account, unit):
                who = "your persona's account" if account == payer else "the seller's account"
                return f"{who} {tokens.not_listed(account, unit)}"
    except tokens.TokenStateUnavailable as error:
        # No answer is not a yes: a transfer the chain may refuse is not put to the owner.
        return f"Concordium could not say whether the {tokens.LABELS[unit]} allow list holds both accounts: {error}"
    return ""


def spend(user_id: str, spend_id: str) -> dict:
    rows = _table("persona_spend_requests").select("*").eq("user_id", user_id).eq("id", spend_id).limit(1).execute().data
    if not rows:
        raise BudgetError("That spend could not be found.", 404)
    return _expire_if_late(rows[0])


def _expire_if_late(row: dict) -> dict:
    if row["status"] == "pending" and _moment(row["expires_at"]) <= _now():
        _table("persona_spend_requests").update({"status": "expired", "updated_at": _iso(_now())}).eq("id", row["id"]).eq("status", "pending").execute()
        return {**row, "status": "expired"}
    return row


def list_spends(user_id: str, limit: int = 100) -> list[dict]:
    try:
        rows = _table("persona_spend_requests").select("*").eq("user_id", user_id).order("created_at", desc=True).limit(limit).execute().data or []
    except Exception as error:
        if _missing(error):
            return []
        raise
    return [_expire_if_late(row) for row in rows]


def body_digest(body: str | None) -> str | None:
    """The sha256 of a purchase's JSON body, in hex, as the spend request carries it. None for a purchase without one."""
    return hashlib.sha256(body.encode()).hexdigest() if body is not None else None


def _same_body(row: dict, body: str | None) -> bool:
    # Two purchases at one address with different bodies are different purchases (another token checked, another
    # question asked), so a tap or a paid answer for one never serves the other.
    return (row.get("request") or {}).get("body_sha256") == body_digest(body)


def find_open_spend(user_id: str, url: str, body: str | None = None) -> dict | None:
    """The newest spend for this address and body that still waits for a tap or a payment."""
    rows = _table("persona_spend_requests").select("*").eq("user_id", user_id).eq("url", url).in_("status", list(_OPEN)).order("created_at", desc=True).limit(_SAME_ADDRESS_ROWS).execute().data
    found = next((r for r in rows or [] if _same_body(r, body)), None)
    row = _expire_if_late(found) if found else None
    return row if row and row["status"] in _OPEN else None


def take_paid_result(user_id: str, url: str, body: str | None = None) -> dict | None:
    """
    A purchase that was paid after the owner tapped, whose answer the persona has not read yet. Taken once:
    the next request for the same address and body is a new purchase.
    """
    rows = _table("persona_spend_requests").select("*").eq("user_id", user_id).eq("url", url).eq("status", "paid").is_("delivered_at", "null").order("created_at", desc=True).limit(_SAME_ADDRESS_ROWS).execute().data
    found = next((r for r in rows or [] if _same_body(r, body)), None)
    if not found:
        return None
    _table("persona_spend_requests").update({"delivered_at": _iso(_now())}).eq("id", found["id"]).execute()
    return found


def _transition(spend_id: str, frm: str, values: dict) -> dict | None:
    """Move a spend from one status to the next, only if it is still in the first. None when another got there first."""
    rows = _table("persona_spend_requests").update({**values, "updated_at": _iso(_now())}).eq("id", spend_id).eq("status", frm).execute().data
    return rows[0] if rows else None


def approve_by_rule(user_id: str, row: dict, budget: dict) -> dict:
    """A spend at or below its budget's no-tap limit. The vault applies its own copy of that limit."""
    receipt = receipts.record(
        user_id,
        kind="decision",
        decided_by="rule",
        outcome="done",
        what=f"Approved paying {_money(row)} to {short(row['payee'])} for {row['host']}",
        detail=f"inside the no-tap limit of {budget['name']}",
        source=f"spend:{row['id']}:approved",
    )
    approved = _transition(row["id"], "pending", {"status": "approved", "approved_at": _iso(_now()), "receipt_hash": (receipt or {}).get("hash")})
    if approved is None:
        raise BudgetError("That spend was already decided.", 409)
    return approved


def decline(user_id: str, spend_id: str) -> dict:
    row = spend(user_id, spend_id)
    declined = _transition(spend_id, "pending", {"status": "declined"})
    if declined is None:
        raise BudgetError("That spend was already decided or has expired.", 409)
    receipts.record(
        user_id,
        kind="decision",
        decided_by="you",
        outcome="declined",
        what=f"Declined paying {_money(row)} to {short(row['payee'])} for {row['host']}",
        source=f"spend:{spend_id}:declined",
    )
    return declined


def claim_for_payment(user_id: str, spend_id: str) -> dict:
    """
    Take an approved spend for paying, once. It must not have expired and must still fit its budget, which
    may have been paused or revoked since the tap.
    """
    row = spend(user_id, spend_id)
    if row["status"] != "approved":
        raise BudgetError("That spend is not approved, or was already paid.", 409)
    if _moment(row["expires_at"]) <= _now():
        _transition(spend_id, "approved", {"status": "expired"})
        raise BudgetError("The approval for that spend expired before it was paid. Nothing was paid.", 410)
    if row.get("budget_id"):
        budget = next((b for b in list_budgets(user_id) if b["id"] == row["budget_id"]), None)
        if budget is None or budget["state"] != "active":
            _transition(spend_id, "approved", {"status": "refused", "error": "the budget was paused, revoked or ended after the approval"})
            raise BudgetError("Its budget was paused, revoked or ended after you approved. Nothing was paid.", 409)
        amount = int(row["amount_micro_ccd"])
        # This draw is already counted as spent from the budget since its approval, so it is given back for the check.
        verified = ((row.get("request") or {}).get("seller") or {}).get("verdict") == "verified"
        ok, _rule, why = allows(
            {**budget, "remaining_micro_ccd": budget["remaining_micro_ccd"] + amount},
            host=row["host"],
            payee=row["payee"],
            amount=amount,
            verified=verified,
            unit=unit_of_row(row),
        )
        if not ok:
            _transition(spend_id, "approved", {"status": "refused", "error": why})
            raise BudgetError(f"Its budget no longer allows it: {why}. Nothing was paid.", 409)
    claimed = _transition(spend_id, "approved", {"status": "paying"})
    if claimed is None:
        raise BudgetError("That spend is already being paid.", 409)
    return claimed


def refuse_approved(user_id: str, spend_id: str, reason: str) -> dict | None:
    """
    Refuse an approved spend of this user's that may no longer be paid, so its room in the budget is given back: an
    approved spend counts as spent, and is expired only when something tries to pay it. None when it was not approved.
    """
    rows = (
        _table("persona_spend_requests")
        .update({"status": "refused", "error": reason[:300], "updated_at": _iso(_now())})
        .eq("user_id", user_id)
        .eq("id", spend_id)
        .eq("status", "approved")
        .execute()
        .data
    )
    return rows[0] if rows else None


def mark_paid(spend_id: str, *, payer: str, transaction: str, memo: str, body: str) -> dict | None:
    return _transition(spend_id, "paying", {"status": "paid", "payer": payer, "tx_hash": transaction, "memo": memo, "result_body": body})


def mark_failed(spend_id: str, reason: str, *, payer: str | None = None) -> dict | None:
    values = {"status": "failed", "error": reason[:300]}
    if payer:
        values["payer"] = payer
    return _transition(spend_id, "paying", values)


def note_payer(spend_id: str, payer: str) -> None:
    """Name the persona's account on a spend being paid, so the facilitator's check can find it."""
    _table("persona_spend_requests").update({"payer": payer}).eq("id", spend_id).eq("status", "paying").execute()


def spend_check(*, payer: str, payee: str, amount_micro_ccd: int, asset: str, memo_hash: str | None) -> tuple[bool, str]:
    """
    The facilitator's question before it co-signs: may this transfer go? A Playdeck persona's account may pay
    only a spend that is being paid right now, to the payee and for the amount the owner approved. An account
    that never paid as a persona is someone else's wallet, and its spending is not this server's to limit.
    """
    try:
        known = _table("persona_spend_requests").select("id").eq("payer", payer).limit(1).execute().data
    except Exception as error:
        if _missing(error):
            return True, "no persona accounts here yet"
        raise
    if not known:
        return True, "not a persona's account"
    if not memo_hash:
        return False, "a persona pays only with the receipt hash in the memo"
    rows = _table("persona_spend_requests").select("*").eq("payer", payer).eq("status", "paying").execute().data or []
    for row in rows:
        same_unit = tokens.unit_of(asset) is not None and tokens.unit_of(asset) == unit_of_row(row)
        if memo_hash in (row.get("receipt_hash"), row.get("hash")) and row["payee"] == payee and int(row["amount_micro_ccd"]) == amount_micro_ccd and same_unit:
            return True, "an approved spend"
    return False, "no approved spend for this payee and amount"


# ── Passkeys ──────────────────────────────────────────────────────────

# Registration challenges, by user. Kept in memory: a registration takes a minute, and one lost to a restart
# is started again with a tap.
_challenges: dict[str, tuple[bytes, float]] = {}


def allowed_origin(origin: str | None) -> str:
    """The app address a passkey is used from. Only the app's own addresses: a passkey is bound to one site."""
    allowed = {config.FRONTEND_URL.rstrip("/"), *config.FRONTEND_EXTRA_ORIGINS}
    value = (origin or "").rstrip("/")
    if value not in allowed:
        raise BudgetError("Passkeys work only from the Playdeck app.", 403)
    return value


def rp_id_of(origin: str) -> str:
    return urlsplit(origin).hostname or ""


def _passkeys(user_id: str) -> list[dict]:
    try:
        return _table("persona_passkeys").select("*").eq("user_id", user_id).order("created_at").execute().data or []
    except Exception as error:
        if _missing(error):
            return []
        raise


def list_passkeys(user_id: str) -> list[dict]:
    return [
        {k: p.get(k) for k in ("id", "credential_id", "rp_id", "label", "in_vault", "created_at", "last_used_at", "transports")}
        for p in _passkeys(user_id)
    ]


def registration_options(user_id: str, origin: str, user_name: str) -> dict:
    origin = allowed_origin(origin)
    rp_id = rp_id_of(origin)
    options = generate_registration_options(
        rp_id=rp_id,
        rp_name="Playdeck",
        user_name=user_name or "owner",
        user_id=user_id.encode(),
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.PREFERRED, user_verification=UserVerificationRequirement.REQUIRED
        ),
        supported_pub_key_algs=_ALGORITHMS,
        exclude_credentials=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(p["credential_id"])) for p in _passkeys(user_id) if p["rp_id"] == rp_id],
    )
    _challenges[user_id] = (options.challenge, time.monotonic() + _CHALLENGE_SECONDS)
    return json.loads(options_to_json(options))


def finish_registration(user_id: str, origin: str, credential: dict, label: str) -> dict:
    origin = allowed_origin(origin)
    rp_id = rp_id_of(origin)
    challenge, deadline = _challenges.pop(user_id, (b"", 0.0))
    if not challenge or time.monotonic() > deadline:
        raise BudgetError("That took too long. Start adding the passkey again.", 410)
    try:
        verified = verify_registration_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=rp_id,
            expected_origin=origin,
            require_user_verification=True,
            supported_pub_key_algs=_ALGORITHMS,
        )
    except InvalidRegistrationResponse as error:
        raise BudgetError(f"The passkey could not be added: {error}", 400) from error
    credential_id = bytes_to_base64url(verified.credential_id)
    response = credential.get("response") if isinstance(credential.get("response"), dict) else {}
    transports = [t for t in response.get("transports") or [] if isinstance(t, str)][:8]
    label = " ".join((label or "This device").split())[:60] or "This device"
    in_vault = False
    if vault_client.configured():
        public = decoded_public_key_to_cryptography(decode_credential_public_key(verified.credential_public_key))
        der = public.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        try:
            vault_client.wallet_add_passkey(user_id, credential_id, der, rp_id, [origin])
            in_vault = True
        except vault_client.VaultUnavailable as error:
            # The passkey still approves in the ledger. The vault will not sign a spend approved with it until
            # it holds the key, which the page shows and a second add fixes.
            logger.warning("[budgets] passkey %s not added to the vault: %s", credential_id[:12], error)
    row = {
        "user_id": user_id,
        "credential_id": credential_id,
        "public_key": bytes_to_base64url(verified.credential_public_key),
        "sign_count": verified.sign_count,
        "rp_id": rp_id,
        "transports": transports,
        "label": label,
        "in_vault": in_vault,
    }
    try:
        saved = (_table("persona_passkeys").insert(row).execute().data or [row])[0]
    except Exception as error:
        if _missing(error):
            raise _not_set_up(error) from error
        raise
    receipts.record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Added a passkey for approving spends: {label}",
        detail="granted",
        source=f"passkey:{credential_id}",
    )
    return {k: saved.get(k) for k in ("id", "credential_id", "rp_id", "label", "in_vault", "created_at")}


def approval_options(user_id: str, spend_id: str, origin: str) -> dict:
    """What the browser needs to ask for a tap on this spend. The challenge is the spend's own hash."""
    origin = allowed_origin(origin)
    rp_id = rp_id_of(origin)
    row = spend(user_id, spend_id)
    if row["status"] != "pending":
        raise BudgetError("That spend no longer waits for you.", 409)
    mine = [p for p in _passkeys(user_id) if p["rp_id"] == rp_id]
    if not mine:
        raise BudgetError("Add a passkey on this device first.", 409)
    options = generate_authentication_options(
        rp_id=rp_id,
        challenge=bytes.fromhex(row["hash"]),
        allow_credentials=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(p["credential_id"])) for p in mine],
        user_verification=UserVerificationRequirement.REQUIRED,
        timeout=_TAP_TIMEOUT_MS,
    )
    return {"options": json.loads(options_to_json(options)), "spend": row}


def approve_with_passkey(user_id: str, spend_id: str, origin: str, credential: dict) -> dict:
    """
    The owner's tap. The passkey's signature over the spend's hash is checked, the spend is approved once,
    and the approval becomes a receipt whose hash goes on chain in the payment's memo.
    """
    origin = allowed_origin(origin)
    rp_id = rp_id_of(origin)
    row = spend(user_id, spend_id)
    if row["status"] != "pending":
        raise BudgetError("That spend no longer waits for you. It may have expired.", 409 if row["status"] != "expired" else 410)
    credential_id = str(credential.get("id") or "")
    passkey = next((p for p in _passkeys(user_id) if p["credential_id"] == credential_id), None)
    if passkey is None or passkey["rp_id"] != rp_id:
        raise BudgetError("That passkey is not one you added here.", 403)
    try:
        verified = verify_authentication_response(
            credential=credential,
            expected_challenge=bytes.fromhex(row["hash"]),
            expected_rp_id=rp_id,
            expected_origin=origin,
            credential_public_key=base64url_to_bytes(passkey["public_key"]),
            credential_current_sign_count=int(passkey.get("sign_count") or 0),
            require_user_verification=True,
        )
    except InvalidAuthenticationResponse as error:
        raise BudgetError(f"The passkey did not approve this spend: {error}", 403) from error
    _table("persona_passkeys").update({"sign_count": verified.new_sign_count, "last_used_at": _iso(_now())}).eq("id", passkey["id"]).execute()
    response = credential.get("response") or {}
    assertion = {
        "credential_id": credential_id,
        "client_data_json": response.get("clientDataJSON"),
        "authenticator_data": response.get("authenticatorData"),
        "signature": response.get("signature"),
    }
    approved = _transition(spend_id, "pending", {"status": "approved", "approval": assertion, "passkey_id": credential_id, "approved_at": _iso(_now())})
    if approved is None:
        raise BudgetError("That spend was already decided.", 409)
    budget_name = (row.get("request") or {}).get("task") or "your budget"
    receipt = receipts.record(
        user_id,
        kind="decision",
        decided_by="you",
        outcome="done",
        what=f"Approved paying {_money(row)} to {short(row['payee'])} for {row['host']}",
        detail=f"tapped the passkey {passkey['label']}; out of {budget_name}",
        source=f"spend:{spend_id}:approved",
    )
    receipt_hash = (receipt or {}).get("hash")
    if receipt_hash:
        _table("persona_spend_requests").update({"receipt_hash": receipt_hash}).eq("id", spend_id).execute()
    return {**approved, "receipt_hash": receipt_hash}
