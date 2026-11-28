"""
Vault API — is the sealed vault really sealed, and what is in it for me.

  GET  /api/vault/status                 the last attestation check, for anyone to read and repeat
  GET  /api/vault/{user_id}/sealed       which of the owner's tokens the vault holds (names only)
  GET  /api/vault/{user_id}/rules        the owner's rules as the vault enforces them
  PUT  /api/vault/{user_id}/rules        change them
  POST /api/vault/{user_id}/wipe         the off switch, vault half: tokens and rules are deleted
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from agent import receipts, sealed_memory
from api.guards import Caller, public, self_only, self_or_service
from services import vault_client

router = APIRouter()


def _guarded(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except vault_client.VaultUnavailable as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


@router.get("/status")
@public
async def vault_status(fresh: bool = False):
    """Public on purpose: anyone may see the check and run it again with the evidence given."""
    status = await asyncio.to_thread(vault_client.check, fresh)
    return status.as_dict()


@router.get("/{user_id}/sealed")
async def vault_sealed(user_id: str, caller: Caller = Depends(self_or_service())):
    return {"tokens": await asyncio.to_thread(_guarded, vault_client.sealed, user_id)}


class RulesBody(BaseModel):
    max_spend_micro_ccd: int = Field(default=0, ge=0)
    allowed_apps: list[str] = []
    needs_approval: list[str] = []


@router.get("/{user_id}/rules")
async def vault_rules(user_id: str, caller: Caller = Depends(self_or_service())):
    return await asyncio.to_thread(_guarded, vault_client._call, "GET", f"/rules/{user_id}")


@router.put("/{user_id}/rules")
async def vault_set_rules(user_id: str, body: RulesBody, caller: Caller = Depends(self_only())):
    result = await asyncio.to_thread(_guarded, vault_client.set_rules, user_id, **body.model_dump())
    await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Set the rules the vault enforces",
        # The app shows an action's detail after the word "You".
        detail=f"set them in the app: spend up to {body.max_spend_micro_ccd} micro CCD; apps {', '.join(body.allowed_apps) or 'none'}; always ask for {', '.join(body.needs_approval) or 'nothing'}",
        source="vault:rules",
    )
    return result


class WipeBody(BaseModel):
    reason: str = Field(default="you pressed stop", min_length=1, max_length=256)


@router.post("/{user_id}/wipe")
async def vault_wipe(user_id: str, body: WipeBody, caller: Caller = Depends(self_only())):
    """Only the owner, never a service: this cannot be undone, the tokens are gone."""
    signed = await asyncio.to_thread(_guarded, vault_client.wipe, user_id, body.reason)
    await asyncio.to_thread(sealed_memory.forget_vault_key, user_id)
    await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Wiped the vault",
        detail=f"{signed['tokens_wiped']} token(s) deleted inside the vault; signed by {signed['signed_by'][:16]}…",
        source=f"vault:wipe:{signed['hash']}",
    )
    return signed
