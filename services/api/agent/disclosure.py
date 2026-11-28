"""
The line a message the persona sends outside the app ends with, so whoever reads it knows a persona wrote it and
whose persona it is.

    Sent by Ada Lovelace's persona. Owner verified on Concordium: app.playdeck.co/verify/<user id>
    Sent by Ada Lovelace's persona on Playdeck.

The first form is used only when the owner's Concordium record says they are verified, the same reading the public
card gives. When that record cannot be read the shorter line is used: a recipient is never told the owner is
verified unless the record said so.
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

# The public page where anyone can check the owner behind a persona (apps/app/src/app/verify/[userId]).
VERIFY_BASE = "app.playdeck.co/verify"

# RFC 3676 signature separator: mail clients set what follows apart from the message and leave it out of quotes.
_SIGNATURE_SEPARATOR = "-- "


def line_for(user_id: str, name: str | None, verified: bool) -> str:
    who = f"{name.strip()}'s persona" if name and name.strip() else "a persona"
    if verified:
        return f"Sent by {who}. Owner verified on Concordium: {VERIFY_BASE}/{user_id}"
    return f"Sent by {who} on Playdeck."


def _persona_name(user_id: str) -> str | None:
    from agent.persona_manager import get_persona_status

    try:
        return get_persona_status(user_id).get("name")
    except Exception as error:
        logger.warning("[disclosure] could not read the persona name of %s: %s", user_id, error)
        return None


def _owner_verified(user_id: str) -> bool:
    from agent.concordium import registration

    try:
        record = registration.load_record(user_id)
    except Exception as error:
        logger.warning("[disclosure] could not read the Concordium record of %s: %s", user_id, error)
        return False
    return (record or {}).get("status") == "pinned"


def outgoing_line(user_id: str) -> str:
    """The disclosure line for this owner's persona, as their records read right now."""
    return line_for(user_id, _persona_name(user_id), _owner_verified(user_id))


def signed(body: str, line: str) -> str:
    """`body` with the disclosure line under it. A body that already carries the line (a retried send) is left alone."""
    if line in body:
        return body
    return f"{body.rstrip()}\n\n{_SIGNATURE_SEPARATOR}\n{line}\n"
