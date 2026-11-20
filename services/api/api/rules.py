"""
The owner's rules, read and changed from the app.

    GET /api/rules/   the rules as they apply, and which answers each ability allows
    PUT /api/rules/   change one or more rules; each change leaves a receipt
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from agent import receipts
from agent import rules as owner_rules
from api.auth import get_current_user

router = APIRouter()


class RulesBody(BaseModel):
    rules: dict[str, str]


def _payload(current: dict[str, str]) -> dict:
    return {
        "rules": current,
        "abilities": [{"key": ability.key, "modes": list(ability.modes)} for ability in owner_rules.ABILITIES],
    }


@router.get("/")
async def read_rules(user: dict = Depends(get_current_user)):
    try:
        current = await asyncio.to_thread(owner_rules.load, user["id"])
    except owner_rules.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")
    return _payload(current)


@router.put("/")
async def change_rules(body: RulesBody, user: dict = Depends(get_current_user)):
    try:
        before, after = await asyncio.to_thread(owner_rules.save, user["id"], body.rules)
    except owner_rules.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error))

    for ability in owner_rules.ABILITIES:
        if after[ability.key] != before[ability.key]:
            await asyncio.to_thread(
                receipts.record,
                user["id"],
                kind="action",
                decided_by="you",
                outcome="done",
                what=f"Set a rule: {ability.words}, {owner_rules.MODE_WORDS[after[ability.key]]}",
                # The app shows an action's detail after the word "You".
                detail=f"changed it in Playbook. Before: {owner_rules.MODE_WORDS[before[ability.key]]}",
            )
    return _payload(after)
