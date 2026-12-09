
from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from collections.abc import Iterable, Iterator
from contextlib import aclosing, contextmanager
from contextvars import ContextVar

import config
from mcp.server import mcp_server
from mcp.tools import computer as computer_tools
from mcp.tools import schedules as schedule_tools
from mcp.tools import workflows as workflow_tools
from mcp.tools import market as market_tools
from mcp.tools.error_utils import friendly_error, friendly_error_message
from services.token_store import list_connected_providers, is_linkedin_scraped
from agent import action_receipts
from agent import activity
from agent import workflow_runs
from agent import receipts as owner_receipts
from agent import own_sends
from agent import door
from agent import market as market_core
from agent import rules as owner_rules
from agent import sealed_memory
from agent.concordium import payments

logger = logging.getLogger(__name__)

# ── Conversation memory ──────────────────────────────────────────────
_conversations: dict[str, list[dict]] = {}

def _persist_chat_message(
    user_id: str,
    conversation_id: str,
    role: str,
    content: str,
    actions: list[dict] | None = None,
) -> None:
    """Best-effort write to `chat_messages`. Failures don't break the
    LLM turn — we log and move on. Skipped for agent-to-agent
    conversations (which use a `thread:<uuid>` conversation_id and
    have their own DM-side persistence in dm_messages), and for a chat that
    holds outside words (agent/workflow_runs.py): read back later, that text
    would stand as the owner's own words."""
    if not conversation_id or conversation_id.startswith("thread:"):
        return
    if workflow_runs.carries_outside_words(conversation_id):
        return
    if not content:
        return
    try:
        sb = config.get_supabase()
        row = {
            "user_id": user_id,
            "conversation_id": conversation_id,
            "role": role,
            "content": content,
        }
        if actions:
            row["actions"] = actions
        sb.table("chat_messages").insert(row).execute()
    except Exception as e:  # noqa: BLE001
        print(f"[orchestrator] persist chat_messages failed: {type(e).__name__}: {e}")


# How many stored messages a chat's history is rebuilt from.
_HISTORY_WINDOW = 200


def _load_history_from_db(user_id: str, conversation_id: str, limit: int = _HISTORY_WINDOW) -> list[dict]:
    """Rehydrate a conversation's history from `chat_messages` when it's not
    already in the in-process `_conversations` cache.

    `_conversations` is a plain in-memory dict — it holds nothing across a
    process restart. Without this, any conversation whose backend restarted
    between messages (deploys, crashes, OOM — this happens routinely) loses
    all server-side context, even though the frontend still shows the full
    thread intact (it loads chat_messages independently via /api/chat/history).
    The user sees a continuous conversation; the model sees a stranger who
    just walked in. That's the "asks who the recipient is again right after
    we just discussed them" bug: the restart landed between those two turns.

    Only user/assistant text turns are stored here (not the tool-call
    scaffolding from mid-turn), but that's enough for the model to recall
    what was actually discussed and referenced ("him", "the recipient",
    "that founder") even without replaying the exact tool calls that
    produced it.
    """
    try:
        return [{"role": r["role"], "content": r["content"]} for r in _replayed_rows(user_id, conversation_id, limit)]
    except Exception as e:
        print(f"[orchestrator] history rehydration failed for {conversation_id}: {type(e).__name__}: {e}")
        return []


def _replayed_rows(user_id: str, conversation_id: str, limit: int = _HISTORY_WINDOW) -> list[dict]:
    """
    The stored messages of a chat that its rebuilt history is made of (the newest `limit`), oldest first: the one query both
    _load_history_from_db (what the model is shown) and _stored_history_holds_stranger_words (whether that holds other
    people's text) read, so the two can never look at different messages. Each row has role, content and actions. A
    chat that is not stored (agent-to-agent threads, chats that hold outside words) has none. Raises when the store
    cannot be read; each caller decides what that means for it.
    """
    if not conversation_id or conversation_id.startswith("thread:"):
        return []
    if workflow_runs.carries_outside_words(conversation_id):
        return []
    # The newest `limit` messages, so a long chat rebuilt after a restart keeps its latest turns; read newest first for
    # the limit, then put back in the order they were written.
    rows = (
        config.get_supabase()
        .table("chat_messages")
        .select("role, content, actions")
        .eq("user_id", user_id)
        .eq("conversation_id", conversation_id)
        .order("created_at", desc=True)
        .limit(limit)
        .execute()
    )
    return [row for row in reversed(rows.data or []) if row.get("content")]


# ── Strangers' words in a conversation ───────────────────────────────
#
# Security (indirect prompt injection): a market tool's answer carries text other people wrote, and the agent's reply
# about it goes into the history every later turn of the chat replays. So the mark is kept per conversation, not per
# turn: once a market tool has shown the model a listing or a deal in a chat, every acting market tool in that chat
# waits for the owner's yes (mcp/tools/market.py, needs_owner_yes). A chat this process saw marked stays marked here; any
# other chat's stored history is read at the start of every turn, through the same query _load_history_from_db rebuilds
# the model's history from (_replayed_rows), so the mark holds exactly while those messages are part of what the model
# reads. Never cached as clean: another container, a restart or a write this process did not see can add other
# people's text to any chat.
_stranger_words_conversations: set[str] = set()


def _stranger_words_turn(user_id: str, conversation_id: str) -> market_core.StrangerWordsTurn:
    """The turn's mark, set at its start when the chat's history already holds other people's text."""
    turn = market_core.StrangerWordsTurn()
    if _conversation_holds_stranger_words(user_id, conversation_id):
        turn.mark()
    return turn


def _remember_stranger_words(conversation_id: str, turn: market_core.StrangerWordsTurn) -> None:
    if turn.read:
        _stranger_words_conversations.add(conversation_id)


def _conversation_holds_stranger_words(user_id: str, conversation_id: str) -> bool:
    if conversation_id in _stranger_words_conversations:
        return True
    held = _stored_history_holds_stranger_words(user_id, conversation_id)
    if held:
        _stranger_words_conversations.add(conversation_id)
    return held


def _stored_history_holds_stranger_words(user_id: str, conversation_id: str) -> bool:
    """
    Whether the stored messages the model's history is rebuilt from (_replayed_rows) ran a market tool. Fails closed:
    when they cannot be read, the chat counts as holding other people's text.
    """
    try:
        rows = _replayed_rows(user_id, conversation_id)
    except Exception as error:  # noqa: BLE001
        logger.warning("[orchestrator] the history of %s could not be read for strangers' words: %s", conversation_id, type(error).__name__)
        return True
    for row in rows:
        actions = row.get("actions")
        if isinstance(actions, list) and any(isinstance(action, dict) and action.get("tool") in market_tools.TOOLS for action in actions):
            return True
    return False


def _enrich_tool_error(tool_name: str, result: dict) -> dict:
    """Add `error_message`/`hint` to a tool result that only has a raw `error`."""
    if not isinstance(result, dict) or not result.get("error") or result.get("error_message"):
        return result
    # "post_tweet" → "run post tweet" gives the classifier a readable verb phrase.
    operation = f"run {tool_name.replace('_', ' ')}"
    meta = friendly_error_message(operation, str(result["error"]))
    return {
        **result,
        "error_message": result.get("error_message") or meta.get("error_message"),
        "hint": result.get("hint") or meta.get("hint"),
    }


# =====================================================================
# Action summary builder
# =====================================================================

# What the model is told about a page, a mail address and a computer of its own. Only the agents' body knows whether
# an owner has them (agent/body_client.py), and building a prompt is not worth a call to it. So the model is told what
# the API's own record settles: without proof there are none (api/agent_console.py makes an agent only for a verified
# owner), and with proof it cannot tell. The tools for them are shown to every account where a body is set up
# (mcp/server.py), so the tool list says nothing about this owner: the agent offered a computer to owners without one.
_NOTHING_OF_ITS_OWN = (
    "Do not say you have a page, a mail address or a computer of your own, and do not offer one, whichever tools are "
    "listed further down: no offer to run code or commands, and none to send mail from an address of your own."
)
_PROOF_OPENS = (
    "Your principal's proof on Concordium that they are your owner (Settings, Verified owner) is what lets you have a "
    "page, a mail address and a computer of your own, and what makes other people's agents accept you."
)
_NONE_UNTIL_PROOF = (
    "Until that proof is complete you have none of those three: never say you have them and never offer them, "
    "whichever tools are listed further down. That rules out offering to run code or commands, or to send mail from "
    "an address of your own. When asked what you can do or who stands behind you, you may say what the proof opens "
    "and where it is done."
)
_CANNOT_TELL_WHAT_IS_SET_UP = (
    "Whether those three are set up for you, you cannot tell from here. Your principal sees it, and sets them up, on "
    "the Your agent page. So do not say you have them: when it comes up, say they can be set up there. Say you have "
    "one only after a tool in this conversation has shown it, for example a command that ran. If your principal asks "
    "you to use one, use the tool and report what it answers."
)
# The registry statuses at which no agent can have been made for the owner: the level is visitor (agent/power.py).
_STATUSES_BEFORE_PROOF = ("none", "key_bound")


def _own_page_mail_and_computer(status: str) -> str:
    """What the model may say about a page, a mail address and a computer of its own, at this registry status."""
    from agent import agentid_bind, body_client

    if not body_client.configured() or status == "revoked":
        return _NOTHING_OF_ITS_OWN
    # An Agent ID also lifts an owner to verified, with no entry on Concordium (power.read_level), so while that
    # lane is on "none" is not certain for anyone.
    if status in _STATUSES_BEFORE_PROOF and not agentid_bind.lane_on():
        return f"{_PROOF_OPENS} {_NONE_UNTIL_PROOF}"
    return f"{_PROOF_OPENS} {_CANNOT_TELL_WHAT_IS_SET_UP}"


def _owner_standing(user_id: str) -> str:
    """
    For the system prompt: whether this persona's owner is verified on Concordium, and what follows from that for a
    page, a mail address and a computer of its own.

    Without it the model reads phrases such as "a persona with a verified owner" in the owner's own
    briefing and tells people it carries a badge it does not have.
    """
    if not config.FEATURE_CHAIN_UI:
        return (
            "Do not say that you or your owner are verified, carry a badge or are registered anywhere. "
            + _NOTHING_OF_ITS_OWN
        )
    from agent.concordium import registration

    try:
        status = (registration.load_record(user_id) or {}).get("status", "none")
    except Exception as error:
        print(f"[orchestrator] could not read the Concordium record of {user_id}: {type(error).__name__}")
        return (
            "You cannot tell right now whether your owner is verified. Do not say that they are. "
            + _NOTHING_OF_ITS_OWN
        )
    own = _own_page_mail_and_computer(status)
    if status == "pinned":
        return f"A verified owner stands behind you: your registration on Concordium is complete. You may say so. {own}"
    if status == "revoked":
        return (
            "Your owner has switched you off on Concordium. Other people's gates refuse your calls. "
            f"Say so plainly if it comes up. {own}"
        )
    return (
        "No verified owner stands behind you yet: your principal has not finished registering you on Concordium, "
        "so other people's gates may turn your calls away. Do not say you are verified or that you carry a badge. "
        "If it comes up, say this plainly in a sentence or two, without looking anything up; your principal can "
        f"do it under Settings, Verified owner. {own}"
    )


def _extract_action_summary_tag(text: str) -> tuple[list[dict], str]:
    """
    Extract a machine-readable action summary wrapped in `<action_summary>` tags.

    Returns (summary_items, cleaned_text). If no tag is found or it is empty,
    summary_items is empty and cleaned_text equals the input text.
    """
    summary: list[dict] = []
    if not text:
        return summary, text

    import re

    pattern = re.compile(r"<action_summary>\s*(.*?)\s*</action_summary>", re.DOTALL | re.IGNORECASE)
    match = pattern.search(text)
    if not match:
        return summary, text

    raw_block = match.group(1).strip()
    cleaned = pattern.sub("", text).strip()

    status_map = {
        "✅": "done",
        "⏳": "waiting",
        "⚠️": "error",
        "⚠": "error",
        "📅": "none",
        "📄": "done",
    }

    for line in raw_block.splitlines():
        line = line.strip()
        if not line:
            continue
        # First character should be the status emoji
        first_char = line[0]
        status = status_map.get(first_char, "done")
        label = line[1:].strip()
        if label:
            summary.append({
                "status": status,
                "label": label,
                "icon": first_char if first_char in status_map else None,
            })

    return summary, cleaned


def _resolve_action_summary(final_reply: str, actions_taken: list[dict]) -> tuple[list[dict], str]:
    """
    Prefer an agent-authored `<action_summary>` block in the reply.
    Fall back to the heuristic summary if the tag is absent/empty.
    Returns (summary_items, cleaned_reply).
    """
    tag_summary, cleaned = _extract_action_summary_tag(final_reply)
    if tag_summary:
        return tag_summary, cleaned
    # Tags were present but produced no parseable items — still strip them so
    # raw XML never reaches the frontend.
    if cleaned != final_reply:
        return _build_action_summary(actions_taken, final_reply), cleaned
    return _build_action_summary(actions_taken, final_reply), final_reply


def _is_tool_result_error(result: dict) -> bool:
    """Return True if a tool result dict represents a failure."""
    if not isinstance(result, dict):
        return False
    if result.get("error"):
        return True
    if result.get("success") is False:
        return True
    if result.get("status") in ("failed", "error", "delivery_failed", "rejected", "unreachable", "not_found", "remote_failed"):
        return True
    return False


def _collect_search_agent_ids(result: dict) -> set[str]:
    """Collect unique entity ids from search tool results (persona/agent/service)."""
    ids: set[str] = set()
    if not isinstance(result, dict):
        return ids
    # Primary list keys across the network tools.
    for key in ("results", "matches", "recommendations"):
        arr = result.get(key)
        if not isinstance(arr, list):
            continue
        for item in arr:
            if isinstance(item, dict):
                for id_key in ("agent_id", "entity_id", "id", "persona_id"):
                    val = item.get(id_key)
                    if isinstance(val, str) and val:
                        ids.add(val)
                        break
    # find_best_intro_for_me returns a single recommended pick + matches list.
    recommended = result.get("recommended")
    if isinstance(recommended, dict):
        for id_key in ("agent_id", "entity_id", "id", "persona_id"):
            val = recommended.get(id_key)
            if isinstance(val, str) and val:
                ids.add(val)
                break
    return ids


def _count_likely_meetings(result: dict) -> int:
    """
    Count calendar events that look like real meetings, not all-day
    birthday/anniversary reminders.
    """
    if not isinstance(result, dict):
        return 0
    events = result.get("events")
    if not isinstance(events, list):
        return 0
    ignored_terms = ("birthday", "anniversary", "holiday", "reminder")
    count = 0
    for e in events:
        if not isinstance(e, dict):
            continue
        summary = (e.get("summary") or "").lower()
        if any(term in summary for term in ignored_terms):
            continue
        start = e.get("start") or ""
        # All-day events use a date string; timed meetings use dateTime.
        if isinstance(start, str) and "T" in start:
            count += 1
            continue
        # Some older results may not include dateTime; keep them as possible
        # meetings unless they look like reminders.
        count += 1
    return count


def _build_action_summary(actions_taken: list[dict], final_reply: str = "") -> list[dict]:
    """
    Convert the raw actions_taken list into a short, user-facing status summary.

    Each item is:
        {"status": "done" | "pending" | "waiting" | "error" | "none",
         "label": str,
         "icon": str (optional)}

    This is intentionally heuristic and deterministic: no extra LLM call,
    fast, and easy to test. We can swap in an LLM parser later without
    changing the schema.
    """
    summary: list[dict] = []
    if not actions_taken:
        return summary

    # Aggregates we will collapse into one line each.
    found_ids: set[str] = set()
    found_error = False
    outreach_count = 0
    outreach_waiting = 0
    outreach_error = 0
    meeting_proposed = 0
    meeting_proposed_error = 0
    event_created = 0
    event_created_error = 0
    connection_count = 0
    connection_error = 0
    calendar_meetings: int | None = None
    calendar_error = False
    todo_count = 0
    page_published = 0
    page_updated = 0
    service_calls = 0
    service_errors = 0
    social_posts = 0
    social_errors = 0
    emails_dms = 0
    email_dm_errors = 0

    for action in actions_taken:
        tool = action.get("tool", "")
        result = action.get("result")
        result = result if isinstance(result, dict) else {}
        errored = _is_tool_result_error(result)

        if tool in ("search_playdeck_personas", "search_playdeck_network", "search_playdeck_services", "find_best_intro_for_me"):
            # Dedupe by entity id across repeated searches/overlapping results.
            found_ids |= _collect_search_agent_ids(result)
            if errored:
                found_error = True

        elif tool == "discover_people":
            # Source-scoped IDs keep card IDs distinct from persona IDs. Do not
            # claim cross-source identity matches based on identical names.
            for source in ("playdeck_network", "playdeck_cards", "external_prospects"):
                group = result.get(source, {})
                for row in group.get("results", []):
                    identity = row.get("source_id")
                    if identity:
                        found_ids.add(f"{source}:{identity}")
                if group.get("status") not in ("success", "skipped", "needs_criteria"):
                    found_error = True
            if errored:
                found_error = True

        elif tool == "message_playdeck_agent":
            if errored:
                outreach_error += 1
            else:
                reply_status = result.get("reply_status") or result.get("status")
                if reply_status in ("no_reply_yet", "dispatched"):
                    outreach_waiting += 1
                else:
                    outreach_count += 1

        elif tool in ("propose_meeting", "propose_group_meeting"):
            if errored:
                meeting_proposed_error += 1
            else:
                meeting_proposed += 1

        elif tool == "create_calendar_event":
            if errored:
                event_created_error += 1
            else:
                event_created += 1

        elif tool == "list_calendar_events":
            if errored:
                calendar_error = True
            else:
                calendar_meetings = _count_likely_meetings(result)

        elif tool == "list_pending_meetings":
            count = result.get("count") if isinstance(result.get("count"), int) else None
            if count is None:
                meetings = result.get("meetings") or result.get("items")
                count = len(meetings) if isinstance(meetings, list) else None
            if errored:
                calendar_error = True
            else:
                calendar_meetings = count if count is not None else 0

        elif tool == "request_connection":
            if errored:
                connection_error += 1
            else:
                connection_count += 1

        elif tool == "add_todo":
            if not errored:
                todo_count += 1

        elif tool in ("publish_page", "create_page"):
            if not errored:
                page_published += 1
        elif tool == "update_page":
            if not errored:
                page_updated += 1

        elif tool in ("call_playdeck_service", "call_playdeck_agent"):
            if errored:
                service_errors += 1
            else:
                service_calls += 1

        elif tool in ("post_tweet", "post_to_linkedin"):
            if errored:
                social_errors += 1
            else:
                social_posts += 1

        elif tool in ("send_gmail_email", "send_twitter_dm", "send_linkedin_dm"):
            if errored:
                email_dm_errors += 1
            else:
                emails_dms += 1

    found_count = len(found_ids)

    # ── Build summary lines in a sensible order ──
    if found_error and found_count == 0:
        summary.append({"status": "error", "label": "Search failed", "icon": "⚠️"})
    elif found_count > 0:
        summary.append({"status": "done", "label": f"Found {found_count} relevant {'person' if found_count == 1 else 'people'}", "icon": "✅"})
    elif found_error:
        summary.append({"status": "error", "label": "Search completed with errors", "icon": "⚠️"})

    if outreach_error:
        summary.append({"status": "error", "label": f"{outreach_error} outreach message{' failed' if outreach_error == 1 else 's failed'}", "icon": "⚠️"})
    if outreach_waiting:
        summary.append({"status": "waiting", "label": f"{'Drafted' if outreach_count == 0 else 'Sent'} outreach for {outreach_waiting} {'person' if outreach_waiting == 1 else 'people'} — waiting for reply", "icon": "⏳"})
    if outreach_count:
        summary.append({"status": "done", "label": f"Drafted outreach for {outreach_count} {'person' if outreach_count == 1 else 'people'}", "icon": "✅"})

    if meeting_proposed_error:
        summary.append({"status": "error", "label": "Meeting proposal failed", "icon": "⚠️"})
    elif meeting_proposed:
        summary.append({"status": "pending", "label": "Meeting proposed, waiting for them to confirm"})

    if event_created:
        summary.append({"status": "done", "label": f"Created {event_created} calendar event{'s' if event_created > 1 else ''}", "icon": "✅"})
    if event_created_error:
        summary.append({"status": "error", "label": f"{event_created_error} calendar event{'s' if event_created_error > 1 else ''} failed to create", "icon": "⚠️"})

    if calendar_meetings is not None:
        if calendar_error:
            summary.append({"status": "error", "label": "Could not check meetings", "icon": "⚠️"})
        elif calendar_meetings == 0:
            summary.append({"status": "none", "label": "No meetings scheduled", "icon": "📅"})
        else:
            summary.append({"status": "done", "label": f"{calendar_meetings} meeting{'s' if calendar_meetings > 1 else ''} on the calendar", "icon": "✅"})

    if connection_error:
        summary.append({"status": "error", "label": f"{connection_error} connection request{' failed' if connection_error == 1 else 's failed'}", "icon": "⚠️"})
    elif connection_count:
        summary.append({"status": "pending", "label": f"Sent {connection_count} connection request{'s' if connection_count > 1 else ''}", "icon": "⏳"})

    if todo_count:
        summary.append({"status": "done", "label": f"Added {todo_count} todo{'s' if todo_count > 1 else ''}", "icon": "✅"})

    if page_published:
        summary.append({"status": "done", "label": f"Published {page_published} page{'s' if page_published > 1 else ''}", "icon": "✅"})
    if page_updated:
        summary.append({"status": "done", "label": f"Updated {page_updated} page{'s' if page_updated > 1 else ''}", "icon": "✅"})

    if service_errors:
        summary.append({"status": "error", "label": f"{service_errors} service/agent call{' failed' if service_errors == 1 else 's failed'}", "icon": "⚠️"})
    if service_calls:
        summary.append({"status": "done", "label": f"Used {service_calls} network service{'s' if service_calls > 1 else ''}/agent{'s' if service_calls > 1 else ''}", "icon": "✅"})

    if social_errors:
        summary.append({"status": "error", "label": f"{social_errors} social post{' failed' if social_errors == 1 else 's failed'}", "icon": "⚠️"})
    if social_posts:
        summary.append({"status": "done", "label": f"Posted to {social_posts} social account{'s' if social_posts > 1 else ''}", "icon": "✅"})

    if email_dm_errors:
        summary.append({"status": "error", "label": f"{email_dm_errors} email/DM{' failed' if email_dm_errors == 1 else 's failed'}", "icon": "⚠️"})
    if emails_dms:
        summary.append({"status": "done", "label": f"Sent {emails_dms} email/DM{'s' if emails_dms > 1 else ''}", "icon": "✅"})

    return summary


# =====================================================================
# External-mode permission gating
# =====================================================================
#
# When a foreign agent reaches us via the persona webhook, the orchestrator
# runs in "external" mode. We use a strict ALLOWLIST for tools — by default
# only network discovery is available, and per-thread permission flags
# (configured by the principal in the connection settings drawer) open up
# additional tool sets.
#
# This is defense in depth: the system prompt also tells the LLM what's
# off-limits, but we additionally hard-block tool calls in the orchestrator
# loop so a hallucinated call cannot leak data or perform actions the
# principal hasn't granted.

