"""
Telegram push notifications — outbound pings to a linked user's chat.

Use this from anywhere in the backend when you want to push a message
to the user (approval requests, inbound persona DMs, daily briefings,
…). It's a best-effort send: if the user hasn't linked Telegram, or the
bot token is unset, or Telegram returns an error, it logs and returns
False — it never raises. Callers SHOULD fire it via
`background_tasks.add_task` or `asyncio.create_task` so request paths
never block on Telegram's API.

Lives in `services/` rather than `api/` so any module can import it
without dragging in FastAPI routers (`api/telegram.py` would create a
circular import once we ping from inside the orchestrator).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import secrets
import threading
import time
import uuid
from typing import Any, AsyncIterator, Coroutine

import httpx

import config
from agent.persona_voice import DRAFT_FIELDS
from services import telegram_store

logger = logging.getLogger(__name__)


def _api_base() -> str | None:
    """Resolve TELEGRAM_BOT_TOKEN at call time so tests / hot reloads
    can change it without re-importing."""
    token = config.TELEGRAM_BOT_TOKEN
    if not token:
        return None
    return f"https://api.telegram.org/bot{token}"


async def send_raw(
    chat_id: int | str,
    text: str,
    *,
    parse_mode: str | None = "Markdown",
    disable_web_page_preview: bool = True,
    reply_markup: dict | None = None,
) -> bool:
    """Low-level send. Returns True on success. Never raises.

    If the first attempt fails with `parse_mode` set, we retry once
    without a parse_mode — Telegram rejects messages whose Markdown is
    malformed (unbalanced underscores etc.), and we'd rather deliver
    plain text than nothing.
    """
    base = _api_base()
    if not base:
        return False

    payload: dict[str, Any] = {
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": disable_web_page_preview,
    }
    if parse_mode:
        payload["parse_mode"] = parse_mode
    if reply_markup:
        payload["reply_markup"] = reply_markup

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(f"{base}/sendMessage", json=payload)
        if resp.status_code < 400:
            return True
        logger.warning(
            f"[telegram_notify] sendMessage HTTP {resp.status_code}: {resp.text[:200]}"
        )
        if parse_mode:
            payload.pop("parse_mode", None)
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.post(f"{base}/sendMessage", json=payload)
            return resp.status_code < 400
        return False
    except Exception as e:
        logger.warning(f"[telegram_notify] sendMessage failed: {e}")
        return False


async def notify_user(
    user_id: str,
    text: str,
    *,
    parse_mode: str | None = "Markdown",
) -> bool:
    """Send `text` to the user's linked Telegram chat.

    No-op (returns False) when:
      - the user hasn't linked Telegram (no row in `telegram_links`)
      - TELEGRAM_BOT_TOKEN is unset
      - Telegram's API rejects the request

    Best-effort — never raises. Safe to call from request paths via
    `background_tasks.add_task(notify_user, ...)`.
    """
    if not user_id or not text:
        return False
    chat_id = telegram_store.get_chat_id_for_user(user_id)
    if not chat_id:
        # No linked Telegram — silent no-op.
        return False
    return await send_raw(chat_id, text, parse_mode=parse_mode)


async def call_bot(method: str, payload: dict[str, Any]) -> bool:
    """Call one Bot API method (answerCallbackQuery, editMessageText, …). Returns True on success. Never raises."""
    base = _api_base()
    if not base:
        return False
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(f"{base}/{method}", json=payload)
        if resp.status_code < 400:
            return True
        logger.warning(f"[telegram_notify] {method} HTTP {resp.status_code}: {resp.text[:200]}")
        return False
    except Exception as e:
        logger.warning(f"[telegram_notify] {method} failed: {e}")
        return False


async def bot_result(method: str, payload: dict[str, Any]) -> dict | None:
    """Call one Bot API method and return its `result` object (getFile, …), or None on any failure. Never raises."""
    base = _api_base()
    if not base:
        return None
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(f"{base}/{method}", json=payload)
        body = resp.json() if resp.status_code < 400 else {}
        if not body.get("ok"):
            logger.warning(f"[telegram_notify] {method} HTTP {resp.status_code}: {resp.text[:200]}")
            return None
        result = body.get("result")
        return result if isinstance(result, dict) else None
    except Exception as e:
        logger.warning(f"[telegram_notify] {method} failed: {e}")
        return None


async def download_file(file_path: str) -> bytes | None:
    """The bytes of a file a getFile call pointed to, or None on any failure. Never raises."""
    token = config.TELEGRAM_BOT_TOKEN
    if not token or not file_path:
        return None
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.get(f"https://api.telegram.org/file/bot{token}/{file_path}")
        if resp.status_code < 400:
            return resp.content
        logger.warning(f"[telegram_notify] file download HTTP {resp.status_code}")
        return None
    except Exception as e:
        logger.warning(f"[telegram_notify] file download failed: {e}")
        return None


# ── Texting like a person ────────────────────────────────────────────
#
# The persona answers in Telegram the way a person texts: "typing…" while it works, the reply appearing as it is
# written, then one to three short messages instead of one long one.

# Telegram shows "typing…" for at most 5 seconds after each sendChatAction, so it is renewed a little sooner.
TYPING_REFRESH_SECONDS = 4.0


async def send_typing(chat_id: int | str, action: str = "typing") -> bool:
    return await call_bot("sendChatAction", {"chat_id": chat_id, "action": action})


@contextlib.asynccontextmanager
async def typing(chat_id: int | str, action: str = "typing") -> AsyncIterator[None]:
    """Keep "typing…" showing in the chat for as long as the block runs."""

    async def keep_typing() -> None:
        while True:
            await send_typing(chat_id, action)
            await asyncio.sleep(TYPING_REFRESH_SECONDS)

    task = asyncio.create_task(keep_typing())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


# Drafts are sent at most this often: each one is a Bot API call, and Telegram limits a bot to about one
# message a second in one chat.
DRAFT_INTERVAL_SECONDS = 1.0
TELEGRAM_TEXT_CAP = 4096


class DraftStream:
    """
    The reply shown in the owner's chat while it is being written, through sendMessageDraft (Bot API 9.3; see
    https://core.telegram.org/bots/api#sendmessagedraft). A draft is a preview that Telegram drops once the bot
    sends a real message, so the finished reply is still sent as messages afterwards.

    sendMessageDraft works only in private chats, whose ids are positive. If Telegram refuses a draft, drafts stop
    for the rest of the reply and "typing…" carries on alone.
    """

    def __init__(self, chat_id: int | str) -> None:
        self.chat_id = chat_id
        self.draft_id = secrets.randbelow(2**31 - 1) + 1
        self.text = ""
        self._shown: str | None = None
        self._shown_at = 0.0
        self.is_on = str(chat_id).isdigit()

    async def add(self, delta: str) -> None:
        self.text += delta
        await self._show(force=False)

    async def restart(self) -> None:
        """Clear the draft. An empty draft shows Telegram's own "Thinking…" placeholder."""
        self.text = ""
        await self._show(force=True)

    async def _show(self, force: bool) -> None:
        shown = self.text.strip()[:TELEGRAM_TEXT_CAP]
        if not self.is_on or shown == self._shown:
            return
        now = time.monotonic()
        if not force and now - self._shown_at < DRAFT_INTERVAL_SECONDS:
            return
        self._shown, self._shown_at = shown, now
        # Plain text: a half-written reply often has an unclosed * or _, which Markdown parsing would refuse.
        self.is_on = await call_bot(
            "sendMessageDraft", {"chat_id": self.chat_id, "draft_id": self.draft_id, "text": shown}
        )


