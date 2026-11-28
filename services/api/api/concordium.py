"""
Concordium API — where a persona stands on Concordium, and the steps that put it there.

  GET  /api/concordium/config                     what this backend is set up to use
  GET  /api/concordium/directory                  agents registered on Concordium, newest first or by search
  GET  /api/concordium/directory/{reference}      one agent by number or badge, with its Agent Card
  GET  /api/concordium/{user_id}                  where the persona stands (the API's record)
  POST /api/concordium/{user_id}/next             build the next step for the owner to sign
  POST /api/concordium/{user_id}/refresh          read the chain again, after a step was signed
  GET  /api/concordium/{user_id}/badge-check      Concordium's own full check of the badge
  POST /api/concordium/{user_id}/dev-register     local development: sign every step with a test key
  POST /api/concordium/{user_id}/switch-off       build the call that switches the persona off, for the owner to sign
  POST /api/concordium/{user_id}/dev-switch-off   local development: switch it off with the test key
  POST /api/concordium/{user_id}/sponsor          have Playdeck co-sign one registry call and pay its fee
  POST /api/concordium/{user_id}/sent             record who signed a registry call and who paid its fee
  POST /api/concordium/{user_id}/agent-wallet     build the call that points the persona's agentWallet at its own account
  GET  /api/concordium/{user_id}/agent-card.json  the Agent Card, byte for byte as pinned (public)
  GET  /api/concordium/{user_id}/price            what a call to the persona costs (public)
  PUT  /api/concordium/{user_id}/price            the owner sets or clears that price
  POST /api/concordium/{user_id}/paid             the gateway reports a call that was paid for

The owner's account signs every step. This backend builds the calls and keeps a record; it
never holds an owner's key. See agent/concordium/registration.py for the steps themselves.
"""

from __future__ import annotations

import asyncio
import logging

import hmac

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel

import config
from agent import receipts, sealed_memory
from agent.concordium import agent_wallet, dev_signer, directory, pricing, registration, service, sponsoring
from services import vault_client
from api.guards import Caller, current_caller, public, self_only, self_or_service

router = APIRouter()
logger = logging.getLogger(__name__)


class NextStepRequest(BaseModel):
    # The owner's Concordium account: the one that will sign, and that the key gets bound to.
    owner_account: str


class PriceRequest(BaseModel):
    # Micro CCD as digits, or null to stop taking CCD. Text, because money is never a float.
    micro_ccd: str | None = None
    # Millionths of EUDemo (a test euro token) as digits, or null to stop taking it. Left out: unchanged.
    eudemo: str | None = None


class PaidRequest(BaseModel):
    # The agent that paid, the amount in the unit's smallest part as digits, the unit, and the transfer on Concordium.
    # A gateway from before EUDemo sends micro_ccd and no unit.
    badge: str
    transaction: str
    amount: str | None = None
    asset: str = "CCD"
    micro_ccd: str | None = None


def _whole_number(text: str) -> int:
    """An amount written in digits only, or 400. No sign, no point, no exponent."""
    if not text.isascii() or not text.isdigit() or len(text) > 18:
        raise HTTPException(status_code=400, detail="An amount is a whole number of micro CCD, written in digits.")
    return int(text)


async def _run(action, *arguments):
    """Run one blocking step off the event loop, and turn its failures into HTTP answers."""
    try:
        return await asyncio.to_thread(action, *arguments)
    except registration.RegistrationError as error:
        # The persona cannot take the step as things stand: no persona yet, or a key bound elsewhere.
        raise HTTPException(status_code=409, detail=str(error)) from error
    except directory.DirectoryError as error:
        # What was asked for is not something an agent can be looked up by.
        raise HTTPException(status_code=400, detail=str(error)) from error
    except pricing.PriceError as error:
        # The price is out of range, or the persona has no owner on chain to be paid.
        raise HTTPException(status_code=409, detail=str(error)) from error
    except (service.RegistryError, dev_signer.DevSignerError, vault_client.VaultUnavailable) as error:
        # Something upstream failed: the registry service, the node, the local signer or the vault.
        logger.warning("[concordium] upstream failure: %s", error)
        raise HTTPException(status_code=502, detail=str(error)) from error


@router.get("/config")
def concordium_config(caller: Caller = Depends(current_caller)):
    """What this backend uses, so the app can show it and offer the right way to sign."""
    dev = dev_signer.available()
    return {
        "network": config.CONCORDIUM_NETWORK,
        "key_namespace": config.CONCORDIUM_KEY_NAMESPACE,
        "steps": list(registration.STEPS),
        "dev_signer": dev,
        # A test account's address, shown so the developer knows which account will sign.
        "dev_owner_account": dev_signer.owner_account() if dev else None,
    }


# The two directory routes come before the routes that start with a user id, so that the word
# "directory" is never read as one.
@router.get("/directory")
async def concordium_directory(q: str = "", limit: int = 20, caller: Caller = Depends(current_caller)):
    """Agents registered on Concordium: the newest active ones, or those matching `q`."""
    return await _run(directory.listing, q, limit)


