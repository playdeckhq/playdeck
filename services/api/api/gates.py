"""
Gate URLs, for the owner: put a door in front of any agent.

    GET    /api/gates/                      the owner's gates
    POST   /api/gates/                      {name, kind, target_url, access, public_per_minute?, price_micro_ccd?}
                                            -> {gate, secret}; the secret is shown this once
    PATCH  /api/gates/{gate_id}             {enabled}: switch a gate on or off
    DELETE /api/gates/{gate_id}             delete a gate
    GET    /api/gates/{gate_id}/decisions   the newest decisions at the gate, from the gateway's record

For the gateway only:

    GET    /api/gates/internal/{slug}       a switched-on gate with its secret, or 404

Making, switching and deleting a gate each leave a receipt.
"""

from __future__ import annotations

import asyncio
import logging
import re
import uuid
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

import config
from agent import gates, receipts
from agent.a2a import open_client
from agent.concordium import gate
from api.auth import get_current_user
from api.guards import public

logger = logging.getLogger(__name__)

router = APIRouter()

_NOT_SET_UP = "Gates are not set up on this server yet."
_MAX_URL = 2048
# The slugs gates.new_slug makes, and nothing else.
_SLUG = re.compile(r"^[a-z0-9]{8,32}$")
_GATEWAY_TIMEOUT_SECONDS = 10.0
_KIND_WORDS = {"a2a": "A2A agent", "mcp": "MCP server", "web": "web address"}


class NewGate(BaseModel):
    name: str = Field(min_length=1, max_length=gates.MAX_NAME)
    kind: Literal["a2a", "mcp", "web"]
    target_url: str = Field(min_length=1, max_length=_MAX_URL)
    access: Literal["verified", "public"]
    public_per_minute: int | None = Field(default=None, ge=1, le=gates.MAX_PER_MINUTE)
    price_micro_ccd: int | None = Field(default=None, ge=1, le=gates.MAX_PRICE_MICRO)


class GateSwitch(BaseModel):
    enabled: bool


def _address_error(error: open_client.OpenA2AError) -> HTTPException:
    status = 422 if error.code in ("not_https", "bad_address", "blocked_address", "not_a_card", "no_endpoint") else 502
    return HTTPException(status_code=status, detail=str(error))


async def _checked_target(kind: str, given: str) -> tuple[str, str | None]:
    """
    The address requests are sent on to, and for an A2A agent its card. Held to the rules the
    gateway holds every request to (https, public addresses only), so an owner hears now, not at
    the first call, that an address will not work. The gateway checks again on every request.
    """
    if kind == "a2a":
        card = await open_client.fetch_card(given)
        if card.playdeck:
            raise open_client.OpenA2AError("bad_address", "That is a Playdeck, which already has its own door.")
        return card.endpoint, card.card_url
    # open_client's own checks, the ones it holds every outbound A2A request to.
    parts = open_client.checked_url(given)
    if parts.query or parts.fragment:
        raise open_client.OpenA2AError("bad_address", "Give the address without a query or a fragment.")
    await open_client.public_address(parts.hostname or "", parts.port or 443)
    return parts.geturl(), None


def _uuid_or_404(gate_id: str) -> None:
    try:
        uuid.UUID(gate_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="No such gate.")


# Declared first, so /internal/<slug> is never read as a gate id.
@router.get("/internal/{slug}")
@public
async def gate_for_gateway(slug: str, request: Request):
    """A switched-on gate as the gateway needs it. Authenticated by the gate key, not a user."""
    if not gate.from_gateway(request):
        # Without the gate key this route does not exist, so it cannot be used to find gates or their secrets.
        raise HTTPException(status_code=404, detail="Not found")
    if not _SLUG.match(slug):
        raise HTTPException(status_code=404, detail="No such gate.")
    found = await asyncio.to_thread(gates.for_gateway, slug)
    if found is None:
        raise HTTPException(status_code=404, detail="No such gate.")
    return found


@router.get("/")
async def list_gates(user: dict = Depends(get_current_user)):
    try:
        owned = await asyncio.to_thread(gates.list_for, user["id"])
    except gates.GatesUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    return {"gates": [one.public_view() for one in owned]}


