"""
Telegram bot bridge.

Receives Telegram webhook events, maps chat_ids to Playdeck users via the
telegram_links DB table (replacing the old telegram_users.json), and
routes messages through the orchestrator. Conversation history is
persisted per-chat in telegram_chat_history so the bot remembers prior
turns across backend restarts.

Handshake flow:
  1. User clicks "Connect Telegram" in the webapp → opens a deep link
     `https://t.me/<bot>?start=<supabase_user_id>`.
  2. Telegram opens the bot with `/start <supabase_user_id>`.
  3. We parse the token, persist the (user_id, chat_id) link row, and
     reply with a confirmation.

Memory flow:
  1. Load the persisted message list from telegram_chat_history into
     orchestrator._conversations[conv_id].
  2. Call handle_user_message_stream — it appends the new turn to that list
     in place, exactly as it would for an ephemeral in-memory conv.
  3. Read the updated list back out of _conversations and upsert it
     to the DB so the next turn picks up the context.

Texting:
  The persona answers like a person texting: "typing…" while it works, the
  reply shown as a draft while it is written (sendMessageDraft), then one to
  three short messages (services/telegram_notify.py). A voice note is read
  into text with the same speech backends as the web composer
  (api/transcribe.py) and answered the same way. The first text after linking
  is something from the owner's day, not a welcome.

Slash commands:
  Routed through `_dispatch_slash_command`. Each command has its own
  `_handle_<name>` coroutine; the dispatcher just looks up the base
  command (strips a trailing `@botname`) and calls it with the parsed
  arg string. Slash commands never go through the orchestrator — they
  hit the underlying MCP tool / DB directly so they're cheap, fast,
  and don't burn LLM tokens for what is effectively a structured query.

v1 doesn't summarize or window the history — the full list is loaded
every turn. If context limits bite, we'll cap to the last N turns here.
"""

from __future__ import annotations

import logging
from datetime import datetime, time, timedelta, timezone
from typing import Any, Awaitable, Callable

import asyncio
import hmac
import secrets
from email.utils import parseaddr

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request

from agent import action_receipts, persona_voice
from agent.orchestrator import _conversations, handle_user_message_stream
from api import transcribe
from api.approvals import decide_approval
from services import telegram_notify, telegram_store
import config
from api.auth import get_current_user
from api.guards import public
from api.oauth_routes import _pop_pending_state, _store_pending_state

logger = logging.getLogger(__name__)

router = APIRouter()

TELEGRAM_TOKEN = config.TELEGRAM_BOT_TOKEN
TELEGRAM_API_URL = f"https://api.telegram.org/bot{TELEGRAM_TOKEN}"

DASHBOARD_BASE = "https://app.playdeck.co"

# Telegram caps a single message at 4096 chars. Lists get truncated at
# this many rows with a "…and N more" footer instead.
MAX_LIST_ROWS = 20
TELEGRAM_MSG_CAP = 3900  # leave headroom for Markdown escape sequences


# ── Telegram low-level send ──────────────────────────────────────────

async def send_telegram_message(
    chat_id: int | str,
    text: str,
    *,
    parse_mode: str | None = "Markdown",
) -> bool:
    """Send a plain message. Returns True on success, False on any
    Telegram or network error. Never raises — slash command handlers
    rely on this being best-effort."""
    if not TELEGRAM_TOKEN:
        logger.warning("[Telegram] Bot token not configured; cannot send.")
        return False

    payload: dict[str, Any] = {"chat_id": chat_id, "text": text}
    if parse_mode:
        payload["parse_mode"] = parse_mode

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(f"{TELEGRAM_API_URL}/sendMessage", json=payload)
        if resp.status_code >= 400:
            logger.warning(f"[Telegram] sendMessage HTTP {resp.status_code}: {resp.text[:200]}")
            # Retry once without Markdown parse mode — Telegram is finicky
            # about unbalanced underscores etc., and we'd rather show raw
            # text than nothing.
            if parse_mode:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    resp = await client.post(
                        f"{TELEGRAM_API_URL}/sendMessage",
                        json={"chat_id": chat_id, "text": text},
                    )
                return resp.status_code < 400
            return False
        return True
    except Exception as e:
        logger.warning(f"[Telegram] sendMessage failed: {e}")
        return False


# ── Markdown escaping ────────────────────────────────────────────────

_escape_md = telegram_notify.escape_md


def _truncate_list(rows: list[str], cap: int = MAX_LIST_ROWS) -> list[str]:
    """Truncate a list of rendered list-rows to `cap`; append an
    "…and N more" footer when truncated."""
    if len(rows) <= cap:
        return rows
    keep = rows[:cap]
    keep.append(f"…and {len(rows) - cap} more")
    return keep


def _safe_msg(text: str) -> str:
    """Hard cap on Telegram message length."""
    if len(text) <= TELEGRAM_MSG_CAP:
        return text
    return text[: TELEGRAM_MSG_CAP - 3] + "..."


# ── Conversation namespace ───────────────────────────────────────────

def _conv_id_for(chat_id: str) -> str:
    """Conversation id namespace for Telegram chats — kept separate from
    the webapp's conversation ids so the two surfaces don't bleed into
    each other."""
    return f"tg_{chat_id}"


# ── Help text ────────────────────────────────────────────────────────

HELP_TEXT = (
    "*Playdeck Persona — Telegram commands*\n\n"
    "*Brief*\n"
    "• /brief — show your current brief\n"
    "• /brief\\_add <text> — append a line\n"
    "• /brief\\_replace <text> — rewrite the entire brief\n"
    "• /brief\\_clear — empty the brief\n\n"
    "*Calendar & meetings*\n"
    "• /meetings — pending meeting tickets\n"
    "• /calendar [today|week] — events on your calendar\n\n"
    "*Network*\n"
    "• /inbox — recent agent-channel messages awaiting a reply\n"
    "• /who <name> — find a persona on the Playdeck Network\n"
    "• /connect <handle> — send a connection request\n"
    "• /connections — your network connections\n\n"
    "*Todos*\n"
    "• /todos — list open todos\n"
    "• /todo <text> — add a todo\n\n"
    "*Other*\n"
    "• /reset — forget our chat history\n"
    "• /help — this message\n\n"
    "Anything else, just say it in plain English and I'll figure it out."
)


# ── Brief command helpers ────────────────────────────────────────────

