"""
Routes for the facts an owner proves about themselves (agent/concordium/owner_proof.py). Mounted beside the other
Concordium routes, under /api/concordium.

The owner's own routes start a proof, finish it with the wallet's answer, list proofs and pin one on the registry
entry. Two routes are public: the whole record at a well-known address, for anyone to check against a Concordium
node, and the short list of what the persona carries.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from agent.concordium import owner_proof, registration
from api.guards import Caller, public, self_only, self_or_service

router = APIRouter()

# A finished proof never changes, and a newer one replaces it at the same address. Five minutes lets caches and
# other agents hold it without showing a stale one for long.
_PUBLIC_CACHE = "public, max-age=300"


class StartRequest(BaseModel):
    owner_account: str
    facts: list[str]


class FinishRequest(BaseModel):
    owner_account: str
    # The wallet's answer to the request, as the wallet returned it.
    presentation: dict


class OwnerRequest(BaseModel):
    owner_account: str


class PinnedRequest(BaseModel):
    owner_account: str
    transaction_hash: str
    sponsor: str | None = None


async def _run(action, *arguments):
    """Run one blocking step off the event loop, and turn its refusals into HTTP answers."""
    try:
        return await asyncio.to_thread(action, *arguments)
    except owner_proof.OwnerProofError as error:
        detail = {"message": str(error), "check": error.check} if error.check else str(error)
        raise HTTPException(status_code=error.status, detail=detail) from error
    except registration.RegistrationError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@router.get("/{user_id}/owner-proofs")
async def owner_proofs(user_id: str, caller: Caller = Depends(self_or_service())):
    return {"proofs": await _run(owner_proof.list_for, user_id), "facts": list(owner_proof.FACTS)}


@router.post("/{user_id}/owner-proofs")
async def owner_proof_start(user_id: str, request: StartRequest, caller: Caller = Depends(self_only())):
    """Begin a proof. Answers with the request to hand to the wallet, already anchored on Concordium."""
    return await _run(owner_proof.start, user_id, request.owner_account.strip(), request.facts)


@router.post("/{user_id}/owner-proofs/{proof_id}/finish")
async def owner_proof_finish(user_id: str, proof_id: str, request: FinishRequest, caller: Caller = Depends(self_only())):
    """Hand in the wallet's answer. It is checked against Concordium and anchored before anything is kept."""
    return await _run(owner_proof.finish, user_id, proof_id, request.owner_account.strip(), request.presentation)


@router.post("/{user_id}/owner-proofs/{proof_id}/pin")
async def owner_proof_pin(user_id: str, proof_id: str, request: OwnerRequest, caller: Caller = Depends(self_only())):
    """The registry call that pins the proof on the persona's entry, for the owner to sign (fee paid by /sponsor)."""
    return await _run(owner_proof.build_pin, user_id, proof_id, request.owner_account.strip())


@router.post("/{user_id}/owner-proofs/{proof_id}/pinned")
async def owner_proof_pinned(user_id: str, proof_id: str, request: PinnedRequest, caller: Caller = Depends(self_only())):
    sponsor = request.sponsor.strip() if request.sponsor else None
    return await _run(
        lambda: owner_proof.pinned(
            user_id, proof_id, transaction=request.transaction_hash.strip().lower(), owner=request.owner_account.strip(), sponsor_account=sponsor
        )
    )


@router.get("/{user_id}/.well-known/concordium-proof.json")
@public
async def owner_proof_record(user_id: str):
    """
    The newest proof, whole. Anyone can check it against a Concordium node (`linkgate verify-proof <this address>`)
    without asking Playdeck anything else: its hash is anchored on chain, so a changed copy fails.
    """
    record = await _run(owner_proof.public_record, user_id)
    if record is None:
        raise HTTPException(status_code=404, detail="This persona's owner has proved no fact.")
    return JSONResponse(record, headers={"Cache-Control": _PUBLIC_CACHE})


@router.get("/{user_id}/owner-facts")
@public
async def owner_facts(user_id: str):
    """What the persona carries, in short: each fact, the day it was proved, and the record's anchor."""
    return JSONResponse({"facts": await _run(owner_proof.carried, user_id)}, headers={"Cache-Control": _PUBLIC_CACHE})
