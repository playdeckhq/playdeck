"""
What the owner lets anyone ask their persona about, from the public card.

The owner switches public questions on and picks, item by item, what the persona may answer from: some of the
card's own fields, some of the sealed facts it remembers, and a note in their own words. Nothing else is ever
handed to the model that answers (agent/public_answer.py).

The choice is kept in `persona_agents.profile` under the key "public_ask". Only this module writes that key, and it
writes nothing else, so the owner's rules and the rest of the profile stay as they are.
"""

from __future__ import annotations

import uuid

import config

# Where the choice sits inside the persona's profile JSON.
PROFILE_KEY = "public_ask"

FIELDS = ("name", "headline", "bio")
# Bounds on what one owner can store. The note and every ticked fact go into each public answer's prompt, so these
# also bound what one stranger's question can cost.
MAX_FACTS = 50
MAX_NOTE = 1000
_MAX_FACT_ID = 64


class NoPersona(Exception):
    """The user has no active persona to share from."""


def defaults() -> dict:
    return {"enabled": False, "fields": [], "fact_ids": [], "note": ""}


def clean(stored) -> dict:
    """
    The choice as it applies, from whatever is in the database. Anything missing or damaged reads as not shared,
    so broken data can only ever share less than the owner picked.
    """
    choice = defaults()
    if not isinstance(stored, dict):
        return choice
    choice["enabled"] = stored.get("enabled") is True
    fields = stored.get("fields")
    if isinstance(fields, list):
        choice["fields"] = [field for field in FIELDS if field in fields]
    fact_ids = stored.get("fact_ids")
    if isinstance(fact_ids, list):
        choice["fact_ids"] = _unique([i for i in fact_ids if isinstance(i, str) and 0 < len(i) <= _MAX_FACT_ID])[
            :MAX_FACTS
        ]
    note = stored.get("note")
    if isinstance(note, str):
        choice["note"] = note.strip()[:MAX_NOTE]
    return choice


def checked(wanted: dict) -> dict:
    """What the owner asked to save, or ValueError naming the first thing that cannot be saved."""
    fields = wanted.get("fields", [])
    unknown = [field for field in fields if field not in FIELDS]
    if unknown:
        raise ValueError(f"there is no card field called {unknown[0]!r}")
    fact_ids = wanted.get("fact_ids", [])
    if len(fact_ids) > MAX_FACTS:
        raise ValueError(f"share at most {MAX_FACTS} facts")
    if any(not fact_id or len(fact_id) > _MAX_FACT_ID for fact_id in fact_ids):
        raise ValueError("a fact id is empty or too long")
    note = (wanted.get("note") or "").strip()
    if len(note) > MAX_NOTE:
        raise ValueError(f"the note can be at most {MAX_NOTE} characters")
    return {
        "enabled": bool(wanted.get("enabled")),
        "fields": [field for field in FIELDS if field in fields],
        "fact_ids": _unique(fact_ids),
        "note": note,
    }


def _unique(items: list[str]) -> list[str]:
    return list(dict.fromkeys(items))


def _persona(column: str, value: str) -> dict | None:
    found = (
        config.get_supabase()
        .table("persona_agents")
        .select("user_id,name,description,profile")
        .eq(column, value)
        .eq("active", True)
        .limit(1)
        .execute()
    )
    return found.data[0] if found.data else None


def _profile(row: dict) -> dict:
    profile = row.get("profile")
    return profile if isinstance(profile, dict) else {}


def load(user_id: str) -> tuple[dict, dict[str, str]]:
    """
    The owner's choice, and the card's words for each field they can share.
    Raises NoPersona when there is no persona to share from.
    """
    row = _persona("user_id", user_id)
    if row is None:
        raise NoPersona(user_id)
    return clean(_profile(row).get(PROFILE_KEY)), card_fields(row)


def save(user_id: str, wanted: dict) -> tuple[dict, dict]:
    """
    Replace the owner's choice with `wanted`. Returns the choice before and after, so the caller can write a
    receipt when it changed.
    """
    after = checked(wanted)
    row = _persona("user_id", user_id)
    if row is None:
        raise NoPersona(user_id)
    profile = _profile(row)
    before = clean(profile.get(PROFILE_KEY))
    if after != before:
        config.get_supabase().table("persona_agents").update({"profile": {**profile, PROFILE_KEY: after}}).eq(
            "user_id", user_id
        ).eq("active", True).execute()
    return before, after


def card_fields(row: dict) -> dict[str, str]:
    """The card's own words for each field the owner can share, as the public card shows them."""
    profile = _profile(row)
    headline = " at ".join(part for part in (str(profile.get("title") or "").strip(),
                                             str(profile.get("organization") or "").strip()) if part)
    return {
        "name": str(row.get("name") or "").strip(),
        "headline": headline,
        "bio": str(row.get("description") or "").strip(),
    }


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except ValueError:
        return False
    return True


def open_persona(user_or_agent_id: str) -> tuple[dict, dict] | None:
    """
    The persona behind a public card address and its owner's choice, when the owner lets anyone ask it.
    None when there is no such persona or questions are off: the caller answers both the same way, so a stranger
    cannot tell an existing owner who said no from an address that leads nowhere.

    The card address carries a user id, or an agent id where the app only had that in hand (see the public card
    route in api/persona.py). An id that is not a UUID is only looked up as an agent id, since the user_id column
    refuses anything else.
    """
    row = _persona("user_id", user_or_agent_id) if _is_uuid(user_or_agent_id) else None
    if row is None:
        row = _persona("agent_id", user_or_agent_id)
    if row is None:
        return None
    choice = clean(_profile(row).get(PROFILE_KEY))
    return (row, choice) if choice["enabled"] else None
