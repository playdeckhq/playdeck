"""
The agent's tools for its own mailbox at <name>@<MAIL_DOMAIN> (BUILD-PLAN-COMPUTER.md, sections 4.6, 4.12 and 7).

    read_agent_mail   the mail from the owner's known senders, newest first or one by its id, as untrusted data
    send_agent_mail   one mail from the agent's own address to one recipient, always after the owner's yes

The mailbox is kept by the agents' body (services/agents), reached through agent/body_client.py. The body takes mail in
for every agent and holds anything that is not from one of the owner's known senders with DMARC passing. Held mail
never reaches the model: read_agent_mail lists only mail that arrived known, and says how many are held, nothing more.

Whose mailbox: the caller's own, always. The orchestrator writes the turn's owner into `user_id` over anything the
model wrote, and the agent is the one the body's directory names for that owner. No tool takes an agent's name. None
of these tools may go on an external allowlist: they read and write as the owner's agent.

Power (agent/power.py, services/agents/src/levels.ts): reading needs a verified owner, as mail in does; sending needs
facts, as mail_out does, checked here as well as in the body (section 7: "checked in the tool").

The owner's say on every send: send_agent_mail always stages its own approval, in the owner's own chat too, whatever
any rule says, and a rule of "never" (agent/rules.py, send_as_agent) refuses it outright. It is in the orchestrator's
APPROVAL_REQUIRED_TOOLS for external turns, which never offer it; its own staging is what holds in an owner's turn. The
owner's yes in the app or on Telegram runs it again with a release key kept only on the approval row and good once,
and the mail goes exactly as staged: the arguments are hashed when staged and the hash is checked before the send, so
an approval whose arguments changed is refused. Mail text cannot approve anything: approving takes the owner's own
action on the approval, never a tool call, and a release key never reaches the model.

The approval card holds the whole mail, so the owner approves what they read: its text is held to 1200 characters and
every character must be one that can be seen (line breaks aside), so nothing in it is hidden, and the card stays inside
one Telegram message even after escaping (services/telegram_notify.py, APPROVAL_CARD_CAP).
"""

from __future__ import annotations

import hmac
import logging
import secrets
import uuid
from datetime import datetime, timezone

import config
from agent import body_client, mail_events, power, receipts
from agent import rules as owner_rules
from agent.budgets import hash_of

logger = logging.getLogger(__name__)

TOOLS = ("read_agent_mail", "send_agent_mail")
TOOL_SEND = "send_agent_mail"

DEFAULT_READ = 10
MAX_READ = 20
MAX_SUBJECT_CHARS = 200
MAX_BODY_CHARS = 1200
# The approval card's text in full, the summary, at most this long. Telegram escaping at most doubles it, and the card
# adds a heading of a few dozen characters, which stays under APPROVAL_CARD_CAP (3800), so Telegram never cuts it.
MAX_SUMMARY_CHARS = 1850
# How much of a mail's sender or subject the card shows when the mail being answered is named.
_SHOWN_CHARS = 120

# Each send id is made from its approval's id, so the same approval always names the same send to the body, which
# never sends one send id twice. A fixed namespace, made once for this purpose (uuid4), so the ids are this tool's own.
_SEND_NAMESPACE = uuid.UUID("5d0b8f0e-63c4-4b55-9a3c-7c1f3c2f5a61")

_LEVELS_THAT_READ = frozenset({power.VERIFIED, power.FACTS})
_LEVELS_THAT_SEND = frozenset({power.FACTS})

