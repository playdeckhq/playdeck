"""
The agents' body and the brain, joined (BUILD-PLAN-COMPUTER.md, section 4.12).

    GET  /internal/agents/level?user_id=   how much a user's agent may do (the body asks before every wake, run, send)
    POST /api/agent/stop                   the owner's "Stop now", for their own agent
    POST /api/agent/resume                 the owner's "Resume" after it

The level comes from agent/power.py and nowhere else. The owner's routes act on the signed-in owner's own agent only:
which agent that is comes from the body's directory, never from the request.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable

from fastapi import APIRouter, Depends, HTTPException

from agent import body_client, power, receipts
from api.auth import get_current_user
from api.guards import Caller, agents_body

logger = logging.getLogger(__name__)

internal_router = APIRouter()
router = APIRouter()

_NO_BODY = "Agents with their own computer are not switched on here yet."
_BODY_DOWN = "Your agent could not be reached just now, so nothing changed. Try again in a minute."


@internal_router.get("/level")
def agent_level(user_id: str = "", caller: Caller = Depends(agents_body)) -> dict:
    """How much this user's agent may do right now: visitor, verified, facts or off."""
    try:
        # The one form the database keeps a user id in, so an id written another way finds the same record.
        canonical = str(uuid.UUID(user_id))
    except ValueError:
        raise HTTPException(status_code=400, detail="user_id must be a user's id.")
    return {"level": power.current_level(canonical)}


@router.post("/stop")
def stop_agent(user: dict = Depends(get_current_user)) -> dict:
    """The owner's "Stop now". The body stops the agent at once and keeps it stopped until the owner resumes it."""
    return _for_owner(user["id"], body_client.stop, what="Stopped your agent", detail="pressed Stop now")


@router.post("/resume")
def resume_agent(user: dict = Depends(get_current_user)) -> dict:
    """The owner's "Resume" after a "Stop now". A revoke on Concordium is not undone by it."""
    if power.level_of(user["id"]) == power.OFF:
        raise HTTPException(status_code=409, detail="Your agent is switched off on Concordium, and Resume cannot undo that.")
    return _for_owner(user["id"], body_client.resume, what="Started your agent again", detail="pressed Resume")


def _for_owner(user_id: str, action: Callable[[str], dict], *, what: str, detail: str) -> dict:
    """Have the body act on this owner's own agent, then write the owner's receipt for it."""
    name = _own_agent(user_id)
    answer = _act(action, name, user_id)
    # The app shows an action's detail after the word "You".
    receipts.record(user_id, kind="action", decided_by="you", outcome="done", what=what, detail=detail)
    return {"name": name, "agent": answer}


def _own_agent(user_id: str) -> str:
    """The name of this owner's agent in the body. 503 when there is no body to ask, 404 when it has no agent for them."""
    if not body_client.configured():
        raise HTTPException(status_code=503, detail=_NO_BODY)
    try:
        name = body_client.name_for_user(user_id)
    except body_client.BodyUnavailable as error:
        logger.warning("[agent_body] %s: the body could not say which agent is theirs: %s", user_id[:8], error)
        raise HTTPException(status_code=503, detail=_BODY_DOWN) from error
    if name is None:
        raise HTTPException(status_code=404, detail="You have no agent with its own computer yet.")
    return name


def _act(action: Callable[[str], dict], name: str, user_id: str) -> dict:
    """Run one of the body's calls for the owner. Nothing is written to the owner's record unless it succeeded."""
    try:
        return action(name)
    except body_client.NoAgent as error:
        raise HTTPException(status_code=404, detail="You have no agent with its own computer yet.") from error
    except body_client.BodyUnavailable as error:
        logger.warning("[agent_body] %s: the body did not take the owner's %s: %s", user_id[:8], action.__name__, error)
        raise HTTPException(status_code=503, detail=_BODY_DOWN) from error