# About two sentences, the length of one text from a person.
BUBBLE_CHARS = 320
MAX_BUBBLES = 3
# Room under Telegram's 4096 for Markdown escapes and the note added to a cut reply.
BUBBLE_CAP = 3800
CUT_NOTE = "\n\nThe rest is in the app."
_FENCE = "```"
# A sentence break: . ! or ? then whitespace, then a capital, digit, quote or bracket. So "e.g. this" and
# "3.5 km" stay whole.
_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\"“(\[*_])")


def _blocks(text: str) -> list[str]:
    """Paragraphs, split at blank lines. A fenced code block stays in one piece, blank lines and all."""
    blocks: list[str] = []
    current: list[str] = []
    in_fence = False
    for line in text.split("\n"):
        if line.strip().startswith(_FENCE):
            in_fence = not in_fence
        if not line.strip() and not in_fence:
            if current:
                blocks.append("\n".join(current))
                current = []
            continue
        current.append(line)
    if current:
        blocks.append("\n".join(current))
    return blocks


def _pieces(text: str, target: int) -> list[tuple[str, str]]:
    """The reply as (separator before it, piece) pairs: whole paragraphs where they fit, else lines of a list, else
    sentences."""
    pieces: list[tuple[str, str]] = []
    for block in _blocks(text):
        if len(block) <= target or block.lstrip().startswith(_FENCE):
            parts, joiner = [block], ""
        elif "\n" in block:
            parts, joiner = block.split("\n"), "\n"
        else:
            parts, joiner = _SENTENCE_BREAK.split(block), " "
        pieces.extend(("\n\n" if index == 0 else joiner, part) for index, part in enumerate(parts))
    return pieces