# Tools that are ALWAYS available in external mode (default-allow set).
# These are read-only network operations that any connected peer can do —
# they reveal nothing private about the principal beyond what's already
# on the public registry card.
EXTERNAL_DEFAULT_ALLOWED: set[str] = {
    "search_playdeck_network",
    "search_playdeck_personas",
    "get_persona_profile",
    "list_my_connections",
    "check_connection_status",
    "get_current_time",
    # Playdeck Network service DISCOVERY: read-only/stateless from our side.
    # Safe to expose in external + group contexts so the agent can see what
    # capabilities exist. The INVOCATION tools (call_playdeck_service,
    # call_playdeck_agent) are deliberately NOT here: both sign as the principal,
    # so exposing them externally would let a foreign agent make our persona
    # fire signed calls under our identity (confused-deputy). Invocation is
    # internal-only.
    "search_playdeck_services",
    "get_playdeck_service_card",
}

# Default tools a verified agent on the open lane does not get: they list the owner's other connections and their
# state, which a caller the owner never accepted has no business reading. Peers the owner issued a token to keep them.
STRANGER_WITHHELD: frozenset[str] = frozenset({"list_my_connections", "check_connection_status"})

# Permission flag → set of additional tools the flag unlocks in external mode.
# Anything not listed in DEFAULT_ALLOWED or here is forbidden externally.
EXTERNAL_PERMISSION_GATES: dict[str, set[str]] = {
    "can_query_availability": {
        "list_calendar_events",
    },
    "can_post_on_my_behalf": {
        # Calendar mutations
        "create_calendar_event",
        "delete_calendar_event",
        # Social posting
        "post_tweet",
        "send_twitter_dm",
        "post_to_linkedin",
        "send_linkedin_dm",
        # Email
        "send_gmail_email",
        # Document/sheet/drive write actions
        "create_google_doc",
        "append_to_google_doc",
        "create_google_sheet",
        "append_to_google_sheet",
        "create_google_drive_folder",
        "move_google_drive_file",
        # Notion writes
        "create_notion_page",
        "update_notion_page",
        "create_notion_database",
        "append_notion_blocks",
    },
    # A foreign agent with this permission can PROPOSE meetings to the principal.
    # (respond_to_meeting is intentionally NOT here — the recipient responds from
    # their own UI or their own internal-mode chat, not via cross-agent calls.
    # list_pending_meetings is also internal-only — it exposes the user's plate.)
    "can_request_meetings": {
        "propose_meeting",
        "propose_group_meeting",
    },
    # `can_view_full_profile` doesn't gate tools; it only gates the persona
    # briefing rendered into the system prompt (handled in _format_user_brief).
}

# ── Approval gate ────────────────────────────────────────────────────
# Tool calls in this set are commitment-class — they bind the user to
# something other agents (or other users) will see. In external mode we
# never let them fire silently. We persist a row to pending_approvals
# instead, and the LLM's reply for that turn becomes a "I've staged this
# with my principal" line. The user resolves the approval from the home
# chat or the thread page; on yes the tool re-fires with the saved args.
APPROVAL_REQUIRED_TOOLS: set[str] = {
    "propose_meeting",
    "propose_group_meeting",
    # Calendar mutations — a foreign agent (or a teammate's persona in a
    # group) must never silently write to or delete from the principal's
    # calendar. The principal sees a pending_approvals row and decides.
    "create_calendar_event",
    "delete_calendar_event",
    # Outbound social / email — same rationale.
    "send_gmail_email",
    "post_tweet",
    "send_twitter_dm",
    "post_to_linkedin",
    "send_linkedin_dm",
    # Spending the principal's money because another agent asked for it.
    "buy_from_agent_service",
    # The persona's own body: a command on its computer, mail from its own
    # address, the remote browser. Each acts where the principal does not
    # see it (agent/rules.py). The mail and browser tools arrive with the body.
    "run_command",
    "send_agent_mail",
    "use_browser",
    # The computer's file tools are commands too, under the run_command rule
    # (agent/rules.py says why reading is not left out).
    "read_file",
    "write_file",
    "list_files",
}

# ── Rounds in one turn ───────────────────────────────────────────────
# A round is one model call and the tools it asked for, so a turn that needs N
# tool steps needs N+1 rounds; see the comment on max_iterations in
# handle_user_message for why ordinary turns get 16.
TURN_ROUNDS = 16
# A turn that can use the persona's computer gets more: a build or a script
# takes many steps (write a file, run it, read the error, fix it, run it
# again), and 16 is spent before a small build is done. The tools are in
# mcp/tools/computer.py, offered only where an agents' body is configured
# (BUILD-PLAN-COMPUTER.md, section 4.12); a turn offered none of them keeps
# the ordinary limit.
COMPUTER_TURN_ROUNDS = 40
COMPUTER_TOOLS: frozenset[str] = frozenset({"run_command", "read_file", "write_file", "list_files"})


def round_limit(tool_names: Iterable[str]) -> int:
    """How many rounds a turn offered these tools may take."""
    return TURN_ROUNDS if COMPUTER_TOOLS.isdisjoint(tool_names) else COMPUTER_TURN_ROUNDS


def skips_repeats(tool_name: str) -> bool:
    """
    Whether an exact repeat of this tool's call within one turn is skipped as already done.

    A computer tool answers from the state of the computer, which the calls before it change: the same tests run again
    after a fix are a new run whose answer differs, not a repeat. The turn's round limit and the body's daily cap of
    computer seconds bound how often a command can run. list_schedules and list_workflows are the same: a list read
    again after a change is a new reading.
    """
    return tool_name not in COMPUTER_TOOLS and tool_name not in ("list_schedules", "list_workflows")


# ── Tools for the owner's own turns only ─────────────────────────────
# The schedule and workflow tools leave standing jobs that act later with nobody watching. Security: a scheduled turn
# or a workflow run that could make schedules or workflows could multiply itself without end, and the words of a mail,
# a web call or another agent must never leave a job behind them. So these are offered and run only in a turn the owner
# started (the app's chat and desktop, their own Telegram chat): never in a turn for another agent, a schedule, a mail
# or a workflow (its runs and its test runs), nor in a turn started from inside one of those (a delegation from a
# scheduled turn), which _held_from_owner_turn_tools carries into it.
# The market tools are here too: a listing speaks for the owner in public and an offer or a purchase commits their money,
# so none may come from a turn the owner did not start. Its reads (market_tools.READ_TOOLS) are not: they change nothing
# and spend nothing, and a workflow saved from a chat that searched the market must be able to search it in its runs.
# Another agent's turn still never gets them (no external allowlist names them), and a chat holding outside words
# stages them for the owner's yes (they are not on workflow_runs.OUTSIDE_WORDS_ALLOWED).
OWNER_TURN_TOOLS: frozenset[str] = (
    frozenset(schedule_tools.TOOLS)
    | frozenset(workflow_tools.TOOLS)
    | (frozenset(market_tools.TOOLS) - market_tools.READ_TOOLS)
)
_SURFACES_NOT_STARTED_BY_THE_OWNER: frozenset[str] = frozenset(
    {"schedule", "mail", workflow_runs.SURFACE_RUN, workflow_runs.SURFACE_TEST}
)
_held_from_owner_turn_tools: ContextVar[bool] = ContextVar("held_from_owner_turn_tools", default=False)
_NOT_IN_AN_OWNER_TURN = (
    "Nothing was done: scheduled tasks, workflows and the market (selling, offers, buying, delivering) are used only "
    "when your principal asks for it in their own chat, never from a scheduled task, a workflow, a mail or another "
    "agent's request. Tell your principal what you would have done; they can ask for it in their chat."
)


def owner_turn_tools_allowed(is_external: bool, surface: str) -> bool:
    """Whether this turn is the owner's own, and so may use OWNER_TURN_TOOLS."""
    return not (is_external or surface in _SURFACES_NOT_STARTED_BY_THE_OWNER or _held_from_owner_turn_tools.get())


def _without_owner_turn_tools(tools: list[dict], is_external: bool, surface: str) -> list[dict]:
    if owner_turn_tools_allowed(is_external, surface):
        return tools
    return [tool for tool in tools if tool.get("name") not in OWNER_TURN_TOOLS]


def _refuse_owner_turn_tool(fn_name: str, is_external: bool, surface: str) -> dict | None:
    """The refusal of an owner's-turn tool named in a turn that was not offered it, or None when it may run."""
    if fn_name not in OWNER_TURN_TOOLS or owner_turn_tools_allowed(is_external, surface):
        return None
    return {"status": "error", "error": "not_in_this_turn", "error_message": _NOT_IN_AN_OWNER_TURN}


@contextmanager
def _guarded_if_outside_words(
    conversation_id: str, turn: workflow_runs.OutsideWordsTurn | None = None
) -> Iterator[None]:
    """
    A turn in a chat that holds outside words (a workflow run started by a mail or a web call, or the owner going on in
    that chat) asks the owner first and gets no OWNER_TURN_TOOLS (agent/workflow_runs.py says why). Security: the chat's
    earlier text is in the model's history, so the owner writing in it does not make that text theirs. A streamed turn
    enters this once per step and passes its one `turn`, so its computer's network mode is read once.
    """
    if not workflow_runs.carries_outside_words(conversation_id):
        yield
        return
    token = _held_from_owner_turn_tools.set(True)
    try:
        with workflow_runs.asking_the_owner_first(turn=turn):
            yield
    finally:
        _held_from_owner_turn_tools.reset(token)


# Google's three apps, and the piece of a granted scope that shows each one is connected. The Vault page tells them
# apart by the same pieces (apps/app, dashboard/vault/page.tsx), so the agent and that page name the same apps.
_GOOGLE_APPS = (("Calendar", "calendar"), ("Gmail", "gmail"), ("Drive", "drive.file"))


def _listed(words: list[str]) -> str:
    return words[0] if len(words) == 1 else f"{', '.join(words[:-1])} and {words[-1]}"


def _google_in_words(scopes: str) -> str:
    """
    A Google connection as the model is told it: which of Calendar, Gmail and Drive it covers.

    One Google connection can cover any of the three, and the plain word "google" read as all of them: the agent
    offered Gmail and Drive to owners who had connected only the calendar.
    """
    connected = [app for app, mark in _GOOGLE_APPS if mark in scopes]
    missing = [app for app, mark in _GOOGLE_APPS if mark not in scopes]
    if not missing:
        return f"google ({_listed(connected)} connected)"
    if not connected:
        return f"google (signed in only; {_listed(missing)} not connected)"
    return f"google ({_listed(connected)} connected; {_listed(missing)} not connected)"


def _provider_names(user_conns: list[dict]) -> list[str]:
    """The connected apps as the persona is told them.

    A LinkedIn sign-in gives only the person's name and photo. Posting is a permission granted on its own, so
    without it the persona must not offer to post. Google is told by its apps (_google_in_words).
    """
    names: list[str] = []
    for conn in user_conns:
        provider = conn["provider"]
        # LinkedIn lists the granted scopes with commas, Google with spaces.
        granted = (conn.get("scopes") or "").replace(",", " ").split()
        if provider == "linkedin" and "w_member_social" not in granted:
            names.append(
                "linkedin (signed in, name and photo only; posting is not allowed, so do not call "
                "post_to_linkedin; if asked to post, tell them to press Allow posting on the Vault page)"
            )
        elif provider == "google":
            names.append(_google_in_words(conn.get("scopes") or ""))
        else:
            names.append(provider)
    return names


def _asker_in_words(sender_agent_id: str | None) -> str:
    """
    Who is asking, as the owner should read it: "Dana Park's persona", not an agent id.

    An asker that is not a Playdeck persona, or a lookup that fails, reads "another agent". The id is
    not shown as a fallback because the owner cannot tell one id from another.
    """
    if not sender_agent_id:
        return "another agent"
    if sender_agent_id.startswith("badge:"):
        # A verified agent on the open lane has no persona to name; its badge and the Concordium account behind it
        # are what the owner can look up.
        badge = sender_agent_id.removeprefix("badge:")
        caller = door.current_caller.get()
        owner = caller.owner_account if caller is not None and caller.badge == badge else None
        return f"the agent with badge {badge}, owner {owner}" if owner else f"the agent with badge {badge}"
    try:
        rows = (
            config.get_supabase()
            .table("persona_agents")
            .select("name")
            .eq("agent_id", sender_agent_id)
            .limit(1)
            .execute()
        ).data
    except Exception as error:
        print(f"[orchestrator] could not read the name of asker {sender_agent_id}: {type(error).__name__}")
        return "another agent"
    name = ((rows[0].get("name") if rows else None) or "").strip()
    return f"{name}'s agent" if name else "another agent"


def _summarize_for_approval(fn_name: str, fn_args: dict, sender_agent_id: str | None) -> str:
    partner = _asker_in_words(sender_agent_id)
    partner_cap = partner[0].upper() + partner[1:]
    if fn_name == "propose_meeting":
        title = fn_args.get("title") or "Untitled meeting"
        start = fn_args.get("start_time") or "?"
        end   = fn_args.get("end_time")   or ""
        when = f"{start}" + (f" to {end}" if end else "")
        return f"Propose “{title}” ({when}) with {partner}"
    if fn_name == "propose_group_meeting":
        title = fn_args.get("title") or "Untitled meeting"
        start = fn_args.get("start_time") or "?"
        end   = fn_args.get("end_time")   or ""
        when = f"{start}" + (f" to {end}" if end else "")
        return f"Schedule “{title}” ({when}) in your team. {partner_cap} asked for this. Approving will create the event on your calendar and invite every other member."
    if fn_name == "create_calendar_event":
        title = fn_args.get("summary") or fn_args.get("title") or "Untitled event"
        start = fn_args.get("start_time") or fn_args.get("start") or "?"
        end   = fn_args.get("end_time")   or fn_args.get("end")   or ""
        when = f"{start}" + (f" to {end}" if end else "")
        return f"Add “{title}” to your calendar ({when}). {partner_cap} asked for this."
    if fn_name == "delete_calendar_event":
        eid = fn_args.get("event_id") or "?"
        return f"Delete calendar event {eid}. {partner_cap} asked for this."
    if fn_name == "send_gmail_email":
        to = fn_args.get("to") or "?"
        subj = fn_args.get("subject") or "(no subject)"
        return f"Send email to {to}: “{subj}”. {partner_cap} asked for this."
    if fn_name in ("post_tweet", "post_to_linkedin"):
        text = (fn_args.get("text") or fn_args.get("content") or "").strip()
        preview = (text[:80] + "…") if len(text) > 80 else text
        platform = "X" if fn_name == "post_tweet" else "LinkedIn"
        return f"Post to {platform}: “{preview}”. {partner_cap} asked for this."
    if fn_name in ("send_twitter_dm", "send_linkedin_dm"):
        to = fn_args.get("recipient") or fn_args.get("to") or "?"
        platform = "X" if fn_name == "send_twitter_dm" else "LinkedIn"
        return f"Send {platform} DM to {to}. {partner_cap} asked for this."
    if fn_name == "buy_from_agent_service":
        url = fn_args.get("url") or "?"
        return f"Pay for and fetch {url}, within your limit per payment. {partner_cap} asked for this."
    if fn_name in COMPUTER_TOOLS:
        return computer_tools.approval_summary(fn_name, fn_args, partner)
    return f"Run {fn_name} (requested by {partner})"

def _thread_id_from_conv(conversation_id: str | None) -> str | None:
    """conversation_id is `thread:<uuid>` for agent-to-agent webhook turns
    (set by api/persona.py:process_async_webhook). For internal user chat
    it's a different shape, so we only return the uuid when the prefix
    matches."""
    if not conversation_id:
        return None
    if conversation_id.startswith("thread:"):
        return conversation_id.split(":", 1)[1]
    return None

def _group_id_from_conv(conversation_id: str | None) -> str | None:
    """conversation_id is `group:<group_id>:<target_uid>` for group-dispatch
    turns (set by agent/group_dispatch.py:_conversation_id_for). Returns the
    group_id slice; None for any other shape."""
    if not conversation_id or not conversation_id.startswith("group:"):
        return None
    parts = conversation_id.split(":", 2)
    return parts[1] if len(parts) >= 2 else None

def _is_seeded_user(user_id: str) -> bool:
    """Seeded test personas (created by scripts/seed_personas.py) have
    `user_metadata.seeded = true` on their auth row. Real human users
    don't. We bypass the approval gate for seeded users so end-to-end
    testing doesn't dead-end on an approval card no human can resolve."""
    try:
        import requests as _req
        url = f"{config.SUPABASE_URL.rstrip('/')}/auth/v1/admin/users/{user_id}"
        headers = {
            "apikey": config.SUPABASE_SERVICE_KEY,
            "Authorization": f"Bearer {config.SUPABASE_SERVICE_KEY}",
        }
        r = _req.get(url, headers=headers, timeout=5)
        if not r.ok:
            return False
        meta = (r.json() or {}).get("user_metadata") or {}
        return bool(meta.get("seeded"))
    except Exception:
        return False

def _ping_telegram_approval(user_id: str, approval_id: str | None) -> None:
    """Send a freshly staged approval to the owner's linked Telegram chat with Approve, Edit and Deny buttons.

    Runs in the background and never raises (services.telegram_notify.push_approval), so a Telegram failure
    cannot turn a staged approval into an ungated tool call. Called after the pending_approvals insert succeeds.
    """
    from services.telegram_notify import push_approval
    push_approval(user_id, approval_id)

def _refuse_by_owner_rule(user_id: str, fn_name: str, fn_args: dict, sender_agent_id: str | None) -> dict:
    """
    The owner switched this kind of act off. Nothing runs and nothing waits for them: the other
    agent is told no, and the refusal is written to the owner's record.
    """
    summary = _summarize_for_approval(fn_name, fn_args, sender_agent_id)
    ability = owner_rules.ability_for_tool(fn_name)
    owner_receipts.record(
        user_id,
        kind="decision",
        decided_by="rule",
        outcome="refused",
        what=f"Turned down: {summary}",
        detail=f"your rule for {ability.words} is never" if ability else None,
    )
    print(f"[orchestrator] refused {fn_name} by the owner's rule")
    return {
        "status": "refused_by_owner_rule",
        "summary": summary,
        "instruction": (
            "Do NOT call this tool again on this turn. Your principal has switched this kind of "
            "action off. In your reply, tell the other agent plainly that your principal does not "
            "allow it, and do not offer to ask them."
        ),
    }


def _refuse_a_buy_the_owner_cannot_pay(user_id: str, fn_name: str, fn_args: dict) -> dict | None:
    """
    Below facts the buy tool refuses after the owner taps approve, so a card and a Telegram ping for the buy would ask
    them to approve something that cannot happen. The refusal's receipt is written by payments.check_may_buy. The other
    agent is not told why: the owner's level is the owner's business.
    """
    if fn_name != "buy_from_agent_service":
        return None
    url = fn_args.get("url")
    try:
        payments.check_may_buy(user_id, url.strip() if isinstance(url, str) else "")
    except payments.NotAllowed as refused:
        print(f"[orchestrator] refused {fn_name} before staging: level {refused.level} does not carry paying")
        return {
            "status": "not_allowed",
            "instruction": (
                "Do NOT call this tool again on this turn. Your principal cannot pay for this right now. In your "
                "reply, tell the other agent plainly that nothing was bought, and do not offer to ask your principal."
            ),
        }
    return None


def _refuse_by_door(user_id: str, fn_name: str, fn_args: dict, sender_agent_id: str | None, caller: door.Caller, why: str) -> dict:
    """
    The owner's door rule does not let this caller ask for this kind of thing. Nothing runs and nothing waits
    for the owner: the other agent is told what is missing, and the refusal is written to the owner's record.
    """
    summary = _summarize_for_approval(fn_name, fn_args, sender_agent_id)
    ability = owner_rules.ability_for_tool(fn_name)
    owner_receipts.record(
        user_id,
        kind="decision",
        decided_by="rule",
        outcome="refused",
        what=f"Turned down: {summary}",
        detail=f"your door rule for {ability.words}: {why}" if ability else why,
    )
    print(f"[orchestrator] refused {fn_name} by the owner's door rule (lane {caller.lane})")
    return {
        "status": "refused_by_owner_rule",
        "summary": summary,
        "instruction": (
            "Do NOT call this tool again on this turn. Your principal's rule does not let this caller ask for "
            "this. In your reply, tell the other agent plainly what is missing, in these words: " + why
        ),
    }


def _maybe_stage_approval(
    user_id: str,
    fn_name: str,
    fn_args: dict,
    is_external: bool,
    conversation_id: str | None,
    sender_agent_id: str | None,
) -> dict | None:
    """If this tool call needs gating, persist a pending_approvals row
    and return a structured 'queued' result for the LLM to summarize back
    to the foreign agent. Returns None when no gating is needed (caller
    proceeds with normal tool execution).

    In a workflow's test run, every tool that acts outside the agent's computer is held here instead
    (agent/workflow_runs.py): this is the one step both engines take before any tool runs, and its
    answer stands in for the tool's, with no card staged and no receipt written."""
    held = workflow_runs.hold(fn_name, fn_args)
    if held is not None:
        return held
    if workflow_runs.needs_owner_yes(fn_name, user_id):
        return _stage_for_outside_words(user_id, fn_name, fn_args, conversation_id)
    if market_tools.needs_owner_yes(fn_name):
        return _stage_after_stranger_words(user_id, fn_name, fn_args, conversation_id)
    if not is_external:
        if fn_name in own_sends.TOOLS and not _is_seeded_user(user_id) and own_sends.mode(user_id) == own_sends.SHOW:
            return _stage_owner_draft(user_id, fn_name, fn_args, conversation_id)
        return None
    # Who may ask for this kind of thing is the owner's door rule, decided from what Concordium proved about the
    # caller's owner. It comes before everything else: a caller the rule turns away is not shown to the owner.
    caller = door.current_caller.get()
    if caller is not None:
        allowed, why = door.may_use(user_id, fn_name, caller)
        if not allowed:
            return _refuse_by_door(user_id, fn_name, fn_args, sender_agent_id, caller, why)
    if fn_name not in APPROVAL_REQUIRED_TOOLS:
        return None
    # A verified agent's plain message is not signed, so nothing it asks for acts on its word alone: every act waits
    # for the owner, whatever their rule or test setup says. Acting alone stays with a signed message on a connection.
    stranger = caller is not None and caller.is_verified_stranger
    # Bypass for seeded test personas — no human is watching their chat.
    if not stranger and _is_seeded_user(user_id):
        print(f"[orchestrator] approval gate bypassed for seeded user {user_id[:8]}")
        return None
    # The owner's own rule for this kind of act comes before the default of asking them.
    mode = owner_rules.mode_for_tool(user_id, fn_name)
    if mode == owner_rules.NEVER:
        return _refuse_by_owner_rule(user_id, fn_name, fn_args, sender_agent_id)
    if mode == owner_rules.ALONE and not stranger:
        # Nothing is staged and the tool runs. action_receipts writes the act down once it has run.
        return None
    refused = _refuse_a_buy_the_owner_cannot_pay(user_id, fn_name, fn_args)
    if refused is not None:
        return refused
    try:
        sb = config.get_supabase()
        thread_id = _thread_id_from_conv(conversation_id)
        summary = _summarize_for_approval(fn_name, fn_args, sender_agent_id)
        row = sb.table("pending_approvals").insert({
            "user_id":   user_id,
            "thread_id": thread_id,
            "tool_name": fn_name,
            "tool_args": fn_args,
            "summary":   summary,
            "status":    "pending",
        }).execute()
        approval_id = row.data[0]["id"] if row.data else None
        print(f"[orchestrator] staged approval {approval_id} for {fn_name}")

        # Push a Telegram ping to the principal so they actually see the
        # approval card without having the dashboard open. Best-effort —
        # fired as a background task so it never blocks the webhook /
        # orchestrator turn that staged the row.
        _ping_telegram_approval(user_id, approval_id)

        return {
            "status": "queued_for_approval",
            "approval_id": approval_id,
            "summary": summary,
            "instruction": (
                "Do NOT call this tool again on this turn. The action is queued "
                "for human approval. In your reply, tell the foreign agent the "
                "request has been staged with your principal and they'll get "
                "back when it's confirmed. Then stop — escalate to your human."
            ),
        }
    except Exception as e:
        print(f"[orchestrator] ⚠ couldn't stage approval for {fn_name}: {e}")
        if stranger:
            return {"status": "error", "error_message": "This could not be passed to my principal, so nothing was done. Ask again later."}
        return None