_NO_PRINCIPAL = "There is no principal to act for, so nothing was done."
_NOT_SWITCHED_ON = "Your agent's mailbox is not switched on here yet, so nothing was done."
_NO_AGENT = "Your principal has no agent with its own mailbox yet, so nothing was done."
_NO_ADDRESS = "Your agent has no mail address here yet, so nothing was done."
_NEEDS_VERIFIED = "Your agent's mailbox needs your principal to verify themselves first, so nothing was read."
_NEEDS_FACTS = (
    "Sending mail from your agent's address needs your principal to prove on Concordium that they are an adult, so "
    "nothing was staged. They can prove it in the app."
)
_SWITCHED_OFF = "Your agent is switched off for good on Concordium, so its mailbox does nothing."
_NEVER = "Your principal's rules say your agent never sends mail from its own address, so nothing was staged."
_UNREACHABLE = "Your agent's mailbox could not be reached just now, so nothing was done. Try again in a minute."
_MAYBE_SENT = (
    "The mail service did not say whether the mail went, so it may have been sent. Do not send it again: tell your "
    "principal, who can check with the recipient."
)
_REFUSALS: dict[str, str] = {
    "not_ready": "Your agent is still being set up, so nothing was done. Try again in a minute.",
    "off": _SWITCHED_OFF,
    "stopped": "Your principal pressed Stop now, so your agent sends nothing until they press Resume.",
    "level": _NEEDS_FACTS,
    "cap": "Your agent has sent today's 20 mails, so nothing was sent. The count renews at midnight UTC.",
    "from_changed": "Your agent's address changed since your principal approved this mail, so nothing was sent.",
    "in_reply_to_unknown": "The mail this answers is no longer in your agent's mailbox, so nothing was sent.",
    "send_in_progress": "This mail is being sent already.",
    "send_failed": "The mail service refused this mail, so nothing was sent.",
    "mail_not_configured": "Your agent cannot send mail here yet, so nothing was sent.",
}


class _Refused(Exception):
    """Nothing is done: `result` is the plain tool error the model gets instead."""

    def __init__(self, result: dict):
        super().__init__(result["error_message"])
        self.result = result


# ── The tools ────────────────────────────────────────────────────────


def read_agent_mail(limit: int = DEFAULT_READ, mail_id: str = "", user_id: str = "") -> dict:
    """
    Read your agent's own mailbox: the mail from your principal's known senders, newest first, with each mail's id,
    sender, subject, when it came and its text (up to 4000 characters). Mail from anyone else is held for your
    principal and is not shown to you; you get only how many are held.

    Args:
        limit: How many mails, 1 to 20. Default 10.
        mail_id: To read one mail, its id. Leave empty to read the newest.
    """
    if mail_id:
        return _read_one(user_id, mail_id)
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_READ:
        return _error("limit_invalid", f"Nothing was read: limit must be a whole number from 1 to {MAX_READ}.")
    try:
        name = _own_agent(user_id, _LEVELS_THAT_READ, _NEEDS_VERIFIED)
        mailbox = _mailbox(name)
    except _Refused as refused:
        return refused.result
    known = [item for item in mailbox["mail"] if item.get("arrived_as") == "known"][:limit]
    return {
        "status": "done",
        "address": mailbox.get("address"),
        "held_for_your_principal": mailbox["held"],
        "untrusted": True,
        "note": mail_events.UNTRUSTED_NOTE,
        "mail": [_shown_mail(item) for item in known],
    }


def _read_one(user_id: str, mail_id: object) -> dict:
    """One known mail by its id, however much mail came after it. A held one is answered as no such mail."""
    try:
        if not isinstance(mail_id, str):
            raise ValueError("not a mail id")
        ref = body_client.mail_ref(mail_id.strip().lower())
    except ValueError:
        return _error("mail_id_invalid", "Nothing was read: mail_id must be the id of a mail in your agent's mailbox.")
    try:
        name = _own_agent(user_id, _LEVELS_THAT_READ, _NEEDS_VERIFIED)
        item = _one_mail(name, ref)
    except _Refused as refused:
        return refused.result
    if item is None or item.get("arrived_as") != "known":
        return _error("no_such_mail", "There is no mail from a known sender with that id in your agent's mailbox.")
    return {
        "status": "done",
        "untrusted": True,
        "note": mail_events.UNTRUSTED_NOTE,
        "mail": [_shown_mail(item)],
    }


