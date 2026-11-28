"""
The owner's door, read and changed from the app (agent/door.py). Mounted under /api/concordium.

    GET /{user_id}/door         the door as it applies, with the words the app shows
    PUT /{user_id}/door         change one or more rules; each change leaves a receipt
    GET /{user_id}/door/reach   the rule for reaching the persona, for the gate only (gate key)
"""

from __future__ import annotations

import asyncio
import hmac

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

import config
from agent import door, receipts
from api.guards import Caller, public, self_only, self_or_service

router = APIRouter()


class DoorBody(BaseModel):
    # kind -> {"level", "facts"}, or null to clear the rule for that kind.
    kinds: dict[str, dict | None] = {}
    named: list[str] | None = None
    max_proof_age_days: int | None = None
    # Also take agents an Agent ID holder stands behind, at the levels that ask for a verified owner.
    agent_id: bool | None = None


def _payload(current: dict) -> dict:
    return {
        **current,
        "kind_words": door.KIND_WORDS,
        "levels": list(door.LEVELS),
        "facts": door.FACT_WORDS,
        # Reaching the persona is decided at the gate; the rest by the persona's API, from what the gate reports.
        "enforced_at_gate": [door.REACH],
    }


@router.get("/{user_id}/door")
async def read_door(user_id: str, caller: Caller = Depends(self_or_service())):
    try:
        return _payload(await asyncio.to_thread(door.load, user_id))
    except door.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")


@router.put("/{user_id}/door")
async def change_door(user_id: str, body: DoorBody, caller: Caller = Depends(self_only())):
    wanted = {"kinds": body.kinds, "named": body.named, "max_proof_age_days": body.max_proof_age_days, "agent_id": body.agent_id}
    try:
        before, after = await asyncio.to_thread(door.save, user_id, wanted)
    except door.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error))

    changed = [f"Set who may ask: {door.KIND_WORDS[kind]}, {door.words_for(after['kinds'][kind])}" for kind in door.KINDS if after["kinds"][kind] != before["kinds"][kind]]
    if after["named"] != before["named"]:
        changed.append(f"Changed the agents you named: {len(after['named'])} named")
    if after["max_proof_age_days"] != before["max_proof_age_days"]:
        changed.append(f"Set how old a proof may be: {after['max_proof_age_days']} days")
    # The app shows a permission's detail after the word "You".
    details = {what: "changed it in Settings. The gate checks callers against Concordium, not against Playdeck's word" for what in changed}
    if after["agent_id"] != before["agent_id"]:
        what = "Let in agents an Agent ID holder stands behind" if after["agent_id"] else "Stopped letting in agents an Agent ID holder stands behind"
        # This choice rests on another chain, and its receipt must not borrow Concordium's name.
        details[what] = "changed it in Settings. The gate reads Agent ID from BNB Chain. These agents have no verified owner on Concordium"
    for what, detail in details.items():
        await asyncio.to_thread(receipts.record, user_id, kind="permission", decided_by="you", outcome="done", what=what, detail=detail)
    return _payload(after)


@router.get("/{user_id}/door/reach")
@public
async def door_for_gate(user_id: str, request: Request):
    """
    The rule the gate applies before it passes a call on. Only the gate may read it, with the gate key: the list
    of agents an owner named is theirs. With no gate key set there is no gate and this address does not exist.
    """
    expected = config.CONCORDIUM_GATE_KEY
    given = request.headers.get("X-Gate-Key", "")
    # Compared in constant time, so the answer's timing says nothing about the key.
    if not expected or not hmac.compare_digest(given.encode(), expected.encode()):
        raise HTTPException(status_code=404, detail="Not found.")
    try:
        return await asyncio.to_thread(door.reach_rule, user_id)
    except door.NoPersona:
        # No persona, no rule. The gate then applies its own, and the API answers the call itself.
        return {"level": None}