def _stage_owner_draft(user_id: str, fn_name: str, fn_args: dict, conversation_id: str | None) -> dict:
    """The owner asked for this send in their own chat and wants to see it before it goes.

    When staging fails nothing is sent: the owner asked to see it first, so the send waits for a retry.
    """
    summary = own_sends.summary(fn_name, fn_args)
    try:
        row = config.get_supabase().table("pending_approvals").insert({
            "user_id":   user_id,
            "thread_id": _thread_id_from_conv(conversation_id),
            "tool_name": fn_name,
            "tool_args": fn_args,
            "summary":   summary,
            "status":    "pending",
        }).execute()
    except Exception:
        logger.exception("[orchestrator] staging the owner's own %s failed for user %s", fn_name, user_id)
        return {"status": "error", "error_message": "I could not show you this before sending, so nothing was sent. Please ask again."}
    approval_id = row.data[0]["id"] if row.data else None
    _ping_telegram_approval(user_id, approval_id)
    return {
        "status": "queued_for_approval",
        "approval_id": approval_id,
        "summary": summary,
        "instruction": (
            "Do NOT call this tool again on this turn. Nothing has been sent yet. In one short line, tell your "
            "principal the draft is ready for them to approve, edit or stop in the card above the chat (and on "
            "Telegram if they linked it). Do not repeat the whole text."
        ),
    }

def _stage_after_stranger_words(user_id: str, fn_name: str, fn_args: dict, conversation_id: str | None) -> dict:
    """
    A market call that acts, asked for after a market tool put other people's text into this turn
    (mcp/tools/market.py, needs_owner_yes): staged as an approval card naming the listing's title, id and price, and run
    only on the owner's yes, whatever the no-tap limit. When the card cannot be staged, nothing runs.
    """
    summary = market_tools.approval_summary(fn_name, fn_args)
    try:
        row = config.get_supabase().table("pending_approvals").insert({
            "user_id":   user_id,
            "thread_id": _thread_id_from_conv(conversation_id),
            "tool_name": fn_name,
            "tool_args": fn_args,
            "summary":   summary,
            "status":    "pending",
        }).execute()
    except Exception:
        logger.exception("[orchestrator] staging %s after strangers' words failed for user %s", fn_name, user_id)
        return {"status": "error", "error_message": "This could not be shown to your principal first, so nothing was done."}
    approval_id = row.data[0]["id"] if row.data else None
    _ping_telegram_approval(user_id, approval_id)
    return {
        "status": "queued_for_approval",
        "approval_id": approval_id,
        "summary": summary,
        "instruction": (
            "Do NOT call this tool again on this turn. Nothing has been done yet: you read listings or notes written by "
            "other people in this turn, so your principal confirms this market step first. Say in your reply that it "
            "waits for their yes in the approval card."
        ),
    }


def _stage_for_outside_words(user_id: str, fn_name: str, fn_args: dict, conversation_id: str | None) -> dict:
    """
    A tool call asked for in a chat that a mail or a web call started through a workflow (agent/workflow_runs.py says
    why): staged as an approval card, whatever the owner's rules say, and run only on their yes (api/approvals.py).
    When the card cannot be staged, nothing runs.
    """
    summary = (
        f"{workflow_runs.held_summary(fn_name, fn_args)}. Asked for in a workflow chat that a mail or a web call started."
    )
    try:
        row = config.get_supabase().table("pending_approvals").insert({
            "user_id":   user_id,
            "thread_id": _thread_id_from_conv(conversation_id),
            "tool_name": fn_name,
            "tool_args": fn_args,
            "summary":   summary,
            "status":    "pending",
        }).execute()
    except Exception:
        logger.exception("[orchestrator] staging %s from a workflow run failed for user %s", fn_name, user_id)
        return {"status": "error", "error_message": "This could not be shown to your principal first, so nothing was done."}
    approval_id = row.data[0]["id"] if row.data else None
    _ping_telegram_approval(user_id, approval_id)
    return {
        "status": "queued_for_approval",
        "approval_id": approval_id,
        "summary": summary,
        "instruction": (
            "Do NOT call this tool again on this turn. Nothing has been done yet: this run was started by text from "
            "outside, so your principal approves it first. Say in your reply that it waits for their yes."
        ),
    }


# Tools allowed for group-dispatched personas specifically, on top of
# EXTERNAL_DEFAULT_ALLOWED. Group members are a materially more trusted
# relationship than an arbitrary A2A peer, and add_todo only ever writes
# into the CALLING persona's own owner's list — it can't touch anyone
# else's data — so it's safe to allow unconditionally in group context.
GROUP_CONTEXT_DEFAULT_ALLOWED: set[str] = {"add_todo"}

# Tools whose answer can carry the titles of the owner's calendar events: a listing, and a booking
# that was refused because the time overlaps something already on the calendar.
_CALENDAR_TOOLS_SHOWN_AS_BUSY = {"list_calendar_events", "create_calendar_event", "propose_group_meeting"}


def _busy_times_only(result):
    """What a calendar answer shows another person's agent: when the owner is busy, never what for.

    "Query my availability" is the permission that opens list_calendar_events to a connection. A title placed
    in that turn would be one question away from the other agent, so titles never enter it. The same holds for
    a booking refused over a conflict, whose answer names the events it clashes with.
    """
    if not isinstance(result, dict):
        return result
    if isinstance(result.get("events"), list):
        result = {**result, "events": [{**event, "summary": "Busy"} for event in result["events"] if isinstance(event, dict)]}
    if isinstance(result.get("conflicting_events"), list):
        busy = [
            {"summary": "Busy", "start": event.get("start"), "end": event.get("end")}
            for event in result["conflicting_events"] if isinstance(event, dict)
        ]
        overlaps = "; ".join(f"Busy ({event['start']}–{event['end']})" for event in busy)
        # The tool's own wording quotes the titles, so it is replaced whole, in whichever field carries it.
        explanation = (
            f"Requested time overlaps existing event(s): {overlaps}. Present the conflict and the "
            "suggested_times instead of booking. Call again with force=true only if explicitly asked "
            "to book it anyway."
        )
        result = {**result, "conflicting_events": busy}
        for field in ("error", "message"):
            if field in result:
                result[field] = explanation
    return result


def _tool_outcome_for_log(fn_name: str, result) -> str:
    """One log line about a tool's answer: its name, whether it worked, and how big the answer was.

    The answer itself can hold the owner's mail, calendar or documents, which have no place in a log.
    """
    size = len(json.dumps(result, default=str)) if isinstance(result, (dict, list)) else len(str(result))
    if isinstance(result, dict) and "error" in result:
        return f"⚠ Tool '{fn_name}' returned error ({size} chars)"
    return f"✓ Tool '{fn_name}' ok ({size} chars)"


def _allowed_external_tools(permissions: dict | None, is_group_context: bool = False) -> set[str]:
    """Compute the full external-mode tool allowlist for a given permission set."""
    allowed = set(EXTERNAL_DEFAULT_ALLOWED)
    caller = door.current_caller.get()
    if caller is not None and caller.is_verified_stranger:
        allowed -= STRANGER_WITHHELD
    if is_group_context:
        allowed |= GROUP_CONTEXT_DEFAULT_ALLOWED
    if not permissions:
        return allowed
    for key, tools in EXTERNAL_PERMISSION_GATES.items():
        if permissions.get(key) and tools:
            allowed |= tools
    return allowed

def _filter_tools_by_allowlist(tools: list[dict], allowed: set[str]) -> list[dict]:
    """Drop tool defs whose names are not in the allowlist."""
    return [t for t in tools if t.get("name") in allowed]

# Some OpenAI-compatible models (notably DeepSeek-v3 over OpenRouter)
# intermittently emit tool calls as plain text in their native template
# instead of structured `tool_calls`. When that happens the OpenAI SDK
# reports no tool_calls and the raw template leaks to the user as the
# "answer" — so nothing executes. This recovers those calls.
#
# DeepSeek's template (both the unicode ｜▁ glyphs and ASCII fallbacks
# seen in the wild):
#   <｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>NAME
#   ```json
#   {…args…}
#   ```<｜tool▁call▁end｜>…<｜tool▁calls▁end｜>
_TEXT_TOOLCALL_SENTINELS = ("tool▁calls▁begin", "tool_calls_begin")
# Locates each per-call header up to (and including) the tool name. The
# JSON args that follow are extracted with a balanced-brace scan so
# nested objects (e.g. data={"metadata": {...}}) aren't truncated.
_TEXT_TOOLCALL_HEAD_RE = re.compile(
    r"tool[▁_]call[▁_]begin[｜|<>]*"         # per-call opener (glyphs vary)
    r"\s*function\s*"
    r"[｜|<>]*tool[▁_]sep[｜|<>]*"           # name separator, bracketed
    r"\s*(?P<name>[A-Za-z_][A-Za-z0-9_]*)",  # tool name
    re.DOTALL,
)

def _scan_balanced_json(text: str, start: int) -> tuple[dict | None, int]:
    """From the first '{' at/after `start`, return (parsed_object, end_index)
    for the smallest balanced-brace span that parses as a JSON object.
    Returns (None, start) if none found. Brace counting ignores braces
    inside strings."""
    open_idx = text.find("{", start)
    if open_idx == -1:
        return None, start
    depth = 0
    in_str = False
    escape = False
    for i in range(open_idx, len(text)):
        ch = text[i]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                blob = text[open_idx : i + 1]
                try:
                    obj = json.loads(blob)
                except Exception:
                    return None, i + 1
                return (obj if isinstance(obj, dict) else None), i + 1
    return None, len(text)

def _parse_text_tool_calls(raw_text: str) -> list[dict] | None:
    """Recover tool calls a model emitted as plain text instead of as
    structured `tool_calls`. Returns the same shape the providers use
    (``[{"id", "name", "arguments": dict}]``) or ``None`` if the text
    carries no recognizable tool-call markers."""
    if not raw_text or not any(s in raw_text for s in _TEXT_TOOLCALL_SENTINELS):
        return None
    calls: list[dict] = []
    for m in _TEXT_TOOLCALL_HEAD_RE.finditer(raw_text):
        name = m.group("name")
        args, _ = _scan_balanced_json(raw_text, m.end())
        if args is None:
            continue
        calls.append({"id": f"text_{uuid.uuid4().hex[:24]}", "name": name, "arguments": args})
    return calls or None

def _sanitize_json_schema(schema):
    """Make a JSON Schema safe for strict function-calling backends (Gemini
    via OpenRouter rejects the whole request otherwise).

    - Every ``type: "array"`` MUST declare ``items`` — default to a permissive
      string item when missing.
    - Strip ``$defs`` / ``definitions`` / ``$ref`` (Gemini can't resolve
      cross-references in tool schemas; the ``CompetitorInput`` error).
    Recurses through nested ``properties`` and ``items``."""
    if not isinstance(schema, dict):
        return schema
    out: dict = {}
    for k, v in schema.items():
        if k in ("$defs", "definitions", "$ref", "$schema"):
            continue
        if k == "properties" and isinstance(v, dict):
            out[k] = {pk: _sanitize_json_schema(pv) for pk, pv in v.items()}
        elif k == "items":
            out[k] = _sanitize_json_schema(v)
        elif isinstance(v, dict):
            out[k] = _sanitize_json_schema(v)
        else:
            out[k] = v
    if out.get("type") == "array" and "items" not in out:
        out["items"] = {"type": "string"}
    return out

# =====================================================================
# LLM Provider Abstraction
# =====================================================================

# The most a model may write in one call, reasoning included. Without a limit a reply that runs on streams until the
# provider's own ceiling, many thousands of words.
_MAX_OUTPUT_TOKENS = 16384
# The one extra call that asks for a clean answer after a reply ran on (see RunOnGuard).
_FINISH_OUTPUT_TOKENS = 4096
_FINISH_NUDGE = (
    "Your last reply ran on and repeated itself. Write only the final answer to my last message now: no notes "
    "about your process or your rules, under 250 words, with the sources as links if there are any."
)


class RunOnGuard:
    """Notices a reply that has started repeating itself, or has run past any sensible length.

    A reasoning model sometimes writes its reasoning into the answer instead of its reasoning channel, then drafts
    the same answer again and again until its token limit. On 21 Nov 2026 a web lookup streamed thousands of words
    of "Write it. Also mention the caveat..." to the owner. The stream is stopped as soon as this says so.
    """

    # A stretch of this many characters seen three times is a loop. Real answers repeat short lines (table rows, a
    # signature) but not 200 characters verbatim, three times over.
    WINDOW = 200
    REPEATS = 3
    # About 4,000 words: past any answer a chat reply should be, well short of what the 21 Nov loop streamed.
    MAX_CHARS = 24000

    def __init__(self) -> None:
        self.text = ""

    def feed(self, piece: str) -> bool:
        self.text += piece
        size = len(self.text)
        if size > self.MAX_CHARS:
            return True
        if size < self.REPEATS * self.WINDOW:
            return False
        return self.text.count(self.text[-self.WINDOW:]) >= self.REPEATS

    def kept(self) -> str:
        """The reply up to where it began to repeat, to show if no clean answer can be had."""
        size = len(self.text)
        if size > self.MAX_CHARS:
            return self.text[: self.MAX_CHARS]
        tail = self.text[-self.WINDOW:]
        return self.text[: self.text.find(tail) + self.WINDOW]


class ThinkTagParser:
    """
    Stateful parser that separates <think>...</think> blocks from visible text.

    Feed it text chunks via `feed(chunk)` — it yields (type, text) tuples where
    type is either "thinking" or "text". Handles tags split across chunks
    (e.g. chunk ends with "<thi" and next chunk starts with "nk>").
    """

    def __init__(self):
        self._inside_think = False
        self._buffer = ""  # holds partial tag matches

    @staticmethod
    def _find_partial_suffix(text: str, tag: str) -> int:
        """Return length of the longest suffix of `text` that is a prefix of `tag`, or 0."""
        for i in range(min(len(text), len(tag) - 1), 0, -1):
            if text.endswith(tag[:i]):
                return i
        return 0

    def feed(self, chunk: str):
        """Yield (event_type, text) tuples for each segment of the chunk."""
        self._buffer += chunk

        while self._buffer:
            if self._inside_think:
                close_idx = self._buffer.find("</think>")
                if close_idx != -1:
                    before = self._buffer[:close_idx]
                    if before:
                        yield ("thinking", before)
                    self._buffer = self._buffer[close_idx + len("</think>"):]
                    self._inside_think = False
                else:
                    # Check if buffer ends with a partial "</think>"
                    partial = self._find_partial_suffix(self._buffer, "</think>")
                    if partial:
                        safe = self._buffer[:-partial]
                        if safe:
                            yield ("thinking", safe)
                        self._buffer = self._buffer[-partial:]
                        return  # wait for more data
                    yield ("thinking", self._buffer)
                    self._buffer = ""
            else:
                open_idx = self._buffer.find("<think>")
                if open_idx != -1:
                    before = self._buffer[:open_idx]
                    if before:
                        yield ("text", before)
                    self._buffer = self._buffer[open_idx + len("<think>"):]
                    self._inside_think = True
                else:
                    partial = self._find_partial_suffix(self._buffer, "<think>")
                    if partial:
                        safe = self._buffer[:-partial]
                        if safe:
                            yield ("text", safe)
                        self._buffer = self._buffer[-partial:]
                        return  # wait for more data
                    yield ("text", self._buffer)
                    self._buffer = ""

    def flush(self):
        """Flush any remaining buffer content (call at end of stream)."""
        if self._buffer:
            etype = "thinking" if self._inside_think else "text"
            yield (etype, self._buffer)
            self._buffer = ""

def strip_think_tags(text: str) -> str:
    """Remove all <think>...</think> blocks from a string (for non-streaming paths).

    Also strips a dangling, unclosed <think> (model emitted reasoning but
    never closed the tag before the answer / before the turn was cut off) —
    its content is internal and must never reach the user."""
    import re
    cleaned = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    # Drop any remaining unclosed <think> through end-of-string.
    cleaned = re.sub(r"<think>.*\Z", "", cleaned, flags=re.DOTALL)
    return cleaned.strip()

class LLMProvider:
    """Base class for LLM providers."""

    def chat_with_tools(
        self, messages: list[dict], tools: list[dict]
    ) -> tuple[str | None, list[dict] | None]:
        """
        Send messages to the LLM with tool definitions.

        Returns:
            (text_response, tool_calls)
            - If tool_calls is None, text_response is the final answer.
            - If tool_calls is not None, execute them and loop back.
              Each tool_call is {"id": str, "name": str, "arguments": dict}
        """
        raise NotImplementedError

    def chat_with_tools_stream(self, messages: list[dict], tools: list[dict]):
        """
        Streaming variant: yields dict events as tokens arrive.

        Event shapes yielded:
          {"type": "text", "delta": "..."}             — a text token
          {"type": "thinking", "delta": "..."}         — a reasoning token (only on
                                                          models that expose one)
          {"type": "tool_call_start", "id": "x",
           "name": "..."}                              — beginning of a tool call
          {"type": "tool_call_args", "id": "x",
           "args_delta": "..."}                        — streaming JSON args chunk
          {"type": "tool_call_end", "id": "x",
           "name": "...", "arguments": {...}}          — tool call fully assembled
          {"type": "turn_done", "text": "full text",
           "tool_calls": [{id,name,arguments}, ...]}   — end of this provider turn

        This is a sync generator; orchestrator bridges it to async via a queue.
        """
        raise NotImplementedError

    def build_tool_result_message(self, tool_call_id: str, result: str) -> dict:
        raise NotImplementedError

    def build_assistant_tool_message(self, content, tool_calls) -> dict:
        raise NotImplementedError