def send_agent_mail(
    to: str = "",
    subject: str = "",
    body: str = "",
    in_reply_to: str = "",
    user_id: str = "",
    conversation_id: str = "",
    approval_id: str = "",
    # The approval row's own arguments, passed back on the owner's yes. The release run reads them from the row it
    # finds by the release key, never from these, so a value the model writes here is never used.
    mail_text: str = "",
    from_address: str = "",
    args_sha256: str = "",
    release_key: str = "",
) -> dict:
    """
    Send one mail from your agent's own address to one person. Nothing is sent now: the mail waits for your principal's
    approval, which shows them the whole mail. Once they approved it, call send_agent_mail again with only approval_id
    to see whether it went.

    Args:
        to: One mail address, like name@example.com. One recipient only.
        subject: One line, up to 200 characters.
        body: Plain text, up to 1200 characters. Line breaks are fine.
        in_reply_to: To answer a mail in your agent's mailbox, its id from read_agent_mail. Leave empty otherwise.
        approval_id: Only to see what came of a mail your principal approved.
    """
    if not user_id:
        return _error("no_principal", _NO_PRINCIPAL)
    if release_key:
        return _release(user_id, release_key)
    if approval_id:
        return _approved_result(user_id, approval_id)
    try:
        draft = _draft(to, subject, body, in_reply_to)
    except ValueError as error:
        return _error("mail_invalid", f"Nothing was staged: {error}.")
    if owner_rules.mode_for_tool(user_id, TOOL_SEND) == owner_rules.NEVER:
        return _error("rule_never", _NEVER)
    try:
        name = _own_agent(user_id, _LEVELS_THAT_SEND, _NEEDS_FACTS)
        mailbox = _mailbox(name)
        staged = _stage(user_id, name, draft, mailbox, conversation_id)
    except _Refused as refused:
        return refused.result
    return {
        "status": "queued_for_approval",
        "approval_id": staged["approval_id"],
        "summary": staged["summary"],
        "instruction": (
            "Do NOT call send_agent_mail again for this mail. Nothing has been sent yet. Tell your principal in one "
            "line that the mail waits for their approval. Once they approved it, call send_agent_mail with only "
            "approval_id to see whether it went."
        ),
    }


# ── Staging ──────────────────────────────────────────────────────────


def _draft(to: str, subject: str, body: str, in_reply_to: str) -> dict:
    """The mail as it will be staged. Raises ValueError, in words for the model, for anything the card cannot show."""
    try:
        recipient = body_client.mail_address(to)
    except ValueError:
        raise ValueError("to must be one plain mail address, like name@example.com") from None
    line = subject if isinstance(subject, str) else ""
    if not line.strip() or len(line) > MAX_SUBJECT_CHARS or not all(char.isprintable() for char in line):
        raise ValueError(f"the subject must be one line of up to {MAX_SUBJECT_CHARS} visible characters")
    try:
        body_client.mail_subject(line)
    except ValueError:
        raise ValueError("the subject must have single spaces and none at either end") from None
    text = body if isinstance(body, str) else ""
    if not text.strip() or len(text) > MAX_BODY_CHARS:
        raise ValueError(f"the body must be plain text of 1 to {MAX_BODY_CHARS} characters")
    # Security: every character of the mail must be one the owner can see on the card. Line breaks are the only
    # exception; tabs, zero-width and right-to-left characters would let part of the mail hide from the approval.
    if not all(char == "\n" or char.isprintable() for char in text):
        raise ValueError("the body may hold only visible characters, spaces and line breaks")
    reply_to = None
    if in_reply_to:
        try:
            reply_to = body_client.mail_ref(in_reply_to.strip().lower())
        except ValueError:
            raise ValueError("in_reply_to must be a mail id from read_agent_mail") from None
    return {"to": recipient, "subject": line, "mail_text": text, "in_reply_to": reply_to}


