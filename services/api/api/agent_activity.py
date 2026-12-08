"""
The owner's live activity feed (agent/activity.py), for the app to poll.

    GET /api/agent/activity?after=<id, default 0>&limit=<1 to 200, default 100>

        {"cursor": <the last id returned, or `after` when none>, "boot": <fixed for the life of this API process>,
         "events": [<the signed-in owner's events with an id above `after`, oldest first>]}

Only the signed-in owner's own events, never anyone else's: the owner comes from the session, never from the request.
The feed lives in this process's memory, so a restart empties it and starts the ids at 1 again; a `boot` that differs
from the one the app last saw says so, and the app starts again from after=0.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query

from agent import activity
from api.auth import get_current_user

router = APIRouter()


@router.get("/activity")
def agent_activity(
    after: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=activity.MAX_PAGE),
    user: dict = Depends(get_current_user),
) -> dict:
    """The owner's agent's latest events after `after`, oldest first."""
    events = activity.page(user["id"], after, limit)
    return {"cursor": events[-1]["id"] if events else after, "boot": activity.BOOT, "events": events}