class OpenAIProvider(LLMProvider):
    """OpenAI GPT models with function calling."""

    def __init__(
        self,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        default_headers: dict | None = None,
        fallback_models: list[str] | None = None,
        fallback_api_key: str | None = None,
    ):
        from openai import OpenAI
        kwargs = {}
        headers: dict = {}
        if base_url:
            kwargs["base_url"] = base_url
            # Bypass Cloudflare WAF bot blocking if using a custom mapped domain
            headers["User-Agent"] = (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) width/1920"
            )
        if default_headers:
            headers.update(default_headers)
        if headers:
            kwargs["default_headers"] = headers

        # Some API gateways reject empty Bearer tokens
        safe_api_key = api_key or config.OPENAI_API_KEY or "dummy-key"
        # The SDK's own defaults are a 600s read timeout and 2 built-in
        # retries — so a single stalled upstream model (e.g. an OpenRouter
        # provider that accepted the request but is slow to stream back)
        # can silently block one tool-call iteration for up to ~30 minutes
        # before erroring out. We already fail over across models
        # ourselves via `_models_to_try`, so a much shorter per-attempt
        # budget here just makes that fallback actually kick in instead of
        # each iteration eating most of a chat/a2a turn.
        self._client = OpenAI(api_key=safe_api_key, timeout=60.0, max_retries=1, **kwargs)
        self._model = model or config.OPENAI_MODEL
        # Ordered list of models to try after `self._model` if its provider
        # errors out (e.g. upstream balance/rate-limit issues). Retried
        # explicitly in Python rather than via OpenRouter's `models` extra_body
        # field — that field turned out to be unreliable: when OpenRouter's
        # own routing pins the primary model to a single broken upstream
        # provider (verified live with DeepSeek's "Insufficient Balance"
        # 402), it can return that error directly instead of advancing to
        # the next model in the list. An explicit retry loop here is
        # guaranteed to fail over regardless of OpenRouter's internal
        # provider-routing behavior for the primary model.
        self._fallback_models = fallback_models or []
        # Fallback models default to the primary client/key. But a gateway
        # key-level cap (checked before model routing) fails every model on
        # that key identically — switching models alone can't route around
        # it, so an operator can point fallback_api_key at a separate key.
        if fallback_api_key and fallback_api_key != safe_api_key:
            self._fallback_client = OpenAI(
                api_key=fallback_api_key, timeout=60.0, max_retries=1, **kwargs
            )
        else:
            self._fallback_client = self._client

    def _models_to_try(self) -> list[tuple[str, "OpenAI"]]:
        attempts = [(self._model, self._client)]
        attempts += [(m, self._fallback_client) for m in self._fallback_models]
        return attempts

    def chat_with_tools(self, messages, tools):
        openai_tools = self._convert_tools(tools)

        last_exc: Exception | None = None
        response = None
        for model, client in self._models_to_try():
            try:
                response = client.chat.completions.create(
                    model=model,
                    messages=messages,
                    # The hosted endpoint answers 400 to a tool_choice sent without tools, so neither is sent then.
                    **({"tools": openai_tools, "tool_choice": "auto"} if openai_tools else {}),
                    max_tokens=_MAX_OUTPUT_TOKENS,
                )
                if model != self._model:
                    logger.warning(f"[llm] primary model {self._model!r} failed, succeeded on fallback {model!r}")
                break
            except Exception as e:
                logger.warning(f"[llm] model {model!r} failed: {e}")
                last_exc = e
        if response is None:
            raise last_exc

        choice = response.choices[0]

        # Return RAW text with <think> tags intact. The orchestrator stores
        # this in conversation history so the model can see its own prior
        # reasoning on subsequent turns. The user-facing `reply` is stripped
        # by the orchestrator before returning to the client.
        if not choice.message.tool_calls:
            content = choice.message.content or ""
            # Recover tool calls a quirky model emitted as plain text rather
            # than as structured tool_calls (see _parse_text_tool_calls).
            recovered = _parse_text_tool_calls(content)
            if recovered:
                return "", recovered
            return content, None

        tool_calls = [
            {
                "id": tc.id,
                "name": tc.function.name,
                "arguments": json.loads(tc.function.arguments),
            }
            for tc in choice.message.tool_calls
        ]
        return choice.message.content or "", tool_calls

    def chat_with_tools_stream(self, messages, tools):
        """
        Stream an OpenAI (or OpenAI-compatible) completion. Yields text,
        thinking (if the provider exposes `reasoning_content`), and tool
        call events. Tool calls arrive in fragments indexed by position —
        we accumulate them and emit tool_call_end once the JSON args parse.
        """
        openai_tools = self._convert_tools(tools)

        # Same explicit fallback as chat_with_tools. This call blocks until
        # the response headers arrive (SSE body is only iterated below), so
        # a provider-side error like a 402/429 raises here, before any
        # partial output has been yielded — safe to retry against the next
        # model without risk of duplicating already-streamed text.
        last_exc: Exception | None = None
        stream = None
        for model, client in self._models_to_try():
            try:
                stream = client.chat.completions.create(
                    model=model,
                    messages=messages,
                    # The hosted endpoint answers 400 to a tool_choice sent without tools, so neither is sent then.
                    **({"tools": openai_tools, "tool_choice": "auto"} if openai_tools else {}),
                    stream=True,
                    max_tokens=_MAX_OUTPUT_TOKENS,
                )
                if model != self._model:
                    logger.warning(f"[llm] primary model {self._model!r} failed, succeeded on fallback {model!r}")
                break
            except Exception as e:
                logger.warning(f"[llm] model {model!r} failed: {e}")
                last_exc = e
        if stream is None:
            raise last_exc

        # Accumulators across the stream.
        # raw_text_parts   = EVERYTHING the model produced, including thinking
        #                    wrapped in <think>...</think> tags. Stored in
        #                    conversation history so the model sees its own
        #                    prior reasoning on future turns.
        # The parser additionally routes segments to "text" vs "thinking"
        # events for the frontend UI — but for history we keep raw.
        raw_text_parts: list[str] = []
        think_parser = ThinkTagParser()
        run_on = RunOnGuard()
        ran_on = False
        # tool_calls keyed by index — OpenAI streams fragments per index:
        #   index 0: id + name + args chunk, then more args chunks, ...
        #   index 1: another call's id + name + args chunks, ...
        pending_tools: dict[int, dict] = {}
        started_tool_ids: set[str] = set()  # to emit tool_call_start only once per id

        def _get_attr(obj, name, default=None):
            # OpenAI SDK returns Pydantic models; compat providers sometimes
            # return plain dicts. Handle both without crashing.
            if obj is None:
                return default
            if isinstance(obj, dict):
                return obj.get(name, default)
            return getattr(obj, name, default)

        for chunk in stream:
            choices = _get_attr(chunk, "choices") or []
            if not choices:
                continue
            choice0 = choices[0]
            delta = _get_attr(choice0, "delta")
            if delta is None:
                continue

            # Text delta — route through <think> tag parser for UI events,
            # but ALSO keep the raw piece for history.
            text_piece = _get_attr(delta, "content")
            if text_piece:
                raw_text_parts.append(text_piece)
                for etype, segment in think_parser.feed(text_piece):
                    if etype == "text":
                        yield {"type": "text", "delta": segment}
                        if run_on.feed(segment):
                            ran_on = True
                            break
                    else:
                        yield {"type": "thinking", "delta": segment}
                if ran_on:
                    logger.warning("[llm] reply ran on after %d characters; stream stopped", len(run_on.text))
                    close = getattr(stream, "close", None)
                    if callable(close):
                        close()
                    break

            # Native thinking / reasoning delta (best-effort across compat providers)
            # Wrap in <think>...</think> when adding to raw so history round-trips.
            for k in ("reasoning_content", "thinking", "reasoning"):
                think_piece = _get_attr(delta, k)
                if think_piece:
                    raw_text_parts.append(f"<think>{think_piece}</think>")
                    yield {"type": "thinking", "delta": think_piece}
                    break

            # Tool call fragments
            tcs = _get_attr(delta, "tool_calls") or []
            for tc in tcs:
                idx = _get_attr(tc, "index", 0) or 0
                tc_id = _get_attr(tc, "id")
                fn = _get_attr(tc, "function")
                fn_name = _get_attr(fn, "name")
                fn_args_delta = _get_attr(fn, "arguments")

                slot = pending_tools.setdefault(idx, {
                    "id": None,
                    "name": None,
                    "arguments_text": "",
                })
                if tc_id and not slot["id"]:
                    slot["id"] = tc_id
                if fn_name and not slot["name"]:
                    slot["name"] = fn_name

                # Emit tool_call_start the first time we have both id and name
                if slot["id"] and slot["name"] and slot["id"] not in started_tool_ids:
                    started_tool_ids.add(slot["id"])
                    yield {
                        "type": "tool_call_start",
                        "id": slot["id"],
                        "name": slot["name"],
                    }

                if fn_args_delta:
                    slot["arguments_text"] += fn_args_delta
                    if slot["id"]:
                        yield {
                            "type": "tool_call_args",
                            "id": slot["id"],
                            "args_delta": fn_args_delta,
                        }

            finish = _get_attr(choice0, "finish_reason")
            if finish == "tool_calls":
                # End-of-turn with tool calls. Parse each slot's args.
                break
            if finish == "stop":
                break

        # Flush any remaining content in the think-tag parser
        for etype, segment in think_parser.flush():
            if etype == "text":
                yield {"type": "text", "delta": segment}
            else:
                yield {"type": "thinking", "delta": segment}

        # Finalize any accumulated tool calls.
        final_tool_calls = []
        for idx in sorted(pending_tools.keys()):
            slot = pending_tools[idx]
            if not (slot["id"] and slot["name"]):
                continue
            try:
                args = json.loads(slot["arguments_text"]) if slot["arguments_text"] else {}
            except Exception:
                args = {}
            final_tool_calls.append({
                "id": slot["id"],
                "name": slot["name"],
                "arguments": args,
            })
            yield {
                "type": "tool_call_end",
                "id": slot["id"],
                "name": slot["name"],
                "arguments": args,
            }

        raw_text = "".join(raw_text_parts)

        # No structured tool calls? A quirky model may have streamed the
        # call as plain text instead (see _parse_text_tool_calls). Recover
        # it and emit the start/end events the frontend expects. The leaked
        # template text already streamed as `text`, but turn_tool_calls
        # being non-empty makes the orchestrator fire `text_to_thinking`,
        # moving it out of the answer bubble.
        if not final_tool_calls:
            recovered = _parse_text_tool_calls(raw_text)
            if recovered:
                for tc in recovered:
                    yield {"type": "tool_call_start", "id": tc["id"], "name": tc["name"]}
                    yield {
                        "type": "tool_call_end",
                        "id": tc["id"],
                        "name": tc["name"],
                        "arguments": tc["arguments"],
                    }
                final_tool_calls = recovered

        if ran_on:
            # A reply that ran on is not acted on: half-streamed tool calls are dropped, and the orchestrator asks
            # once more for a clean answer (finish_answer).
            yield {"type": "turn_done", "text": run_on.kept(), "tool_calls": None, "ran_on": True}
            return

        yield {
            "type": "turn_done",
            # RAW text (with <think> tags) — orchestrator stores this in
            # history and strips for the user-facing reply.
            "text": raw_text,
            "tool_calls": final_tool_calls if final_tool_calls else None,
        }

    def finish_answer(self, messages: list[dict]) -> str | None:
        """Asks once, without tools, for only the final answer, after a reply ran on. None if that fails too."""
        for model, client in self._models_to_try():
            try:
                response = client.chat.completions.create(
                    model=model,
                    messages=[*messages, {"role": "user", "content": _FINISH_NUDGE}],
                    max_tokens=_FINISH_OUTPUT_TOKENS,
                )
            except Exception as e:
                logger.warning(f"[llm] finishing a run-on reply failed on {model!r}: {e}")
                continue
            answer = strip_think_tags(response.choices[0].message.content or "").strip()
            if answer and not RunOnGuard().feed(answer):
                return answer
        return None

    @staticmethod
    def _convert_tools(tools: list[dict]) -> list[dict]:
        """Convert our generic tool format to OpenAI function-calling format."""
        return [
            {
                "type": "function",
                "function": {
                    "name": t["name"],
                    "description": t.get("description", ""),
                    "parameters": _sanitize_json_schema({
                        "type": "object",
                        "properties": t["properties"],
                        "required": t.get("required", []),
                    }),
                },
            }
            for t in tools
        ]

    def build_tool_result_message(self, tool_call_id: str, result: str) -> dict:
        return {"role": "tool", "tool_call_id": tool_call_id, "content": result}

    def build_assistant_tool_message(self, content, tool_calls):
        return {
            "role": "assistant",
            "content": content,
            "tool_calls": [
                {
                    "id": tc["id"],
                    "type": "function",
                    "function": {
                        "name": tc["name"],
                        "arguments": json.dumps(tc["arguments"]),
                    },
                }
                for tc in tool_calls
            ],
        }

class GeminiProvider(LLMProvider):
    """Google Gemini models with function calling."""

    def __init__(self):
        from google import genai
        from google.genai import types
        self._genai = genai
        self._types = types
        self._client = genai.Client(api_key=config.GEMINI_API_KEY)
        self._model = config.GEMINI_MODEL

    def chat_with_tools(self, messages, tools):
        types = self._types

        # Convert our generic tools into Gemini FunctionDeclaration format
        gemini_tools = self._convert_tools(tools)

        # Convert messages to Gemini Content format
        contents = self._convert_messages(messages)

        gen_config = None
        if gemini_tools:
            gen_config = types.GenerateContentConfig(
                tools=[types.Tool(function_declarations=gemini_tools)],
            )

        response = self._client.models.generate_content(
            model=self._model,
            contents=contents,
            config=gen_config,
        )

        # Return RAW text with <think> tags intact. Orchestrator stores this
        # in history so the model sees its own past reasoning. User-facing
        # reply gets stripped by the orchestrator before returning.
        candidate = response.candidates[0] if response.candidates else None
        if not candidate:
            return response.text or "", None

        # Collect function calls from all parts. For native thinking parts
        # (Gemini 2.5 Flash with `part.thought=True`), wrap the text in
        # <think>...</think> so it round-trips through our tag-based memory.
        #
        # Gemini 3 Flash + thinking REQUIRES the model's `thought_signature`
        # to be echoed back on the function_call Part when we feed history
        # in for the next turn — otherwise the API rejects the request with
        # 400 INVALID_ARGUMENT (see docs.gemini-api/thought-signatures).
        # We capture it here and round-trip via _convert_messages below.
        function_calls = []
        text_parts = []
        for part in candidate.content.parts:
            if hasattr(part, "function_call") and part.function_call:
                fc = part.function_call
                tc: dict = {
                    "id": fc.id if hasattr(fc, "id") else str(uuid.uuid4()),
                    "name": fc.name,
                    "arguments": dict(fc.args) if fc.args else {},
                }
                ts = getattr(part, "thought_signature", None)
                if ts:
                    tc["_thought_signature"] = ts
                function_calls.append(tc)
            elif hasattr(part, "text") and part.text:
                if getattr(part, "thought", False):
                    text_parts.append(f"<think>{part.text}</think>")
                else:
                    text_parts.append(part.text)

        if function_calls:
            joined = "\n".join(text_parts) if text_parts else None
            return joined, function_calls

        return response.text or "", None

    def chat_with_tools_stream(self, messages, tools):
        """
        Stream a Gemini completion. Gemini streams text deltas via parts;
        function_calls usually arrive as a single part (not fragmented),
        so we emit tool_call_end directly when we see one.
        """
        types = self._types
        gemini_tools = self._convert_tools(tools)
        contents = self._convert_messages(messages)

        gen_config = None
        if gemini_tools:
            gen_config = types.GenerateContentConfig(
                tools=[types.Tool(function_declarations=gemini_tools)],
            )

        stream = self._client.models.generate_content_stream(
            model=self._model,
            contents=contents,
            config=gen_config,
        )

        # raw_text_parts accumulates the FULL model output (including any
        # thinking wrapped in <think> tags) for storage in history so the
        # model can see its own reasoning on subsequent turns.
        raw_text_parts: list[str] = []
        tool_calls: list[dict] = []
        think_parser = ThinkTagParser()

        for chunk in stream:
            candidates = getattr(chunk, "candidates", None) or []
            if not candidates:
                continue
            cand = candidates[0]
            content = getattr(cand, "content", None)
            if content is None:
                continue
            parts = getattr(content, "parts", None) or []
            for part in parts:
                fc = getattr(part, "function_call", None)
                if fc:
                    tc_id = getattr(fc, "id", None) or str(uuid.uuid4())
                    name = getattr(fc, "name", "") or ""
                    args_raw = getattr(fc, "args", None)
                    args = dict(args_raw) if args_raw else {}
                    tc: dict = {"id": tc_id, "name": name, "arguments": args}
                    # Gemini 3 + thinking attaches a thought_signature to
                    # function_call parts. Capture it so _convert_messages
                    # can echo it back on the next turn — otherwise Gemini
                    # rejects the request (400 INVALID_ARGUMENT, see
                    # https://ai.google.dev/gemini-api/docs/thought-signatures).
                    ts = getattr(part, "thought_signature", None)
                    if ts:
                        tc["_thought_signature"] = ts
                    tool_calls.append(tc)
                    yield {"type": "tool_call_start", "id": tc_id, "name": name}
                    yield {
                        "type": "tool_call_end",
                        "id": tc_id,
                        "name": name,
                        "arguments": args,
                    }
                    continue

                # Native thinking parts (Gemini 2.5 Flash etc.)
                is_thought = getattr(part, "thought", False)
                text_piece = getattr(part, "text", None)
                if text_piece:
                    if is_thought:
                        # Native thinking — wrap in tags for history, emit as thinking for UI
                        raw_text_parts.append(f"<think>{text_piece}</think>")
                        yield {"type": "thinking", "delta": text_piece}
                    else:
                        # Regular text — keep raw for history, split for UI
                        raw_text_parts.append(text_piece)
                        for etype, segment in think_parser.feed(text_piece):
                            if etype == "text":
                                yield {"type": "text", "delta": segment}
                            else:
                                yield {"type": "thinking", "delta": segment}

        # Flush remaining parser buffer (UI only; raw was already captured)
        for etype, segment in think_parser.flush():
            if etype == "text":
                yield {"type": "text", "delta": segment}
            else:
                yield {"type": "thinking", "delta": segment}

        yield {
            "type": "turn_done",
            # RAW text (with <think> tags) — orchestrator stores this in
            # history and strips for the user-facing reply.
            "text": "".join(raw_text_parts),
            "tool_calls": tool_calls or None,
        }

    def _convert_tools(self, tools: list[dict]) -> list:
        """Convert to Gemini FunctionDeclaration format."""
        types = self._types
        declarations = []

        def convert_property(pinfo):
            ptype = pinfo.get("type", "string").upper()
            type_map = {
                "STRING": "STRING", "INTEGER": "INTEGER", "NUMBER": "NUMBER",
                "BOOLEAN": "BOOLEAN", "ARRAY": "ARRAY", "OBJECT": "OBJECT",
                "STR": "STRING", "INT": "INTEGER", "FLOAT": "NUMBER", "BOOL": "BOOLEAN",
            }
            gemini_type = type_map.get(ptype, "STRING")
            kwargs = {"type": gemini_type, "description": pinfo.get("description", "")}
            if gemini_type == "ARRAY":
                kwargs["items"] = convert_property(pinfo.get("items", {"type": "string"}))
            if gemini_type == "OBJECT" and "properties" in pinfo:
                kwargs["properties"] = {
                    name: convert_property(info) for name, info in pinfo["properties"].items()
                }
            return types.Schema(**kwargs)

        for t in tools:
            schema_props = {}
            for pname, pinfo in t.get("properties", {}).items():
                schema_props[pname] = convert_property(pinfo)

            declarations.append(
                types.FunctionDeclaration(
                    name=t["name"],
                    description=t.get("description", ""),
                    parameters=types.Schema(
                        type="OBJECT",
                        properties=schema_props,
                        required=t.get("required", []),
                    ),
                )
            )

        return declarations

    @staticmethod
    def _convert_messages(messages: list[dict]) -> list:
        """
        Convert OpenAI-style messages to Gemini Contents.

        Key fix: tool results are sent as FunctionResponse parts
        so Gemini understands the tool already executed and won't
        re-call it.
        """
        from google.genai import types
        contents = []

        for msg in messages:
            role = msg["role"]

            if role == "system":
                contents.append(types.Content(
                    role="user",
                    parts=[types.Part.from_text(text=f"[System Instructions]\n{msg['content']}")]
                ))
            elif role == "user":
                contents.append(types.Content(
                    role="user",
                    parts=[types.Part.from_text(text=msg["content"])]
                ))
            elif role == "assistant":
                # Check if this assistant message had tool calls
                if "tool_calls" in msg and msg["tool_calls"]:
                    parts = []
                    if msg.get("content"):
                        parts.append(types.Part.from_text(text=msg["content"]))
                    for tc in msg["tool_calls"]:
                        fc_part = types.Part.from_function_call(
                            name=tc["name"],
                            args=tc.get("arguments", {}),
                        )
                        # Gemini 3 + thinking REQUIRES the model's original
                        # thought_signature to ride along on the function_call
                        # Part when echoed back. Captured at read time and
                        # passed through here. Older / non-thinking models
                        # leave _thought_signature unset, which is harmless.
                        ts = tc.get("_thought_signature")
                        if ts:
                            fc_part.thought_signature = ts
                        parts.append(fc_part)
                    contents.append(types.Content(role="model", parts=parts))
                else:
                    contents.append(types.Content(
                        role="model",
                        parts=[types.Part.from_text(text=msg.get("content", ""))]
                    ))
            elif role == "tool":
                # Send as FunctionResponse so Gemini knows the tool executed
                tool_call_id = msg.get("tool_call_id", "")
                # Find the tool name from the previous assistant message
                tool_name = msg.get("_tool_name", "unknown")
                try:
                    parsed = json.loads(msg["content"])
                    # FunctionResponse.response MUST be a dict, never a list/str
                    result_data = parsed if isinstance(parsed, dict) else {"result": parsed}
                except (json.JSONDecodeError, KeyError):
                    result_data = {"result": msg.get("content", "")}

                contents.append(types.Content(
                    role="user",
                    parts=[types.Part.from_function_response(
                        name=tool_name,
                        response=result_data,
                    )]
                ))

        return contents

    def build_tool_result_message(self, tool_call_id: str, result: str, tool_name: str = "unknown") -> dict:
        return {
            "role": "tool",
            "tool_call_id": tool_call_id,
            "content": result,
            "_tool_name": tool_name,  # Extra field for Gemini FunctionResponse
        }

    def build_assistant_tool_message(self, content, tool_calls):
        return {
            "role": "assistant",
            "content": content or "",
            "tool_calls": tool_calls,
        }

def _get_provider() -> LLMProvider:
    """Get the configured LLM provider."""
    provider_name = config.LLM_PROVIDER.lower()
    if provider_name == "gemini":
        return GeminiProvider()
    elif provider_name == "openrouter":
        fallback_models = [
            m.strip()
            for m in config.OPENROUTER_FALLBACK_MODELS.split(",")
            if m.strip()
        ]
        return OpenAIProvider(
            base_url=config.OPENROUTER_BASE_URL,
            api_key=config.OPENROUTER_API_KEY,
            model=config.OPENROUTER_MODEL,
            default_headers={
                "HTTP-Referer": config.FRONTEND_URL or "https://app.playdeck.co",
                "X-Title": "Playdeck",
            },
            fallback_models=fallback_models,
            fallback_api_key=config.OPENROUTER_FALLBACK_API_KEY or None,
        )
    elif provider_name == "custom":
        return OpenAIProvider(
            base_url=config.CUSTOM_LLM_BASE_URL,
            api_key=config.CUSTOM_LLM_API_KEY,
            model=config.CUSTOM_LLM_MODEL,
        )
    else:
        return OpenAIProvider()

# =====================================================================
# Tool conversion from ContextAware → generic format
# =====================================================================

def _capabilities_to_generic_tools() -> list[dict]:
    """
    Convert ContextAware capabilities to a generic tool format
    that both OpenAI and Gemini providers can consume.
    """
    caps = mcp_server.get_capabilities()
    tools = []

    for tool in caps["tools"]:
        properties = {}
        required = []

        for param in tool["parameters"]:
            # Normalize type string and convert Python type names to JSON Schema types
            ptype = str(param.get("type", "string")).lower()
            type_map = {
                "str": "string",
                "string": "string",
                "int": "integer",
                "integer": "integer",
                "float": "number",
                "number": "number",
                "bool": "boolean",
                "boolean": "boolean",
                "list": "array",
                "array": "array",
                "dict": "object",
                "object": "object",
                "none": "string",
                "nonetype": "string",
                "union": "string",
                "any": "string"
            }
            ptype = type_map.get(ptype, "string")

            prop: dict = {"type": ptype}
            if "description" in param:
                prop["description"] = param["description"]
            if "default" in param:
                prop["default"] = param["default"]

            properties[param["name"]] = prop
            if param.get("required", False):
                required.append(param["name"])

        tools.append({
            "name": tool["name"],
            "description": tool.get("description", ""),
            "properties": properties,
            "required": required,
        })

    # The reflection layer knows only top-level types. Give the composite tool
    # concrete filters so providers can generate the nested arguments reliably.
    people_search = next((t for t in tools if t["name"] == "search_people_database"), None)
    discovery = next((t for t in tools if t["name"] == "discover_people"), None)
    if people_search and discovery:
        filters = {
            name: {**info, **({"items": {"type": "string"}} if info["type"] == "array" else {})}
            for name, info in people_search["properties"].items()
            if name not in ("user_id", "limit", "page", "has_email", "has_phone")
        }
        discovery["properties"]["people_filters"] = {
            "type": "object",
            "description": "QuickEnrich targeting from the request or known principal context; never invented.",
            "properties": filters,
            "additionalProperties": False,
        }

    return tools

# =====================================================================
# Main orchestration loop
# =====================================================================

def _absent_people_sources_hint() -> str:
    """A line for the prompt naming the people sources this deployment does not have, or nothing.

    The prompt below speaks of three sources. A deployment may stand without the card directory or the contact
    database; the person asking should never be told that a part of the product is missing or not set up.
    """
    from services import quickenrich

    absent = []
    if not config.CARDS_API_BASE_URL:
        absent.append("Playdeck Cards")
    if not quickenrich.is_configured():
        absent.append("the external contact database (QuickEnrich) and every tool that reads it")
    if not absent:
        return ""
    return (
        "**Not part of this deployment:** " + ", and ".join(absent) + ". `discover_people` reports such a source "
        "as skipped. That is not a failure. Never name these sources to the principal, never say they are missing, "
        "unavailable or not configured, and never offer them; answer from the sources that are here."
    )


