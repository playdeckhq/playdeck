"""
Whether the persona shows the owner a send before it goes, when the owner asked for it in their own chat.

The rules in agent/rules.py cover requests from other agents. This one covers the owner's own word: by default a
mail, post or direct message the persona wrote is staged as an approval card (in the app, and on Telegram when
linked) so the owner can approve it as written, edit it, or stop it. The owner can switch that off and let the
persona send what they asked for at once.

Kept in `persona_agents.profile` under the key "own_sends". Only this module writes that key.
"""

from __future__ import annotations

import logging

import config

logger = logging.getLogger(__name__)

PROFILE_KEY = "own_sends"
SHOW = "show"
SEND = "send"
MODES = (SHOW, SEND)

# Acts that speak for the owner to other people. Calendar changes and payments are left out: the owner's
# own "book it" or "pay it" is already the decision, and both show their own confirmation in the reply.
TOOLS: frozenset[str] = frozenset({"send_gmail_email", "post_tweet", "send_twitter_dm", "post_to_linkedin", "send_linkedin_dm"})


def _profile(user_id: str) -> dict | None:
    rows = (
        config.get_supabase()
        .table("persona_agents")
        .select("profile")
        .eq("user_id", user_id)
        .eq("active", True)
        .limit(1)
        .execute()
        .data
    )
    if not rows:
        return None
    profile = rows[0].get("profile")
    return profile if isinstance(profile, dict) else {}


def mode(user_id: str) -> str:
    """SHOW or SEND. When the setting cannot be read the answer is SHOW: showing first is never worse."""
    try:
        profile = _profile(user_id) or {}
    except Exception:
        logger.exception("[own-sends] reading the setting failed for user %s; showing first", user_id)
        return SHOW
    stored = profile.get(PROFILE_KEY)
    return stored if stored in MODES else SHOW


def save(user_id: str, wanted: str) -> str:
    """Store the owner's choice. Raises ValueError for anything but SHOW or SEND, LookupError without a persona."""
    if wanted not in MODES:
        raise ValueError(f"own_sends must be one of {MODES}")
    profile = _profile(user_id)
    if profile is None:
        raise LookupError(user_id)
    if profile.get(PROFILE_KEY) != wanted:
        config.get_supabase().table("persona_agents").update({"profile": {**profile, PROFILE_KEY: wanted}}).eq(
            "user_id", user_id
        ).eq("active", True).execute()
    return wanted


def summary(tool_name: str, args: dict) -> str:
    """The approval card's one line for a send the owner asked for."""
    if tool_name == "send_gmail_email":
        subject = args.get("subject") or "(no subject)"
        return f"Send mail to {args.get('to') or '?'}: “{subject}”"
    if tool_name == "post_to_linkedin":
        return "Post on LinkedIn as you"
    if tool_name == "post_tweet":
        return "Post on X as you"
    if tool_name in ("send_linkedin_dm", "send_twitter_dm"):
        app = "LinkedIn" if tool_name == "send_linkedin_dm" else "X"
        to = args.get("recipient") or args.get("to") or args.get("username") or args.get("profile_url") or "someone"
        return f"Message {to} on {app}"
    return f"Run {tool_name}"
