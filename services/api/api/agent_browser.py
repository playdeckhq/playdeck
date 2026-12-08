"""
The owner's hand-off to their agent's remote browser (BUILD-PLAN-COMPUTER.md, section 4.7).

    GET /api/agent/browser/handoff      a live-view link to the page the agent's browser has open, made now
    GET /api/agent/browser/screenshot   the picture of the page the agent's browser is on (image/jpeg), as the body took
                                        it after the last open or step; x-shot-at says when (ms). 404 when there is none

When a page asks for a sign-in or a check, the agent sends its owner to the app (mcp/tools/browser.py,
browser_handoff_link), and the owner opens the live view from there and does the step themselves. The link is made only
here, when the signed-in owner asks for it, and never reaches the agent's model: whoever holds it controls the browser.
It must be opened within five minutes. The browser closes ten minutes after the agent's last step or the last link made.

Mounted in main.py under the agent console's prefix:

    from api.agent_browser import router as agent_browser_router
    app.include_router(agent_browser_router, prefix="/api/agent", tags=["Agent body"])

It acts on the signed-in owner's own agent only, which the body's directory names (agent_body.own_agent_name), and it
asks the body through agent_body.ask_body, so a refusal is answered as on every other owner route.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Response

from agent import body_client, browser_client, power, receipts
from api.agent_body import ask_body, own_agent_name, require_body
from api.auth import get_current_user

router = APIRouter()

_NEEDS_FACTS = "Your agent's browser needs proof on Concordium that you are an adult."
_SWITCHED_OFF = "Your agent is switched off on Concordium, and its browser with it. That is for good."
_NOT_CONFIRMED = (
    "Your proof that you are an adult could not be confirmed on Concordium just now. If you have proved it, try again "
    "in a minute."
)
_NO_SESSION = (
    "Your agent has no browser open right now. It closes after 10 minutes with nothing happening. Ask your agent to "
    "open the page again, then come back here."
)
_UNAVAILABLE = "A live view cannot be made just now. Try again in a minute."
_BUSY = "Your agent's browser is in the middle of a step. Try again in a few seconds."
_NO_PICTURE = "Your agent's browser has no picture yet. It takes one after each page it opens and each step."

# The body's reasons this route can meet, beyond the ones every owner route shares (agent_body.ask_body). The body
# answers "level" only after this route's own check found the owner at facts: its re-check drops to a lower level when
# the chain cannot be read in time, so the owner is not told they lack a proof they may well hold.
_HANDOFF_REFUSALS = {
    "no_session": (409, _NO_SESSION),
    "handoff_unavailable": (409, _UNAVAILABLE),
    "busy": (409, _BUSY),
    "level": (403, _NOT_CONFIRMED),
}


@router.get("/browser/handoff")
def browser_handoff(response: Response, user: dict = Depends(get_current_user)) -> dict:
    """A live-view link to the owner's agent's browser, to open within five minutes. Opening it is the owner's to do."""
    user_id = user["id"]
    require_body()
    level = power.level_of(user_id)
    if level == power.OFF:
        raise HTTPException(status_code=410, detail=_SWITCHED_OFF)
    if level != power.FACTS:
        raise HTTPException(status_code=403, detail=_NEEDS_FACTS)
    name = own_agent_name(user_id)
    answer = ask_body(lambda: browser_client.handoff(name), user_id, "make a live view", refusals=_HANDOFF_REFUSALS)
    # The link is a credential for the browser: nothing on the way may keep a copy.
    response.headers["Cache-Control"] = "no-store"
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Opened a live view of your agent's browser",
        detail="made a link to open within 5 minutes",
    )
    return {
        "live_view_url": answer["live_view_url"],
        "expires_at": answer["expires_at"],
        "idle_limit_ms": answer["idle_limit_ms"],
    }


@router.get("/browser/screenshot")
def browser_screenshot(user: dict = Depends(get_current_user)) -> Response:
    """
    The picture of the page the owner's agent's browser is on. Only a picture of what the agent already did, so no
    level beyond owning the agent is asked for; the body decides whether it has one to show.
    """
    user_id = user["id"]
    name = own_agent_name(user_id)
    shot = ask_body(lambda: body_client.browser_screenshot(name), user_id, "read the browser's picture")
    if shot is None:
        raise HTTPException(status_code=404, detail=_NO_PICTURE)
    picture, shot_at = shot
    # A page can show what the owner signed in to: nothing on the way may keep a copy.
    headers = {"Cache-Control": "no-store"}
    if shot_at is not None:
        headers["x-shot-at"] = shot_at
    return Response(content=picture, media_type="image/jpeg", headers=headers)