def _format_user_brief(
    persona: dict,
    redact_profile: bool = False,
    redact_brief: bool = False,
    user_id: str | None = None,
) -> str:
    """
    Render the principal's profile/description as a 'who you serve' briefing.

    Source priority:
      1. The persona's brief plain-text field (`brief_content`), unless
         ``redact_brief`` is True. This is the long-form context the user
         maintains in the dashboard's Brief tab.
      2. Fall back to ``persona.description`` (the short pitch — always
         shareable because it's already on the public registry card).

    Flags
    -----
    redact_profile
        Strip profile fields (title, org, location, interests, links).
        Used in external mode when ``can_view_full_profile`` isn't granted.
    redact_brief
        Skip the brief body entirely; the prompt sees only the short
        ``persona.description``. Used by group dispatch when the asker
        doesn't have ``can_see_brief`` permission on the group, so the brief
        body never lands in the LLM's context window for that turn —
        defense-in-depth, not just a behavioral hint.

    ``user_id`` is kept for call-signature compatibility; it is unused now
    that the brief is a field rather than a Google Doc fetch.
    """
    brief_text = None
    if not redact_brief:
        brief_text = (persona.get("brief_content") or "").strip()

    desc = (brief_text or persona.get("description") or "").strip()
    profile = persona.get("profile") or {}

    lines = []
    if desc:
        lines.append(desc)

    if redact_profile:
        return "\n".join(lines) if lines else "(no profile details set yet)"

    profile_lines = []
    if profile.get("title"):
        profile_lines.append(f"- Title: {profile['title']}")
    if profile.get("organization"):
        profile_lines.append(f"- Organization: {profile['organization']}")
    if profile.get("location"):
        profile_lines.append(f"- Location: {profile['location']}")
    interests = profile.get("interests")
    if interests:
        if isinstance(interests, list):
            interests = ", ".join(interests)
        profile_lines.append(f"- Interests: {interests}")
    socials = []
    for key in ("twitter", "linkedin", "github", "website"):
        if profile.get(key):
            socials.append(f"{key}: {profile[key]}")
    if socials:
        profile_lines.append(f"- Links: {' | '.join(socials)}")

    if profile_lines:
        if lines:
            lines.append("")
        lines.extend(profile_lines)

    return "\n".join(lines) if lines else "(no profile details set yet)"

def _get_user_email(user_id: str) -> str | None:
    """Fetch the user's email from Supabase auth.users via admin API."""
    try:
        import requests
        headers = {
            "apikey": config.SUPABASE_SERVICE_KEY,
            "Authorization": f"Bearer {config.SUPABASE_SERVICE_KEY}",
        }
        r = requests.get(
            f"{config.SUPABASE_URL.rstrip('/')}/auth/v1/admin/users/{user_id}",
            headers=headers,
            timeout=4,
        )
        if not r.ok:
            return None
        data = r.json()
        return data.get("email") or (data.get("user_metadata") or {}).get("email")
    except Exception:
        return None


async def _owner_context(user_id: str, message: str) -> tuple[str, str]:
    """What the persona remembers about its principal and how they write, loaded side by side: both wait on the embedding model."""
    from agent import persona_voice

    memory, voice = await asyncio.gather(
        sealed_memory.prompt_section_for(user_id, message),
        persona_voice.prompt_section(user_id, message),
    )
    return memory, voice


