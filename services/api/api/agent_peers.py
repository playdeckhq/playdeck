"""
Other agents, for the owner: known peers, and messages to any A2A agent.

    GET    /api/agent-peers/                    the owner's peers, and the address their agents call
    POST   /api/agent-peers/                    {name, permissions?, card_url?, outbound_token?} -> {peer, token}
    DELETE /api/agent-peers/{peer_id}           revoke a peer's token
    GET    /api/agent-peers/card?url=           read an agent's card before messaging it
    POST   /api/agent-peers/messages            {card_url, text}: the owner sends a message now

For the gateway only (mounted under /api/persona):

    POST   /api/persona/{user_id}/a2a/peer      {token} -> {id, name}, or 404 for a token nobody holds

A token is shown once, when it is made. Issuing and revoking each leave a receipt.
"""

from __future__ import annotations

import asyncio
import logging
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from agent import a2a_outbound, agent_peers, receipts
from agent.a2a import card as persona_card
from agent.a2a import open_client
from agent.concordium import gate
from api.auth import get_current_user
from api.guards import public

logger = logging.getLogger(__name__)

router = APIRouter()
gate_router = APIRouter()

_NOT_SET_UP = "Known agents are not set up on this server yet."
# A card address is a URL; anything longer is not one.
_MAX_URL = 2048
_MAX_TOKEN = 512


class NewPeer(BaseModel):
    name: str = Field(min_length=1, max_length=agent_peers.MAX_NAME)
    permissions: dict[str, bool] = Field(default_factory=dict)
    card_url: str | None = Field(default=None, max_length=_MAX_URL)
    outbound_token: str | None = Field(default=None, max_length=_MAX_TOKEN)


class OutboundMessage(BaseModel):
    card_url: str = Field(min_length=1, max_length=_MAX_URL)
    text: str = Field(min_length=1, max_length=a2a_outbound.MAX_TEXT)


class PeerCheck(BaseModel):
    token: str = Field(min_length=1, max_length=_MAX_TOKEN)


def _card_error(error: open_client.OpenA2AError) -> HTTPException:
    # A rule this server holds to (https only, public addresses) is the asker's to fix; an agent that
    # did not answer is a gateway problem upstream.
    status = 422 if error.code in ("not_https", "bad_address", "blocked_address", "not_a_card", "no_endpoint") else 502
    return HTTPException(status_code=status, detail=str(error))


@router.get("/")
async def list_peers(user: dict = Depends(get_current_user)):
    try:
        peers = await asyncio.to_thread(agent_peers.list_for, user["id"])
    except agent_peers.PeersUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    return {
        "peers": [peer.public_view() for peer in peers],
        # What the owner pastes into the other agent's settings, beside the token.
        "card_url": persona_card.card_url(user["id"]),
    }


@router.post("/")
async def issue_peer(body: NewPeer, user: dict = Depends(get_current_user)):
    card_url = None
    if body.card_url:
        try:
            # Stored as the address the card was found at, so a later message to it is matched to this peer.
            card_url = (await open_client.fetch_card(body.card_url)).card_url
        except open_client.OpenA2AError as error:
            raise _card_error(error)
    try:
        peer, token = await asyncio.to_thread(
            agent_peers.create,
            user["id"],
            body.name,
            permissions=body.permissions,
            card_url=card_url,
            outbound_token=body.outbound_token,
        )
    except agent_peers.PeersUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    except agent_peers.TooManyPeers as error:
        raise HTTPException(status_code=409, detail=str(error))
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error))
    await asyncio.to_thread(
        receipts.record,
        user["id"],
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Let {peer.name} reach your persona",
        detail=f"known peer · token ending {peer.token_hint}",
    )
    return {"peer": peer.public_view(), "token": token, "card_url": persona_card.card_url(user["id"])}


@router.delete("/{peer_id}")
async def revoke_peer(peer_id: str, user: dict = Depends(get_current_user)):
    try:
        uuid.UUID(peer_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="No such agent.")
    try:
        peer = await asyncio.to_thread(agent_peers.revoke, user["id"], peer_id)
    except agent_peers.PeersUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    if peer is None:
        raise HTTPException(status_code=404, detail="No such agent.")
    await asyncio.to_thread(
        receipts.record,
        user["id"],
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Stopped {peer.name} reaching your persona",
        detail=f"known peer · token ending {peer.token_hint} revoked",
        source=f"agent-peer-revoked:{peer.id}",
    )
    return {"peer": peer.public_view()}


@router.get("/card")
async def preview_card(url: str, user: dict = Depends(get_current_user)):
    if not url or len(url) > _MAX_URL:
        raise HTTPException(status_code=422, detail="Give the agent's card address.")
    try:
        target = await a2a_outbound.resolve(user["id"], url)
    except open_client.OpenA2AError as error:
        raise _card_error(error)
    return target.public_view()


@router.post("/messages")
async def send_message(body: OutboundMessage, user: dict = Depends(get_current_user)):
    """The owner messages an agent from the app. Their own act, so it is sent at once."""
    try:
        return await a2a_outbound.send(user["id"], body.card_url, body.text, decided_by="you")
    except open_client.OpenA2AError as error:
        raise _card_error(error)
    except a2a_outbound.NoPersona as error:
        raise HTTPException(status_code=404, detail=str(error))
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error))
    except receipts.ReceiptError:
        raise HTTPException(status_code=503, detail="Nothing was sent: the receipt for it could not be written. Try again.")


@gate_router.post("/{user_id}/a2a/peer")
@public
async def check_peer_token(user_id: str, body: PeerCheck, request: Request):
    """
    Which of this owner's peers a bearer token belongs to. Authenticated by the gate key, not a
    user: only the gateway asks, and it does so before letting a peer's call through.
    """
    if not gate.from_gateway(request):
        # Without the gate key this route does not exist, so it cannot be used to test tokens.
        raise HTTPException(status_code=404, detail="Not found")
    try:
        uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="No such peer.")
    try:
        peer = await asyncio.to_thread(agent_peers.by_token, user_id, body.token)
    except agent_peers.PeersUnavailable:
        raise HTTPException(status_code=404, detail="No such peer.")
    if peer is None:
        raise HTTPException(status_code=404, detail="No such peer.")
    return {"id": peer.id, "name": peer.name}
