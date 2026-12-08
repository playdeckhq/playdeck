"""
Receipts for what a persona does without stopping to ask.

Two cases leave no approval behind them, so nothing else writes them down. The owner tells the
persona to do something in their own chat. Or another agent asks for something the owner has
already allowed that connection to do. Each act outside the persona in those cases (a mail
sent, an event made, a page published, another agent written to) becomes one receipt here.

A third case is here too: what the owner does to a meeting with their own hand on a page of
the app, and the calendar entry that follows for the other side when a proposal is accepted.

Reading is not recorded, and neither is what stays inside the persona: notes, todos, memory.
Payments are not listed either. agent/concordium/payments.py writes their receipts itself,
because only it knows the amount and the rule that allowed it. Nor are messages to another
Playdeck or to an agent from the registry (message_playdeck_agent, call_playdeck_agent): the
send in agent/a2a/transport.py writes their one receipt before the message leaves, since the
message carries its hash. Nor are the tools of the agent's own computer (mcp/tools/computer.py):
each run writes its own receipt with the command's hash, exit code and duration, which only the
body's answer holds, whichever path ran it (a chat turn or an approval). Nor are the schedule tools
(mcp/tools/schedules.py): they go through the owner's own schedule routes, which write the receipt
once the body confirmed the change.
"""

from __future__ import annotations

import logging
from collections.abc import Callable

from agent import receipts

logger = logging.getLogger(__name__)

# The longest piece of a tool's arguments that goes into a receipt: a title, a name, an address.
_MAX_PIECE = 80

# The permission an owner gives one connection, in the words the owner's record uses for it.
RULE_FOR_A_CONNECTION = "this connection may act for you"


def _piece(args: dict, name: str, fallback: str) -> str:
    """One argument as a short piece of a sentence, or `fallback` when it is missing or empty."""
    value = args.get(name)
    text = " ".join(str(value).split()) if isinstance(value, (str, int)) and not isinstance(value, bool) else ""
    if not text:
        return fallback
    return text if len(text) <= _MAX_PIECE else text[: _MAX_PIECE - 1] + "…"


def _named(args: dict, name: str, fallback: str) -> str:
    """A title in quotation marks, or `fallback` without them when there is no title."""
    title = _piece(args, name, "")
    return f"“{title}”" if title else fallback


# Every tool that acts outside the persona: the app it acts on, by the name its logo is filed
# under in the app (docs and sheets live in Drive), and the words for what it did. A tool that is
# not listed here leaves no receipt, so a new tool that acts outside has to be added.
_ACTS: dict[str, tuple[str | None, Callable[[dict], str]]] = {
    "send_gmail_email": ("gmail", lambda a: f"Sent an email to {_piece(a, 'to', 'someone')}: {_named(a, 'subject', 'no subject')}"),
    "create_calendar_event": ("calendar", lambda a: f"Put {_named(a, 'summary', 'an event')} on your calendar"),
    "delete_calendar_event": ("calendar", lambda a: "Removed an event from your calendar"),
    "propose_meeting": ("calendar", lambda a: f"Proposed a meeting: {_named(a, 'title', 'no title')}"),
    "propose_group_meeting": ("calendar", lambda a: f"Proposed a meeting to your team: {_named(a, 'title', 'no title')}"),
    "respond_to_meeting": ("calendar", lambda a: f"Answered a meeting proposal: {_piece(a, 'action', 'no answer given')}"),
    "create_google_doc": ("drive", lambda a: f"Made a document: {_named(a, 'title', 'no title')}"),
    "append_to_google_doc": ("drive", lambda a: "Added text to a document"),
    "create_google_sheet": ("drive", lambda a: f"Made a spreadsheet: {_named(a, 'title', 'no title')}"),
    "append_to_google_sheet": ("drive", lambda a: "Added rows to a spreadsheet"),
    "create_google_drive_folder": ("drive", lambda a: f"Made a folder: {_named(a, 'folder_name', 'no name')}"),
    "move_google_drive_file": ("drive", lambda a: "Moved a file to another folder"),
    "create_notion_page": ("notion", lambda a: f"Made a Notion page: {_named(a, 'title', 'no title')}"),
    "update_notion_page": ("notion", lambda a: "Changed a Notion page"),
    "create_notion_database": ("notion", lambda a: f"Made a Notion database: {_named(a, 'title', 'no title')}"),
    "append_notion_blocks": ("notion", lambda a: "Added to a Notion page"),
    "post_to_linkedin": ("linkedin", lambda a: "Posted on LinkedIn"),
    "send_linkedin_dm": ("linkedin", lambda a: f"Sent a LinkedIn message to {_piece(a, 'recipient', 'someone')}"),
    "post_tweet": ("x", lambda a: "Posted on X"),
    "send_twitter_dm": ("x", lambda a: "Sent a message on X"),
    "request_connection": (None, lambda a: f"Asked to connect with {_piece(a, 'target_name', 'another agent')}"),
    "call_playdeck_service": (None, lambda a: f"Called the service {_piece(a, 'entity_id', 'with no id')}"),
    "publish_page": (None, lambda a: f"Published a page: {_named(a, 'title', 'no title')}"),
    "update_page": (None, lambda a: f"Changed the published page {_piece(a, 'slug', 'with no address')}"),
}