@router.post("/")
async def create_gate(body: NewGate, user: dict = Depends(get_current_user)):
    try:
        target_url, card_url = await _checked_target(body.kind, body.target_url)
    except open_client.OpenA2AError as error:
        raise _address_error(error)
    try:
        made, secret = await asyncio.to_thread(
            gates.create,
            user["id"],
            name=body.name,
            kind=body.kind,
            target_url=target_url,
            card_url=card_url,
            access=body.access,
            public_per_minute=body.public_per_minute,
            price_micro_ccd=body.price_micro_ccd,
        )
    except gates.GatesUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    except gates.SecretsUnprotected as error:
        raise HTTPException(status_code=503, detail=str(error))
    except gates.TooManyGates as error:
        raise HTTPException(status_code=409, detail=str(error))
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error))
    who = "agents with a verified owner" if made.access == gates.VERIFIED else f"anyone, {made.public_per_minute} calls a minute each"
    await asyncio.to_thread(
        receipts.record,
        user["id"],
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Put a gate in front of {made.name}",
        detail=f"{_KIND_WORDS[made.kind]} {made.target_url} · {made.url} · lets in {who} · secret ending {made.secret_hint}",
        source=f"agent-gate-created:{made.id}",
    )
    return {"gate": made.public_view(), "secret": secret, "secret_header": "Playdeck-Gate-Secret"}


@router.patch("/{gate_id}")
async def switch_gate(gate_id: str, body: GateSwitch, user: dict = Depends(get_current_user)):
    _uuid_or_404(gate_id)
    try:
        switched = await asyncio.to_thread(gates.set_enabled, user["id"], gate_id, body.enabled)
    except gates.GatesUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    if switched is None:
        raise HTTPException(status_code=404, detail="No such gate.")
    await asyncio.to_thread(
        receipts.record,
        user["id"],
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"{'Switched on' if switched.enabled else 'Switched off'} the gate in front of {switched.name}",
        detail=switched.url,
    )
    return {"gate": switched.public_view()}


@router.delete("/{gate_id}")
async def delete_gate(gate_id: str, user: dict = Depends(get_current_user)):
    _uuid_or_404(gate_id)
    try:
        deleted = await asyncio.to_thread(gates.delete, user["id"], gate_id)
    except gates.GatesUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    if deleted is None:
        raise HTTPException(status_code=404, detail="No such gate.")
    await asyncio.to_thread(
        receipts.record,
        user["id"],
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Deleted the gate in front of {deleted.name}",
        detail=deleted.url,
        source=f"agent-gate-deleted:{deleted.id}",
    )
    return {"gate": deleted.public_view()}


@router.get("/{gate_id}/decisions")
async def gate_decisions(gate_id: str, user: dict = Depends(get_current_user)):
    """The newest decisions at one gate, read from the gateway's record. The record is the gateway's, so it is asked."""
    _uuid_or_404(gate_id)
    found = await asyncio.to_thread(gates.by_id, user["id"], gate_id)
    if found is None:
        raise HTTPException(status_code=404, detail="No such gate.")
    base = config.CONCORDIUM_GATEWAY_URL.rstrip("/")
    if not base or not config.CONCORDIUM_GATE_KEY:
        return {"decisions": [], "available": False}
    try:
        async with httpx.AsyncClient(timeout=_GATEWAY_TIMEOUT_SECONDS) as client:
            answer = await client.get(f"{base}/internal/gates/{found.slug}/decisions", headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY})
    except httpx.HTTPError as error:
        logger.warning("[gates] decisions for %s not read: %s", found.id, type(error).__name__)
        raise HTTPException(status_code=503, detail="The gate's record could not be read just now.")
    if answer.status_code == 404:
        return {"decisions": [], "available": False}
    if answer.status_code != 200:
        raise HTTPException(status_code=503, detail="The gate's record could not be read just now.")
    listed = answer.json().get("decisions")
    return {"decisions": listed if isinstance(listed, list) else [], "available": True}