def _capped(bubble: str) -> str:
    if len(bubble) <= BUBBLE_CAP:
        return bubble
    return bubble[: BUBBLE_CAP - len(CUT_NOTE) - 1].rstrip() + "…" + CUT_NOTE


def split_bubbles(text: str | None) -> list[str]:
    """
    A reply as one to three short messages, cut at paragraph, line or sentence ends, never inside one. A short
    reply stays one message. A long one is shared out over three, so nothing is lost; only a reply longer than
    three full messages is cut, with a note that the rest is in the app.
    """
    text = (text or "").strip()
    if not text:
        return []
    if len(text) <= BUBBLE_CHARS:
        return [text]
    target = max(BUBBLE_CHARS, -(-len(text) // MAX_BUBBLES))
    bubbles: list[str] = []
    for separator, piece in _pieces(text, target):
        if not piece.strip():
            continue
        fits = bubbles and len(bubbles[-1]) + len(separator) + len(piece) <= target
        if bubbles and (fits or len(bubbles) == MAX_BUBBLES):
            bubbles[-1] += separator + piece
        else:
            bubbles.append(piece)
    return [_capped(bubble) for bubble in bubbles]


# ── Markdown ─────────────────────────────────────────────────────────

_MD_ESCAPE = {
    "_": "\\_",
    "*": "\\*",
    "[": "\\[",
    "]": "\\]",
    "`": "\\`",
}


def escape_md(text: str | None) -> str:
    """Escape Telegram Markdown (legacy/v1) special chars in user-provided
    strings so a name like `John_Doe` doesn't get interpreted as italic."""
    if not text:
        return ""
    out = []
    for ch in str(text):
        out.append(_MD_ESCAPE.get(ch, ch))
    return "".join(out)


# ── Approvals ────────────────────────────────────────────────────────
#
# A staged approval is pushed to the owner's chat as the exact thing the persona wants to do, with Approve, Edit
# and Deny buttons. api/telegram.py handles the button presses.

APPROVAL_CALLBACK = "apv"
APPROVE, EDIT, DENY = "a", "e", "d"
# Telegram's limit on one message is 4096 characters; the rest is room for the outcome line added after deciding.
APPROVAL_CARD_CAP = 3800
_LONG_TEXT_FIELDS = ("body", "text", "description")

_HEADINGS = {
    "send_gmail_email": "Email",
    "post_tweet": "Post on X",
    "post_to_linkedin": "Post on LinkedIn",
    "send_twitter_dm": "Message on X",
    "send_linkedin_dm": "Message on LinkedIn",
    "create_calendar_event": "Calendar event",
    "delete_calendar_event": "Delete a calendar event",
    "propose_meeting": "Meeting",
    "propose_group_meeting": "Team meeting",
    "buy_from_agent_service": "Payment",
    "run_command": "Command on your agent's computer",
    "read_file": "Read a file on your agent's computer",
    "write_file": "Write a file on your agent's computer",
    "list_files": "List files on your agent's computer",
}

# Each line is (label, arg names tried in order). The long text field is shown on its own, below these lines.
_DETAIL_LINES: dict[str, tuple[tuple[str, tuple[str, ...]], ...]] = {
    "send_gmail_email": (("To", ("to",)), ("Cc", ("cc",)), ("Bcc", ("bcc",)), ("Subject", ("subject",))),
    "send_twitter_dm": (("To", ("recipient", "to", "username")),),
    "send_linkedin_dm": (("To", ("recipient", "to")),),
    "create_calendar_event": (
        ("Title", ("summary", "title")),
        ("Starts", ("start_time", "start")),
        ("Ends", ("end_time", "end")),
        ("Where", ("location",)),
        ("Attendees", ("attendees",)),
    ),
    "delete_calendar_event": (("Event", ("event_id",)),),
    "propose_meeting": (("Title", ("title",)), ("Starts", ("start_time",)), ("Ends", ("end_time",)), ("Where", ("location",))),
    "propose_group_meeting": (
        ("Title", ("title",)),
        ("Starts", ("start_time",)),
        ("Ends", ("end_time",)),
        ("Where", ("location",)),
    ),
    "buy_from_agent_service": (("Address", ("url",)),),
}


def _arg_text(value: Any) -> str:
    if isinstance(value, list):
        return ", ".join(str(item) for item in value if item)
    return str(value or "").strip()


def _render_card(approval: dict, long_text_limit: int | None) -> str:
    tool = approval.get("tool_name") or ""
    args = approval.get("tool_args") or {}
    lines = [f"*Approval needed: {escape_md(_HEADINGS.get(tool, 'Action'))}*"]
    if approval.get("summary"):
        lines.append(escape_md(approval["summary"]))
    details = []
    for label, keys in _DETAIL_LINES.get(tool, ()):
        value = next((_arg_text(args[key]) for key in keys if _arg_text(args.get(key))), "")
        if value:
            details.append(f"*{label}:* {escape_md(value)}")
    if details:
        lines.append("\n".join(details))
    long_text = next((_arg_text(args[key]) for key in _LONG_TEXT_FIELDS if _arg_text(args.get(key))), "")
    if long_text:
        if long_text_limit is not None and len(long_text) > long_text_limit:
            long_text = long_text[:long_text_limit].rstrip() + "…"
            lines.append(escape_md(long_text) + "\n\n_The rest is in the app._")
        else:
            lines.append(escape_md(long_text))
    return "\n\n".join(lines)


def approval_card(approval: dict, outcome: str | None = None) -> str:
    """The approval as the owner reads it in Telegram: every recipient, subject, time and attendee, and the full
    text whenever it fits in one message. `outcome` is added once the owner has decided."""
    card = _render_card(approval, None)
    limit = 3000
    # Escaping can lengthen the text, so the cut is made on the raw text and checked again after escaping.
    while len(card) > APPROVAL_CARD_CAP and limit > 0:
        card = _render_card(approval, limit)
        limit //= 2
    # Only a very long list of recipients or attendees gets here. A cut through an escape is sent as plain text by
    # send_raw's retry.
    card = card[:APPROVAL_CARD_CAP]
    return f"{card}\n\n*{escape_md(outcome)}*" if outcome else card


def approval_keyboard(approval: dict) -> dict:
    """Approve, Edit and Deny. Edit is offered only for a drafted mail, post or message, the same as in the app."""
    approval_id = approval["id"]
    buttons = [{"text": "Approve", "callback_data": f"{APPROVAL_CALLBACK}:{APPROVE}:{approval_id}"}]
    if (approval.get("tool_name") or "") in DRAFT_FIELDS:
        buttons.append({"text": "Edit", "callback_data": f"{APPROVAL_CALLBACK}:{EDIT}:{approval_id}"})
    buttons.append({"text": "Deny", "callback_data": f"{APPROVAL_CALLBACK}:{DENY}:{approval_id}"})
    return {"inline_keyboard": [buttons]}


def parse_approval_callback(data: str | None) -> tuple[str, str] | None:
    """(action, approval id) from a button's callback_data, or None when it is not an approval button."""
    prefix, _, rest = (data or "").partition(":")
    action, _, approval_id = rest.partition(":")
    if prefix != APPROVAL_CALLBACK or action not in (APPROVE, EDIT, DENY):
        return None
    try:
        uuid.UUID(approval_id)
    except ValueError:
        return None
    return action, approval_id


def load_approval(user_id: str, approval_id: str) -> dict | None:
    """The approval, only if it belongs to `user_id`."""
    rows = (
        config.get_supabase()
        .table("pending_approvals")
        .select("*")
        .eq("id", approval_id)
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    ).data
    return rows[0] if rows else None


async def _send_approval(user_id: str, chat_id: str, approval_id: str) -> None:
    try:
        approval = await asyncio.to_thread(load_approval, user_id, approval_id)
        if not approval or approval.get("status") != "pending":
            return
        sent = await send_raw(chat_id, approval_card(approval), reply_markup=approval_keyboard(approval))
        if not sent:
            logger.warning(f"[telegram_notify] approval {approval_id} was not delivered to Telegram")
    except Exception:
        logger.exception(f"[telegram_notify] pushing approval {approval_id} to Telegram failed")


# Strong references to running pushes: the event loop keeps only weak ones, so an unreferenced task can be
# collected before it finishes.
_pushes: set[asyncio.Task] = set()


def _run_detached(coro: Coroutine[Any, Any, None]) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if loop is not None:
        task = loop.create_task(coro)
        _pushes.add(task)
        task.add_done_callback(_pushes.discard)
        return
    threading.Thread(target=asyncio.run, args=(coro,), daemon=True).start()


SPEND_BUTTON = "Approve in Playdeck"


def spend_message(sentence: str, link: str) -> tuple[str, dict | None]:
    """
    A spend that waits for the owner, as plain text and an inline keyboard. The keyboard only opens the app: the
    passkey tap that approves happens there, never in Telegram. Telegram takes no button to an http or localhost
    address, so a development link is written into the text instead.
    """
    text = f"Your persona wants to pay.\n\n{sentence}"
    if link.startswith("https://") and "://localhost" not in link:
        return text, {"inline_keyboard": [[{"text": SPEND_BUTTON, "url": link}]]}
    return f"{text}\n\nApprove it here: {link}", None


async def _send_spend(chat_id: str, sentence: str, link: str) -> None:
    text, keyboard = spend_message(sentence, link)
    if not await send_raw(chat_id, text, parse_mode=None, reply_markup=keyboard):
        logger.warning("[telegram_notify] a spend waiting for approval was not delivered to Telegram")


def push_spend(user_id: str, sentence: str, link: str) -> None:
    """Tell the owner's linked Telegram chat that a spend waits for their tap, in the background. Never raises."""
    try:
        chat_id = telegram_store.get_chat_id_for_user(user_id)
        if not chat_id:
            return
        _run_detached(_send_spend(chat_id, sentence, link))
    except Exception:
        logger.exception("[telegram_notify] could not start the Telegram push for a spend")


def push_approval(user_id: str, approval_id: str | None) -> None:
    """Send a freshly staged approval to the owner's linked Telegram chat, in the background.

    Never raises: the orchestrator calls this inside the block that stages the approval, and an exception there
    would make it treat the call as not gated and run the tool without the owner's answer.
    """
    try:
        if not approval_id:
            return
        chat_id = telegram_store.get_chat_id_for_user(user_id)
        if not chat_id:
            return
        _run_detached(_send_approval(user_id, chat_id, approval_id))
    except Exception:
        logger.exception(f"[telegram_notify] could not start the Telegram push for approval {approval_id}")
