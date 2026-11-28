"""
"Bring your agent": giving an agent that is not the user's persona a verified owner on Concordium.

  GET  /api/bring/{user_id}/reveal-text?address=0x..          what an Ethereum wallet signs so the key's public half can be read
  POST /api/bring/{user_id}/start                             the agent's key, where it stands, and the statement it signs
  POST /api/bring/{user_id}/bind                              the Key Registry call, once the key's signature checks out
  POST /api/bring/{user_id}/register                          the Agent Registry call, or the entry when it is there
  POST /api/bring/{user_id}/pin                               the call that pins the agent's card
  POST /api/bring/{user_id}/sent                              a step the user sent, for their receipts
  GET  /api/bring/{user_id}/agents                            the agents the user brought, with their state on chain
  POST /api/bring/{user_id}/agents/{token_id}/off             the call that switches one of them off
  GET  /api/bring/cards/{token_id}/agent-card.json            a card Playdeck serves for a brought agent (public)

The user's Concordium wallet signs and sends every call. Playdeck's fee payer co-signs through the persona's own
sponsor route (POST /api/concordium/{user_id}/sponsor), which stays the only door to the gateway's internal one.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from agent.concordium import outside_agents, registration, service
from api.guards import Caller, public, self_only

router = APIRouter()


async def _run(action, *arguments, **keywords):
    """Run one blocking step off the event loop, and turn its failures into answers a person can read."""
    try:
        return await asyncio.to_thread(action, *arguments, **keywords)
    except outside_agents.BringError as error:
        raise HTTPException(status_code=error.status, detail=str(error)) from error
    except registration.RegistrationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except service.RegistryError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error


class KeyBody(BaseModel):
    """A key as an earlier step returned it."""

    namespace: str = Field(max_length=64)
    key_type: str = Field(max_length=32)
    public_key_hex: str = Field(max_length=140)


class StartBody(BaseModel):
    kind: str = Field(pattern=r"^(evm|solana|nochain)$")
    owner_account: str = Field(min_length=40, max_length=60)
    # evm in the page: the agent's address, its chain label and the wallet's signature of the reveal text.
    address: str | None = Field(default=None, max_length=64)
    chain: str | None = Field(default=None, max_length=64)
    reveal_signature: str | None = Field(default=None, max_length=140)
    # solana and nochain: the public key, as a Solana address or 64 hex digits. evm by command: the uncompressed
    # public key in hex, as `linkgate sign-binding` prints it.
    public_key: str | None = Field(default=None, max_length=132)


class BindBody(BaseModel):
    key: KeyBody
    owner_account: str = Field(min_length=40, max_length=60)
    signature: str = Field(max_length=140)


class OwnerBody(BaseModel):
    key: KeyBody
    owner_account: str = Field(min_length=40, max_length=60)


class PinBody(OwnerBody):
    name: str = Field(max_length=200)
    description: str = Field(max_length=1000)
    # The user's own address for the card. Left out: Playdeck serves it.
    card_url: str | None = Field(default=None, max_length=500)
    # Where other agents reach this agent, if it takes requests. Goes into the card.
    service_url: str | None = Field(default=None, max_length=500)


class SentBody(BaseModel):
    step: str = Field(pattern=r"^(bind_key|register|pin_card|switch_off)$")
    transaction_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    owner_account: str = Field(min_length=40, max_length=60)
    sponsor: str | None = Field(default=None, max_length=60)
    name: str = Field(max_length=200)


class OffBody(BaseModel):
    owner_account: str = Field(min_length=40, max_length=60)


def _key(body: KeyBody) -> outside_agents.OutsideKey:
    return outside_agents.key_from(body.model_dump())


def _start(user_id: str, body: StartBody) -> dict:
    if body.kind == "evm" and body.public_key:
        # Read from what `linkgate sign-binding` printed. The bind step checks the signature against this key.
        key = outside_agents.key_from(
            {"namespace": body.chain or outside_agents.BASE_SEPOLIA, "key_type": "secp256k1-uncompressed", "public_key_hex": body.public_key}
        )
    elif body.kind == "evm":
        if not body.address or not body.reveal_signature:
            raise outside_agents.BringError("An Ethereum-style key needs its address and the wallet's signature of the reveal text.", 400)
        key = outside_agents.evm_key(body.address, body.chain or outside_agents.BASE_SEPOLIA, body.reveal_signature)
    else:
        if not body.public_key:
            raise outside_agents.BringError("Give the agent's public key: its Solana address, or what linkgate keygen printed.", 400)
        key = outside_agents.ed25519_key(body.public_key, body.chain or outside_agents.SOLANA_DEVNET)
    return outside_agents.start(user_id, key, body.owner_account.strip())


@router.get("/cards/{token_id}/agent-card.json")
@public
async def bring_card(token_id: str):
    """
    A card Playdeck serves for an agent a user brought. Public on purpose: anyone checking the agent's badge reads
    it, and its hash is pinned on Concordium, so the exact bytes are served.
    """
    text = await _run(outside_agents.hosted_card, token_id)
    if text is None:
        raise HTTPException(status_code=404, detail="Playdeck serves no card for that agent.")
    return Response(
        content=text.encode("utf-8"),
        media_type="application/json",
        headers={"Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60"},
    )


@router.get("/{user_id}/reveal-text")
def bring_reveal_text(user_id: str, address: str, caller: Caller = Depends(self_only())):
    """The text an Ethereum wallet signs so the key's public half can be read. It moves and grants nothing."""
    return {"text": outside_agents.reveal_message(address.strip())}