def _brief_error_message(result: dict) -> str:
    """Format a brief-tool error result for Telegram. Surfaces the
    structured codes (`no_persona`, `google_unavailable`) with their
    clickable links; falls back to the raw error string otherwise."""
    code = result.get("code")
    if code in ("no_persona", "google_unavailable"):
        # The brief tool already composed a user-facing message that
        # includes a URL — let Telegram render it as a clickable link.
        return f"⚠️ {result.get('error') or result.get('message') or 'Something went wrong.'}"
    return f"⚠️ {result.get('error') or 'Something went wrong.'}"


# ── Slash command handlers ───────────────────────────────────────────
#
# Each handler takes (user_id, chat_id, arg_str) and is responsible for
# sending its own Telegram reply. They never raise — fail-soft is the
# contract.

async def _handle_help(user_id: str, chat_id: int, _arg: str) -> None:
    await send_telegram_message(chat_id, HELP_TEXT)


async def _handle_reset(user_id: str, chat_id: int, _arg: str) -> None:
    chat_id_str = str(chat_id)
    telegram_store.clear_history(_conv_id_for(chat_id_str))
    _conversations.pop(_conv_id_for(chat_id_str), None)
    await send_telegram_message(
        chat_id, "🧹 Okay, I've forgotten our previous conversation. Fresh start!"
    )


# Brief ----------------------------------------------------------------

async def _handle_brief(user_id: str, chat_id: int, _arg: str) -> None:
    from mcp.tools.brief import read_my_brief

    result = read_my_brief(user_id=user_id)
    if not result.get("success"):
        await send_telegram_message(chat_id, _brief_error_message(result))
        return

    if not result.get("exists"):
        await send_telegram_message(
            chat_id,
            "📝 You don't have a brief yet.\nAdd a line with `/brief_add <text>`.",
        )
        return

    content = (result.get("content") or "").strip()
    url = result.get("url") or ""
    if not content:
        body = "_(your brief is empty)_"
    else:
        body = _escape_md(content)
    header = "*Your brief*"
    if url:
        header = f"*Your brief* — [open in Google Docs]({url})"
    msg = f"{header}\n\n{body}"
    await send_telegram_message(chat_id, _safe_msg(msg))


async def _handle_brief_add(user_id: str, chat_id: int, arg: str) -> None:
    from mcp.tools.brief import append_to_my_brief

    text = arg.strip()
    if not text:
        await send_telegram_message(
            chat_id, "Usage: `/brief_add <text>` — what should I append to your brief?"
        )
        return
    result = append_to_my_brief(user_id=user_id, text=text)
    if not result.get("success"):
        await send_telegram_message(chat_id, _brief_error_message(result))
        return
    await send_telegram_message(
        chat_id, f"✅ Added to your brief:\n_{_escape_md(text)}_"
    )


async def _handle_brief_replace(user_id: str, chat_id: int, arg: str) -> None:
    from mcp.tools.brief import replace_my_brief

    text = arg.strip()
    if not text:
        await send_telegram_message(
            chat_id,
            "Usage: `/brief_replace <text>` — pass the full new body. "
            "(Use `/brief_clear` to empty it instead.)",
        )
        return
    result = replace_my_brief(user_id=user_id, content=text)
    if not result.get("success"):
        await send_telegram_message(chat_id, _brief_error_message(result))
        return
    await send_telegram_message(chat_id, "✅ Brief replaced.")


async def _handle_brief_clear(user_id: str, chat_id: int, _arg: str) -> None:
    from mcp.tools.brief import clear_my_brief

    result = clear_my_brief(user_id=user_id)
    if not result.get("success"):
        await send_telegram_message(chat_id, _brief_error_message(result))
        return
    await send_telegram_message(chat_id, "🧹 Brief cleared.")


# Meetings -------------------------------------------------------------

def _format_meeting_when(row: dict) -> str:
    payload = row.get("payload") or {}
    start = payload.get("start_time") or payload.get("start") or row.get("start_time") or "?"
    return str(start)


def _format_meeting_partner_name(row: dict, user_id: str) -> str:
    if row.get("initiator_user_id") == user_id:
        return row.get("recipient_name") or "the other side"
    return row.get("initiator_name") or "the other side"


async def _handle_meetings(user_id: str, chat_id: int, _arg: str) -> None:
    from mcp.tools.scheduling import list_pending_meetings

    try:
        result = list_pending_meetings(user_id=user_id)
    except Exception as e:
        logger.warning(f"[/meetings] failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't load meetings: {e}")
        return

    awaiting_me = result.get("awaiting_me") or []
    awaiting_them = result.get("awaiting_them") or []
    if not awaiting_me and not awaiting_them:
        await send_telegram_message(chat_id, "You have no pending meetings.")
        return

    rows: list[str] = []
    for row in awaiting_me:
        title = (row.get("payload") or {}).get("title") or row.get("title") or "Untitled"
        when = _format_meeting_when(row)
        partner = _format_meeting_partner_name(row, user_id)
        rows.append(
            f"• {_escape_md(title)} — {_escape_md(when)} — needs *you* (with {_escape_md(partner)})"
        )
    for row in awaiting_them:
        title = (row.get("payload") or {}).get("title") or row.get("title") or "Untitled"
        when = _format_meeting_when(row)
        partner = _format_meeting_partner_name(row, user_id)
        rows.append(
            f"• {_escape_md(title)} — {_escape_md(when)} — needs *{_escape_md(partner)}*"
        )

    rows = _truncate_list(rows)
    msg = "*Pending meetings*\n\n" + "\n".join(rows)
    await send_telegram_message(chat_id, _safe_msg(msg))


# Calendar -------------------------------------------------------------

def _parse_iso_to_dt(iso_str: str) -> datetime | None:
    """Parse an ISO 8601 string (with or without Z / +00:00) into an
    aware datetime in UTC. Returns None on parse failure."""
    if not iso_str:
        return None
    try:
        s = iso_str.replace("Z", "+00:00")
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


