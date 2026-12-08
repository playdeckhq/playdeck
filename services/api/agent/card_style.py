"""The look the owner picked for their public card: which painting heads it and tints its page.

Kept in the persona's profile under PROFILE_KEY. Only this module writes it, so a profile saved from a page that was
opened earlier cannot put back an older choice (persona_manager keeps it as a server-owned key).
"""

from __future__ import annotations

import config

PROFILE_KEY = "card_style"

# The paintings the app ships in apps/app/public/card-styles. The first is the card's look until the owner picks one.
STYLES = ("beach", "balloons", "town", "valley")


class NoPersona(LookupError):
    """There is no active persona to keep a card style for."""


def clean(stored: object) -> str | None:
    """A stored choice the app still ships, else None (the card then shows its first look)."""
    return stored if isinstance(stored, str) and stored in STYLES else None


def save(user_id: str, style: str) -> str:
    if style not in STYLES:
        raise ValueError(f"Unknown card style {style!r}.")
    db = config.get_supabase()
    found = (
        db.table("persona_agents").select("profile").eq("user_id", user_id).eq("active", True).limit(1).execute()
    )
    if not found.data:
        raise NoPersona(user_id)
    profile = found.data[0].get("profile")
    profile = profile if isinstance(profile, dict) else {}
    db.table("persona_agents").update({"profile": {**profile, PROFILE_KEY: style}}).eq("user_id", user_id).eq(
        "active", True
    ).execute()
    return style
