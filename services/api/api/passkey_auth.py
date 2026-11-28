"""
Signing in with a passkey.

  GET  /api/auth/passkey/config   whether this server can, and for which site
  POST /api/auth/passkey/start    the question for the device's passkey to answer
  POST /api/auth/passkey/finish   the answer, in exchange for a one-time sign-in token

All three are open to anyone, because whoever calls them is not signed in yet. What keeps them honest is in
agent/passkey_signin.py: a question works once, and the answer is checked against the passkey's own key.
"""

from __future__ import annotations

import asyncio
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from agent import passkey_signin
from api.guards import public
from api.public_search import _rate_limited
from services.user_meta import client_ip_from_request

router = APIRouter()

# One person signing in asks one question and answers it once. This leaves room for several tries and for a few
# people behind one address.
_WINDOW_SECONDS = 60.0
_MAX_PER_WINDOW = 20
_hits: dict[str, tuple[float, int]] = {}

# New users from one address in an hour. A household or a table of judges fits; a script making users does not.
_NEW_WINDOW_SECONDS = 3600.0
_MAX_NEW_PER_WINDOW = 10
_new_hits: dict[str, tuple[float, int]] = {}


class StartRequest(BaseModel):
    purpose: Literal["new", "enter"]


class FinishRequest(BaseModel):
    # As the browser hands it back, with its binary parts in base64url. Checked field by field by the library.
    credential: dict = Field(...)


def _slow_down(request: Request, hits: dict, window: float, most: int) -> None:
    if _rate_limited(client_ip_from_request(request) or "unknown", hits, window, most):
        raise HTTPException(status_code=429, detail="Too many sign-in attempts. Wait a while, then try again.")


async def _run(action, *arguments):
    """Run one blocking step off the event loop, and turn its failures into HTTP answers."""
    try:
        return await asyncio.to_thread(action, *arguments)
    except passkey_signin.PasskeyError as error:
        raise HTTPException(status_code=error.status, detail=str(error)) from error


@router.get("/config")
@public
def passkey_config():
    """What the sign-in page needs to know before it offers a passkey."""
    return {"available": passkey_signin.available(), "rp_id": passkey_signin.rp_id()}


@router.post("/start")
@public
async def passkey_start(body: StartRequest, request: Request):
    """A question for the device's passkey. It works once and for five minutes."""
    _slow_down(request, _hits, _WINDOW_SECONDS, _MAX_PER_WINDOW)
    if body.purpose == passkey_signin.NEW:
        _slow_down(request, _new_hits, _NEW_WINDOW_SECONDS, _MAX_NEW_PER_WINDOW)
    return await _run(passkey_signin.start, body.purpose)


@router.post("/finish")
@public
async def passkey_finish(body: FinishRequest, request: Request):
    """
    The passkey's answer to a question from /start. When it checks out, the answer is a one-time token the browser
    exchanges with Supabase for a session.
    """
    _slow_down(request, _hits, _WINDOW_SECONDS, _MAX_PER_WINDOW)
    return await _run(passkey_signin.finish, body.credential)