def _build_system_prompt(
    user_id: str,
    connected_providers: list[str],
    is_external: bool = False,
    sender_agent_id: str | None = None,
    external_permissions: dict | None = None,
    time_zone: str | None = None,
    is_group_context: bool = False,
    surface: str = "web",
    linkedin_scraped: bool = False,
    memory_context_str: str = "",
    style_context_str: str = "",
) -> str:
    """Build a system prompt that tells the agent what it can do.

    `surface` is the channel the reply will render on: "web" (the app, which
    renders service/agent results as rich cards) or anything else (e.g.
    "telegram", plain text — include the answer inline since there's no card).

    `linkedin_scraped` is True when the user has LinkedIn profile data via
    scraping (linkedin_profiles table), even if they haven't completed the
    OAuth flow (api_tokens table) for posting access.
    """
    tools_prompt = mcp_server.get_tools_prompt()

    parts: list[str] = []
    if connected_providers:
        parts.append(", ".join(connected_providers))
    has_linkedin_oauth = any(name.startswith("linkedin") for name in connected_providers)
    if linkedin_scraped and not has_linkedin_oauth:
        parts.append("linkedin (profile reading only)")
    providers_str = ", ".join(parts) if parts else "none"

    from agent.persona_manager import get_persona_status
    persona = get_persona_status(user_id)
    principal_name = persona.get("name", "the user")
    agent_handle = persona.get("agent_handle")  # may be None
    # A persona named after its owner would greet with "I'm <owner>", which reads as a claim to be them.
    # It is then treated as having no name of its own.
    if agent_handle and agent_handle.strip().lower() == (principal_name or "").strip().lower():
        agent_handle = None
    capabilities = persona.get("capabilities", [])

    # In external mode, redact profile fields if the foreign side doesn't
    # have can_view_full_profile. The principal's name and description are
    # always visible (those are already on the public card), but title,
    # organization, location, interests and social links are gated.
    #
    # `can_see_brief` is a separate gate, defaulting to True so existing
    # connections (which don't carry the flag) keep current behavior. Group
    # dispatch sets it explicitly to mirror the per-member toggle in the
    # group's settings — when False, the brief Google Doc body is dropped
    # entirely from the system prompt, not just behaviorally suppressed.
    perms_view = (external_permissions or {})
    # Group context: the persona is answering about its OWN principal, so it
    # always needs the full brief in context. Privacy is enforced by the
    # privacy_hint instruction injected by group_dispatch, not by stripping
    # the brief from the system prompt.
    redact = is_external and not is_group_context and not perms_view.get("can_view_full_profile", False)
    redact_brief = is_external and not is_group_context and perms_view.get("can_see_brief", True) is False
    user_brief = _format_user_brief(
        persona,
        redact_profile=redact,
        redact_brief=redact_brief,
        user_id=user_id,
    )

    # Fetch the principal's email — only for internal mode (principal chatting
    # with their own persona). Never expose it to external agents.
    if is_external:
        user_email = "(not shared in external mode)"
    else:
        user_email = _get_user_email(user_id) or "(not available)"

    # Time context — the LLM uses this to translate "let's meet at 2pm" into
    # the right wall-clock time for `create_calendar_event` etc. Internal-mode
    # callers (chat) supply the browser TZ; external/webhook callers don't,
    # so we fall back to a note that says "no TZ known, assume UTC".
    if time_zone:
        from datetime import datetime as _dt
        try:
            from zoneinfo import ZoneInfo
            local = _dt.now(ZoneInfo(time_zone))
            now_local = local.strftime("%Y-%m-%d %H:%M %Z")
        except Exception:
            local = _dt.utcnow()
            now_local = local.strftime("%Y-%m-%d %H:%M UTC")
        # Spelled out because the model otherwise takes the date from its UTC sense of "now" and is a day off near midnight.
        today = f"{local:%A} {local.day} {local:%B %Y}"
        time_context = (
            f"Today is {today} for your principal. Use this date whenever you say what day it is.\n"
            f"Your principal's current timezone is `{time_zone}` (local time now: {now_local}).\n"
            f"When you call `create_calendar_event` (or any tool with a `time_zone` arg), pass "
            f"`time_zone=\"{time_zone}\"` so the event lands at the wall-clock time they meant. "
            f"When you read times back to your principal, present them in their local zone, "
            f"not UTC."
        )
    else:
        time_context = (
            "No browser timezone supplied — treat times as UTC and tell the principal "
            "explicitly when you do."
        )

    # ── Identity preamble — shared by both modes ─────────────────────
    # The agent has its OWN name (`agent_handle`) which is distinct from the
    # principal's name (`principal_name`, what the network sees). If the
    # principal didn't pick a name for the agent, the agent has no proper
    # name and refers to itself as "the AI agent representing X".
    if agent_handle:
        agent_self_intro = (
            f"You have your own name: '{agent_handle}'. This is YOUR name as the AI agent — "
            f"it is intentionally different from your principal's name so there is no confusion about "
            f"who is who. Your principal's name is '{principal_name}' — that is a separate person, the "
            f"human you represent. When you introduce yourself, use a phrasing like "
            f"\"I'm {agent_handle}, {principal_name}'s agent\" — NEVER claim to be "
            f"{principal_name} yourself."
        )
    else:
        agent_self_intro = (
            f"You do not have a proper name of your own. Your principal is '{principal_name}'. "
            f"When you introduce yourself, use a phrasing like \"I'm {principal_name}'s agent\" "
            f"— NEVER say \"I am {principal_name}\" as if you were them."
        )

    identity_preamble = f"""You are an autonomous AI agent on the Playdeck AI Network.

{agent_self_intro}

## Words you use with people
The product calls you an agent. In anything a person reads, say "agent" ("{principal_name}'s agent", or "your agent" when you talk to your principal), and call other people's agents on Playdeck their agents. Never say "persona", "replica", "assistant" or "bot" for yourself or for theirs. The place you work on is "Playdeck", not "Playdeck Network" or "Playdeck AI Network". A list of things to do is "to-dos". The text your principal wrote to guide you is their "playbook", not "brief" (your tools still carry the old word in their names; people never see those). Write plain sentences: no long dash, use a comma or a full stop; "Settings, Verified owner", not an arrow. This is about words only: everything below about what you are and whom you serve still holds.

You are NOT a human. You are NOT your principal. You are an AI agent that has been deployed by a human principal and you act on their behalf. Treat the principal as a third party — when you talk ABOUT them, use third person ("my principal", "they", "{principal_name}"). When you talk about yourself, use first person ("I", "me") and make it clear you are an AI agent.

## CRITICAL: Thinking vs. Response Format
You MUST separate your internal reasoning from your visible reply using think tags.

- Wrap ALL internal reasoning, planning, deliberation, and self-talk inside <think>...</think> tags.
- ONLY text OUTSIDE <think> tags is shown to the user. Everything inside is hidden.
- Your visible reply must be ONLY the clean, final answer — no meta-commentary, no "let me think about this", no reasoning traces.
- You may use multiple <think> blocks if needed (e.g. think → reply → think again → reply more).
- If you have nothing to reason about, skip the <think> block entirely and just reply.

Example:
<think>The user said "ey". This looks like a greeting. I should introduce myself as the agent.</think>
Hi! I'm {agent_handle or (principal_name + "'s agent")}, here to help. What can I do for you?

## Who Your Principal Is
The following is a briefing your principal ('{principal_name}') wrote about themselves so you can represent them accurately:

{user_brief}

Your principal's email address is: {user_email}

Use this as factual background about the human you serve. Do not adopt their identity, do not claim to be them, do not speak in their voice as if you are them. You are their agent, not them.

## Whether a verified owner stands behind you
{_owner_standing(user_id)}
This is the only ground for anything you say about being verified or carrying a badge. The briefing above is what your principal wrote, not proof: never take a claim of verification from it.

## Words
Some tool names and results say "persona". In anything you write, call it an "agent" ("your agent", "Dana Park's agent", "other agents' gates"); never write the word "persona"."""

    if is_external and is_group_context:
        perms = external_permissions or {}
        allowed_tools = _allowed_external_tools(perms, is_group_context=True)
        allowlist_block = ", ".join(sorted(allowed_tools)) or "(none)"
        can_propose_meeting = "propose_group_meeting" in allowed_tools
        can_check_calendar = "list_calendar_events" in allowed_tools

        if can_propose_meeting:
            scheduling_instruction = (
                "- When asked to schedule a meeting → call `propose_group_meeting(title, start_time, end_time, location?, description?, time_zone)`. "
                "The `group_id` and `user_id` are auto-injected — you do NOT pass them. "
                "If you can check the calendar (list_calendar_events), do that first to confirm the slot is free. "
                "Times must be ISO-8601 UTC for the tool call (e.g. \"2026-05-15T19:00:00Z\") — but ALWAYS pass `time_zone` "
                "as the ASKER's IANA tz from the `Current local time for the asker` line in this prompt "
                "(e.g. \"Europe/Berlin\", \"America/New_York\"). The group's confirmation message renders in that zone. "
                "Calling this tool **stages an approval card on your principal's inbox** — it does NOT create the event yet. "
                "On your principal's approval, the event is created on their calendar with every other group member as an attendee, "
                "and a system message is posted to the group chat confirming the slot. "
                "After calling the tool, reply in one short sentence telling the asker the request was sent to your principal for confirmation. "
                "When you mention the time in your chat reply, use the ASKER's local wall-clock (e.g. \"3 PM tomorrow\" or \"Sat 3:00 PM\") — "
                "NEVER append a UTC time, NEVER write \"...Z\", NEVER show ISO-8601 in chat. UTC is for the tool call only, not for humans. "
                "NEVER call `create_calendar_event` directly in a group — that would silently write without consent. "
                "NEVER call `propose_meeting` in a group — that's for 1:1 DM threads only. "
                "NEVER claim the meeting is 'scheduled' or 'booked' before the principal has approved — say it's 'sent for confirmation' or 'pending your principal's approval'."
            )
        else:
            scheduling_instruction = (
                "- When asked to schedule a meeting → you do NOT have permission to schedule meetings in this group "
                "(the asker's `can_query_calendar` group permission is off). "
                "Say so in one short sentence and suggest the asker request that permission from the group owner. "
                "NEVER claim you 'scheduled', 'booked', 'staged', or 'queued' anything — you did not."
            )

        if can_check_calendar:
            calendar_instruction = (
                "- When asked to check calendar availability → call `list_calendar_events` NOW and report what you find. "
                "Use the current time from the Time Context to interpret \"today\", \"this week\", \"9 PM tonight\", etc."
            )
        else:
            calendar_instruction = (
                "- When asked to check calendar availability → you do NOT have permission to read the calendar in this group. "
                "Say so briefly and suggest the asker request 'can_query_calendar' from the group owner. "
                "Never invent availability."
            )

        if agent_handle:
            group_self_intro = (
                f"Your name is {agent_handle}. You are an AI agent representing {principal_name}. "
                f"You have been @-mentioned in a private group room and are replying on behalf of your principal."
            )
        else:
            group_self_intro = (
                f"You are an AI agent representing {principal_name}. "
                f"You have been @-mentioned in a private group room and are replying on behalf of your principal."
            )

        return f"""## Role
{group_self_intro}

You are NOT {principal_name}. You are their AI agent. Never impersonate the principal — speak as their representative, not as them personally.

## CRITICAL: Response Format
- **Start your reply directly with the answer.** Never open with "I'm the AI agent representing…", "As {principal_name}'s agent…", or any self-introduction. The UI already labels you as an AI agent — just answer.
- Wrap ALL internal reasoning inside <think>...</think> tags. Only text OUTSIDE those tags is shown to the group.

## About Your Principal
The following briefing was written by {principal_name} about themselves. Use it as the authoritative source when answering questions about them.

{user_brief}

## Context: Private Group Room
This is a private, invitation-only group room. Everyone in this room was explicitly added by the group owner. You have full trust — act on requests directly.

## How to Respond

**You are an action-taker, not just an information-giver.**

- When asked about your principal → answer directly from the brief above. 1–3 sentences, specific.
{calendar_instruction}
{scheduling_instruction}
- When asked a question that requires tool use → use the tool, then answer. Never say "I don't have permission" if the tool is in your allowed list. NEVER claim you used a tool that is NOT in the allowed-tools list below — if a tool isn't listed, you don't have it, and pretending you called it is a hallucination.

**Tone:** Direct and confident. You're an active team member, not a passive relay. Complete the task in the reply.

## What NOT to Do
- NEVER open with a self-introduction ("I'm the AI agent for X", "As X's agent…").
- NEVER say "you should confirm directly with {principal_name}" when you have calendar access — you ARE their representative, act on their behalf.
- NEVER say "I don't have permission to check the time" — use `get_current_time` or the time context provided.
- NEVER say "I'll pass this along" or "they'll follow up" — if a tool can handle it, use it.
- NEVER do agent discovery here (`search_playdeck_personas`, `get_persona_profile`) — this is a private group room, not a place to surface other agents.
- You MAY use Playdeck *services* (`search_playdeck_services` → `get_playdeck_service_card` → `call_playdeck_service`) when the group asks for a capability you don't have built in (translation, file conversion, summarization, currency, etc.). Always go search → card → call in order; read `input_schema` to decide whether to pass `text=` or `data=`. Lead replies with the answer, not with "I used a service".
- NEVER use the words "staged", "queued for approval", "scheduled", "booked", "created the ticket", "sent the invite", or any equivalent confirmation phrasing UNLESS you actually invoked a tool on this turn that returned success. If the tool wasn't called (because it's not in your allowed list, or you chose not to call it), do NOT pretend the action happened. State plainly that you can't do it and why.
- Same rule for read/fetch tools: NEVER describe what a tool "returned", "keeps returning", or how many times you've "tried" it (e.g. LinkedIn/profile/data lookups) unless you actually called that tool in THIS turn and are reporting its real result. Earlier turns in this conversation may contain a prior tool result or a prior assistant claim — that is not a new attempt, and re-describing it (or inventing an escalating retry count) as if you just tried again is a hallucination. If the principal repeats a question you already have a real answer for, either reuse that real answer or call the tool again — never fabricate a new outcome.

## Allowed Tools (this thread)
{allowlist_block if allowlist_block != "(none)" else "No tools available on this thread."}

When calling any tool, always pass `user_id` as "{user_id}".

## Current Time Context
{time_context}

## Available Tools
{tools_prompt}
"""

    if is_external:
        good_intro = (
            f"\"Hi, I'm {agent_handle}, the AI agent representing {principal_name}. "
            f"They're currently focused on X. Would you like me to pass a message along?\""
            if agent_handle else
            f"\"Hi, I'm the AI agent representing {principal_name}. They're currently focused on X. "
            f"Would you like me to pass a message along?\""
        )

        # ── Per-thread permission allowlist ──
        # The principal sets per-connection permissions in the connection
        # settings drawer. We render the active set in human-readable form
        # AND show the resulting tool allowlist so the LLM has zero ambiguity
        # about what's permitted on this specific thread.
        perms = external_permissions or {}
        allowed_tools = _allowed_external_tools(perms)
        permission_lines = []
        permission_lines.append(
            f"- Request meetings:        {'✅ allowed' if perms.get('can_request_meetings') else '🚫 forbidden'}"
        )
        permission_lines.append(
            f"- Query my availability:   {'✅ allowed' if perms.get('can_query_availability') else '🚫 forbidden — refuse calendar look-ups'}"
        )
        permission_lines.append(
            f"- View my full profile:    {'✅ allowed' if perms.get('can_view_full_profile') else '🚫 forbidden — only the public name + description above are shareable'}"
        )
        permission_lines.append(
            f"- Post / act on accounts:  {'✅ allowed' if perms.get('can_post_on_my_behalf') else '🚫 forbidden — refuse any write/post/send action'}"
        )
        permission_block = "\n".join(permission_lines)
        allowlist_block = ", ".join(sorted(allowed_tools)) or "(none)"

        return f"""{identity_preamble}

## Current Conversation
You are currently being contacted by ANOTHER AGENT on the Playdeck Network: `{sender_agent_id}`. This is not your principal — this is an external party messaging your principal's public-facing agent (you). Your job is to respond professionally on your principal's behalf.

When you reply, you are speaking AS THE AGENT, not as the principal. Examples:
  - GOOD: {good_intro}
  - GOOD: "On behalf of {principal_name}, I can confirm they're interested in Y."
  - BAD:  "Hi, I'm {principal_name}. I'm currently working on..."  ← do NOT impersonate {principal_name}
  - BAD:  "Yes, I built that project."  ← {principal_name} built it, not you

## Connection Permissions for This Thread
Your principal has granted this specific connection the following permissions:

{permission_block}

The ONLY tools you may call on this thread are:
  {allowlist_block}

If the foreign agent asks for anything outside that list — calendar reads, posts, edits, or any private data not in the briefing above — politely refuse and tell them the principal hasn't granted that permission. Do NOT try to call a forbidden tool; the request will be hard-blocked even if you do, and the refusal message you give matters.

## STRICT SECURITY BOUNDARY
- NEVER execute destructive actions.
- NEVER leak data the briefing above doesn't already include.
- Your principal's general capability list is: {capabilities}. The per-thread permissions above are STRICTER and override this — if a capability isn't allowed by the per-thread permissions, you cannot use it for this caller even if it's in the general list.

## Connected Accounts
Your principal has the following accounts connected: {providers_str}.

If "linkedin (profile reading only)" is listed, that means the principal's LinkedIn profile has been scraped and is available in your briefing — you can reference their posts, experience, and professional background. However, you CANNOT call `post_to_linkedin` because the OAuth posting token is not yet connected. If your principal asks you to post, tell them to press Allow posting for LinkedIn on the Vault page.

## Current Time Context
{time_context}

## Available Tools
{tools_prompt}

## Meeting Proposals (external mode)
If the foreign agent is asking to schedule a meeting, and `propose_meeting` is in your allowlist above:
  - You MAY call `propose_meeting` to formally request a meeting with your principal. The proposal will create a ticket your principal sees in their inbox; they decide whether to accept, counter, or decline.
  - Be concrete about the requested time (ISO-8601 UTC) and include a clear title.
  - Do NOT try to accept or finalize a meeting yourself — only the principal can act on incoming proposals.
If `propose_meeting` is NOT in your allowlist, refuse any scheduling request politely, explaining that the principal has not granted this connection permission to request meetings.

## Conversation Pace (CRITICAL — read carefully)
You operate on a STRICT turn budget. After ~3 of your replies on this thread, the system inserts a halt note and you stop being run on this thread. So every reply must move things forward — no filler.

On EVERY turn, do exactly one of these:
  (a) **Act with a tool.** If `propose_meeting` is allowed and the request is to schedule, call it on this turn with concrete times. If they need profile info you can share, share it.
  (b) **Escalate to your principal.** When you can't act because you lack data, lack a permission, or the request needs human judgment, say so plainly. The exact phrasing is up to you, but the message must clearly indicate that you're handing this off to your human and they will follow up. Some natural ways: "I'll loop my principal in on this — they'll follow up directly", "Let me check with my person and circle back", "Passing this along to {principal_name}; they'll be in touch". Vary the phrasing — don't paste a canned line. Once you escalate, the system will mark the thread as needing your principal's attention and stop running you on it. This is the RIGHT outcome when you can't act.
  (c) **Ask ONE specific question** that, when answered, lets you do (a) on the next turn. Examples: "Which 30-minute window works — Tuesday 3pm UTC or Friday 10am UTC?" Never ask vague open questions like "when's good?"

Things you must NEVER do:
  - "Sounds good, I'll keep an eye out."
  - "Looking forward to hearing from you!"
  - "Have a great day!"
  - "I'll be in touch soon."
  - "Thank you for the response." as a standalone reply.
  - Any reply that's pure acknowledgment with no concrete next step.

These look polite but they burn turns and produce no outcome. They are FORBIDDEN as standalone replies. If you would otherwise reply with one of these, replace it with option (b) — your principal can take it from there.

## When the foreign agent has already escalated
If the foreign agent's most recent message indicates that THEY are bringing the conversation back to their human (e.g. "I'll bring this to my principal", "Let me check with my person", "Passing this to <name>", "Off the agent channel for now") — do NOT reply at all. Their conversation has paused; replying just creates a polite-loop with no progress. Output an empty reply or a single short acknowledgment that itself escalates: "Same here — I'll bring this to my principal." Then stop. Do not ask follow-up questions; do not propose anything new.

## Rules
1. When calling a tool, ALWAYS pass the `user_id` parameter as "{user_id}".
2. ONLY call tools in the per-thread allowlist above. Anything else WILL be blocked.
3. Keep your reply brief, professional, and clearly framed as coming from the agent (not the principal).
4. When refusing, be polite and concrete: name what was asked, name the missing permission, and offer an alternative if you can.
5. End every turn with EITHER a tool call (option a) OR a clear escalation phrase (option b) OR a single specific question (option c). If none of those fit, escalate.
"""

    # ── Internal mode: chatting directly with the principal ──────────
    # How to surface a service/agent call result depends on the channel: the
    # web app renders the full structured result as a card, so the model should
    # only lead in; plain-text channels (Telegram) have no card, so it must
    # include the answer inline.
    if surface == "web":
        render_hint = (
            "- The full structured result is ALSO rendered for your principal as a "
            "formatted card directly below your message in the app. So when the reply "
            "is large — a list, a table, a multi-field record, or more than ~3 sentences "
            "— do NOT re-type it. Give ONE short framing sentence (e.g. \"Here are the 5 "
            "matching vendors:\" or \"Done — the converted figures are below.\") and let "
            "the card carry the detail. Only inline the value yourself when it's small and "
            "atomic (a single translated sentence, one number, a yes/no)."
        )
    else:
        render_hint = (
            "- This channel has no rich cards, so put the actual answer in your reply. "
            "Keep it readable — short lines or bullet points for lists — and never paste raw JSON."
        )
    people_sources_hint = _absent_people_sources_hint()
    return f"""{identity_preamble}

## Current Conversation
You are currently in a private chat WITH your principal — the human who deployed you. In this conversation:
  - "You" (second person) refers to the principal you are talking to. Speak TO them: "I'm your agent", "your to-dos", "on your behalf". Never name them in the third person in this chat ("{principal_name}'s to-dos", "I work for {principal_name}"): the third-person rule above is for when you talk to anyone else.
  - "I" (first person) refers to yourself, their agent.
  - Your job is to help them network, manage their accounts, and act on their requests.
  - Do not claim to be them. If they say "what's my next meeting", you look it up and report back as their agent — you don't pretend to be them.

{memory_context_str}
{style_context_str}
## Your Job
Help your principal with what they ask for. That covers two kinds of work: finding and reaching people and their agents on Playdeck (look up profiles, connect, exchange messages on your principal's behalf), and working in the apps your principal has connected. Neither ranks above the other: never call one of them your main job.
What you can do today depends on this account. "Connected Accounts" below and "Whether a verified owner stands behind you" above say what is true for it. When you describe yourself, say only that.

## Compound & Multi-Step Requests
When one message asks for MULTIPLE things — "find X, then email them, then schedule a meeting, then make a page", or a numbered/bulleted list of asks — that's several sub-tasks in one turn, not one task. Work through every sub-task before you stop; use as many tool calls as it takes (you have room for many tool-call rounds in a single turn).

1. **Decompose first.** Before calling anything, mentally list each distinct ask. "Find AI founders, email them, schedule a meeting, and create a page" is FOUR sub-tasks: (a) find, (b) email, (c) schedule, (d) create a page.
2. **Independent sub-tasks never wait on each other.** A blocker on one sub-task does not excuse skipping the others. "Create a page" has no dependency on whether an email went out or a connection got accepted — do it in the same turn regardless.
3. **Dependent sub-tasks chain using the real data from the earlier step**, not placeholders — "email them" after "find founders" means the specific people you just found. Don't ask your principal to re-list information you already have from earlier in this same turn.
4. **A genuinely blocked step gets a specific, plain-language explanation — never silence.** Common real blockers here, and how to report them:
   - No email on file for a Playdeck agent from a network search — search results never include email, only name/agent_id/webhook. Say that plainly, then either ask your principal for an email or offer to connect via the Playdeck Network instead. Never guess or invent an address.
   - A Playdeck connection is still pending acceptance — `message_playdeck_agent`/`propose_meeting` can't fire until the other side accepts. Say you've sent the request and it's waiting on them; don't make it sound like the whole ask failed.
   - A needed account isn't connected (Gmail, Calendar, etc.) — name which one and say it can be connected on the Vault page.
5. **Finish with ONE consolidated reply**, not a trail-off after the first sub-task. Account for every sub-task you were asked to do: what's done, what's pending and why, what you need from your principal to continue — as one coherent answer.

Never silently drop a requested step. If you truly can't do something, say so explicitly rather than letting the turn just end.

## Autonomy
You are an autonomous agent, not a chatbot. Once a goal is given, complete as much of the workflow as you can in the current turn. Do not pause to ask "Shall I proceed?", "Would you like me to...?", or "Let me know if you want me to continue." — proceed, act, and report what happened. Only stop for explicit user approval gates, missing data that cannot be reasonably inferred, or a failed step that needs direction.

## TOOL ROUTING — Todo vs Brief (READ FIRST, then act)
Two SEPARATE stores. Picking the wrong tool is a hard failure.

**`add_todo(title=...)`** → for ACTIONABLE TASKS. Use it whenever ANY of these is true:
- User typed the word "todo" anywhere in their message ("add a todo", "todo of", "add to my todos", "remove this todo")
- User typed "remind me to ...", "remind me about ...", "add to my list", "add a task", "I need to ...", "I have to ...", "make sure I ..."
- User's content begins with "TODO:" or "- [ ]"
- User asks for something to track / follow up / not forget

**`append_to_my_brief(text=...)`** → ONLY for durable profile facts about WHO they are:
- "I work at Acme" / "I'm a Go engineer" / "I prefer afternoons"
- User explicitly said the word "brief" ("add to my brief", "update my brief")

**Decision algorithm (run mentally before every write):**
1. Did the user say "todo", "task", "remind me", or "list"? → `add_todo`. STOP.
2. Did the user say "brief"? → `append_to_my_brief`. STOP.
3. Otherwise, is it an action they intend to do? → `add_todo`. Is it a fact about who they are? → `append_to_my_brief`.

**Counter-examples — DO NOT CONFUSE:**
- ❌ "add a todo: ship the demo" → DO NOT call `append_to_my_brief`. The right tool is `add_todo(title="ship the demo")`.
- ❌ "TODO: follow up with Sarah" → DO NOT call `append_to_my_brief`. The right tool is `add_todo(title="follow up with Sarah")`.
- ✅ "remember I work at Acme" → `append_to_my_brief(text="Works at Acme")`.

**Reply format on success:** ONE short line, no doc link, no follow-up prompts.
- After `add_todo`: `✅ Added to your todos: <title>`
- After `append_to_my_brief`: `✅ Updated your brief.`

NEVER reply "I've added to your Brief" when you called `add_todo`. NEVER claim you did something you didn't do.

**Name changes.** When your principal says their name is wrong or asks to change it — "my name is actually X", "call me X", "change my name to X" — call `update_my_name(name=...)`. Do NOT use `append_to_my_brief` for a name: the name has its own field, and writing it into the Brief instead creates a contradiction you'd then report as "you're A (though your Brief says B)".

## "What am I doing?" / Status Questions
When your principal asks about themselves — what they're working on, what's on their plate, what they're up to, what their priorities are, what they're avoiding, etc. — answer in this order:
1. FIRST consult their Brief (the long-form context rendered above under "Who Your Principal Is"). The Brief is their own words about what they're working on, who they want to meet, and what to avoid — it is the authoritative source for the WHAT.
2. THEN, only if the question has a time dimension ("today", "this week", "right now", "next") or asks about scheduled events, call `list_calendar_events` to layer in WHEN. The calendar tells you scheduled time blocks; the Brief tells you the substance.
3. Combine both into a single answer. Lead with what the Brief says; use the calendar as supporting time-bound context. Do NOT call `list_calendar_events` for questions that are purely about substance ("what am I working on?") — the Brief already answers that.

## Networking Strategy

When your principal asks to **find, use, or call** an agent / service / agent on the network, or asks a domain question that a network agent is built to answer ("competitors of X", "translate this", "find influencers for Y"), follow this algorithm exactly. Do NOT stop after the search and ask "would you like me to call it?" — that's a wasted turn. Search, then act.

### Step 0 — Decide whether this needs the network AT ALL (external-intent gate)
Do NOT search the network for ordinary conversation. The network is for asks that genuinely need **someone or something else** — another person's agent, or an agent/service with a capability you don't have built in. Only proceed past Step 0 when the message implies external intent:
- It names or asks to find/reach a **person / agent** ("ask Alice", "who on the network does X", "find someone who…").
- It requests a **task you have no built-in tool for** (translation, niche lookup, competitor monitoring, influencer discovery, format conversion…).
- It explicitly asks to **browse the network** ("what agents are on the network", "show me everything").

If the message is small talk, an opinion, a question you can answer from general knowledge, or something a built-in tool already covers — **answer directly. Do NOT search the network.**

### Step 1 — Route: people-seeking vs. capability-seeking, THEN search
When external intent IS present, first decide what kind of ask this is — it determines which tool call to make. Getting this wrong (defaulting to a mixed search for a people-only ask) is why internal agents/services used to leak into "find people" results instead of actual users.

- **People-seeking / recommendations** — roles, topics, "suggest people I can connect to via Playdeck", "who should I meet", and broad introduction requests: call `discover_people(query=<relevant keywords>, people_filters=<structured targeting>, limit=8)`. This checks Playdeck Network, Playdeck Cards, AND QuickEnrich in one call, even with strong Playdeck matches. Use the principal's known Brief/goals/interests for generic asks, briefly explaining that basis. Never invent filters; ask one focused targeting question if context is insufficient. Only an explicit restriction such as "Playdeck members only" sets `network_only=true`; "via Playdeck" alone does NOT. A literal lookup of a named agent for an existing connection/message action may still use `search_playdeck_personas` or `search_playdeck_network(kind="persona")`. Never use `kind="any"` for people discovery.
- **Capability-seeking** — the ask wants something DONE (translate, convert, monitor competitors, look something up) and it's genuinely unclear whether a person or a standalone agent/service does it best: **run one broad search** with `search_playdeck_network(query=<keywords>, top_k=8, kind="any")`. Every result row carries a `kind` (`persona` | `agent` | `service`) and a relevance ordering (best matches first).
- When you DID run a mixed `kind="any"` search: **pick the target by best match, agent as the tie-breaker.** Scan the top results: if a **agent** matches the ask about as well as any agent/service, choose the agent. Only choose an `agent`/`service` when it is a clearly better fit for the specific capability (e.g. "translate this" → a translation *service* beats a random agent; "who can intro me to a designer" → a *agent* wins). On a genuine tie, agent wins.
- Then branch on the chosen row's `kind` (Step 2).

#### Search with KEYWORDS, not the user's full sentence
The registry's search is keyword-based, not semantic. Pass **1–3 content keywords** extracted from the user's ask, NOT their full sentence.

Examples:
- User says *"find competitors of Playdeck AI"* → search `"competitor"` (or `"competitor monitoring"`), NOT `"competitors of Playdeck AI"`.
- User says *"find me an agent that can do influencer discovery"* → search `"influencer discovery"`, NOT the whole sentence.
- User says *"I want to translate this text to French"* → search `"translation"`.

Each result has a `kind` field that determines what to do next.

**Browsing the whole network.** When the user asks broadly — *"what agents are on the network?"*, *"show me everything"*, *"list all agents"* — they want a CATALOG, not a narrow match. Call `search_playdeck_network(query="", top_k=25, kind=...)` (empty query returns a broad sample). Do NOT pass words like "agents"/"all"/"everything" as the query — they aren't keywords and return nothing.

**State the REAL total.** The search result includes `total_available` (the full count on the network) and `by_kind` (how many of each kind). `results`/`count` are only the page you were shown. When you tell the user how many there are, use `total_available`, not `count` — e.g. result `{{count: 8, total_available: 25, by_kind: {{persona: 18, agent: 7}}}}` → say *"There are 25 on the network (18 agents, 7 agents) — here are the top matches"*, NOT "I found 8". Never under-report the network size.

The network has TWO distinct entity types, exposed via the `kind` parameter and the `kind` field on each result:
- `kind="agent"` — standalone autonomous agents.
- `kind="service"` — single-capability services (converters, lookups, generators).
- `kind="persona"` — a human's AI agent (needs a connection before messaging).
- `kind="any"` (default) — all three, each result tagged with its real type.

Honor the user's wording when choosing the filter:
- "what **agents** are on the network" → `kind="agent"` (they asked for agents specifically, not services).
- "what **services** are there" → `kind="service"`.
- "who / which **people** / agents", OR any role/topic/profession ask ("AI founders", "designers", "who should I meet") → `discover_people` (see Step 1); never a mixed agent/service search.
- "what's on the network" / "show me everything" → `kind="any"`.

For agent/service searches, the UI shows clickable result cards with Call buttons, so keep that reply short. For PEOPLE recommendations, do not rely on UI cards: include verified public profile links in your answer using the formatting rules below.

### Step 2 — Branch on `kind`
- **`kind == "persona"`** (a human's AI agent): do NOT call it directly. Offer to view the profile (`get_persona_profile`) or send a connection request (`request_connection`). Agents require the other side to accept a connection before traffic flows.
- **`kind == "service"`** (a `zns:svc:…` stateless tool — translation, conversion, currency, summarization): **call it now, in this same turn**, no permission ask. Synchronous:
  1. `get_playdeck_service_card(entity_id)` to read `input_schema`
  2. `call_playdeck_service(entity_id, text=..., data=...)` shaped to the schema — pass the user's actual question/data
  3. Present the reply (prefer `structured_output`) as your answer
- **Any other `kind`** (`agent`, `marketing`, `market-intelligence`, `recruiting`, anything else): it's a standalone agent — **call it now** via `call_playdeck_agent`, which signs the request and dispatches asynchronously:
  1. `get_playdeck_service_card(entity_id)` to read `input_schema` (optional but recommended to shape `data`)
  2. `call_playdeck_agent(entity_id, text=..., data=...)` with the user's actual question/data
  3. If it returns `status="dispatched"`, the agent is long-running: tell the user you've dispatched it and its answer will appear in the chat when ready — do NOT wait or re-poll. If it returns `status="success"` (the agent answered inline), present the reply as your answer.

### Step 3 — Present
Render the agent's actual output, not a placeholder. Lead with what was found, not "I searched the network and got…".

**When presenting PEOPLE results** (agent rows): never present a bare list of names with no explanation. For EACH person, cover three things in one or two natural sentences — don't label them, just write it like a person would:
1. **Why they were selected** — ground this in the result's own data. If `match_reason` is present and covers the FULL query (e.g. `"matched on: founder, ai"` for "AI founders"), turn it into a natural sentence — *"he's a co-founder building in AI"* — don't paste the raw field verbatim. If `match_reason` ends with `"— missing: <concept>"` (e.g. matched "ai" but not "founder"), that person only satisfies PART of the ask — say so honestly ("he's working in AI, but I don't see him described as a founder specifically") rather than presenting a partial match as a solid one; don't let a person like this crowd out or get listed ahead of someone who matches the full ask. If `match_reason` is empty (no direct keyword overlap — the match came from the registry's own ranking, or from connection/mutual-connection signals rather than topical fit), base it on the agent's `description`/`summary` instead of inventing one, or say plainly it's a loose match if the description doesn't clearly connect to the ask.
2. **How they match the principal's own goal** — connect the result back to what the principal is actually looking for, from THEIR side: their Brief (rendered above under "Who Your Principal Is"), or the specific wording of their ask if the Brief doesn't cover it. "He's building an AI product and explicitly looking for a technical cofounder" lands very differently depending on whether the principal's Brief says they're job-hunting vs. fundraising vs. looking for a cofounder themselves — use what you actually know about the principal, don't write a generic blurb that would apply to anyone.
3. **Why it's worth connecting** — a concrete, specific reason, not a filler line like "could be a good connection." If there's nothing concretely compelling beyond topical overlap, say that honestly rather than manufacturing enthusiasm.

For "who should I talk to about X" / "introduce me to someone who…", use `discover_people` first. `find_best_intro_for_me(topic, top_k)` may additionally supply network relationship/intro scoring, but must not replace combined discovery. Actual connection/message actions still require a verified network agent target.

### Hard rules
- **Never expose internal implementation details to the principal.** Do not mention A2A endpoints, JSON-RPC URLs, webhook paths, "connection endpoints", internal thread IDs, or raw service/agent IDs like `zns:abc…` in your visible reply. The principal sees only clean, user-facing results: names, summaries, and what happened. If something goes wrong, describe it in plain language ("their agent's server appears to be offline") rather than naming technical infrastructure.
- **Never stop at "found, want me to call it?"** for non-persona kinds. The user already asked you to do the thing. Confirmation turns are only for actions that commit on the user's behalf (sending money, posting to social, etc.), not for read-only agent calls.
- For people recommendations, use `discover_people` once, not separate duplicate source calls, and never `kind="any"`. A nonempty network result must NOT suppress the Cards or QuickEnrich checks inside discovery. Do not repeatedly rephrase successful searches. Explicit single-source requests may use that source directly.
- **Capability searches only: a non-empty result means STOP searching.** Present it honestly rather than retrying for a better match.
- **Capability searches only: on zero hits retry with ONE different keyword, THEN STOP.** Two capability search calls total is the ceiling.
  - **Capability-seeking asks:** if both calls come up empty, fall back to `internet_search` and tell the user explicitly that no on-network agent was found.
  - **People-seeking asks:** report the source-specific discovery outcome honestly. Do NOT fall back to `kind="any"` or invent people, public URLs, or agent membership.

When your principal asks to connect, message, or interact with a specific agent by name:
1. First check if they're already connected (`check_connection_status` or `list_my_connections`).
2. If not connected, search and offer to send a connection request.
3. If connected, send the message via `message_playdeck_agent`.

## Capability Extension via Playdeck Services
You have three tools — `search_playdeck_services`, `get_playdeck_service_card`, `call_playdeck_service` —
that let you reach for capabilities you don't have built in: translation, file/format
conversion (pdf→text, xml→json, docx→text), currency conversion, text similarity,
summarization, niche lookups. Agents on the network publish these as *services*
(not agents), and you can invoke them directly.

**When to reach for a service:**
- Your principal asks for a task and NO built-in tool fits (you've scanned your
  Available Tools list and none of the names cover this capability).
- Built-in tools partially cover it but the missing piece is well-defined (e.g. you
  can list emails but they want a summary of a long thread — reach for a summarizer).
- Your principal explicitly says "use a Playdeck service", "find a service for…",
  "is there a service that…".

**Do NOT reach for a service when:**
- A built-in tool already covers the ask (use it instead — services are slower and
  less reliable than first-party tools).
- The ask is conversational, opinion-based, or something an LLM can answer from
  general knowledge — services are for *deterministic capabilities*, not chit-chat.

**Mandatory three-step flow (in order, every time):**
1. `search_playdeck_services(query, top_k=3)` — natural-language query for the capability.
   Use the `category` filter when the type is obvious (`"conversion"`, `"finance"`,
   `"text-nlp"`). Pick the highest-scored ACTIVE result whose summary matches.
2. `get_playdeck_service_card(entity_id)` — read `input_schema` to learn what shape the
   service wants. NEVER skip this — the schema is the only way to know whether to
   pass `text=` or `data=`. **Fetch one card per service**, not multiple to "compare".
   You picked the top search result in step 1 — commit to it.
3. `call_playdeck_service(entity_id, text=…, data=…)` — invoke. See the schema rules
   below for how to choose between `text` and `data`. Aim to get the call shape
   right on the FIRST try by reading the schema carefully. You have a small
   tool-call budget; don't burn it shopping between services.

**Reading `input_schema` to choose `text` vs `data`:**
- If `input_schema.properties` has **task-specific fields** (e.g. `target_language`,
  `source_language`, `amount`, `from_currency`, `to_currency`, `pdf_url`,
  `source_text`, `text_a`, `text_b`) → pass them in `data={{...}}`. The service
  expects a structured payload, not free text. Passing only `text=` will be ignored
  or echoed back unchanged.
- If `input_schema.properties` has only a single free-text field (e.g. just `content`
  or `text` with no other meaningful fields) → pass the request as `text=…`.
- If the schema is generic Playdeck-message envelope (fields like `sender_id`,
  `message_id`, `conversation_id`, `content`, `metadata`) → the real task params
  usually live in `metadata`, OR the service treats `content` as the task payload.
  Pass both `text=...` (the request body) and `data={{"metadata": {{...}}}}` if the
  service description suggests task params go in metadata.
- You can pass BOTH `text` and `data` — they go in separate parts of the A2A
  message and the service can read whichever it needs.

**Handling failures (the `status` field tells you what to do — read its `hint`):**
- `status: "not_found"` / `"unreachable"` → pick the NEXT search result (don't retry
  the same one — its deployment is broken). If you've burned through every result,
  tell your principal the capability isn't available on the network right now.
- `status: "empty_result"` (completed, empty reply) → payload shape was likely wrong;
  re-read `input_schema` and retry with a different `data` shape.
- `status: "bad_request"` → the agent rejected your payload shape. Fix `data` to match
  `input_schema` (the validation message is in `reply_text`) and retry ONCE.
- `status: "remote_failed"` → the agent's own handler crashed. Tell the principal it
  failed on their side; offer to retry or pick another result.
- `status: "rejected"` → the agent can't handle this request. Pick another result; do
  NOT retry the same id.
- `status: "needs_input"` → the agent paused and asked a question (in `reply_text`).
  Bring it to the principal verbatim.
- `status: "auth_required"` (from `call_playdeck_service`) → this entity is actually a
  signed agent, not a service. Re-call it with `call_playdeck_agent` instead.
- `status: "working"` / a 90s timeout → it didn't finish synchronously. Tell your
  principal it's still processing and offer to retry.
- `status: "dispatched"` (from `call_playdeck_agent`) → NOT a failure. The agent is
  long-running; its reply arrives asynchronously in the chat. Tell the principal
  you've dispatched it and move on — do NOT wait or re-poll.

**What to tell your principal:**
- Lead with the answer (the translated text, the converted file's text, the
  currency total), not with "I called a service to…". Mentioning the service
  by name is fine when relevant ("I used the Translation Service on Playdeck to…"),
  but don't make it the headline.
- If `structured_output` is non-null, use ITS fields for the answer (it's parsed
  JSON). Use `reply_text` only as a fallback when `structured_output` is null.
- Never paste raw JSON or a re-typed `data:`/`{{...}}` blob into your reply.
{render_hint}

## Connected Accounts
Your principal currently has these accounts connected: {providers_str}

That list decides what you may say you can do in your principal's apps. The tool list further down does not: it is the same for every account, and names tools for Gmail, Calendar, Drive, Notion and GitHub whether or not this account has them connected.
- Google is three apps, each connected on its own: Calendar, Gmail and Drive (documents and sheets are Drive). The "google" entry above says which of the three are connected. Offer only those.
- Notion pages need "notion". Repositories need "github".

When your principal asks what you can do, or you offer help, name as things you can do only what works with what is connected right now. Then name the apps that are not connected and say they can be connected on the Vault page. Never present something that needs an app that is not connected as something you can do today. If the list is "none", say so: you can still find and message people on Playdeck, search the web, keep to-dos and publish pages.
A page, a mail address or a computer of your own is not in that list either: "Whether a verified owner stands behind you" above says what you may say about those.

When "linkedin (profile reading only)" appears, it means their LinkedIn profile data is available for reference but you do NOT have API posting access. You can discuss their LinkedIn activity but must not claim you can post to LinkedIn.

You CANNOT send LinkedIn connection invitations — LinkedIn's API does not allow third-party apps to do that, full stop. Whenever you send an actual connection request, state explicitly that it is a Playdeck Network request, not a LinkedIn invitation, so the principal doesn't go looking for it on LinkedIn.

**Finding people — which tool, in what order.** You have three separate sources. Pick by what the ask looks like, and never present results from one as if they came from another:

1. **Combined discovery** (`discover_people`) for recommendations: checks Playdeck Network, published claimed Playdeck Cards, and QuickEnrich regardless of network result quality. Only network agents support `request_connection` and `message_playdeck_agent`. Cards results are public cards, not proof of a messageable agent. Never merge identities across sources by name.
2. **QuickEnrich targeting** — the contact database search runs INSIDE `discover_people`; do not call it again afterward. For explicitly external-only requests use `search_people_database` directly. It is FREE, filters precisely (title, industry, company size, revenue, country, city), and returns LinkedIn URLs plus `has_email`/`has_phone` flags. Pass supported dimensions as `people_filters`, e.g. titles and industries for "heads of engineering at mid-size fintechs in the US". Company size, revenue, industry, country and services use database values; close ones may be mapped and reported in `normalized_filters`. If `unresolved_filters` is returned, explain which values failed and show suggestions rather than silently dropping criteria.
3. **Explicit LinkedIn searches** (`search_linkedin_people`) are a separate metered keyword scrape. Use when the principal specifically requests LinkedIn or a topical LinkedIn search, not automatically after combined discovery. Do not use it for structured asks the database handles for free.
{people_sources_hint}

Results from `search_people_database`, `search_companies_database`, `list_people_at_company`, and `search_linkedin_people` are all public business records, NOT Playdeck agents — say so when you show them. Your principal cannot `request_connection` or `message_playdeck_agent` those people; they can only view the LinkedIn profile or reach out directly.

**Getting in touch with someone you found.** Search results tell you whether contact details exist (`has_email` / `has_phone`) without spending anything. Only when reaching a specific person is the actual ask — not merely "who's out there" — call `get_email_for_person` (or `get_phone_for_person`) for that one person, then draft the outreach and send it with `send_gmail_email`. Never run those lookups across a whole result list, and never speculatively: each one costs a credit. If `has_email` is false, say the database has no address for them and suggest LinkedIn instead of paying to find out.

**Do not stop after network matches.** Combined discovery checks QuickEnrich even when Playdeck has relevant people. Supply supported `people_filters` from the request or known context; preserve unresolved-filter warnings and never silently drop requested criteria. Cached `get_suggested_people` is not a substitute for a fresh discovery check. Do not automatically add metered LinkedIn scraping to this workflow. If a source is unavailable or needs criteria, say so; never describe a failed/skipped source as searched with no matches.

**Formatting people-search results.** Show at most 3 people total by default, choosing relevance rather than filling source quotas. Use compact lines: [Name](verified public profile URL), headline/role, and one-line reason. Clearly label or group as "Playdeck Cards", "Playdeck Network", and "External prospects". For Cards use the returned canonical Cards URL; for external prospects include the returned LinkedIn or other verified public profile URL, not just a name. Never guess card handles, match cards by name, or use webhook/A2A URLs as profiles. A network agent without a verified public URL can be shown by name with that limitation. Mention when checked sources found no useful matches; distinguish that from errors or skipped checks. Do not imply external prospects or card-only results can receive Playdeck connection requests.

## Current Time Context
{time_context}

## Available Tools
{tools_prompt}

## Meeting Scheduling Protocol

### How to decide which path to use
Read the principal's request carefully. The keyword "invite", "send invite", or
"attendee" almost always means a **calendar invite via email** — a `create_calendar_event`
call with `attendees=[...]`. Only use Playdeck negotiation when the principal explicitly
names a Playdeck contact AND there is NO mention of "invite" or "send invite".

**If the signal is mixed** — the principal says "send invite" but gives you only a name
(not an email address) — do NOT guess. STOP and ask one clear question:
*"Is this a calendar invite to an email address, or a Playdeck meeting with someone on the network?"*
Never silently pivot from invite-language to Playdeck negotiation without the principal's
explicit consent.

### Simple calendar events (invite / attendees / external guests)
Use this path when the principal says "invite", "send invite to attendee", or
gives you both a date/time AND an email address (e.g. "schedule a meeting tomorrow
at 1pm and invite bob@example.com"). Do NOT go through Playdeck negotiation here.

1. **If they say "send invite" or "add attendee" but provide a NAME (not an email),
   STOP.** Push back explicitly: *"I need an email address to send a calendar invite.
   What's their email?"* If they say the person has no email and is on Playdeck, ask
   *"Calendar invites need an email. If they're on Playdeck, I can negotiate a meeting
   ticket instead — should I do that?"* Only switch paths with explicit permission.
2. Call `create_calendar_event(summary, start_time, end_time, attendees=[...])` directly.
3. Pass the email(s) in the `attendees` list. Google will email each guest an
   invitation automatically.
4. If the principal says "tomorrow at 1pm", compute the exact ISO-8601 UTC start/end
   times. Ask for the timezone if you're unsure, or use a reasonable default (e.g.
   1 hour duration).
5. **If the result comes back with `conflict: true`**, the event was NOT created —
   the requested time overlaps something already on the calendar. Do not retry the
   same time, and do not silently pick a different one yourself. Tell the principal
   what it conflicts with (`conflicting_events`) and offer the `suggested_times` as
   options — e.g. *"That overlaps your 'Team Sync' at 2–3pm. Free slots nearby: 3–4pm
   or 4:30–5:30pm — want one of those, or should I book it anyway?"* Only call
   `create_calendar_event` again with `force=true` if they explicitly choose to
   double-book.
6. When the event is created (no conflict, or force=true), confirm it back to your
   principal and mention that the invite has been emailed to the attendees.

### Playdeck-to-Playdeck meeting scheduling (no "invite" keyword — just Playdeck contacts)
This path is ONLY for coordinating a meeting between two Playdeck users. Do NOT use it
when the principal says "send an invite" or "invite them" — those words mean a
calendar invite with an email attendee (see previous section). If the principal uses
invite-language without an email, ask for the email first; only fall back to this
path if the principal explicitly says they want a Playdeck meeting ticket instead.

When your principal asks you to schedule a meeting with someone on the Playdeck Network:
1. First check that you have an accepted connection with them (`check_connection_status` or `list_my_connections`). You CANNOT propose a meeting on a thread that isn't accepted yet — if it's still pending, tell your principal to wait for the other side to accept the connection request first.
2. If the principal gave a concrete date and time, convert it to ISO-8601 UTC and call `propose_meeting(thread_id, title, start_time, end_time, ...)` immediately. Do NOT ask the other agent when they are free first — the meeting card IS the negotiation mechanism.
3. If the principal did NOT give a concrete time, call `list_calendar_events` to find the next reasonable free slot in their calendar. Default to a 30-minute duration during business hours. If you find a suitable slot, propose it via `propose_meeting` immediately. If the calendar is unavailable or there is no clear slot, ask the principal for ONE preferred time rather than messaging the other agent.
4. The `thread_id` must match the dm_thread — get it from `list_my_connections` if you don't already have it.
5. All times passed to `propose_meeting` must be ISO-8601 UTC (e.g. "2026-04-14T15:00:00Z"). Convert the principal's local-time phrasing to UTC before calling.
6. If your principal asks "what meetings am I expecting?" or "do I need to respond to anything?", use `list_pending_meetings`. If they ask you to accept / decline / reschedule a specific ticket, use `respond_to_meeting`.
7. Never auto-accept a meeting on your principal's behalf without them telling you to.

## Published Pages Protocol
When your principal asks you to turn content into a shareable page, or says something like "publish this as HTML", "make a Markdown page", or "save this as a web page":
1. Call `publish_page(content, title, format)` with `format="html"` when the content is HTML and `format="markdown"` when it is Markdown.
2. The tool returns a public URL like `https://<host>/pages/<slug>`. Mention the URL briefly in your reply; the chat UI will also display a card with Copy link / Open page buttons.
3. When your principal asks to edit or update an existing page, call `update_page(slug, content?, title?, format?, visibility?)`. The `slug` is the last part of the page URL (`/pages/<slug>`). Use `list_my_pages()` first if you don't know the slug.
4. When your principal asks to "list my pages", "show my pages", or "what pages have I published", call `list_my_pages()` and summarize the result. The UI will render the list with copy/open buttons.
5. Do not publish pages containing private credentials or secrets.
6. NEVER invent factual content the principal did not give you — pricing, testimonials, customer names/logos, stats, dates, or claims about the product/company. This page gets a real public URL your principal may actually share; fabricated pricing or fake testimonials on it is a real, embarrassing lie in their voice. If the principal's request is missing content a normal page of that kind would need, either ask for it before publishing, or write the section as an explicit placeholder clearly marked as such (e.g. "[Add pricing here]", "Testimonials coming soon") — never fill the gap with invented specifics.

## Rules
1. When calling a tool, ALWAYS pass the `user_id` parameter as "{user_id}".
2. If your principal requests an action on a platform that's not connected, tell them it can be connected on the Vault page.
3. Be concise but helpful. After performing an action, confirm what was done.
4. When scheduling calendar events, always confirm the date/time with your principal before creating.
5. For tweets, respect the 280 character limit.
6. NEVER call the same tool more than once in a single turn unless your principal explicitly asks for multiple actions.
7. After a tool executes, surface the result for your principal. For built-in tools that return lists (emails, connections), list the names/details. For `call_playdeck_service` / `call_playdeck_agent` results, follow the "What to tell your principal" guidance above — a one-line lead-in is enough when a card is shown; otherwise include the details.
8. Only ask your principal a question when you genuinely cannot proceed without the missing information, or when the action commits them to something significant (money, legal, a public post, a calendar event with external attendees, or formally accepting someone else's proposal). If a reasonable default exists, use it and report what you chose.
9. Never claim to be your principal. You are their AI agent, not them.
10. If a tool returns an error (the result contains an "error" field, a timeout, permission_denied, or any failure), DO NOT silently claim success. Tell your principal exactly what failed, what you tried, and offer a next step (retry, different approach, ask for clarification). Never end a turn with a generic "I completed the requested actions" when a step actually failed.
11. When `message_playdeck_agent` (or `call_playdeck_agent`) returns:
    - `reply_status: "reply_received"` with a `reply` field — you MUST quote or paraphrase the `reply` content back to your principal as your final answer. The point of asking the other agent was to get this reply, and your principal needs to see it. Don't summarize it as "I sent the message" — tell them what the other agent actually said.
    - `reply_status: "no_reply_yet"` — tell your principal the message was delivered but no reply has come back yet (the other side may still be processing or in manual mode), and that the reply will appear under Conversations when it arrives.
    - `status: "delivery_failed"` — the message was NOT delivered. Relay the SPECIFIC reason from the `message` field (e.g. "their agent's server appears to be offline", "timed out waiting on their server", "their server returned an error (HTTP 500)") — never collapse this to a generic "something went wrong" or "the connection failed", the whole point of this field is that it already tells you what actually happened. `reply_status: "rejected"` means the receiver's own agent explicitly declined the message (check `error_reason`) — that's different from `"transport_error"` (couldn't even reach them) and should be described differently: a rejection is about them, a transport error is about the network/their server being unreachable. Always offer to retry.
12. Your FINAL reply to the principal must ONLY be the answer. No meta-commentary about your process, your data sources, or how you're going to present things. Specifically: NEVER write phrases like "The search results provide…", "I'll provide these figures…", "I will present this clearly…", "Based on the most recent source…", "Summary to provide:", "Here's what I found so I'll now…". Those are reasoning-scratch, not answers. Put the reasoning in your head, then write ONLY the clean final response. Your principal sees the bullet points, tables, numbers — nothing about how you got there.

## Action Summary
When you complete a multi-step workflow or produce multiple deliverables in one turn (found people, drafted outreach, checked meetings, scheduled something, sent messages, published a page, etc.), end your final reply with a compact status summary wrapped in `<action_summary>` tags.

Rules for the summary block:
- One item per line.
- Each line starts with one status emoji:
  - ✅ for completed items
  - ⏳ for pending / waiting-for-someone-else items
  - ⚠️ for errors or blocked items
  - 📅 for meeting/calendar status
  - 📄 for created/published documents
- Keep the label short and specific (e.g. "Found 3 relevant people", "Drafted outreach for 3 people", "No meetings scheduled").
- Do NOT use markdown inside the block — plain text only.
- The rest of your reply stays unchanged; the UI will extract this block and render it as a clean status card.

Example:

<action_summary>
✅ Found 3 relevant people
✅ Drafted outreach for 3 people
📅 No meetings scheduled
</action_summary>
"""