def _stage(user_id: str, name: str, draft: dict, mailbox: dict, conversation_id: str) -> dict:
    """One approval row with the whole mail on its card and a release key good once, and its Telegram card."""
    sender = mailbox.get("address")
    if not isinstance(sender, str) or not sender:
        raise _Refused(_error("no_address", _NO_ADDRESS))
    answering = None
    if draft["in_reply_to"] is not None:
        # By its id, not from a page of the newest: a burst of strangers' mail must not make a known mail unanswerable.
        answering = _one_mail(name, draft["in_reply_to"])
        if answering is None or answering.get("arrived_as") != "known":
            raise _Refused(_error("reply_unknown", "There is no such mail to answer. Use a mail id from read_agent_mail."))
    staged = {**draft, "from_address": sender}
    summary = _summary(staged, answering)
    if len(summary) > MAX_SUMMARY_CHARS:
        raise _Refused(_error("mail_too_long", "Nothing was staged: the mail is too long to show in full. Make it shorter."))
    thread_id = conversation_id.split(":", 1)[1] if conversation_id.startswith("thread:") else None
    tool_args = {"user_id": user_id, **staged, "args_sha256": _digest(staged), "release_key": secrets.token_urlsafe(32)}
    row = (
        config.get_supabase()
        .table("pending_approvals")
        .insert({
            "user_id": user_id,
            "thread_id": thread_id,
            "tool_name": TOOL_SEND,
            "tool_args": tool_args,
            "summary": summary,
            "status": "pending",
        })
        .execute()
    )
    approval_id = row.data[0]["id"] if row.data else None
    logger.info("[mail] %s: a mail from %s waits for the owner's yes", user_id[:8], name)
    # Imported here: the Telegram module pulls in the bot client, which only this path needs.
    from services.telegram_notify import push_approval

    push_approval(user_id, approval_id)
    return {"approval_id": approval_id, "summary": summary}


def _summary(staged: dict, answering: dict | None) -> str:
    """
    The card: who it is from and to, the mail it answers in the sender's own words (quoted and named as theirs), then
    the subject and the whole text exactly as they will be sent.
    """
    head = f"Send this mail from {staged['from_address']} to {staged['to']}"
    if answering is not None:
        their_sender = _shown(answering.get("from")) or "an unnamed sender"
        their_subject = _shown(answering.get("subject")) or "(no subject)"
        head += f", as a reply to the mail from {their_sender} with the subject “{their_subject}”"
    return f"{head}:\n\nSubject: {staged['subject']}\n\n{staged['mail_text']}"


def _digest(staged: dict) -> str:
    return hash_of({
        "to": staged["to"],
        "subject": staged["subject"],
        "mail_text": staged["mail_text"],
        "in_reply_to": staged["in_reply_to"],
        "from_address": staged["from_address"],
    })


# ── The owner said yes ───────────────────────────────────────────────


def _released(user_id: str, release_key: str) -> dict | None:
    """The owner's approval this release key was made for, approved and not yet run, or None."""
    rows = (
        config.get_supabase()
        .table("pending_approvals")
        .select("id,tool_args")
        .eq("user_id", user_id)
        .eq("tool_name", TOOL_SEND)
        .eq("status", "approved")
        .is_("result", "null")
        .execute()
        .data
        or []
    )
    for row in rows:
        stored = (row.get("tool_args") or {}).get("release_key")
        if isinstance(stored, str) and hmac.compare_digest(stored.encode(), release_key.encode()):
            return row
    return None