@router.get("/directory/{reference}")
async def concordium_directory_entry(reference: str, caller: Caller = Depends(current_caller)):
    """One agent, by its number or its badge, with its Agent Card and whether the card is the pinned one."""
    found = await _run(directory.look_up, reference)
    if found is None:
        raise HTTPException(status_code=404, detail="No agent with that number or badge is registered on Concordium.")
    return found


@router.get("/{user_id}")
async def concordium_status(user_id: str, caller: Caller = Depends(self_or_service())):
    """Where the persona stood when the chain was last read."""
    return await _run(registration.status, user_id)


@router.post("/{user_id}/next")
async def concordium_next(user_id: str, request: NextStepRequest, caller: Caller = Depends(self_only())):
    """Build the next missing step as a contract call for the owner's account to sign."""
    owner = request.owner_account.strip()
    try:
        registration.account_bytes(owner)
    except registration.RegistrationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    return await _run(registration.advance, user_id, owner)


def _note_switched_off(user_id: str, state: dict) -> dict:
    """
    Once the chain shows the persona revoked, the owner's record says they switched it off, and the
    vault is told to wipe the persona's tokens. Both written once: the receipt's source is unique.
    """
    if state.get("status") == "revoked":
        written = receipts.record(
            user_id,
            kind="action",
            decided_by="you",
            outcome="done",
            what="Switched your persona off on Concordium",
            detail="signed it from your own account",
            source=f"switched-off:{state.get('token_id')}",
        )
        if written and vault_client.configured():
            _wipe_vault(user_id)
    return state


def _wipe_vault(user_id: str) -> None:
    """The vault half of the off switch. A vault that is down is tried again on the next refresh."""
    # The chain already says the owner revoked this persona, so its memory key goes even when the vault is down:
    # a vault that comes back and derives the same key must not open what was sealed before.
    sealed_memory.forget_vault_key(user_id)
    try:
        signed = vault_client.wipe(user_id, "revoked on Concordium")
    except vault_client.VaultUnavailable as error:
        logger.warning("[concordium] persona %s is revoked but the vault could not wipe it: %s", user_id, error)
        return
    receipts.record(
        user_id,
        kind="action",
        decided_by="vault",
        outcome="done",
        what="Wiped the vault",
        detail=f"{signed['tokens_wiped']} token(s) deleted inside the vault once the chain showed the persona revoked",
        source=f"vault:wipe:{signed['hash']}",
    )


@router.post("/{user_id}/refresh")
async def concordium_refresh(user_id: str, caller: Caller = Depends(self_or_service())):
    """Read the chain again and return the updated state. The app calls this once a step is final."""
    return await asyncio.to_thread(_note_switched_off, user_id, await _run(registration.refresh, user_id))


@router.post("/{user_id}/switch-off")
async def concordium_switch_off(user_id: str, request: NextStepRequest, caller: Caller = Depends(self_only())):
    """
    Build the call that switches this persona off for good, for the owner's account to sign.
    After it is final the app calls /refresh, and the persona shows as revoked.
    """
    owner = request.owner_account.strip()
    try:
        registration.account_bytes(owner)
    except registration.RegistrationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    return await _run(registration.switch_off, user_id, owner)


class SponsorRequest(BaseModel):
    owner_account: str
    # The call as /next or /switch-off built it: contract address, receive name, parameter hex, energy.
    transaction: dict


class SentRequest(BaseModel):
    step: str
    transaction_hash: str
    owner_account: str
    sponsor: str | None = None


@router.post("/{user_id}/sponsor")
async def concordium_sponsor(user_id: str, request: SponsorRequest, caller: Caller = Depends(self_only())):
    """
    Ask Playdeck's fee payer to co-sign one of this persona's registry calls. The owner then signs it in the wallet
    as sender. {"sponsored": false, "reason"} means the owner sends it unsponsored and pays the fee.
    """
    return await _run(sponsoring.sponsor, user_id, request.owner_account.strip(), request.transaction)


@router.post("/{user_id}/sent")
async def concordium_sent(user_id: str, request: SentRequest, caller: Caller = Depends(self_only())):
    """Write the receipt for a registry call the owner sent: who signed it, who paid the fee, which transaction."""
    sponsor = request.sponsor.strip() if request.sponsor else None
    written = await _run(
        lambda: sponsoring.record_sent(
            user_id, step=request.step, transaction=request.transaction_hash.strip().lower(), sender=request.owner_account.strip(), sponsor_account=sponsor
        )
    )
    if request.step == "set_wallet":
        agent_wallet.moved(user_id)
    return {"recorded": written is not None, "receipt_hash": (written or {}).get("hash")}