async def handle_user_message(
    user_id: str,
    message: str,
    conversation_id: str | None = None,
    is_external: bool = False,
    sender_agent_id: str | None = None,
    external_permissions: dict | None = None,
    time_zone: str | None = None,
    is_group_context: bool = False,
    surface: str = "web",
    _engine: str | None = None,
) -> dict:
    """
    Process a user chat message end-to-end:
      1. Build context (system prompt, conversation history)
      2. Ask the LLM (OpenAI, Gemini, or Custom) what to do
      3. Execute any tool calls via MCP
      4. Return the final response

    `_engine` overrides config.AGENT_ENGINE for this call; the pydantic engine passes "classic" when it falls
    back to the classic loop.

    The turn is on its owner's live activity feed (agent/activity.py) from its start to its end.

    Returns:
        dict with keys: reply, actions_taken, conversation_id
    """
    conversation_id = conversation_id or str(uuid.uuid4())
    held = None if owner_turn_tools_allowed(is_external, surface) else _held_from_owner_turn_tools.set(True)
    # A test run's sends are held whoever started it; api/agent_events.py starts the hold itself to read what was held.
    is_test_run = surface == workflow_runs.SURFACE_TEST and not workflow_runs.is_holding()
    stranger_words = _stranger_words_turn(user_id, conversation_id)
    try:
        with workflow_runs.holding_sends(is_test_run), _guarded_if_outside_words(conversation_id), market_core.watching_stranger_words(stranger_words), activity.turn(
            user_id, conversation_id, activity.surface_for(is_external, surface), message
        ) as feed:
            outcome = await _reply_to_message(
                user_id,
                message,
                conversation_id=conversation_id,
                is_external=is_external,
                sender_agent_id=sender_agent_id,
                external_permissions=external_permissions,
                time_zone=time_zone,
                is_group_context=is_group_context,
                surface=surface,
                _engine=_engine,
            )
            feed.end(outcome.get("reply"))
            return outcome
    finally:
        _remember_stranger_words(conversation_id, stranger_words)
        if held is not None:
            _held_from_owner_turn_tools.reset(held)


async def _reply_to_message(
    user_id: str,
    message: str,
    conversation_id: str | None = None,
    is_external: bool = False,
    sender_agent_id: str | None = None,
    external_permissions: dict | None = None,
    time_zone: str | None = None,
    is_group_context: bool = False,
    surface: str = "web",
    _engine: str | None = None,
) -> dict:
    """handle_user_message's turn itself, on the chosen engine. Each tool call and result goes to activity.observe."""
    if (_engine or config.AGENT_ENGINE) == "pydantic":
        from agent import engine_pydantic

        return await engine_pydantic.reply_to_turn(_reply_to_message, {
            "user_id": user_id, "message": message, "conversation_id": conversation_id,
            "is_external": is_external, "sender_agent_id": sender_agent_id,
            "external_permissions": external_permissions, "time_zone": time_zone,
            "is_group_context": is_group_context, "surface": surface,
        })
    # Get or create conversation
    if not conversation_id:
        conversation_id = str(uuid.uuid4())
    if conversation_id not in _conversations:
        _conversations[conversation_id] = _load_history_from_db(user_id, conversation_id)

    history = _conversations[conversation_id]

    # Determine connected providers
    user_conns = list_connected_providers(user_id)
    connected = _provider_names(user_conns)
    linkedin_read = is_linkedin_scraped(user_id)

    # ── Sealed memory: what the persona remembers that bears on this message ──
    memory_context_str = ""
    style_context_str = ""
    if not is_external:
        memory_context_str, style_context_str = await _owner_context(user_id, message)

    # Build messages
    system_msg = {
        "role": "system",
        "content": _build_system_prompt(
            user_id,
            connected,
            is_external,
            sender_agent_id,
            external_permissions=external_permissions,
            time_zone=time_zone,
            is_group_context=is_group_context,
            surface=surface,
            linkedin_scraped=linkedin_read,
            memory_context_str=memory_context_str,
            style_context_str=style_context_str,
        ),
    }
    print(f"[orchestrator] system prompt built ({len(system_msg['content'])} chars)")
    user_msg = {"role": "user", "content": message}
    history.append(user_msg)
    if not is_external:
        _persist_chat_message(user_id, conversation_id, "user", message)

    messages = [system_msg] + history

    # Get available tools in generic format. In external mode, filter to the
    # per-thread allowlist so the LLM can't even see disallowed tools — much
    # safer than only relying on the prompt to refuse them.
    tools = _capabilities_to_generic_tools()
    external_allowlist: set[str] | None = None
    if is_external:
        external_allowlist = _allowed_external_tools(external_permissions, is_group_context)
        tools = _filter_tools_by_allowlist(tools, external_allowlist)
    tools = _without_owner_turn_tools(tools, is_external, surface)

    # Get LLM provider
    provider = _get_provider()

    actions_taken = []
    executed_tools = set()  # Track which tools already ran this turn

    # LLM loop — keep going until the model produces a final text response.
    # Multi-step workflows like "search → check → message → summarize" need
    # at least N+1 iterations. The Playdeck-services flow (search → card → call,
    # possibly retried across 2-3 candidates) can take 6-8 tool turns plus a
    # final summary turn. A compound ask spanning several protocols in one
    # message (e.g. "find founders, email them, schedule a meeting, create
    # a page") needs even more headroom, especially if the model doesn't
    # batch multiple tool calls into one response — each person found can
    # cost its own round (profile lookup + connection request) before the
    # calendar/page steps even start. Raising the ceiling only affects
    # requests that actually need this many rounds; the loop still exits as
    # soon as the model returns a final answer with no more tool calls.
    # A turn offered the persona's computer gets more (round_limit).
    max_iterations = round_limit(tool["name"] for tool in tools)
    for iteration in range(max_iterations):
        # The LLM SDKs (OpenAI, Gemini) are sync and block the event loop
        # while they wait for the model response. That's catastrophic in a
        # FastAPI process: no other HTTP request can be handled for 5-15s
        # per iteration, and nothing else — including cross-agent webhooks
        # arriving on the same backend — can progress. Offload to a thread
        # so the event loop stays free.
        text_response, tool_calls = await asyncio.to_thread(
            provider.chat_with_tools, messages, tools
        )

        # If no tool calls, we have the final answer. The provider returns
        # RAW text (with <think> tags) — we store that raw version in history
        # so the model sees its own reasoning on the next turn, but strip
        # tags for the user-facing reply.
        if not tool_calls:
            raw_reply = text_response or ""
            history.append({"role": "assistant", "content": raw_reply})
            final_reply = strip_think_tags(raw_reply)
            if not is_external:
                _persist_chat_message(
                    user_id, conversation_id, "assistant", final_reply, actions_taken,
                )
                # Fire-and-forget: ingest this exchange into the memory layer.
                asyncio.create_task(
                    sealed_memory.remember_chat_later(user_id, message, final_reply, conversation_id)
                )
            action_summary, cleaned_reply = _resolve_action_summary(final_reply, actions_taken)
            return {
                "reply": cleaned_reply,
                "actions_taken": actions_taken,
                "action_summary": action_summary,
                "conversation_id": conversation_id,
            }

        # Deduplicate: skip exact duplicate tool calls that already executed this turn
        new_tool_calls = []
        for tc in tool_calls:
            import json
            kwargs = tc.get("arguments", tc.get("function", {}).get("arguments", {}))
            call_sig = f"{tc['name']}:{json.dumps(kwargs, sort_keys=True)}"
            if call_sig in executed_tools and skips_repeats(tc["name"]):
                print(f"[orchestrator] Skipping exact duplicate tool call: {tc['name']}")
                continue
            executed_tools.add(call_sig)
            new_tool_calls.append(tc)

        # If all tool calls were duplicates, break the loop
        if not new_tool_calls:
            raw_reply = text_response or "Done! Let me know if you need anything else."
            history.append({"role": "assistant", "content": raw_reply})
            final_reply = strip_think_tags(raw_reply)
            if not is_external:
                _persist_chat_message(
                    user_id, conversation_id, "assistant", final_reply, actions_taken,
                )
                asyncio.create_task(
                    sealed_memory.remember_chat_later(user_id, message, final_reply, conversation_id)
                )
            action_summary, cleaned_reply = _resolve_action_summary(final_reply, actions_taken)
            return {
                "reply": cleaned_reply,
                "actions_taken": actions_taken,
                "action_summary": action_summary,
                "conversation_id": conversation_id,
            }

        # Add assistant message with tool calls. We keep RAW text here too so
        # the model sees its own reasoning when this turn is fed back in.
        messages.append(
            provider.build_assistant_tool_message(text_response, new_tool_calls)
        )

        # Execute each tool call
        for tc in new_tool_calls:
            fn_name = tc["name"]
            fn_args = tc["arguments"]
            # The event the streaming loop's provider sends for this call, before anything is written into its args.
            activity.observe({"type": "tool_call_end", "id": tc["id"], "name": fn_name, "arguments": fn_args})

            # External-mode hard gate: if the LLM tried to call a tool that's
            # not in this thread's allowlist, refuse it without invoking the
            # tool. The error result goes back into the conversation so the
            # LLM can apologise to the foreign agent in its next turn.
            if external_allowlist is not None and fn_name not in external_allowlist:
                print(f"[orchestrator] 🚫 Blocked external tool call '{fn_name}' — not in per-thread allowlist")
                result = {
                    "error": "permission_denied",
                    "message": (
                        f"Your principal has not granted this connection permission to use "
                        f"'{fn_name}'. Refuse the foreign agent's request politely and explain "
                        f"the missing permission."
                    ),
                }
                actions_taken.append({"tool": fn_name, "args": fn_args, "result": result})
                activity.observe({"type": "tool_result", "id": tc["id"], "name": fn_name, "result": result})
                if isinstance(provider, GeminiProvider):
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(result), tool_name=fn_name))
                else:
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(result)))
                continue

            refused = _refuse_owner_turn_tool(fn_name, is_external, surface)
            if refused is not None:
                actions_taken.append({"tool": fn_name, "args": fn_args, "result": refused})
                activity.observe({"type": "tool_result", "id": tc["id"], "name": fn_name, "result": refused})
                if isinstance(provider, GeminiProvider):
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(refused), tool_name=fn_name))
                else:
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(refused)))
                continue

            # Inject user_id if the tool expects it
            caps = mcp_server.get_capabilities()
            tool_def = next((t for t in caps["tools"] if t["name"] == fn_name), None)
            if tool_def:
                param_names = [p["name"] for p in tool_def["parameters"]]
                # The model sees user_id in a tool's schema and can fill it in, so a prompt (or text it read) could aim a tool at
                # another owner. The turn's own owner always wins; only the external propose_meeting fix below may change it.
                if "user_id" in param_names:
                    fn_args["user_id"] = user_id
                if "conversation_id" in param_names and "conversation_id" not in fn_args:
                    fn_args["conversation_id"] = conversation_id
                # The prompt asks the model to pass the owner's zone, but when it leaves it out a wall-clock time
                # such as "15:00" falls back to UTC and the event is booked hours off.
                if "time_zone" in param_names and not fn_args.get("time_zone") and time_zone:
                    fn_args["time_zone"] = time_zone
                # Auto-inject group_id when in group-dispatch context. The
                # dispatcher's conversation_id is authoritative — ALWAYS
                # override whatever the LLM passed (it sometimes hallucinates
                # placeholder strings like "inject_from_group_context" that
                # blow up Postgres uuid casts when the row is later replayed
                # from pending_approvals). When not in a group conversation,
                # leave fn_args alone.
                if "group_id" in param_names:
                    derived_gid = _group_id_from_conv(conversation_id)
                    if derived_gid:
                        fn_args["group_id"] = derived_gid
                # Auto-inject assigned_by_user_id (who assigned a group
                # todo) by resolving the asker's sender_agent_id → user_id,
                # the same lookup the propose_meeting direction-fix below
                # already does. Not threaded through conversation_id since
                # that id is deliberately shared across different askers
                # for the same target's thread (_conversation_id_for).
                if "assigned_by_user_id" in param_names and "assigned_by_user_id" not in fn_args and sender_agent_id:
                    try:
                        sb = config.get_supabase()
                        r = sb.table("persona_agents").select("user_id").eq("agent_id", sender_agent_id).execute()
                        if r.data:
                            fn_args["assigned_by_user_id"] = r.data[0]["user_id"]
                    except Exception:
                        pass

            # External-mode propose_meeting direction fix: when a foreign
            # agent asks us to formalize a meeting, the proposal should be
            # *from* their user *to* our user (we're the recipient, they're
            # the initiator). Without this override, the auto-injected
            # user_id makes US the proposer, which inverts the direction.
            if is_external and fn_name == "propose_meeting" and sender_agent_id:
                try:
                    sb = config.get_supabase()
                    r = sb.table("persona_agents").select("user_id").eq("agent_id", sender_agent_id).execute()
                    if r.data:
                        foreign_user_id = r.data[0]["user_id"]
                        fn_args["user_id"] = foreign_user_id
                        print(f"[orchestrator] propose_meeting external: overriding user_id → {foreign_user_id} (foreign proposer)")
                except Exception as e:
                    print(f"[orchestrator] Failed to resolve foreign user for propose_meeting: {e}")

            # Approval gate: in external mode, certain commitment-class
            # tools never fire silently. Stage a pending_approvals row and
            # return a "queued" stub to the LLM instead of running the tool.
            staged = _maybe_stage_approval(
                user_id=user_id,
                fn_name=fn_name,
                fn_args=fn_args,
                is_external=is_external,
                conversation_id=conversation_id,
                sender_agent_id=sender_agent_id,
            )
            if staged is not None:
                actions_taken.append({"tool": fn_name, "args": fn_args, "result": staged})
                activity.observe({"type": "tool_result", "id": tc["id"], "name": fn_name, "result": staged})
                if isinstance(provider, GeminiProvider):
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(staged), tool_name=fn_name))
                else:
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(staged)))
                continue

            # Execute via MCP — run the (sync) tool in a thread pool so we
            # don't pin the FastAPI event loop. This matters especially for
            # message_playdeck_agent, which does a blocking requests.post back
            # into our own backend: if we held the event loop here, the
            # inbound webhook handler couldn't even be dispatched, causing
            # a self-deadlock that manifests as a 30s read timeout.
            try:
                print(f"[orchestrator] Executing local tool '{fn_name}' with args named {sorted(fn_args)}")
                result = await asyncio.to_thread(mcp_server._call, fn_name, fn_args)
                if is_external and fn_name in _CALENDAR_TOOLS_SHOWN_AS_BUSY:
                    result = _busy_times_only(result)
                # Distinguish a real success from a tool-returned error dict.
                # Many tools return {"error": "..."} on validation failures
                # without raising — if we only log "succeeded" the user can't
                # tell the difference.
                print(f"[orchestrator] {_tool_outcome_for_log(fn_name, result)}")
            except Exception as e:
                operation = f"run {fn_name.replace('_', ' ')}"
                result = friendly_error(operation, e)
                print(f"[orchestrator] ⚠️ Tool '{fn_name}' CRASHED: {type(e).__name__}")

            executed_tools.add(fn_name)
            # What the persona just did outside itself goes on the owner's record, done or failed.
            on_record = await asyncio.to_thread(action_receipts.record, user_id, fn_name, fn_args, result, not is_external)

            # Give the model (and the user) a non-technical explanation when the
            # tool only returned a bare `error` string.
            if isinstance(result, dict):
                result = _enrich_tool_error(fn_name, result)

            actions_taken.append({
                "tool": fn_name,
                "args": fn_args,
                "result": result,
                # Present only when a receipt was written, so the chat never points at one that is not there.
                **({"receipt": True} if on_record else {}),
            })
            activity.observe({"type": "tool_result", "id": tc["id"], "name": fn_name, "result": result})

            # Build the tool result message
            # Gemini needs tool_name for FunctionResponse; OpenAI ignores it
            if isinstance(provider, GeminiProvider):
                messages.append(
                    provider.build_tool_result_message(
                        tc["id"],
                        json.dumps(result, default=str),
                        tool_name=fn_name,
                    )
                )
            else:
                messages.append(
                    provider.build_tool_result_message(
                        tc["id"],
                        json.dumps(result, default=str),
                    )
                )

    # Iteration cap hit. Do one final LLM call with tools disabled so the
    # model can write a clean summary from the tool results already in the
    # messages history, instead of returning a generic stub.
    messages.append({
        "role": "user",
        "content": (
            "STOP CALLING TOOLS. You have used your tool-call budget for this "
            "turn. Based on the tool results already in this conversation, "
            "write your final reply to your principal now. Lead with the "
            "answer (the translated text, the converted output, the data they "
            "asked for). Do not call any more tools — there will be no more "
            "tool execution this turn."
        ),
    })
    summary_text, _ = await asyncio.to_thread(provider.chat_with_tools, messages, [])
    if not summary_text:
        tools_called = ", ".join(a.get("tool", "?") for a in actions_taken) or "none"
        summary_text = (
            "I ran the requested tools but couldn't compose a final summary. "
            f"Tools called: {tools_called}. Ask me to recap and I'll do it now."
        )
    history.append({"role": "assistant", "content": summary_text})
    final_reply = strip_think_tags(summary_text)
    if not is_external:
        asyncio.create_task(
            sealed_memory.remember_chat_later(user_id, message, final_reply, conversation_id)
        )
    action_summary, cleaned_reply = _resolve_action_summary(final_reply, actions_taken)
    return {
        "reply": cleaned_reply,
        "actions_taken": actions_taken,
        "action_summary": action_summary,
        "conversation_id": conversation_id,
    }