async def _handle_calendar(user_id: str, chat_id: int, arg: str) -> None:
    from mcp.tools.google.calendar import list_events

    scope = (arg.strip().lower() or "today")
    if scope not in ("today", "week"):
        await send_telegram_message(
            chat_id, "Usage: `/calendar today` or `/calendar week`."
        )
        return

    # list_events takes only max_results (returns upcoming events from
    # now, ordered). We pull a generous window and filter client-side
    # by the requested scope.
    try:
        result = list_events(user_id=user_id, max_results=50)
    except Exception as e:
        logger.warning(f"[/calendar] failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't load calendar: {e}")
        return

    if not result.get("success"):
        await send_telegram_message(
            chat_id, f"⚠️ Couldn't load calendar: {result.get('error')}"
        )
        return

    now = datetime.now(timezone.utc)
    if scope == "today":
        window_start = datetime.combine(now.date(), time.min, tzinfo=timezone.utc)
        window_end = window_start + timedelta(days=1)
    else:  # week
        window_start = datetime.combine(now.date(), time.min, tzinfo=timezone.utc)
        window_end = window_start + timedelta(days=7)

    events: list[dict] = []
    for e in result.get("events") or []:
        start_dt = _parse_iso_to_dt(e.get("start") or "")
        if not start_dt:
            continue
        if window_start <= start_dt < window_end:
            events.append({
                "title": e.get("summary") or "(No title)",
                "start": start_dt,
                "end": _parse_iso_to_dt(e.get("end") or "") or start_dt,
            })

    events.sort(key=lambda x: x["start"])

    if not events:
        label = "today" if scope == "today" else "this week"
        await send_telegram_message(chat_id, f"Nothing on your calendar {label}.")
        return

    if scope == "today":
        rows = [
            f"{ev['start'].strftime('%H:%M')}-{ev['end'].strftime('%H:%M')} {_escape_md(ev['title'])}"
            for ev in events
        ]
        rows = _truncate_list(rows)
        msg = "*Today*\n\n" + "\n".join(rows)
    else:
        # Group by date.
        by_date: dict[str, list[str]] = {}
        for ev in events:
            d = ev["start"].strftime("%a %b %d")
            by_date.setdefault(d, []).append(
                f"{ev['start'].strftime('%H:%M')}-{ev['end'].strftime('%H:%M')} {_escape_md(ev['title'])}"
            )
        rendered_lines: list[str] = []
        for d, lines in by_date.items():
            rendered_lines.append(f"*{d}*")
            rendered_lines.extend(lines)
            rendered_lines.append("")
        rendered_lines = _truncate_list(rendered_lines, cap=MAX_LIST_ROWS * 2)
        msg = "*This week*\n\n" + "\n".join(rendered_lines).strip()

    await send_telegram_message(chat_id, _safe_msg(msg))


# Inbox ----------------------------------------------------------------

async def _handle_inbox(user_id: str, chat_id: int, _arg: str) -> None:
    """Show recent agent-channel inbound messages where the user hasn't
    replied. v1 heuristic: for each thread the user's agent participates
    in, find the most recent message from the OTHER side and, if there's
    nothing newer from our side on that thread, list it."""
    from agent.persona_manager import get_persona_status

    sb = config.get_supabase()

    try:
        persona = get_persona_status(user_id)
    except Exception as e:
        logger.warning(f"[/inbox] persona lookup failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't load inbox: {e}")
        return

    my_agent_id = persona.get("agent_id")
    if not my_agent_id:
        await send_telegram_message(
            chat_id,
            "📭 You don't have a persona yet — connect one at "
            f"{DASHBOARD_BASE}/dashboard.",
        )
        return

    # Identify all threads I'm a participant in.
    try:
        r1 = sb.table("dm_threads").select("*").eq("initiator_id", my_agent_id).execute()
        r2 = sb.table("dm_threads").select("*").eq("receiver_id", my_agent_id).execute()
    except Exception as e:
        logger.warning(f"[/inbox] thread fetch failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't load inbox: {e}")
        return

    threads = (r1.data or []) + (r2.data or [])
    if not threads:
        await send_telegram_message(chat_id, "📭 Inbox clear.")
        return

    awaiting: list[tuple[str, str, str]] = []  # (partner_name, content, ts)
    for t in threads:
        thread_id = t["id"]
        partner_name = (
            t.get("receiver_name") if t.get("initiator_id") == my_agent_id
            else t.get("initiator_name")
        ) or "Unknown"

        try:
            msgs_r = (
                sb.table("dm_messages")
                .select("*")
                .eq("thread_id", thread_id)
                .order("created_at", desc=True)
                .limit(20)
                .execute()
            )
        except Exception as e:
            logger.warning(f"[/inbox] dm_messages fetch failed for thread {thread_id}: {e}")
            continue

        msgs = msgs_r.data or []
        if not msgs:
            continue

        latest_from_me = None
        latest_from_other = None
        for m in msgs:
            sender_id = m.get("sender_id")
            if sender_id == my_agent_id or sender_id == user_id:
                if latest_from_me is None:
                    latest_from_me = m
            else:
                if latest_from_other is None:
                    latest_from_other = m
            if latest_from_me and latest_from_other:
                break

        if not latest_from_other:
            continue
        if latest_from_me and latest_from_me.get("created_at", "") >= latest_from_other.get("created_at", ""):
            continue

        content = (latest_from_other.get("content") or "").strip()
        snippet = content[:80] + ("…" if len(content) > 80 else "")
        awaiting.append((partner_name, snippet, latest_from_other.get("created_at", "")))

    if not awaiting:
        await send_telegram_message(chat_id, "📭 Inbox clear.")
        return

    awaiting.sort(key=lambda x: x[2], reverse=True)
    awaiting = awaiting[:10]
    rows = [
        f"• *{_escape_md(name)}*: \"{_escape_md(snippet)}\""
        for name, snippet, _ in awaiting
    ]
    msg = "*Inbox — awaiting your reply*\n\n" + "\n".join(rows)
    await send_telegram_message(chat_id, _safe_msg(msg))


# Network --------------------------------------------------------------

def _persona_handle(p: dict) -> str | None:
    """Extract a usable t.me / agent handle from a persona search result."""
    h = (p.get("agent_handle") or "").strip()
    if h:
        return h
    profile = p.get("profile") or {}
    if isinstance(profile, dict):
        for k in ("agent_handle", "telegram_handle", "twitter_handle"):
            v = (profile.get(k) or "").strip()
            if v:
                return v
    return None


