"""
The owner's view of their agent's mailbox (BUILD-PLAN-COMPUTER.md, section 4.6).

    GET  /api/agent/mail                   the agent's address, and its mail newest first: held, known and done
    POST /api/agent/mail/{id}/state        mark one mail done, or open a done one again
    GET  /api/agent/mail/known-senders     the senders whose mail the agent reads
    PUT  /api/agent/mail/known-senders     replace that list

The body keeps the mailbox (services/agents/README.md, "The mail routes"). Every route acts on the signed-in owner's
own agent, which the body's directory names, never one named in the request. A mail's sender, subject and text are the
sender's own words: they are given to the app as text to show, never as markup. Moving a sender to the known list does
not hand a mail already held to the agent; it changes which mail the agent reads from then on. Each sender added or
removed writes a receipt, once the body confirmed the change.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException

from agent import body_client, receipts
from api.agent_body import ask_body, own_agent_name
from api.auth import get_current_user

router = APIRouter()

_SETTING_UP = "Your agent is still being set up. Try again in a minute."
_NOT_THERE = "That mail is not in your agent's mailbox."
_HELD_STAYS = (
    "A held mail stays held. Add its sender to your known senders, and your agent reads their next mail."
)
_SENDER_RULE = "Each known sender must be one mail address, like name@example.com."
_TOO_MANY = f"You can keep up to {body_client.MAX_KNOWN_SENDERS} known senders."
_STATE_RULE = "A mail can be marked done, or opened again."

_READ_REFUSALS = {"not_ready": (409, _SETTING_UP)}
_STATE_REFUSALS = {
    "not_ready": (409, _SETTING_UP),
    "mail_not_found": (404, _NOT_THERE),
    "mail_id_invalid": (404, _NOT_THERE),
    "state_invalid": (409, _HELD_STAYS),
}
_SENDERS_REFUSALS = {"not_ready": (409, _SETTING_UP), "known_senders_invalid": (400, _SENDER_RULE)}

# The fields of a mail the app is given, by the body's answer (services/agents/src/mail-handlers.ts, mailAnswer).
_MAIL_FIELDS = (
    "id", "received_at", "from", "subject", "excerpt", "excerpt_truncated", "arrived_as", "state", "held_reason", "delivery"
)


@router.get("/mail")
def list_mail(state: str | None = None, user: dict = Depends(get_current_user)) -> dict:
    """The agent's mail, newest first, with its address and how many are held. `state` keeps only one kind."""
    user_id = user["id"]
    if state is not None and state not in body_client.MAIL_STATES:
        raise HTTPException(status_code=400, detail="Pick held, known or done.")
    name = own_agent_name(user_id)
    mailbox = ask_body(
        lambda: body_client.list_mail(name, limit=body_client.MAX_MAIL_LIMIT, state=state),
        user_id,
        "list their mail",
        refusals=_READ_REFUSALS,
    )
    return {
        "name": name,
        "address": mailbox.get("address"),
        "held": mailbox["held"],
        "mail": [_view(item) for item in mailbox["mail"]],
    }


@router.post("/mail/{mail_id}/state")
def set_mail_state(mail_id: str, payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """Mark a mail done, or open it again as what it arrived as. A held mail never becomes known here."""
    user_id = user["id"]
    try:
        ref = body_client.mail_ref(mail_id)
    except ValueError:
        raise HTTPException(status_code=404, detail=_NOT_THERE)
    state = payload.get("state") if isinstance(payload, dict) else None
    if state not in body_client.MAIL_STATES:
        raise HTTPException(status_code=400, detail=_STATE_RULE)
    name = own_agent_name(user_id)
    mail = ask_body(
        lambda: body_client.set_mail_state(name, ref, state), user_id, "change a mail", refusals=_STATE_REFUSALS
    )
    return {"name": name, "mail": _view(mail)}


@router.get("/mail/known-senders")
def get_known_senders(user: dict = Depends(get_current_user)) -> dict:
    """The senders whose mail, with the sender confirmed, the agent reads."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    senders = ask_body(
        lambda: body_client.known_senders(name), user_id, "list their known senders", refusals=_READ_REFUSALS
    )
    return {"name": name, "known_senders": senders, "limit": body_client.MAX_KNOWN_SENDERS}


@router.put("/mail/known-senders")
def put_known_senders(payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """Replace the known senders. Each address added or removed writes its own receipt."""
    user_id = user["id"]
    wanted = payload.get("known_senders") if isinstance(payload, dict) else None
    if not isinstance(wanted, list):
        raise HTTPException(status_code=400, detail=_SENDER_RULE)
    try:
        addresses = sorted({body_client.mail_address(item) for item in wanted})
    except ValueError:
        # The owner's own text is never repeated back: the rule says enough.
        raise HTTPException(status_code=400, detail=_SENDER_RULE)
    if len(addresses) > body_client.MAX_KNOWN_SENDERS:
        raise HTTPException(status_code=400, detail=_TOO_MANY)
    name = own_agent_name(user_id)
    # Read first, so the receipts name exactly the senders this change added and removed.
    before = ask_body(
        lambda: body_client.known_senders(name), user_id, "list their known senders", refusals=_READ_REFUSALS
    )
    after = ask_body(
        lambda: body_client.set_known_senders(name, addresses),
        user_id,
        "change their known senders",
        refusals=_SENDERS_REFUSALS,
    )
    _write_receipts(user_id, set(before), set(after))
    return {"name": name, "known_senders": after, "limit": body_client.MAX_KNOWN_SENDERS}


def _write_receipts(user_id: str, before: set[str], after: set[str]) -> None:
    for address in sorted(after - before):
        receipts.record(
            user_id,
            kind="permission",
            decided_by="you",
            outcome="done",
            what=f"Let your agent read mail from {address}",
            detail="granted",
        )
    for address in sorted(before - after):
        receipts.record(
            user_id,
            kind="permission",
            decided_by="you",
            outcome="done",
            what=f"Stopped your agent reading mail from {address}",
            detail="removed",
        )


def _view(mail: dict) -> dict:
    """A mail field by field, so nothing the body adds later reaches the app unless it is listed here."""
    return {field: mail.get(field) for field in _MAIL_FIELDS}