@router.post("/{user_id}/start")
async def bring_start(user_id: str, body: StartBody, caller: Caller = Depends(self_only())):
    """The agent's key, where it stands on chain, and the statement its key is to sign. Builds no call."""
    return await _run(_start, user_id, body)


@router.post("/{user_id}/bind")
async def bring_bind(user_id: str, body: BindBody, caller: Caller = Depends(self_only())):
    """The Key Registry call that binds the key to the owner, once the key's signature checks out here."""
    return await _run(lambda: outside_agents.build_bind(user_id, _key(body.key), body.owner_account.strip(), body.signature))


@router.post("/{user_id}/register")
async def bring_register(user_id: str, body: OwnerBody, caller: Caller = Depends(self_only())):
    """The Agent Registry call that makes the agent's entry, or the entry when it is already there."""
    return await _run(lambda: outside_agents.build_register(user_id, _key(body.key), body.owner_account.strip()))


@router.post("/{user_id}/pin")
async def bring_pin(user_id: str, body: PinBody, caller: Caller = Depends(self_only())):
    """The call that pins the agent's card: served by Playdeck, or by the user once their address serves its bytes."""
    return await _run(
        lambda: outside_agents.build_pin(
            user_id,
            _key(body.key),
            body.owner_account.strip(),
            name=body.name,
            description=body.description,
            card_url=(body.card_url or "").strip() or None,
            service_url=(body.service_url or "").strip() or None,
        )
    )


@router.post("/{user_id}/sent")
async def bring_sent(user_id: str, body: SentBody, caller: Caller = Depends(self_only())):
    """Write the receipt for a step the user sent from this page."""
    receipt = await _run(
        outside_agents.record_sent,
        user_id,
        step=body.step,
        transaction=body.transaction_hash,
        owner=body.owner_account.strip(),
        sponsor=(body.sponsor or "").strip() or None,
        name=body.name,
    )
    return {"recorded": receipt is not None, "receipt_hash": (receipt or {}).get("hash")}


@router.get("/{user_id}/agents")
async def bring_agents(user_id: str, caller: Caller = Depends(self_only())):
    """The agents this user brought, with their state as Concordium shows it now."""
    return {"agents": await _run(outside_agents.brought, user_id)}


@router.post("/{user_id}/agents/{token_id}/off")
async def bring_switch_off(user_id: str, token_id: str, body: OffBody, caller: Caller = Depends(self_only(live=True))):
    """The CIS-8004 revoke for one of the user's brought agents. Never offered for the user's own persona."""
    return await _run(outside_agents.build_switch_off, user_id, token_id, body.owner_account.strip())
