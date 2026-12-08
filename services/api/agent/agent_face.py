"""The picture the owner picked for their agent: one of the app's glowing busts (apps/app/public/avatars).

The agent speaks in chat and on the desktop with this face, apart from the owner's own photo, which stays on the
owner's card and in the sidebar. Kept in the persona's profile under PROFILE_KEY and written only here, so a profile
saved from a page opened earlier cannot put back an older pick (persona_manager keeps it as a server-owned key).
"""

from __future__ import annotations

import config

PROFILE_KEY = "agent_face"

# apps/app/public/avatars/agent-1.webp .. agent-8.webp.
FACES = tuple(f"agent-{n}" for n in range(1, 9))


class NoPersona(LookupError):
    """There is no active persona to keep a face for."""


def clean(stored: object) -> str | None:
    """A stored pick the app still ships, else None (the app then draws one from the agent's id)."""
    return stored if isinstance(stored, str) and stored in FACES else None


def save(user_id: str, face: str) -> str:
    if face not in FACES:
        raise ValueError(f"Unknown agent picture {face!r}.")
    db = config.get_supabase()
    found = (
        db.table("persona_agents").select("profile").eq("user_id", user_id).eq("active", True).limit(1).execute()
    )
    if not found.data:
        raise NoPersona(user_id)
    profile = found.data[0].get("profile")
    profile = profile if isinstance(profile, dict) else {}
    db.table("persona_agents").update({"profile": {**profile, PROFILE_KEY: face}}).eq("user_id", user_id).eq(
        "active", True
    ).execute()
    return face