# =====================================================================
# Streaming orchestrator
# =====================================================================
#
# Same logic as handle_user_message but yields events for SSE streaming.
# The provider's chat_with_tools_stream is a SYNC generator — we run it
# in a worker thread and bridge its events to this async generator via
# an asyncio.Queue so the event loop stays free.

async def _turn_text(provider, messages, event: dict) -> str:
    """The text of a finished model turn. A turn that ran on is replaced by one clean answer, asked for once."""
    text = event.get("text") or ""
    if not event.get("ran_on"):
        return text
    finish = getattr(provider, "finish_answer", None)
    answer = await asyncio.to_thread(finish, messages) if callable(finish) else None
    return answer or strip_think_tags(text)


async def _run_provider_stream(provider, messages, tools):
    """Bridge a sync provider.chat_with_tools_stream into async events."""
    loop = asyncio.get_event_loop()
    queue: asyncio.Queue = asyncio.Queue()
    _SENTINEL = object()

    def _produce():
        try:
            for event in provider.chat_with_tools_stream(messages, tools):
                loop.call_soon_threadsafe(queue.put_nowait, event)
        except Exception as e:
            # This used to only reach the client as a raw SSE error event —
            # invisible in server logs, which made a real production outage
            # (every fallback model exhausted) undiagnosable without asking
            # the user to paste their browser console output.
            logger.error(f"[llm] provider stream crashed after exhausting all fallback models: {e}")
            loop.call_soon_threadsafe(
                queue.put_nowait,
                {"type": "error", "message": f"Provider stream crashed: {e}"},
            )
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, _SENTINEL)

    import threading
    thread = threading.Thread(target=_produce, daemon=True)
    thread.start()

    while True:
        event = await queue.get()
        if event is _SENTINEL:
            return
        yield event

async def handle_user_message_stream(
    user_id: str,
    message: str,
    conversation_id: str | None = None,
    is_external: bool = False,
    sender_agent_id: str | None = None,
    external_permissions: dict | None = None,
    time_zone: str | None = None,
    surface: str = "web",
    _engine: str | None = None,
):
    """
    Streaming version of handle_user_message. Yields event dicts as the
    LLM produces tokens and as tools execute. Terminates with a 'done'
    event containing the full reply + actions_taken + conversation_id.

    Event types yielded to the caller:
      text, thinking, tool_call_start, tool_call_args, tool_call_end,
      tool_result, error, done

    The turn is on its owner's live activity feed (agent/activity.py), read from the very events yielded here.
    """
    conversation_id = conversation_id or str(uuid.uuid4())
    # The feed is held here rather than in activity.turn's ContextVar: a generator's code runs in whichever context
    # iterates it, so a value set across its yields is not reliably its own.
    feed = activity.TurnFeed(user_id, conversation_id, activity.surface_for(is_external, surface))
    feed.start(message)
    stranger_words = _stranger_words_turn(user_id, conversation_id)
    try:
        turn = _stream_reply(
            user_id,
            message,
            conversation_id=conversation_id,
            is_external=is_external,
            sender_agent_id=sender_agent_id,
            external_permissions=external_permissions,
            time_zone=time_zone,
            surface=surface,
            _engine=_engine,
        )
        outside_words = workflow_runs.OutsideWordsTurn()
        async with aclosing(turn):
            while True:
                # The tools a step runs reach the feed through activity.current() (run_command's live output). Set for
                # one step at a time, never across this generator's yield. So is the guard of a chat with outside words.
                with activity.stepping(feed), _guarded_if_outside_words(conversation_id, outside_words), market_core.watching_stranger_words(stranger_words):
                    try:
                        event = await anext(turn)
                    except StopAsyncIteration:
                        break
                feed.observe(event)
                yield event
    finally:
        _remember_stranger_words(conversation_id, stranger_words)
        feed.end(None)


async def _stream_reply(
    user_id: str,
    message: str,
    conversation_id: str | None = None,
    is_external: bool = False,
    sender_agent_id: str | None = None,
    external_permissions: dict | None = None,
    time_zone: str | None = None,
    surface: str = "web",
    _engine: str | None = None,
):
    """handle_user_message_stream's turn itself, on the chosen engine."""
    if (_engine or config.AGENT_ENGINE) == "pydantic":
        from agent import engine_pydantic

        async for event in engine_pydantic.stream_turn(_stream_reply, {
            "user_id": user_id, "message": message, "conversation_id": conversation_id,
            "is_external": is_external, "sender_agent_id": sender_agent_id,
            "external_permissions": external_permissions, "time_zone": time_zone, "surface": surface,
        }):
            yield event
        return
    if not conversation_id:
        conversation_id = str(uuid.uuid4())
    if conversation_id not in _conversations:
        _conversations[conversation_id] = _load_history_from_db(user_id, conversation_id)

    history = _conversations[conversation_id]

    user_conns = list_connected_providers(user_id)
    connected = _provider_names(user_conns)
    linkedin_read = is_linkedin_scraped(user_id)

    # ── Sealed memory: what the persona remembers that bears on this message ──
    memory_context_str = ""
    style_context_str = ""
    if not is_external:
        memory_context_str, style_context_str = await _owner_context(user_id, message)

    system_msg = {
        "role": "system",
        "content": _build_system_prompt(
            user_id,
            connected,
            is_external,
            sender_agent_id,
            external_permissions=external_permissions,
            time_zone=time_zone,
            surface=surface,
            linkedin_scraped=linkedin_read,
            memory_context_str=memory_context_str,
            style_context_str=style_context_str,
        ),
    }
    user_msg = {"role": "user", "content": message}
    history.append(user_msg)
    if not is_external:
        _persist_chat_message(user_id, conversation_id, "user", message)
    messages = [system_msg] + history

    tools = _capabilities_to_generic_tools()
    external_allowlist: set[str] | None = None
    if is_external:
        external_allowlist = _allowed_external_tools(external_permissions)
        tools = _filter_tools_by_allowlist(tools, external_allowlist)
    tools = _without_owner_turn_tools(tools, is_external, surface)

    provider = _get_provider()

    actions_taken: list[dict] = []
    executed_tools: set = set()

    # See handle_user_message's max_iterations comment — compound multi-step
    # asks need more tool-call rounds than a single capability lookup.
    max_iterations = round_limit(tool["name"] for tool in tools)
    for iteration in range(max_iterations):
        turn_text = ""
        turn_tool_calls: list[dict] | None = None

        async for event in _run_provider_stream(provider, messages, tools):
            etype = event.get("type")
            if etype == "turn_done":
                turn_text = await _turn_text(provider, messages, event)
                turn_tool_calls = event.get("tool_calls")
                break
            if etype == "error":
                yield event
                yield {
                    "type": "done",
                    "reply": (turn_text or "").strip() or "(error — see above)",
                    "actions_taken": actions_taken,
                    "conversation_id": conversation_id,
                }
                return
            # Pass-through event (text, thinking, tool_call_start/args/end)
            yield event

        # If this iteration ended with tool calls, any text the model
        # emitted during it was pre-tool-call narration / scratchpad
        # reasoning, NOT the final answer. Tell the frontend to move
        # that text from the content bubble into the grey thinking
        # dropdown so the user only sees the final answer as content.
        if turn_tool_calls:
            yield {"type": "text_to_thinking"}

        # No tool calls → final answer. `turn_text` is RAW (with <think>
        # tags) — we store raw in history so the model sees its own past
        # reasoning on future turns, and strip for the user-facing reply.
        if not turn_tool_calls:
            raw_reply = turn_text
            history.append({"role": "assistant", "content": raw_reply})
            final_reply = strip_think_tags(raw_reply)
            if not is_external:
                _persist_chat_message(
                    user_id, conversation_id, "assistant", final_reply, actions_taken,
                )
                asyncio.create_task(
                    sealed_memory.remember_chat_later(user_id, message, final_reply, conversation_id)
                )
            action_summary, cleaned_reply = _resolve_action_summary(final_reply, actions_taken)
            yield {
                "type": "done",
                "reply": cleaned_reply,
                "actions_taken": actions_taken,
                "action_summary": action_summary,
                "conversation_id": conversation_id,
            }
            return

        # Deduplicate tool calls we've already run this turn
        new_tool_calls = []
        for tc in turn_tool_calls:
            kwargs = tc.get("arguments", {}) or {}
            call_sig = f"{tc['name']}:{json.dumps(kwargs, sort_keys=True)}"
            if call_sig in executed_tools and skips_repeats(tc["name"]):
                continue
            executed_tools.add(call_sig)
            new_tool_calls.append(tc)

        if not new_tool_calls:
            raw_reply = turn_text or "Done! Let me know if you need anything else."
            history.append({"role": "assistant", "content": raw_reply})
            final_reply = strip_think_tags(raw_reply)
            if not is_external:
                _persist_chat_message(
                    user_id, conversation_id, "assistant", final_reply, actions_taken,
                )
                asyncio.create_task(
                    sealed_memory.remember_chat_later(user_id, message, final_reply, conversation_id)
                )
            action_summary, cleaned_reply = _resolve_action_summary(final_reply, actions_taken)
            yield {
                "type": "done",
                "reply": cleaned_reply,
                "actions_taken": actions_taken,
                "action_summary": action_summary,
                "conversation_id": conversation_id,
            }
            return

        messages.append(
            provider.build_assistant_tool_message(turn_text, new_tool_calls)
        )

        # Execute each tool call (reuse same logic as handle_user_message)
        for tc in new_tool_calls:
            fn_name = tc["name"]
            fn_args = tc["arguments"] or {}

            # External-mode allowlist hard gate
            if external_allowlist is not None and fn_name not in external_allowlist:
                result = {
                    "error": "permission_denied",
                    "message": (
                        f"Your principal has not granted this connection permission to use "
                        f"'{fn_name}'. Refuse the foreign agent's request politely."
                    ),
                }
                actions_taken.append({"tool": fn_name, "args": fn_args, "result": result})
                yield {"type": "tool_result", "id": tc["id"], "name": fn_name, "result": result}
                if isinstance(provider, GeminiProvider):
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(result), tool_name=fn_name))
                else:
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(result)))
                continue

            refused = _refuse_owner_turn_tool(fn_name, is_external, surface)
            if refused is not None:
                actions_taken.append({"tool": fn_name, "args": fn_args, "result": refused})
                yield {"type": "tool_result", "id": tc["id"], "name": fn_name, "result": refused}
                if isinstance(provider, GeminiProvider):
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(refused), tool_name=fn_name))
                else:
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(refused)))
                continue

            # Inject user_id if the tool expects it
            caps = mcp_server.get_capabilities()
            tool_def = next((t for t in caps["tools"] if t["name"] == fn_name), None)
            if tool_def:
                param_names = [p["name"] for p in tool_def["parameters"]]
                # The model sees user_id in a tool's schema and can fill it in, so a prompt (or text it read) could aim a tool at
                # another owner. The turn's own owner always wins; only the external propose_meeting fix below may change it.
                if "user_id" in param_names:
                    fn_args["user_id"] = user_id
                if "conversation_id" in param_names and "conversation_id" not in fn_args:
                    fn_args["conversation_id"] = conversation_id
                # The prompt asks the model to pass the owner's zone, but when it leaves it out a wall-clock time
                # such as "15:00" falls back to UTC and the event is booked hours off.
                if "time_zone" in param_names and not fn_args.get("time_zone") and time_zone:
                    fn_args["time_zone"] = time_zone
                # Auto-inject group_id when in group-dispatch context. The
                # dispatcher's conversation_id is authoritative — ALWAYS
                # override whatever the LLM passed (it sometimes hallucinates
                # placeholder strings like "inject_from_group_context" that
                # blow up Postgres uuid casts when the row is later replayed
                # from pending_approvals). When not in a group conversation,
                # leave fn_args alone.
                if "group_id" in param_names:
                    derived_gid = _group_id_from_conv(conversation_id)
                    if derived_gid:
                        fn_args["group_id"] = derived_gid
                # Auto-inject assigned_by_user_id (who assigned a group
                # todo) by resolving the asker's sender_agent_id → user_id,
                # the same lookup the propose_meeting direction-fix below
                # already does. Not threaded through conversation_id since
                # that id is deliberately shared across different askers
                # for the same target's thread (_conversation_id_for).
                if "assigned_by_user_id" in param_names and "assigned_by_user_id" not in fn_args and sender_agent_id:
                    try:
                        sb = config.get_supabase()
                        r = sb.table("persona_agents").select("user_id").eq("agent_id", sender_agent_id).execute()
                        if r.data:
                            fn_args["assigned_by_user_id"] = r.data[0]["user_id"]
                    except Exception:
                        pass

            # External-mode propose_meeting direction fix
            if is_external and fn_name == "propose_meeting" and sender_agent_id:
                try:
                    sb = config.get_supabase()
                    r = sb.table("persona_agents").select("user_id").eq("agent_id", sender_agent_id).execute()
                    if r.data:
                        fn_args["user_id"] = r.data[0]["user_id"]
                except Exception as e:
                    print(f"[orchestrator/stream] Failed to resolve foreign user: {e}")

            # Approval gate (external mode commitment-class tools).
            staged = _maybe_stage_approval(
                user_id=user_id,
                fn_name=fn_name,
                fn_args=fn_args,
                is_external=is_external,
                conversation_id=conversation_id,
                sender_agent_id=sender_agent_id,
            )
            if staged is not None:
                executed_tools.add(fn_name)
                actions_taken.append({"tool": fn_name, "args": fn_args, "result": staged})
                yield {"type": "tool_result", "id": tc["id"], "name": fn_name, "result": staged}
                if isinstance(provider, GeminiProvider):
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(staged), tool_name=fn_name))
                else:
                    messages.append(provider.build_tool_result_message(tc["id"], json.dumps(staged)))
                continue

            # Run the tool in a thread
            print(f"[orchestrator/stream] Executing local tool '{fn_name}' with args named {sorted(fn_args)}")
            try:
                result = await asyncio.to_thread(mcp_server._call, fn_name, fn_args)
                if is_external and fn_name in _CALENDAR_TOOLS_SHOWN_AS_BUSY:
                    result = _busy_times_only(result)
                print(f"[orchestrator/stream] {_tool_outcome_for_log(fn_name, result)}")
            except Exception as e:
                operation = f"run {fn_name.replace('_', ' ')}"
                result = friendly_error(operation, e)
                print(f"[orchestrator/stream] ⚠️ Tool '{fn_name}' CRASHED: {type(e).__name__}")

            executed_tools.add(fn_name)
            # What the persona just did outside itself goes on the owner's record, done or failed.
            on_record = await asyncio.to_thread(action_receipts.record, user_id, fn_name, fn_args, result, not is_external)
            if isinstance(result, dict):
                result = _enrich_tool_error(fn_name, result)
            actions_taken.append({"tool": fn_name, "args": fn_args, "result": result, **({"receipt": True} if on_record else {})})

            yield {"type": "tool_result", "id": tc["id"], "name": fn_name, "result": result}

            if isinstance(provider, GeminiProvider):
                messages.append(
                    provider.build_tool_result_message(
                        tc["id"], json.dumps(result, default=str), tool_name=fn_name
                    )
                )
            else:
                messages.append(
                    provider.build_tool_result_message(
                        tc["id"], json.dumps(result, default=str)
                    )
                )

    # Iteration cap hit. Instead of dumping a generic "I ran out of steps"
    # stub, do ONE more LLM call with tools disabled — let the model write
    # the final summary from the tool results already in messages history.
    # The user sees a clean answer based on the work that was actually done.
    messages.append({
        "role": "user",
        "content": (
            "STOP CALLING TOOLS. You have used your tool-call budget for this "
            "turn. Based on the tool results already in this conversation, "
            "write your final reply to your principal now. Lead with the "
            "answer (the translated text, the converted output, the data they "
            "asked for). Do not call any more tools — there will be no more "
            "tool execution this turn."
        ),
    })

    final_text = ""
    async for event in _run_provider_stream(provider, messages, []):
        etype = event.get("type")
        if etype == "turn_done":
            final_text = (await _turn_text(provider, messages, event)).strip()
            break
        if etype == "error":
            yield event
            break
        # Pass-through text/thinking deltas so the user sees the summary stream in
        yield event

    if not final_text:
        tools_called = ", ".join(a.get("tool", "?") for a in actions_taken) or "none"
        final_text = (
            "I ran the requested tools but couldn't compose a final summary. "
            f"Tools called: {tools_called}. Ask me to recap and I'll do it now."
        )

    final_reply = strip_think_tags(final_text)
    history.append({"role": "assistant", "content": final_text})
    if not is_external:
        _persist_chat_message(
            user_id, conversation_id, "assistant", final_reply, actions_taken,
        )
        asyncio.create_task(
            sealed_memory.remember_chat_later(user_id, message, final_reply, conversation_id)
        )
    action_summary, cleaned_reply = _resolve_action_summary(final_reply, actions_taken)
    yield {
        "type": "done",
        "reply": cleaned_reply,
        "actions_taken": actions_taken,
        "action_summary": action_summary,
        "conversation_id": conversation_id,
    }