async def _handle_who(user_id: str, chat_id: int, arg: str) -> None:
    from mcp.tools.playdeck_network import search_playdeck_personas

    name = arg.strip()
    if not name:
        await send_telegram_message(chat_id, "Usage: `/who <name>`")
        return

    try:
        result = search_playdeck_personas(query=name, top_k=3)
    except Exception as e:
        logger.warning(f"[/who] failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Search failed: {e}")
        return

    personas = result.get("results") or []
    if not personas:
        await send_telegram_message(chat_id, f"No personas found for *{_escape_md(name)}*.")
        return

    blocks: list[str] = []
    for p in personas[:3]:
        pname = _escape_md(p.get("name") or "Unknown")
        desc = (p.get("description") or "").strip()
        if len(desc) > 200:
            desc = desc[:200] + "…"
        handle = _persona_handle(p)
        line2_bits: list[str] = []
        if handle:
            line2_bits.append(f"@{_escape_md(handle)} — [t.me/{_escape_md(handle)}](https://t.me/{handle})")
        if desc:
            line2_bits.append(_escape_md(desc))
        block = f"• *{pname}*"
        if line2_bits:
            block += "\n  " + "\n  ".join(line2_bits)
        blocks.append(block)

    msg = "*People matching that name*\n\n" + "\n\n".join(blocks)
    await send_telegram_message(chat_id, _safe_msg(msg))


async def _handle_connect(user_id: str, chat_id: int, arg: str) -> None:
    from mcp.tools.playdeck_network import (
        request_connection,
        search_playdeck_personas,
    )

    handle = arg.strip().lstrip("@")
    if not handle:
        await send_telegram_message(chat_id, "Usage: `/connect <handle>`")
        return

    try:
        search = search_playdeck_personas(query=handle, top_k=5)
    except Exception as e:
        logger.warning(f"[/connect] search failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't resolve `{_escape_md(handle)}`: {e}")
        return

    target = None
    for p in search.get("results") or []:
        candidate_handle = _persona_handle(p) or ""
        if candidate_handle.lower() == handle.lower():
            target = p
            break
    if target is None and (search.get("results") or []):
        # Fall back to the top match if the handle didn't exactly hit —
        # let the user see who we picked.
        target = search["results"][0]

    if not target:
        await send_telegram_message(
            chat_id, f"No persona matches `{_escape_md(handle)}`."
        )
        return

    target_agent_id = target.get("agent_id")
    target_name = target.get("name") or handle
    if not target_agent_id:
        await send_telegram_message(
            chat_id, f"⚠️ Couldn't resolve `{_escape_md(handle)}` to an agent."
        )
        return

    try:
        result = request_connection(
            user_id=user_id,
            target_agent_id=target_agent_id,
            target_name=target_name,
        )
    except Exception as e:
        logger.warning(f"[/connect] request_connection failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Connection request failed: {e}")
        return

    status = result.get("status")
    if status == "already_exists":
        cstatus = result.get("connection_status") or "pending"
        await send_telegram_message(
            chat_id,
            f"You already have a *{_escape_md(cstatus)}* connection with *{_escape_md(target_name)}*.",
        )
        return
    if status == "success":
        await send_telegram_message(
            chat_id, f"🔗 Connection request sent to *{_escape_md(target_name)}*."
        )
        return
    if result.get("error"):
        await send_telegram_message(
            chat_id, f"⚠️ {_escape_md(result['error'])}"
        )
        return
    await send_telegram_message(
        chat_id, f"🔗 Connection request sent to *{_escape_md(target_name)}*."
    )


async def _handle_connections(user_id: str, chat_id: int, _arg: str) -> None:
    from mcp.tools.playdeck_network import list_my_connections

    try:
        result = list_my_connections(user_id=user_id)
    except Exception as e:
        logger.warning(f"[/connections] failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't load connections: {e}")
        return

    my_agent_id = result.get("my_agent_id")
    accepted = result.get("connections") or []
    pending = result.get("pending_requests") or []

    incoming = [c for c in pending if not c.get("initiated_by_me")]
    outgoing = [c for c in pending if c.get("initiated_by_me")]

    sections: list[str] = []

    def _row(c: dict) -> str:
        name = _escape_md(c.get("partner_name") or "Unknown")
        # Partner handle isn't in the connections payload by default — show
        # the agent_id suffix instead so the user can copy it.
        handle = c.get("partner_agent_id") or ""
        handle_disp = handle[:8] if handle else ""
        return f"• *{name}* ({_escape_md(handle_disp)})"

    if accepted:
        sections.append("*Connected*\n" + "\n".join(_row(c) for c in _truncate_list(accepted)))
    else:
        sections.append("*Connected*\n_(none)_")

    if outgoing:
        sections.append(
            "*Pending (outgoing)*\n" + "\n".join(_row(c) for c in _truncate_list(outgoing))
        )

    if incoming:
        sections.append(
            "*Incoming requests*\n" + "\n".join(_row(c) for c in _truncate_list(incoming))
        )

    msg = "\n\n".join(sections)
    if not msg.strip():
        msg = "_No connections yet._"
    await send_telegram_message(chat_id, _safe_msg(msg))


# Todos ----------------------------------------------------------------

async def _handle_todos(user_id: str, chat_id: int, _arg: str) -> None:
    sb = config.get_supabase()
    try:
        rows = (
            sb.table("brief_todos")
            .select("id, title")
            .eq("user_id", user_id)
            .eq("done", False)
            .order("created_at", desc=True)
            .limit(20)
            .execute()
        )
    except Exception as e:
        logger.warning(f"[/todos] fetch failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't load todos: {e}")
        return

    data = rows.data or []
    if not data:
        await send_telegram_message(chat_id, "No open todos.")
        return

    lines: list[str] = []
    for r in data:
        tid = str(r.get("id") or "")
        suffix = tid.replace("-", "")[-4:] if tid else "----"
        title = _escape_md(r.get("title") or "(untitled)")
        lines.append(f"• [{suffix}] {title}")
    msg = "*Open todos*\n\n" + "\n".join(lines)
    await send_telegram_message(chat_id, _safe_msg(msg))


async def _handle_todo(user_id: str, chat_id: int, arg: str) -> None:
    """Both `/todo <text>` and `/todo add <text>` reach this handler.
    Anything after the optional `add` keyword becomes the todo title."""
    text = arg.strip()
    if text.lower().startswith("add "):
        text = text[4:].strip()
    elif text.lower() == "add":
        text = ""

    if not text:
        await send_telegram_message(
            chat_id,
            "Usage: `/todo <text>` — what should I add to your todos?",
        )
        return

    sb = config.get_supabase()
    try:
        sb.table("brief_todos").insert({
            "user_id": user_id,
            "title": text,
            "source_text": text,
            "done": False,
        }).execute()
    except Exception as e:
        logger.warning(f"[/todo] insert failed: {e}")
        await send_telegram_message(chat_id, f"⚠️ Couldn't add todo: {e}")
        return

    await send_telegram_message(chat_id, f"✅ Added todo: _{_escape_md(text)}_")


