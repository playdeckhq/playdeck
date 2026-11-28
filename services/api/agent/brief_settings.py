"""
The owner's schedule of briefs: when the persona writes to them on Telegram unasked.

Three kinds, each sent at most once a local day: the morning brief, the midday nudges and the
evening recap. The owner can switch each one off, move it to another hour, or pause them all.
Until they change anything, the schedule is the one the persona kept before it could be changed.

It is kept in `persona_agents.profile` under the key "briefs". Only this module writes that key,
and a save rewrites that key alone, so the owner's rules and everything else in the profile stay
as they were.

The same key also holds the night window (agent/night_job.py prepares things in it and never sends)
and the report of the last night's work, which the next morning brief opens with. Neither is part of
the schedule the app reads and writes, and saving the schedule keeps both.
"""

from __future__ import annotations

import config

# Where the schedule sits inside the persona's profile JSON.
PROFILE_KEY = "briefs"

KINDS = ("morning", "nudges", "evening")

# The local hours the persona wrote at before the schedule could be changed.
DEFAULT_HOURS = {"morning": 8, "nudges": 12, "evening": 19}

# Sub-keys of the profile's "briefs" entry that are not the schedule. A save of the schedule keeps them.
NIGHT_KEY = "night"
REPORT_KEY = "night_report"
_KEPT_KEYS = (NIGHT_KEY, REPORT_KEY)

# The night window, in local hours: from 01:00 to before 05:00, when an owner is asleep and nothing it
# prepares can disturb them, and early enough to be ready well before the morning brief at 08:00.
DEFAULT_NIGHT = {"on": True, "start": 1, "end": 5}


class NoPersona(Exception):
    """The user has no active persona to keep a schedule for."""


def defaults() -> dict:
    return {"paused": False, **{kind: {"on": True, "hour": DEFAULT_HOURS[kind]} for kind in KINDS}}


def _is_hour(value) -> bool:
    # bool is an int in Python, and True must not read as one o'clock.
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 23


def clean(stored) -> dict:
    """The schedule as it applies, from whatever is in the database. Anything missing or damaged reads as the default."""
    schedule = defaults()
    if not isinstance(stored, dict):
        return schedule
    if isinstance(stored.get("paused"), bool):
        schedule["paused"] = stored["paused"]
    for kind in KINDS:
        entry = stored.get(kind)
        if not isinstance(entry, dict):
            continue
        if isinstance(entry.get("on"), bool):
            schedule[kind]["on"] = entry["on"]
        if _is_hour(entry.get("hour")):
            schedule[kind]["hour"] = entry["hour"]
    return schedule


def clean_night(stored) -> dict:
    """The night window as it applies. Anything missing or damaged reads as the default, and a window that starts
    and ends at the same hour would have no length, so it reads as the default too."""
    night = dict(DEFAULT_NIGHT)
    if not isinstance(stored, dict):
        return night
    if isinstance(stored.get("on"), bool):
        night["on"] = stored["on"]
    if _is_hour(stored.get("start")) and _is_hour(stored.get("end")) and stored["start"] != stored["end"]:
        night["start"], night["end"] = stored["start"], stored["end"]
    return night


def _profile(user_id: str) -> dict:
    found = (
        config.get_supabase()
        .table("persona_agents")
        .select("profile")
        .eq("user_id", user_id)
        .eq("active", True)
        .limit(1)
        .execute()
    )
    if not found.data:
        raise NoPersona(user_id)
    profile = found.data[0].get("profile")
    return profile if isinstance(profile, dict) else {}


def load(user_id: str) -> dict:
    """The owner's schedule. Raises NoPersona when there is no persona to have one."""
    return clean(_profile(user_id).get(PROFILE_KEY))


def _stored(profile: dict) -> dict:
    stored = profile.get(PROFILE_KEY)
    return stored if isinstance(stored, dict) else {}


def _write(user_id: str, profile: dict, briefs: dict) -> None:
    config.get_supabase().table("persona_agents").update({"profile": {**profile, PROFILE_KEY: briefs}}).eq(
        "user_id", user_id
    ).eq("active", True).execute()


def save(user_id: str, wanted: dict) -> dict:
    """Store the schedule the owner picked, checked by the caller, and return it as it now applies."""
    profile = _profile(user_id)
    schedule = clean(wanted)
    kept = {key: value for key, value in _stored(profile).items() if key in _KEPT_KEYS}
    if profile.get(PROFILE_KEY) != {**schedule, **kept}:
        _write(user_id, profile, {**schedule, **kept})
    return schedule


def load_night(user_id: str) -> dict:
    """The owner's night window, {"on", "start", "end"}, as they set it. Raises NoPersona."""
    return clean_night(_stored(_profile(user_id)).get(NIGHT_KEY))


def save_night(user_id: str, wanted: dict) -> dict:
    """Store the night window the owner picked and return it as it now applies. Raises NoPersona."""
    profile = _profile(user_id)
    night = clean_night(wanted)
    _write(user_id, profile, {**_stored(profile), NIGHT_KEY: night})
    return night


def load_night_report(user_id: str) -> dict | None:
    """The report of the last night's work, as agent/night_job.py stored it, or None. Raises NoPersona."""
    report = _stored(_profile(user_id)).get(REPORT_KEY)
    return report if isinstance(report, dict) else None


def save_night_report(user_id: str, report: dict) -> None:
    """Replace the report of the last night's work. Only the latest night is kept. Raises NoPersona."""
    profile = _profile(user_id)
    _write(user_id, profile, {**_stored(profile), REPORT_KEY: report})