@router.post("/{user_id}/agent-wallet")
async def concordium_agent_wallet(user_id: str, request: NextStepRequest, caller: Caller = Depends(self_only())):
    """
    Build the owner's setAgentWallet call naming the persona's own vault account, with that account's signature in
    it. {"status": "unavailable", "reason"} while the vault cannot sign it: payments then stay with the owner's account.
    """
    return await _run(agent_wallet.prepare, user_id, request.owner_account.strip())


@router.post("/{user_id}/dev-switch-off")
async def concordium_dev_switch_off(user_id: str, caller: Caller = Depends(self_only())):
    """Local development only: switch the persona off with the test key."""
    if not dev_signer.available():
        raise HTTPException(status_code=404, detail="No local test key is configured on this server.")
    return await asyncio.to_thread(_note_switched_off, user_id, await _run(dev_signer.switch_off, user_id))


@router.get("/{user_id}/badge-check")
async def concordium_badge_check(user_id: str, caller: Caller = Depends(self_or_service())):
    """Concordium's own check of this persona's badge: the agent on chain, its card and the hash."""
    record = await _run(registration.load_record, user_id)
    if not record or not record.get("badge"):
        raise HTTPException(status_code=409, detail="This persona has no badge yet.")
    return await _run(service.check_badge, record["badge"])


@router.post("/{user_id}/dev-register")
async def concordium_dev_register(user_id: str, caller: Caller = Depends(self_only())):
    """Local development only: take the persona through every missing step with the test key."""
    if not dev_signer.available():
        raise HTTPException(status_code=404, detail="No local test key is configured on this server.")
    return await _run(dev_signer.register, user_id)


@router.get("/{user_id}/agent-card.json")
@public
async def concordium_agent_card(user_id: str):
    """
    The persona's Agent Card, exactly as its hash was pinned on chain.

    Public on purpose: anyone checking the badge fetches the card from here and compares its
    SHA-256 with the one on chain. The card names the persona and its owner's account, and
    nothing else about the owner.
    """
    record = await _run(registration.load_record, user_id)
    if not record or not record.get("card_json"):
        raise HTTPException(status_code=404, detail="No Agent Card is published for this persona.")
    return Response(
        # The stored text is sent as it is. Passing it through a JSON encoder could change a
        # byte, and the pinned hash would no longer match.
        content=record["card_json"].encode("utf-8"),
        media_type="application/json",
        headers={"Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60"},
    )


def _priced(price: pricing.Price | None) -> dict:
    # `prices` is what the gateway reads; `micro_ccd` and `eudemo` are each unit's price for the app.
    return {
        "micro_ccd": None if price is None or price.micro_ccd is None else str(price.micro_ccd),
        "eudemo": None if price is None or price.eudemo is None else str(price.eudemo),
        "prices": [] if price is None else [{"asset": unit, "amount": str(amount)} for unit, amount in price.amounts()],
        "pay_to": None if price is None else price.pay_to,
        "badge": None if price is None else price.badge,
    }


@router.get("/{user_id}/price")
@public
async def concordium_price(user_id: str):
    """
    What a call to this persona costs and who is paid, or nulls when calls are free.

    Public on purpose: the gateway reads it for every call, and it tells nobody anything new.
    A caller is told the same price and the same account when it is asked to pay.
    """
    return _priced(await _run(pricing.price_of, user_id))


@router.put("/{user_id}/price")
async def concordium_set_price(user_id: str, request: PriceRequest, caller: Caller = Depends(self_only())):
    """Set what other agents pay for a call to this persona, in CCD, EUDemo or both, or clear a unit with null."""
    given = request.model_fields_set

    def amount_of(field: str, text: str | None):
        if field not in given:
            return pricing.UNCHANGED
        return None if text is None else _whole_number(text)

    return _priced(await _run(pricing.set_price, user_id, amount_of("micro_ccd", request.micro_ccd), amount_of("eudemo", request.eudemo)))


@router.post("/{user_id}/paid")
@public
async def concordium_paid(user_id: str, body: PaidRequest, request: Request):
    """
    The gateway's word that a call was paid for: who paid, how much, in which transfer.

    Only the gateway may say so, and it proves itself with the gate key. With no gate key set
    there is no gateway and this address does not exist.
    """
    expected = config.CONCORDIUM_GATE_KEY
    given = request.headers.get("X-Gate-Key", "")
    # Compared in constant time, so the answer's timing says nothing about the key.
    if not expected or not hmac.compare_digest(given.encode(), expected.encode()):
        raise HTTPException(status_code=404, detail="Not found.")
    said = body.amount if body.amount is not None else body.micro_ccd
    if said is None:
        raise HTTPException(status_code=400, detail="A payment names its amount.")
    amount = _whole_number(said)
    if not await _run(pricing.record_payment, user_id, body.badge, amount, body.transaction, body.asset):
        # The money has moved either way. Saying so makes the gateway report it again.
        raise HTTPException(status_code=503, detail="The receipt could not be written. Report the payment again.")
    return {"recorded": True}