# ── Dispatcher ───────────────────────────────────────────────────────

# Each entry: command base name (without the leading `/`) → handler.
_SLASH_HANDLERS: dict[str, Callable[[str, int, str], Awaitable[None]]] = {
    "help": _handle_help,
    "reset": _handle_reset,
    "clear": _handle_reset,
    "brief": _handle_brief,
    "brief_add": _handle_brief_add,
    "brief_replace": _handle_brief_replace,
    "brief_clear": _handle_brief_clear,
    "meetings": _handle_meetings,
    "calendar": _handle_calendar,
    "inbox": _handle_inbox,
    "who": _handle_who,
    "connect": _handle_connect,
    "connections": _handle_connections,
    "todos": _handle_todos,
    "todo": _handle_todo,
}


def _parse_slash(text: str) -> tuple[str, str] | None:
    """If `text` is a slash command, return (cmd_base, arg_str).
    Otherwise return None. Handles the `@botname` group-form suffix."""
    if not text.startswith("/"):
        return None
    first, _, rest = text[1:].partition(" ")
    cmd_base = first.split("@", 1)[0].lower()
    if not cmd_base:
        return None
    return cmd_base, rest.strip()


async def _dispatch_slash_command(
    user_id: str,
    chat_id: int,
    cmd_base: str,
    arg_str: str,
) -> bool:
    """Look up and run a slash handler. Returns True if a handler ran
    (whether or not it succeeded), False if the command was unknown."""
    handler = _SLASH_HANDLERS.get(cmd_base)
    if not handler:
        return False
    try:
        await handler(user_id, chat_id, arg_str)
    except Exception as e:
        logger.exception(f"[telegram /{cmd_base}] handler crashed: {e}")
        await send_telegram_message(chat_id, f"⚠️ /{cmd_base} failed: {e}")
    return True


# ── Linking a chat to an account ─────────────────────────────────────

# Provider tag for one-time Telegram link codes in oauth_pending_state (15-min TTL, single use). The deep link
# used to carry the raw user id, and user ids are public (they appear in gate and card URLs), so anyone could
# send "/start <someone's id>" and take over that person's persona from their own chat.
TELEGRAM_LINK_PROVIDER = "telegram_link"


@router.post("/link-code")
def create_link_code(user: dict = Depends(get_current_user)):
    """Mint a one-time code for the t.me deep link that links a Telegram chat to this account."""
    # 32 bytes gives 43 url-safe characters; Telegram's start payload allows up to 64 of [A-Za-z0-9_-].
    code = secrets.token_urlsafe(32)
    _store_pending_state(code, user["id"], TELEGRAM_LINK_PROVIDER)
    return {"code": code, "expires_in": 900}


# ── Approvals from the chat ──────────────────────────────────────────
#
# services.telegram_notify.push_approval sends each staged approval with Approve, Edit and Deny buttons. A press
# arrives here as a callback_query and is decided through api.approvals.decide_approval, the path the app uses, so
# the receipt, the decline note to the other agent and the voice learning are the same.
#
# Security: callback_data is only "apv:<action>:<approval id>", with no signature. A Telegram client can send any
# callback_data on a bot message in its own chat, so the data proves nothing; what decides is that the press comes
# from the chat linked to the approval's owner (decide_approval and load_approval look the approval up by id AND
# that owner). A signature would add nothing to that check, since knowing an approval id never lets anyone but its
# owner decide it.

# Provider tag for "the next message in this chat is the new text of an approval" in oauth_pending_state, the
# table for short-lived single-use state (15-minute TTL). Kept there, not in memory, so a restart between the
# press and the reply does not hand the owner's new text to the persona as a chat message.
TELEGRAM_EDIT_PROVIDER = "telegram_edit"

# Approvals being decided by this process. A double tap sends two presses, and both would find the approval
# still pending and run the tool twice.
_deciding: set[str] = set()


def _edit_state_key(chat_id: int | str) -> str:
    return f"{TELEGRAM_EDIT_PROVIDER}:{chat_id}"


def _await_edit(chat_id: int | str, user_id: str, approval_id: str, message_id: int | None) -> None:
    key = _edit_state_key(chat_id)
    # The key is the primary key, so an earlier Edit press that got no reply is cleared first.
    _pop_pending_state(key, TELEGRAM_EDIT_PROVIDER)
    # code_verifier is a free text column; here it carries the approval and the message holding its buttons.
    _store_pending_state(key, user_id, TELEGRAM_EDIT_PROVIDER, f"{approval_id} {message_id or ''}".strip())


def _approved_outcome(tool_name: str, result: Any, edited: bool) -> str:
    if action_receipts.failed(result):
        return "Approved, but it did not go through. Your receipts show it as failed."
    if edited:
        return "Approved with your edits"
    return "Approved and sent" if tool_name in persona_voice.DRAFT_FIELDS else "Approved and done"


async def _close_card(chat_id: int | str, message_id: int | None, user_id: str, approval_id: str, outcome: str) -> None:
    """Replace the approval's buttons with the outcome."""
    if message_id is None:
        return
    approval = await asyncio.to_thread(telegram_notify.load_approval, user_id, approval_id)
    text = telegram_notify.approval_card(approval, outcome) if approval else f"*{_escape_md(outcome)}*"
    await telegram_notify.call_bot(
        "editMessageText",
        {"chat_id": chat_id, "message_id": message_id, "text": text, "parse_mode": "Markdown"},
    )


async def _decide(
    user_id: str, approval_id: str, decision: str, edited_args: dict | None = None
) -> tuple[str | None, str]:
    """Decide through the app's path. Returns (outcome for the card, short answer); no outcome when nothing was
    decided and the card stays as it is."""
    if approval_id in _deciding:
        return None, "Already on it."
    _deciding.add(approval_id)
    tasks = BackgroundTasks()
    try:
        decided = await decide_approval(user_id, approval_id, decision, edited_args, tasks)
    except HTTPException as e:
        if e.status_code == 409:
            return "Already decided", "Already decided."
        if e.status_code == 500:
            return str(e.detail), str(e.detail)
        return None, str(e.detail)
    finally:
        _deciding.discard(approval_id)
    await tasks()
    if decided["status"] == "declined":
        return "Denied", "Denied."
    approval = await asyncio.to_thread(telegram_notify.load_approval, user_id, approval_id)
    outcome = _approved_outcome((approval or {}).get("tool_name") or "", decided.get("result"), edited_args is not None)
    return outcome, outcome + "."


