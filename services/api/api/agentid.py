"""
The owner's side of the Agent ID lane on BNB Chain (agent/agentid_bind.py).

    POST /api/agentid/bind-request   the bind call for the holder's own agent to send, signed by the caller's agent
    GET  /api/agentid/status         whether the lane is on, and whether the caller's agent is bound

Both act on the signed-in user's own agent only, by the Supabase session: no path names a user, and an internal
service key is not a session, so no service can have an agent's key sign for someone else.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from agent import agentid_bind
from api.auth import get_current_user

router = APIRouter()


class BindRequestBody(BaseModel):
    # No length limit here: pydantic's 422 for a too-long field repeats the whole input, which may hold the holder's
    # address. agentid_bind refuses anything that is not an address with a plain message of its own.
    holder_address: str


@router.post("/bind-request")
def agentid_bind_request(body: BindRequestBody, user: dict = Depends(get_current_user)):
    try:
        made = agentid_bind.bind_request(user["id"], body.holder_address)
    except agentid_bind.AgentIdError as error:
        raise HTTPException(status_code=error.status, detail=str(error)) from error
    return made.answer()


@router.get("/status")
def agentid_status(user: dict = Depends(get_current_user)):
    current = agentid_bind.lane()
    return {
        "lane_on": current is not None,
        "bound": current is not None and agentid_bind.is_bound(user["id"]),
        # The app names the credential by the chain: Agent ID on 56, a test stand-in on 97. Null while off.
        "chain_id": current.chain_id if current is not None else None,
    }
