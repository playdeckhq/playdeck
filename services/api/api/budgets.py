"""
Budgets API: what the persona may spend, each spend it asks for, and the owner's passkey approvals.

  GET  /api/budgets/{user_id}                               budgets, spends, passkeys and the wallet, for the Spending page
  POST /api/budgets/{user_id}                               give the persona a budget
  POST /api/budgets/{user_id}/budget/{budget_id}/status     pause, resume or revoke one
  GET  /api/budgets/{user_id}/wallet                        the persona's own testnet account, as the vault holds it
  POST /api/budgets/{user_id}/wallet/bind                   name the account whose key the vault derived
  POST /api/budgets/{user_id}/wallet/import                 hand the vault the key of a testnet account from a wallet export
  POST /api/budgets/{user_id}/buy                           ask a seller its price and write a spend request (or pay, inside a no-tap limit)
  GET  /api/budgets/{user_id}/spends/{spend_id}             one spend
  POST /api/budgets/{user_id}/spends/{spend_id}/options     what the browser needs to ask for a tap on it
  POST /api/budgets/{user_id}/spends/{spend_id}/approve     the tap: checked, approved, then paid
  POST /api/budgets/{user_id}/spends/{spend_id}/decline
  POST /api/budgets/{user_id}/passkeys/options              start adding a passkey on this device
  POST /api/budgets/{user_id}/passkeys                      finish adding it
  POST /api/budgets/spend-check                             the gateway's facilitator asks before it co-signs (gate key)

Amounts leave this API as strings of whole micro CCD, so a browser never rounds one. Buying, and approving a spend,
need the owner at level facts (agent/power.py); any other level is a 403 that says what is missing.
"""

from __future__ import annotations

import asyncio
import hmac
import json
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

import config
from agent import budgets, receipts
from agent.concordium import payments
from api.guards import Caller, public, self_only, self_or_service
from services import vault_client

router = APIRouter()

# Everything a list of spends needs. The seller's answer stays out: it can be long, and the persona reads it.
_SPEND_FIELDS = (
    "id", "budget_id", "url", "host", "payee", "payer", "asset", "amount_micro_ccd", "hash", "status", "expires_at",
    "approved_at", "passkey_id", "receipt_hash", "tx_hash", "memo", "error", "created_at", "request",
)


def _amounts_as_text(row: dict) -> dict:
    return {key: str(value) if key.endswith("_micro_ccd") and value is not None else value for key, value in row.items()}


def _spend_out(row: dict) -> dict:
    return _amounts_as_text({key: row.get(key) for key in _SPEND_FIELDS})


async def _run(fn, *args, **kwargs):
    try:
        return await asyncio.to_thread(fn, *args, **kwargs)
    except budgets.BudgetError as error:
        raise HTTPException(status_code=error.status, detail=str(error)) from error
    except vault_client.VaultUnavailable as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


def _wallet_state(user_id: str) -> dict:
    status = vault_client.check()
    if not status.trusted:
        return {"available": False, "problem": status.problem or "the vault did not pass its check", "account": None}
    try:
        held = vault_client.wallet(user_id)
    except vault_client.VaultUnavailable as error:
        return {"available": False, "problem": str(error), "account": None}
    return {"available": True, "problem": None, **held}


# Declared before the /{user_id} routes, which would otherwise take "spend-check" for a user id.
class SpendCheckBody(BaseModel):
    payer: str = Field(min_length=40, max_length=60)
    payee: str = Field(min_length=40, max_length=60)
    amount: str = Field(pattern=r"^[0-9]{1,20}$")
    asset: str = Field(min_length=1, max_length=32)
    # The receipt hash the memo carries, when the transfer has a Playdeck memo.
    memo_hash: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


@router.post("/spend-check")
@public
async def budgets_spend_check(body: SpendCheckBody, request: Request):
    """
    The gateway's facilitator asks this before it co-signs a transfer as sponsor. Only the gateway may ask,
    with the gate key; without one set there is no gateway and this address does not exist.
    """
    expected = config.CONCORDIUM_GATE_KEY
    given = request.headers.get("X-Gate-Key", "")
    # Compared in constant time, so the answer's timing says nothing about the key.
    if not expected or not hmac.compare_digest(given.encode(), expected.encode()):
        raise HTTPException(status_code=404, detail="Not found.")
    allowed, reason = await asyncio.to_thread(
        budgets.spend_check, payer=body.payer, payee=body.payee, amount_micro_ccd=int(body.amount), asset=body.asset, memo_hash=body.memo_hash
    )
    return {"allowed": allowed, "reason": reason}