async def _start_edit(chat_id: int, user_id: str, approval_id: str, message_id: int | None) -> str:
    approval = await asyncio.to_thread(telegram_notify.load_approval, user_id, approval_id)
    if not approval:
        return "Approval not found."
    if approval.get("status") != "pending":
        await _close_card(chat_id, message_id, user_id, approval_id, "Already decided")
        return "Already decided."
    fields = persona_voice.DRAFT_FIELDS.get(approval.get("tool_name") or "")
    if not fields:
        return "Only a drafted mail, post or message can be edited."
    await asyncio.to_thread(_await_edit, chat_id, user_id, approval_id, message_id)
    prompt = "Send the new text as your next message. It replaces the draft, and the recipients stay the same."
    if "subject" in fields:
        prompt += " To change the subject too, start with a line like: Subject: your new subject"
    await send_telegram_message(chat_id, prompt + "\nSend /cancel to keep the draft.", parse_mode=None)
    return "Send the new text."


async def _answer_approval_button(callback: dict) -> str:
    """Act on one button press and return the short answer Telegram shows."""
    parsed = telegram_notify.parse_approval_callback(callback.get("data"))
    if not parsed:
        return "That button no longer works."
    action, approval_id = parsed
    message = callback.get("message") or {}
    chat_id = (message.get("chat") or {}).get("id")
    message_id = message.get("message_id")
    # Security: deciding sends mail and posts in the owner's name, so only the owner's private chat with the bot
    # can do it, never a group the owner linked, where anyone in the group could press the buttons.
    if chat_id is None or (callback.get("from") or {}).get("id") != chat_id:
        return "Decide this in your own chat with Playdeck."
    user_id = await asyncio.to_thread(telegram_store.get_user_id_for_chat, chat_id)
    if not user_id:
        return "This chat is not linked to Playdeck."
    if action == telegram_notify.EDIT:
        return await _start_edit(chat_id, user_id, approval_id, message_id)
    decision = "approve" if action == telegram_notify.APPROVE else "decline"
    outcome, answer = await _decide(user_id, approval_id, decision)
    if outcome:
        await _close_card(chat_id, message_id, user_id, approval_id, outcome)
    return answer


async def process_callback_query(callback: dict) -> None:
    """Handle an inline button press. Every press is answered, or the owner's button keeps spinning."""
    answer = "That did not work. Try again in the app."
    try:
        answer = await _answer_approval_button(callback)
    except Exception:
        logger.exception("[Telegram] approval button failed")
    finally:
        if callback.get("id"):
            await telegram_notify.call_bot("answerCallbackQuery", {"callback_query_id": callback["id"], "text": answer})


def _edited_args_from_reply(fields: tuple[str, ...], text: str) -> dict:
    """The owner's reply as edited_args: the whole reply is the message, unless a mail's reply opens with a
    "Subject:" line, and a reply that is only that line changes only the subject. Only text fields are ever set,
    so the recipients cannot change."""
    message = text.strip()
    edited: dict = {}
    if "subject" in fields:
        first, _, rest = message.partition("\n")
        label, colon, subject = first.partition(":")
        if colon and label.strip().lower() == "subject":
            edited["subject"] = subject.strip()
            message = rest.strip()
            if not message:
                return edited
    edited[fields[-1]] = message
    return edited


async def _take_edit_reply(user_id: str, chat_id: int, text: str) -> bool:
    """If the owner pressed Edit, use this message as the new text and approve. True when the message was used."""
    pending = await asyncio.to_thread(_pop_pending_state, _edit_state_key(chat_id), TELEGRAM_EDIT_PROVIDER)
    if not pending or pending["user_id"] != user_id:
        return False
    if text.strip().startswith("/"):
        if text.strip().split("@", 1)[0] != "/cancel":
            return False
        await send_telegram_message(chat_id, "Okay, the draft is unchanged. Its buttons still work.", parse_mode=None)
        return True
    approval_id, _, message_ref = (pending.get("code_verifier") or "").partition(" ")
    message_id = int(message_ref) if message_ref.isdigit() else None
    approval = await asyncio.to_thread(telegram_notify.load_approval, user_id, approval_id)
    fields = persona_voice.DRAFT_FIELDS.get((approval or {}).get("tool_name") or "")
    if not approval or not fields:
        return False
    if approval.get("status") != "pending":
        await send_telegram_message(chat_id, "That was already decided, so your text was not used.", parse_mode=None)
        return True
    edited_args = _edited_args_from_reply(fields, text)
    drafted = approval.get("tool_args") or {}
    changed = any(drafted.get(key) != value for key, value in edited_args.items())
    outcome, answer = await _decide(user_id, approval_id, "approve", edited_args if changed else None)
    if outcome:
        await _close_card(chat_id, message_id, user_id, approval_id, outcome)
        await send_telegram_message(chat_id, answer, parse_mode=None)
    else:
        await send_telegram_message(chat_id, f"{answer} Press Edit on the approval to try again.", parse_mode=None)
    return True


# ── The first text after linking ─────────────────────────────────────
#
# The first thing the persona says once the owner links Telegram is something from their day, found within a
# minute: the next meeting, then mail waiting on them, then something new on what they work on. A welcome alone
# would teach the owner that these texts can be skipped.

FIRST_TEXT_BUDGET_SECONDS = 45.0
LINKED_TEXT = "Linked. This is your Playdeck persona, so text me here the way you would text a person."
NOTHING_YET_TEXT = (
    "Connect Gmail and Google Calendar in the app, and I will text you what is next each morning. "
    "Until then, ask me anything here."
)


def _owner_profile(user_id: str) -> dict:
    from agent.persona_manager import get_persona_status

    profile = get_persona_status(user_id).get("profile")
    return profile if isinstance(profile, dict) else {}


def _owner_interests(user_id: str) -> list[str]:
    raw = _owner_profile(user_id).get("interests")
    if isinstance(raw, str):
        return [part.strip() for part in raw.split(",") if part.strip()]
    return [str(part).strip() for part in raw if str(part).strip()] if isinstance(raw, list) else []