# What an owner can do to a meeting proposal with their own hand in the app: the word a receipt
# starts with, and how the receipt counts it.
_MEETING_ANSWERS = {
    "accept": ("Accepted", "done"),
    "decline": ("Declined", "declined"),
    "counter": ("Proposed another time for", "done"),
    "cancel": ("Cancelled", "done"),
}
# How a receipt says the owner did something themselves, on a page of the app, with no persona in between.
IN_THE_APP = "did this in the app"


def after_the_fact(write: Callable[[], None], about: str) -> None:
    """
    Run a receipt write that first has to look something up, such as the other person's name.
    The act itself has already happened, so a failure here is logged loudly and goes no further:
    a missing receipt is a fault to find, never a reason to tell the owner their act failed.
    """
    try:
        write()
    except Exception:
        logger.exception("[receipts] no receipt written for %s", about)


def _meeting(title: str | None, other_name: str) -> str:
    return f"{_named({'title': title}, 'title', 'a meeting')} with {_piece({'name': other_name}, 'name', 'someone')}"


def record_meeting_proposed(user_id: str, title: str | None, other_name: str) -> None:
    """The owner proposed a meeting themselves, on a page of the app."""
    receipts.record(
        user_id, kind="action", decided_by="you", outcome="done",
        what=f"Proposed {_meeting(title, other_name)}", detail=IN_THE_APP, app="calendar",
    )


def record_meeting_answer(user_id: str, action: str, title: str | None, other_name: str, booking_failed: bool) -> None:
    """
    The owner accepted, declined, moved or cancelled a meeting themselves, on a page of the app.
    An accepted meeting that could not be put on the calendars is written down as failed.
    """
    answer = _MEETING_ANSWERS.get(action)
    if answer is None:
        return
    word, outcome = answer
    receipts.record(
        user_id, kind="action", decided_by="you", outcome="failed" if booking_failed else outcome,
        what=f"{word} {_meeting(title, other_name)}", detail=IN_THE_APP, app="calendar",
    )


def record_meeting_booked(user_id: str, title: str | None, accepted_by: str, *, on_calendar: bool = True) -> None:
    """
    A meeting this owner proposed was accepted by the other side, and is confirmed. It is on this
    owner's calendar when they have one connected. Nobody asked them again: their own proposal is
    what decided it.
    """
    agreed = f"proposed it, and {_piece({'name': accepted_by}, 'name', 'the other side')} accepted"
    receipts.record(
        user_id, kind="action", decided_by="you", outcome="done",
        what=f"Put {_meeting(title, accepted_by)} on your calendar" if on_calendar else f"Confirmed {_meeting(title, accepted_by)}",
        detail=agreed if on_calendar else f"{agreed}; no calendar is connected, so it is not on one",
        app="calendar",
    )


def record_event_booked(user_id: str, title: str, guest_count: int, *, failed: bool) -> None:
    """The owner booked a meeting themselves, from the scheduler in the chat box; Google invited the guests."""
    invited = f", inviting {guest_count} guest{'' if guest_count == 1 else 's'}" if guest_count else ""
    receipts.record(
        user_id, kind="action", decided_by="you", outcome="failed" if failed else "done",
        what=f"Put {_named({'title': title}, 'title', 'an event')} on your calendar{invited}",
        detail=IN_THE_APP, app="calendar",
    )


def acts_outside(tool_name: str) -> bool:
    """True for a tool that changes something outside the persona, or reaches someone else."""
    return tool_name in _ACTS


def failed(result) -> bool:
    """Tools report a failure in what they return, not by raising. This reads that report."""
    if not isinstance(result, dict):
        return False
    return result.get("status") == "error" or bool(result.get("error")) or result.get("success") is False


def record(user_id: str, tool_name: str, tool_args: dict, result, asked_by_owner: bool) -> bool:
    """
    Write the receipt for one tool the persona just ran, if it is one that acts outside.

    `asked_by_owner` is True when the owner asked for it in their own chat. Otherwise another
    agent asked, and the owner's permission for that connection is the rule that allowed it.
    Never raises: a receipt that cannot be written is logged by the ledger, and the persona's
    answer goes on. Returns True when a receipt was written, so the chat can point at it and
    never points at one that is not there.
    """
    act = _ACTS.get(tool_name)
    if act is None:
        return False
    app, words = act
    written = receipts.record(
        user_id,
        kind="action",
        decided_by="you" if asked_by_owner else "rule",
        outcome="failed" if failed(result) else "done",
        what=words(tool_args if isinstance(tool_args, dict) else {}),
        detail="asked in chat" if asked_by_owner else RULE_FOR_A_CONNECTION,
        app=app,
    )
    return written is not None
