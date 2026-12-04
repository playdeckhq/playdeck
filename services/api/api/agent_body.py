"""
The agents' body and the brain, joined (BUILD-PLAN-COMPUTER.md, section 4.12).

    GET  /internal/agents/level?user_id=   how much a user's agent may do (the body asks before every wake, run, send)
    POST /api/agent/stop                   the owner's "Stop now", for their own agent
    POST /api/agent/resume                 the owner's "Resume" after it

The level comes from agent/power.py and nowhere else. The owner's routes act on the signed-in owner's own agent only:
which agent that is comes from the body's directory, never from the request. When the body turns a call down, the
owner is told why in plain words; only a body that could not be reached is a 503. A receipt is written only for a
call the body confirmed.

The rest of the owner's console (making the agent, its computer) is api/agent_console.py, under the same prefix. It
asks the body through `ask_body` and `own_agent_name` here, so every owner route answers a refusal the same way.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable, Mapping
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
    about, and the body refuses one that names anyone else (services/agents/src/level-source.ts). A 503 when the
    registry record or the owner's proofs could not be read: that is not visitor or verified, and the body takes any
    5xx as a failed read.
    """
    try:
        # The one form the database keeps a user id in, so an id written another way finds the same record. It is also
        # the form body_client.create_agent sends, so the echo below matches the id the body stored.
        canonical = str(uuid.UUID(user_id))
    except ValueError:
        raise HTTPException(status_code=400, detail="user_id must be a user's id.")
    try:
        level = power.read_current_level(canonical)
    except power.LevelUnreadable as error:
        # The body then keeps the level it stored and refuses the powers of level 2 (power.read_current_level says why).
        logger.warning("[agent_body] %s: the level could not be read: %s", canonical[:8], error)
        raise HTTPException(status_code=503, detail="The level could not be read just now.", headers={"Cache-Control": "no-store"}) from error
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
    name = own_agent_name(user_id)
    answer = ask_body(lambda: action(name), user_id, action.__name__)
    # Reached only when the body confirmed: every refusal and failure above has raised. The app shows an action's
    # detail after the word "You".
    receipts.record(user_id, kind="action", decided_by="you", outcome="done", what=what, detail=detail)
    return {"name": name, "agent": answer}


def require_body() -> None:
    """A 503 in plain words when this deployment has no agents' body, before anything is sent to one."""
    if not body_client.configured():
        raise HTTPException(status_code=503, detail=_NO_BODY)


def own_agent_name(user_id: str) -> str:
    """
    The name of this owner's own live agent, as the body's directory has it: never a name from the request, so an
    owner can only ever act on their own agent. A 503 without a body, a 404 when the owner has no agent there.
    """
    require_body()
    name = ask_body(lambda: body_client.name_for_user(user_id), user_id, "say which agent is theirs")
    if name is None:
        raise HTTPException(status_code=404, detail=_NO_AGENT)
    return name


def ask_body(
    call: Callable[[], T],
    user_id: str,
    doing: str,
    *,
    refusals: Mapping[str, tuple[int, str]] | None = None,
    unreachable: str = _BODY_DOWN,
) -> T:
    """
    One call to the body for the owner, with each way the body can say no turned into its own plain answer.

    `refusals` maps the body's reasons (the "error" of its answer) that only some routes can meet to that route's
    status and words; they come before the answers every route shares. `unreachable` is what a 503 says. `doing` is
    logged, so it must never hold a name or anything else the owner typed.
    """
    try:
        return call()
    except (body_client.NoAgent, body_client.BodyRefused, body_client.BodyUnavailable) as error:
        raise _plain_answer(error, user_id, doing, refusals or {}, unreachable) from error


def _plain_answer(
    error: Exception, user_id: str, doing: str, refusals: Mapping[str, tuple[int, str]], unreachable: str
) -> HTTPException:
    if isinstance(error, body_client.NoAgent):
        return HTTPException(status_code=404, detail=_NO_AGENT)
    if isinstance(error, body_client.BodyRefused) and error.code in refusals:
        status, detail = refusals[error.code]
        logger.info("[agent_body] %s: the body refused to %s: %s %s", user_id[:8], doing, error.status, error.code)
        return HTTPException(status_code=status, detail=detail)
    if isinstance(error, body_client.AgentNotReady):
        return HTTPException(status_code=409, detail=_NOT_READY)
    if isinstance(error, body_client.AgentOff):
        return HTTPException(status_code=410, detail=_SWITCHED_OFF)
    if isinstance(error, body_client.AgentStopped):
        return HTTPException(status_code=423, detail=_STOPPED)
    if isinstance(error, body_client.OverCap):
        headers = {"Retry-After": str(error.retry_after)} if error.retry_after is not None else None
        return HTTPException(status_code=429, detail=_OVER_CAP, headers=headers)
    if isinstance(error, body_client.BodyRefused):
        # A reason the route has no words for is a change on one side the other does not know yet (stop and resume
        # take no input the body could find wrong). Logged with the body's reason so it can be found; the owner is
        # told nothing changed.
        logger.warning("[agent_body] %s: the body refused to %s: %s %s", user_id[:8], doing, error.status, error.code)
        return HTTPException(status_code=409, detail=_REFUSED)
    logger.warning("[agent_body] %s: the body could not %s: %s", user_id[:8], doing, _failure_kind(error))
    return HTTPException(status_code=503, detail=unreachable)


def _failure_kind(error: Exception) -> str:
    """
    What kind of failure it was, without the error's own words: body_client writes the agent's name into them, and at
    create that is the name the owner typed.
    """
    kind = type(error).__name__
    cause = error.__cause__
    return kind if cause is None else f"{kind} ({type(cause).__name__})"