def _release(user_id: str, release_key: str) -> dict:
    """The owner said yes: send exactly the mail they were shown, from the address they were shown, once."""
    approval = _released(user_id, release_key)
    if approval is None:
        return _error("not_approved", "This mail was not approved by your principal.")
    staged: dict = approval.get("tool_args") or {}
    source = f"mail-sent:{approval['id']}"
    fields = {key: staged.get(key) for key in ("to", "subject", "mail_text", "in_reply_to", "from_address")}
    # Security: the owner approved these exact words to this exact recipient from this exact address. An approval whose
    # arguments are not the ones hashed when it was staged (an edit, or a row changed since) is not what they saw.
    if not all(isinstance(fields[key], str) for key in ("to", "subject", "mail_text", "from_address")) or not (
        fields["in_reply_to"] is None or isinstance(fields["in_reply_to"], str)
    ):
        return _refused_after_yes(user_id, source, "the mail is not the one you approved")
    if not hmac.compare_digest(_digest(fields), str(staged.get("args_sha256") or "")):
        return _refused_after_yes(user_id, source, "the mail is not the one you approved")
    if owner_rules.mode_for_tool(user_id, TOOL_SEND) == owner_rules.NEVER:
        return _refused_after_yes(user_id, source, "your rules now say your agent never sends mail from its address")
    try:
        name = _own_agent(user_id, _LEVELS_THAT_SEND, _NEEDS_FACTS)
    except _Refused as refused:
        return _refused_after_yes(user_id, source, refused.result["error_message"].rstrip("."))
    what = f"Sent a mail from your agent's address to {fields['to']}: {mail_events.preview(fields['subject'])}"
    try:
        body_client.send_mail(
            name,
            to=fields["to"],
            subject=fields["subject"],
            text=fields["mail_text"],
            in_reply_to=fields["in_reply_to"],
            send_id=str(uuid.uuid5(_SEND_NAMESPACE, str(approval["id"]))),
            sender=fields["from_address"],
        )
    except ValueError:
        # The stored mail is not of a form the body takes. Nothing was sent.
        return _refused_after_yes(user_id, source, "the mail is not one your agent can send")
    except (body_client.MailFateUnknown, body_client.BodyUnavailable) as error:
        logger.warning("[mail] %s: an approved mail from %s got no clear answer: %s", user_id[:8], name, type(error).__name__)
        _record(user_id, "failed", what, "approved it; the mail service did not say whether it went", source)
        return _error("send_unknown", _MAYBE_SENT)
    except (body_client.BodyRefused, body_client.NoAgent) as error:
        refusal = _refusal(error)
        _record(user_id, "failed", what, f"approved it; not sent: {refusal['error']}", source)
        return refusal
    _record(user_id, "done", what, "approved it", source)
    return {"status": "done", "sent": True, "to": fields["to"], "subject": fields["subject"]}


def _refused_after_yes(user_id: str, source: str, why: str) -> dict:
    """An approved mail that is still not sent. It reads as an error, so the approval's own receipt says it failed."""
    receipts.record(
        user_id,
        kind="action",
        decided_by="rule",
        outcome="refused",
        what="Did not send a mail you approved",
        detail=why,
        source=source,
    )
    return {"status": "error", "error": "refused", "error_message": f"Not sent: {why}.", "refused": True}


def _approved_result(user_id: str, approval_id: str) -> dict:
    """What came of a mail the owner approved, read from its approval row."""
    rows = (
        config.get_supabase()
        .table("pending_approvals")
        .select("id,status,result")
        .eq("user_id", user_id)
        .eq("tool_name", TOOL_SEND)
        .eq("id", approval_id.strip())
        .execute()
        .data
        or []
    )
    if not rows:
        return _error("no_such_mail", "There is no such mail waiting for approval.")
    row = rows[0]
    if row["status"] == "pending":
        return {"status": "waiting", "message": "Your principal has not decided yet."}
    if row["status"] != "approved":
        return {"status": row["status"], "message": f"Your principal's answer was {row['status']}; nothing was sent."}
    result = row.get("result")
    if not isinstance(result, dict):
        return {"status": "waiting", "message": "The mail is being sent."}
    if result.get("status") != "done":
        return _error("not_sent", str(result.get("error_message") or "The mail was not sent."))
    return {"status": "done", "sent": True}


# ── The caller's own agent ───────────────────────────────────────────


