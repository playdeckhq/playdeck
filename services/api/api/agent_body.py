"""
The agents' body and the brain, joined (BUILD-PLAN-COMPUTER.md, section 4.12).

    GET  /internal/agents/level?user_id=   how much a user's agent may do (the body asks before every wake, run, send)
    POST /api/agent/stop                   the owner's "Stop now", for their own agent
    POST /api/agent/resume                 the owner's "Resume" after it

The level comes from agent/power.py and nowhere else. The owner's routes act on the signed-in owner's own agent only:
which agent that is comes from the body's directory, never from the request. When the body turns a call down, the
owner is told why in plain words; only a body that could not be reached is a 503. A receipt is written only for a
call the body confirmed.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable
from typing import TypeVar

from fastapi import APIRouter, Depends, HTTPException, Response

from agent import body_client, power, receipts
from api.auth import get_current_user
from api.guards import Caller, agents_body

logger = logging.getLogger(__name__)

internal_router = APIRouter()
router = APIRouter()

_NO_BODY = "Agents with their own computer are not switched on here yet."
_BODY_DOWN = "Your agent could not be reached just now, so nothing changed. Try again in a minute."
_NO_AGENT = "You have no agent with its own computer yet."
_NOT_READY = "Your agent is still being set up, so nothing changed. Try again in a minute."
_SWITCHED_OFF = "Your agent is switched off on Concordium. That is for good: Stop now and Resume cannot change it."
_STOPPED = "Your agent is stopped. Press Resume first."
_OVER_CAP = "Your agent has used today's allowance for that. It renews at midnight UTC."
_REFUSED = "Your agent's body turned that down, so nothing changed."

T = TypeVar("T")


@internal_router.get("/level")
def agent_level(response: Response, user_id: str = "", caller: Caller = Depends(agents_body)) -> dict:
    """
    How much this user's agent may do right now: visitor, verified, facts or off. The answer names the user it is
    about, and the body refuses one that names anyone else (services/agents/src/level-source.ts).
    """
    try:
        # The one form the database keeps a user id in, so an id written another way finds the same record. It is also
        # the form body_client.create_agent sends, so the echo below matches the id the body stored.
        canonical = str(uuid.UUID(user_id))
    except ValueError:
        raise HTTPException(status_code=400, detail="user_id must be a user's id.")
    level = power.current_level(canonical)
    # A level is true only now: a revoke a minute later must not be hidden behind a copy kept anywhere on the way.
    response.headers["Cache-Control"] = "no-store"
    return {"user_id": canonical, "level": level}


@router.post("/stop")
def stop_agent(user: dict = Depends(get_current_user)) -> dict:
    """The owner's "Stop now". The body stops the agent at once and keeps it stopped until the owner resumes it."""
    return _for_owner(user["id"], body_client.stop, what="Stopped your agent", detail="pressed Stop now")


@router.post("/resume")
def resume_agent(user: dict = Depends(get_current_user)) -> dict:
    """The owner's "Resume" after a "Stop now". A revoke on Concordium is not undone by it."""
    # The same answer the body gives when it is asked anyway (410 off), without asking it.
    if power.level_of(user["id"]) == power.OFF:
        raise HTTPException(status_code=410, detail=_SWITCHED_OFF)
    return _for_owner(user["id"], body_client.resume, what="Started your agent again", detail="pressed Resume")


def _for_owner(user_id: str, action: Callable[[str], dict], *, what: str, detail: str) -> dict:
    """Have the body act on this owner's own agent, then write the owner's receipt for it."""
    if not body_client.configured():
        raise HTTPException(status_code=503, detail=_NO_BODY)
    name = _ask_body(lambda: body_client.name_for_user(user_id), user_id, "say which agent is theirs")
    if name is None:
        raise HTTPException(status_code=404, detail=_NO_AGENT)
    answer = _ask_body(lambda: action(name), user_id, action.__name__)
    # Reached only when the body confirmed: every refusal and failure above has raised. The app shows an action's
    # detail after the word "You".
    receipts.record(user_id, kind="action", decided_by="you", outcome="done", what=what, detail=detail)
    return {"name": name, "agent": answer}


def _ask_body(call: Callable[[], T], user_id: str, doing: str) -> T:
    """One call to the body for the owner, with each way the body can say no turned into its own plain answer."""
    try:
        return call()
    except body_client.NoAgent as error:
        raise HTTPException(status_code=404, detail=_NO_AGENT) from error
    except body_client.AgentNotReady as error:
        raise HTTPException(status_code=409, detail=_NOT_READY) from error
    except body_client.AgentOff as error:
        raise HTTPException(status_code=410, detail=_SWITCHED_OFF) from error
    except body_client.AgentStopped as error:
        raise HTTPException(status_code=423, detail=_STOPPED) from error
    except body_client.OverCap as error:
        headers = {"Retry-After": str(error.retry_after)} if error.retry_after is not None else None
        raise HTTPException(status_code=429, detail=_OVER_CAP, headers=headers) from error
    except body_client.BodyRefused as error:
        # Stop and resume take no input the body could find wrong, so this is a change on one side the other does not
        # know yet. Logged with the body's reason so it can be found; the owner is told nothing changed.
        logger.warning("[agent_body] %s: the body refused to %s: %s %s", user_id[:8], doing, error.status, error.code)
        raise HTTPException(status_code=409, detail=_REFUSED) from error
    except body_client.BodyUnavailable as error:
        logger.warning("[agent_body] %s: the body could not %s: %s", user_id[:8], doing, error)
        raise HTTPException(status_code=503, detail=_BODY_DOWN) from error