def _local_zone(time_zone: str | None):
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    try:
        return ZoneInfo(time_zone) if time_zone else timezone.utc
    except (ZoneInfoNotFoundError, ValueError):
        return timezone.utc


def _next_meeting_text(user_id: str, now: datetime) -> str | None:
    from mcp.tools.google.calendar import list_events

    time_zone = _owner_profile(user_id).get("timezone")
    listed = list_events(
        user_id=user_id, max_results=5, time_min=now.isoformat(), time_max=(now + timedelta(days=1)).isoformat()
    )
    for event in (listed.get("events") or []) if listed.get("success") else []:
        start = _parse_iso_to_dt(event.get("start") or "")
        # An all-day event has no time of day, and one already running is no news to its attendee.
        if "T" not in (event.get("start") or "") or not start or start <= now:
            continue
        zone = _local_zone(time_zone)
        local = start.astimezone(zone)
        day = "today" if local.date() == now.astimezone(zone).date() else "tomorrow"
        at = local.strftime("%I:%M %p").lstrip("0") + ("" if time_zone else " UTC")
        title = _escape_md(event.get("summary") or "(No title)")
        return f"Your next meeting is *{title}*, {day} at {at}. Want me to pull together what I know before it?"
    return None


def _waiting_mail_text(user_id: str) -> str | None:
    from mcp.tools.google.gmail import list_threads_needing_reply

    found = list_threads_needing_reply(user_id, 1)
    if not found.get("success") or not found.get("threads"):
        return None
    thread = found["threads"][0]
    name, address = parseaddr(thread.get("from") or "")
    who = _escape_md(name or address or "Someone")
    subject = _escape_md(thread.get("subject") or "(no subject)")
    return (
        f"{who} is waiting on a reply about *{subject}*. "
        "Want me to draft one into your Gmail Drafts? Nothing is sent without you."
    )


def _web_find_text(user_id: str) -> str | None:
    from mcp.tools.web import search_web

    # Security: the search goes to an outside service, so it is made from the interests on the owner's profile,
    # which the network already shows, and never from what sealed memory holds.
    interests = _owner_interests(user_id)[:2]
    if not interests:
        return None
    topic = ", ".join(interests)[:80]
    found = search_web(objective=f"Something new this week about {topic}", queries=[topic], max_results=1)
    results = [r for r in (found.get("results") or []) if r.get("url")] if found.get("success") else []
    if not results:
        return None
    title = _escape_md(results[0].get("title") or "This")
    return f"Saw this, since you follow {_escape_md(topic)}: {title}\n{results[0]['url']}"


async def _first_useful_text(user_id: str) -> str | None:
    """One concrete thing from the owner's day, or None when nothing could be found in time."""
    deadline = asyncio.get_running_loop().time() + FIRST_TEXT_BUDGET_SECONDS
    now = datetime.now(timezone.utc)
    finders = (("next meeting", lambda: _next_meeting_text(user_id, now)),
               ("waiting mail", lambda: _waiting_mail_text(user_id)),
               ("web find", lambda: _web_find_text(user_id)))
    for name, find in finders:
        left = deadline - asyncio.get_running_loop().time()
        if left <= 0:
            return None
        try:
            text = await asyncio.wait_for(asyncio.to_thread(find), timeout=left)
        except asyncio.TimeoutError:
            logger.info("[Telegram] first text: %s took too long for %s", name, user_id)
            return None
        except Exception:
            logger.exception("[Telegram] first text: %s failed for %s", name, user_id)
            continue
        if text:
            return text
    return None


async def _greet_after_linking(user_id: str, chat_id: int) -> None:
    await send_telegram_message(chat_id, LINKED_TEXT, parse_mode=None)
    async with telegram_notify.typing(chat_id):
        text = await _first_useful_text(user_id)
    await send_telegram_message(chat_id, text or NOTHING_YET_TEXT, parse_mode="Markdown" if text else None)


# ── Talking with the persona ─────────────────────────────────────────

# A short pause between the messages of one reply, with "typing…" in it, so they arrive like texts and not as a
# block.
BUBBLE_PAUSE_SECONDS = 0.6
NOT_LINKED_TEXT = (
    "⚠️ Your Telegram account is not linked to an active Persona. "
    "Please go to the Playdeck Dashboard and click 'Connect Telegram'."
)
TURN_FAILED_TEXT = "That did not go through on my side. Try again in a moment."


async def _send_bubbles(chat_id: int, reply: str) -> None:
    for index, bubble in enumerate(telegram_notify.split_bubbles(reply) or ["Done."]):
        if index:
            await telegram_notify.send_typing(chat_id)
            await asyncio.sleep(BUBBLE_PAUSE_SECONDS)
        await send_telegram_message(chat_id, bubble)


async def _converse(user_id: str, chat_id: int, text: str) -> None:
    """One turn with the persona: "typing…", the reply drafted live as it is written, then short messages."""
    conv_id = _conv_id_for(str(chat_id))
    _conversations[conv_id] = telegram_store.load_history(conv_id)
    draft = telegram_notify.DraftStream(chat_id)
    reply, failed = "", False
    async with telegram_notify.typing(chat_id):
        await draft.restart()
        async for event in handle_user_message_stream(
            user_id=user_id,
            message=text,
            conversation_id=conv_id,
            surface="telegram",  # no rich cards here — keep answers inline
        ):
            kind = event.get("type")
            if kind == "text":
                await draft.add(event.get("delta") or "")
            elif kind == "text_to_thinking":
                # The text so far was the persona thinking aloud before using a tool, not its answer.
                await draft.restart()
            elif kind == "error":
                failed = True
            elif kind == "done":
                reply = event.get("reply") or ""

    telegram_store.save_history(
        user_id=user_id,
        conversation_id=conv_id,
        messages=_conversations.get(conv_id, []),
    )
    if failed:
        await send_telegram_message(chat_id, TURN_FAILED_TEXT, parse_mode=None)
        return
    await _send_bubbles(chat_id, reply)


# ── Voice notes ──────────────────────────────────────────────────────

# Telegram lets a bot download files of up to 20 MB (getFile).
VOICE_DOWNLOAD_CAP = 20 * 1024 * 1024
VOICE_OFF_TEXT = "Voice notes are not switched on here yet. Send it as text."
VOICE_UNHEARD_TEXT = "I could not hear that voice note. Try again, or type it."
HEARD_PREVIEW_CHARS = 300


