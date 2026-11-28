"""
The owner's rules, read and changed from the app.

    GET /api/rules/   the rules as they apply, which answers each ability allows, and own_sends
    PUT /api/rules/   change one or more rules, or own_sends; each change leaves a receipt

own_sends is the owner's choice for sends they ask for themselves: "show" (an approval card first) or "send".
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from agent import own_sends, receipts
from agent import rules as owner_rules
from api.auth import get_current_user

router = APIRouter()


class RulesBody(BaseModel):
    rules: dict[str, str] = {}
    own_sends: str | None = None


_OWN_SENDS_WORDS = {own_sends.SHOW: "shows you first", own_sends.SEND: "sends at once"}


def _payload(current: dict[str, str], own: str) -> dict:
    return {
        "rules": current,
        "abilities": [{"key": ability.key, "modes": list(ability.modes)} for ability in owner_rules.ABILITIES],
        "own_sends": own,
    }


@router.get("/")
async def read_rules(user: dict = Depends(get_current_user)):
    try:
        current = await asyncio.to_thread(owner_rules.load, user["id"])
    except owner_rules.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")
    return _payload(current, await asyncio.to_thread(own_sends.mode, user["id"]))


@router.put("/")
async def change_rules(body: RulesBody, user: dict = Depends(get_current_user)):
    if body.own_sends is not None and body.own_sends not in own_sends.MODES:
        raise HTTPException(status_code=422, detail=f"own_sends must be one of {list(own_sends.MODES)}")
    own_before = await asyncio.to_thread(own_sends.mode, user["id"])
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

    own_after = own_before
    if body.own_sends is not None and body.own_sends != own_before:
        own_after = await asyncio.to_thread(own_sends.save, user["id"], body.own_sends)
        await asyncio.to_thread(
            receipts.record,
            user["id"],
            kind="action",
            decided_by="you",
            outcome="done",
            what=f"Set a rule: mail and posts you ask for, {_OWN_SENDS_WORDS[own_after]}",
            detail=f"changed it in Playbook. Before: {_OWN_SENDS_WORDS[own_before]}",
        )
    return _payload(after, own_after)