@router.get("/{user_id}")
async def budgets_overview(user_id: str, caller: Caller = Depends(self_or_service())):
    budgets_list, spends, passkeys, wallet = await asyncio.gather(
        _run(budgets.list_budgets, user_id),
        _run(budgets.list_spends, user_id),
        _run(budgets.list_passkeys, user_id),
        _run(_wallet_state, user_id),
    )
    return {
        "budgets": [_amounts_as_text(b) for b in budgets_list],
        "spends": [_spend_out(s) for s in spends],
        "passkeys": passkeys,
        "wallet": wallet,
        "network": budgets.TESTNET,
    }


class BudgetBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    cap_micro_ccd: str = Field(pattern=r"^[0-9]{1,13}$")
    ends_at: datetime
    payees: list[str] = Field(default_factory=list, max_length=budgets.MAX_PAYEES)
    verified_only: bool = True
    ask_above_micro_ccd: str = Field(default="0", pattern=r"^[0-9]{1,13}$")
    task_id: str | None = Field(default=None, max_length=128)
    # The unit the budget pays in, CCD or EUDemo (a test euro token); amounts above are in its smallest part.
    asset: str = Field(default="CCD", pattern=r"^(CCD|EUDemo)$")


@router.post("/{user_id}")
async def budgets_create(user_id: str, body: BudgetBody, caller: Caller = Depends(self_only())):
    if body.ends_at.tzinfo is None:
        raise HTTPException(status_code=400, detail="Give the end time with its time zone.")
    created = await _run(
        budgets.create_budget,
        user_id,
        name=body.name,
        cap_micro_ccd=int(body.cap_micro_ccd),
        ends_at=body.ends_at,
        payees=body.payees,
        verified_only=body.verified_only,
        ask_above_micro_ccd=int(body.ask_above_micro_ccd),
        task_id=body.task_id,
        asset=body.asset,
    )
    return _amounts_as_text(created)


class StatusBody(BaseModel):
    status: str = Field(pattern=r"^(active|paused|revoked)$")


@router.post("/{user_id}/budget/{budget_id}/status")
async def budgets_set_status(user_id: str, budget_id: str, body: StatusBody, caller: Caller = Depends(self_only())):
    return _amounts_as_text(await _run(budgets.set_budget_status, user_id, budget_id, body.status))


@router.get("/{user_id}/wallet")
async def budgets_wallet(user_id: str, caller: Caller = Depends(self_or_service())):
    return await _run(_wallet_state, user_id)


class BindBody(BaseModel):
    account: str = Field(min_length=40, max_length=60)


@router.post("/{user_id}/wallet/bind")
async def budgets_wallet_bind(user_id: str, body: BindBody, caller: Caller = Depends(self_only(live=True))):
    held = await _run(vault_client.wallet_bind, user_id, body.account.strip())
    await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Gave your persona its own testnet account {budgets.short(held['account'])}",
        detail="granted",
        source=f"wallet:bind:{held['account']}",
    )
    return {"available": True, "problem": None, **held}


class ImportBody(BaseModel):
    # The text of a Concordium Browser Wallet export of one testnet account.
    export: str = Field(min_length=2, max_length=20_000)


def _account_key(export_text: str) -> tuple[str, str, str]:
    """The address and its one key from a wallet export. Only a single-key testnet account is taken."""
    try:
        parsed = json.loads(export_text)
        value = parsed["value"]
        address = value["address"]
        credentials = value["accountKeys"]["keys"]
        only = credentials["0"]["keys"]
        pair = only["0"]
    except (ValueError, KeyError, TypeError) as error:
        raise budgets.BudgetError("That is not a Concordium wallet export.") from error
    if parsed.get("environment") != "testnet":
        raise budgets.BudgetError("Only a testnet account can be your persona's. This one is not.")
    # One credential with one key: the vault signs as key 0 of credential 0, and a second signature it cannot make.
    if len(credentials) != 1 or len(only) != 1 or int(value["accountKeys"].get("threshold", 1)) != 1 or int(credentials["0"].get("threshold", 1)) != 1:
        raise budgets.BudgetError("Use an account with a single key. This one needs more than one signature.")
    return str(address), str(pair["signKey"]), str(pair["verifyKey"])


@router.post("/{user_id}/wallet/import")
async def budgets_wallet_import(user_id: str, body: ImportBody, caller: Caller = Depends(self_only(live=True))):
    """The key passes through here once on its way into the vault. It is not stored, logged or returned."""
    address, sign_key, verify_key = await _run(_account_key, body.export)
    held = await _run(vault_client.wallet_import, user_id, address, sign_key, verify_key)
    await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Gave your persona its own testnet account {budgets.short(address)}",
        detail="granted",
        source=f"wallet:import:{address}",
    )
    return {"available": True, "problem": None, **held}