def _own_agent(user_id: str, levels: frozenset[str], too_low: str) -> str:
    """The name of the caller's own agent, once its owner is at one of `levels`. Raises _Refused otherwise."""
    if not user_id:
        raise _Refused(_error("no_principal", _NO_PRINCIPAL))
    if not body_client.configured():
        raise _Refused(_error("not_switched_on", _NOT_SWITCHED_ON))
    level = power.level_of(user_id)
    if level == power.OFF:
        raise _Refused(_error("off", _SWITCHED_OFF))
    if level not in levels:
        raise _Refused(_error("level", too_low))
    try:
        name = body_client.name_for_user(user_id)
    except ValueError as error:
        raise _Refused(_error("no_principal", _NO_PRINCIPAL)) from error
    except body_client.BodyUnavailable as error:
        logger.warning("[mail] the body did not say which agent is %s's: %s", user_id[:8], type(error).__name__)
        raise _Refused(_error("mail_unavailable", _UNREACHABLE)) from error
    except (body_client.BodyRefused, body_client.NoAgent) as error:
        raise _Refused(_refusal(error)) from error
    if name is None:
        raise _Refused(_error("no_agent", _NO_AGENT))
    return name


def _mailbox(name: str) -> dict:
    try:
        return body_client.list_mail(name, limit=body_client.MAX_MAIL_LIMIT)
    except body_client.BodyUnavailable as error:
        logger.warning("[mail] the mailbox of %s did not answer: %s", name, type(error).__name__)
        raise _Refused(_error("mail_unavailable", _UNREACHABLE)) from error
    except (body_client.BodyRefused, body_client.NoAgent) as error:
        raise _Refused(_refusal(error)) from error


def _one_mail(name: str, mail_id: str) -> dict | None:
    """One mail of the agent `name` by its id, held or known, or None when the body keeps no such mail."""
    try:
        return body_client.get_mail(name, mail_id)
    except body_client.BodyUnavailable as error:
        logger.warning("[mail] the mailbox of %s did not answer: %s", name, type(error).__name__)
        raise _Refused(_error("mail_unavailable", _UNREACHABLE)) from error
    except (body_client.BodyRefused, body_client.NoAgent) as error:
        raise _Refused(_refusal(error)) from error


def _refusal(error: body_client.BodyRefused | body_client.NoAgent) -> dict:
    """A refusal of the body as a plain tool error. The service's own code is named, never a mail's words."""
    if isinstance(error, body_client.NoAgent):
        return _error("no_agent", _NO_AGENT)
    code = error.code
    words = _REFUSALS.get(code, f"Your agent's mailbox turned this down ({code}), so nothing was done.")
    return _error(code, words)


def _error(code: str, message: str) -> dict:
    return {"status": "error", "error": code, "error_message": message}


# ── The mail, as the model reads it ──────────────────────────────────


def _shown_mail(item: dict) -> dict:
    """One known mail, field by field, so nothing the body adds later reaches the model unless it is listed here."""
    received = item.get("received_at")
    when = (
        datetime.fromtimestamp(received / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        if isinstance(received, int) and not isinstance(received, bool)
        else None
    )
    return {
        "id": _clean(item.get("id"), 36),
        "from": _clean(item.get("from"), 254),
        "subject": _clean(item.get("subject"), body_client.MAX_MAIL_SUBJECT_CHARS),
        "received": when,
        "text": _clean(item.get("excerpt"), 4000),
        "text_truncated": item.get("excerpt_truncated") is True,
        "done": item.get("state") == "done",
    }


def _clean(value: object, max_chars: int) -> str:
    """Text from a mail, cut to `max_chars`, with any lone surrogate made U+FFFD, so it can be stored and encoded."""
    if not isinstance(value, str):
        return ""
    return "".join("\N{REPLACEMENT CHARACTER}" if "\ud800" <= char <= "\udfff" else char for char in value[:max_chars])


def _shown(text: object) -> str:
    if not isinstance(text, str):
        return ""
    line = mail_events.visible(text)
    return line if len(line) <= _SHOWN_CHARS else f"{line[:_SHOWN_CHARS]}…"


# ── Receipts ─────────────────────────────────────────────────────────


def _record(user_id: str, outcome: str, what: str, detail: str, source: str) -> None:
    """One receipt for a mail the owner approved: recipient and subject, never the text."""
    receipts.record(user_id, kind="action", decided_by="you", outcome=outcome, what=what, detail=detail, source=source)