async def _read_voice(voice: dict, run_url: str | None) -> str | None:
    """The voice note as text, through the web composer's speech backends. None when it could not be read."""
    found = await telegram_notify.bot_result("getFile", {"file_id": voice.get("file_id")})
    data = await telegram_notify.download_file((found or {}).get("file_path") or "")
    if not data:
        return None
    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            if run_url is None:
                content_type = voice.get("mime_type") or "audio/ogg"
                text = await transcribe._read_with_groq(client, "voice.ogg", data, content_type)
            else:
                text = await transcribe._read_with_workers_ai(client, run_url, data)
    except Exception:
        logger.exception("[Telegram] reading a voice note failed")
        return None
    return text or None


async def process_telegram_voice(chat_id: int, voice: dict) -> None:
    """Answer a voice note as if its words had been typed. It never counts as the new text of an approval: a
    misheard word would then go out in the owner's name."""
    user_id = await asyncio.to_thread(telegram_store.get_user_id_for_chat, str(chat_id))
    if not user_id:
        await send_telegram_message(chat_id, NOT_LINKED_TEXT)
        return
    run_url = None if config.GROQ_API_KEY else transcribe._workers_ai_run_url()
    if not config.GROQ_API_KEY and run_url is None:
        await send_telegram_message(chat_id, VOICE_OFF_TEXT, parse_mode=None)
        return
    if (voice.get("file_size") or 0) > VOICE_DOWNLOAD_CAP:
        await send_telegram_message(chat_id, "That voice note is too long for me. Send a shorter one.", parse_mode=None)
        return

    async with telegram_notify.typing(chat_id):
        text = await _read_voice(voice, run_url)
    if not text:
        await send_telegram_message(chat_id, VOICE_UNHEARD_TEXT, parse_mode=None)
        return
    heard = text if len(text) <= HEARD_PREVIEW_CHARS else text[: HEARD_PREVIEW_CHARS - 1].rstrip() + "…"
    await send_telegram_message(chat_id, f"Heard: “{heard}”", parse_mode=None)
    try:
        await _converse(user_id, chat_id, text)
    except Exception:
        logger.exception("[Telegram] answering a voice note failed for %s", user_id)
        await send_telegram_message(chat_id, TURN_FAILED_TEXT, parse_mode=None)


# ── Webhook entry point ──────────────────────────────────────────────

async def process_telegram_message(chat_id: int, text: str):
    chat_id_str = str(chat_id)

    # 1. Deep-linking handshake (/start <one-time code>)
    if text.startswith("/start "):
        code = text.split(" ", 1)[1].strip()
        pending = await asyncio.to_thread(_pop_pending_state, code, TELEGRAM_LINK_PROVIDER) if code else None
        if not pending:
            await send_telegram_message(
                chat_id,
                "⚠️ That link has expired or was already used. Open Playdeck, go to Vault and press "
                "Connect on Telegram again.",
            )
            return
        await asyncio.to_thread(telegram_store.link_chat_to_user, chat_id_str, pending["user_id"])
        await _greet_after_linking(pending["user_id"], chat_id)
        return

    # 2. Reject unauthenticated chats
    user_id = telegram_store.get_user_id_for_chat(chat_id_str)
    if not user_id:
        await send_telegram_message(chat_id, NOT_LINKED_TEXT)
        return

    # 3. The reply to an Edit press on an approval is its new text, not a chat message.
    if await _take_edit_reply(user_id, chat_id, text):
        return

    # 4. Basic /start (no token) after link — friendly welcome
    if text.strip() == "/start":
        await send_telegram_message(chat_id, "Welcome back! What can I assist you with today?")
        return

    # 5. Slash commands — direct dispatch (no LLM round-trip).
    parsed = _parse_slash(text.strip())
    if parsed:
        cmd_base, arg_str = parsed
        dispatched = await _dispatch_slash_command(user_id, chat_id, cmd_base, arg_str)
        if dispatched:
            return
        # Unknown slash command — show a friendly hint instead of routing
        # through the LLM (which is rarely the right answer for /foo).
        await send_telegram_message(
            chat_id,
            f"Unknown command `/{cmd_base}`. Try /help for the full list.",
        )
        return

    # 6. Free-form text goes to the persona.
    try:
        await _converse(user_id, chat_id, text)
    except Exception:
        logger.exception("[Telegram] answering a message failed for %s", user_id)
        await send_telegram_message(chat_id, TURN_FAILED_TEXT, parse_mode=None)


@router.post("/webhook")
@public
async def telegram_webhook(request: Request, background_tasks: BackgroundTasks):
    """
    Receives incoming JSON payloads from Telegram servers in real-time.
    Returns 200 OK immediately and processes in a background task —
    Telegram retries aggressively if the webhook takes >5s.

    Authenticated by the secret_token registered via
    scripts/register_telegram_webhook.py: Telegram sends it back as
    X-Telegram-Bot-Api-Secret-Token. Enforced whenever
    TELEGRAM_WEBHOOK_SECRET is configured.
    """
    secret = config.TELEGRAM_WEBHOOK_SECRET
    if not secret:
        raise HTTPException(status_code=503, detail="Telegram webhook is not configured")
    sent = request.headers.get("X-Telegram-Bot-Api-Secret-Token", "")
    if not hmac.compare_digest(sent.encode(), secret.encode()):
        raise HTTPException(status_code=401, detail="bad webhook secret")
    try:
        data = await request.json()
    except Exception:
        return {"status": "ok"}

    message = data.get("message") if isinstance(data.get("message"), dict) else {}
    voice = message.get("voice") or message.get("audio")
    if "text" in message:
        chat_id = message["chat"]["id"]
        text = message["text"]
        background_tasks.add_task(process_telegram_message, chat_id, text)
    elif isinstance(voice, dict) and voice.get("file_id"):
        background_tasks.add_task(process_telegram_voice, message["chat"]["id"], voice)
    elif isinstance(data.get("callback_query"), dict):
        background_tasks.add_task(process_callback_query, data["callback_query"])

    return {"status": "ok"}


# Webhook registration used to be a public GET /api/telegram/register — anyone
# could trigger it. It now lives in scripts/register_telegram_webhook.py, which
# also sets the secret_token Telegram echoes back on every webhook call.