class BuyBody(BaseModel):
    url: str = Field(min_length=8, max_length=2048)
    # Sent as a POST of this JSON object, for a seller that prices a question asked in the body.
    json_body: dict | None = None


@router.post("/{user_id}/buy")
async def budgets_buy(user_id: str, body: BuyBody, caller: Caller = Depends(self_only())):
    """Ask the seller its price first. Nothing is paid without a budget and, above its no-tap limit, a tap."""
    url = body.url.strip()
    if not url.startswith("https://"):
        raise HTTPException(status_code=400, detail="A seller is reached over https.")
    try:
        # Asked here before anything else, and again inside payments.buy, which every caller passes.
        await asyncio.to_thread(payments.check_may_buy, user_id, url)
        bought = await asyncio.to_thread(payments.buy, user_id, url, body=body.json_body)
    except payments.ApprovalNeeded as waiting:
        return {"state": "needs_approval", "message": str(waiting), "approve_url": waiting.link, "spend": _spend_out(waiting.spend)}
    except payments.NotAllowed as refused:
        raise HTTPException(status_code=403, detail=str(refused)) from refused
    except payments.PaymentError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return {"state": "bought" if bought["paid"] else "free", "status": bought["status"], "paid": bought["paid"], "price": bought["price"]}


@router.get("/{user_id}/spends/{spend_id}")
async def budgets_spend(user_id: str, spend_id: str, caller: Caller = Depends(self_or_service())):
    return _spend_out(await _run(budgets.spend, user_id, spend_id))


async def _check_may_approve(user_id: str, spend_id: str) -> None:
    """403 with the words of what is missing, unless the owner's level carries paying now, whatever it was when asked."""
    row = await _run(budgets.spend, user_id, spend_id)
    try:
        await asyncio.to_thread(payments.check_may_approve, user_id, row)
    except payments.NotAllowed as refused:
        raise HTTPException(status_code=403, detail=str(refused)) from refused


@router.post("/{user_id}/spends/{spend_id}/options")
async def budgets_spend_options(user_id: str, spend_id: str, request: Request, caller: Caller = Depends(self_only())):
    # The app asks for these right before the tap, so a spend that cannot be approved is refused before the passkey is.
    await _check_may_approve(user_id, spend_id)
    answer = await _run(budgets.approval_options, user_id, spend_id, request.headers.get("origin"))
    return {"options": answer["options"], "spend": _spend_out(answer["spend"])}


class CredentialBody(BaseModel):
    # PublicKeyCredential.toJSON() as the browser made it.
    credential: dict
    label: str = Field(default="This device", max_length=60)
    name: str = Field(default="", max_length=120)


@router.post("/{user_id}/spends/{spend_id}/approve")
async def budgets_spend_approve(user_id: str, spend_id: str, body: CredentialBody, request: Request, caller: Caller = Depends(self_only())):
    """
    The tap approves the spend, then it is paid at once. A failed payment leaves the approval and a receipt; one the
    owner's level no longer carries is refused, with a receipt, and gives its room in the budget back.
    """
    await _check_may_approve(user_id, spend_id)
    approved = await _run(budgets.approve_with_passkey, user_id, spend_id, request.headers.get("origin"), body.credential)
    try:
        bought = await asyncio.to_thread(payments.pay_spend, user_id, spend_id)
    except payments.PaymentError as error:
        current = await _run(budgets.spend, user_id, spend_id)
        return {"spend": _spend_out(current), "paid": None, "error": str(error), "receipt_hash": approved.get("receipt_hash")}
    current = await _run(budgets.spend, user_id, spend_id)
    return {"spend": _spend_out(current), "paid": bought["paid"], "error": None, "receipt_hash": approved.get("receipt_hash")}


@router.post("/{user_id}/spends/{spend_id}/decline")
async def budgets_spend_decline(user_id: str, spend_id: str, caller: Caller = Depends(self_only())):
    return _spend_out(await _run(budgets.decline, user_id, spend_id))


class PasskeyOptionsBody(BaseModel):
    name: str = Field(default="", max_length=120)


@router.post("/{user_id}/passkeys/options")
async def budgets_passkey_options(user_id: str, body: PasskeyOptionsBody, request: Request, caller: Caller = Depends(self_only())):
    return await _run(budgets.registration_options, user_id, request.headers.get("origin"), body.name)


@router.post("/{user_id}/passkeys")
async def budgets_passkey_add(user_id: str, body: CredentialBody, request: Request, caller: Caller = Depends(self_only(live=True))):
    return await _run(budgets.finish_registration, user_id, request.headers.get("origin"), body.credential, body.label)


@router.get("/{user_id}/passkeys")
async def budgets_passkeys(user_id: str, caller: Caller = Depends(self_or_service())):
    return {"passkeys": await _run(budgets.list_passkeys, user_id)}
