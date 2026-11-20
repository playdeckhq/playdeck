"""
Voice: what the persona writes in its owner's name reads as if the owner wrote it.

Three things go into the prompt (prompt_section):
  - a style card: the owner's habits, from the chat heuristics in agent/digital_twin.py and from what their edits
    to the persona's drafts teach (they always cut the greeting, they sign off "S.");
  - up to three of the owner's own messages closest to what is being written: messages they approved, then their
    chats with the persona;
  - the edits themselves. Each time the owner approves a drafted mail, post or message, with or without changes,
    the draft and what was sent are sealed into the owner's "voice" collection (agent/sealed_memory.py). Without a
    seal key nothing is kept: an owner's words are never stored in plain text.

Nothing here may break a chat or an approval: the public functions log and return empty on any failure.
"""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from collections import Counter
from datetime import datetime, timezone
from difflib import SequenceMatcher
from statistics import mean, median
from typing import Any

from agent import digital_twin, sealed_memory

logger = logging.getLogger(__name__)

# The text fields of each tool that drafts something in the owner's name, in the order they are shown. The last
# one is the message itself. These and only these may differ between the draft and what the owner approves.
DRAFT_FIELDS: dict[str, tuple[str, ...]] = {
    "send_gmail_email": ("subject", "body"),
    "post_tweet": ("text",),
    "post_to_linkedin": ("text",),
    "send_linkedin_dm": ("text",),
    "send_twitter_dm": ("text",),
}
# Tools where the last line of a message is a sign-off, unlike a public post.
_SIGNED = {"send_gmail_email", "send_linkedin_dm", "send_twitter_dm"}

MAX_EDIT_CHARS = 20_000
EXAMPLES = 3
EXAMPLE_CHARS = 400
# Below this similarity an approved message is about something else and teaches less than a recent chat would.
EXAMPLE_THRESHOLD = 0.3
# A habit is named on the card only once the owner's edits show it this many times.
MIN_EVIDENCE = 2
# The style heuristics are guesses until enough chat backs them (same bar as digital_twin.format_style_prompt).
STYLE_MIN_CONFIDENCE = 0.4
# Time allowed for finding similar messages, inside the ~1.5s a chat turn can spare for this section.
SIMILAR_TIMEOUT = 1.0
PROMPT_BUDGET = 1.8
# How long one owner's card inputs are reused between chat turns. An approval clears it at once.
CACHE_SECONDS = 60.0
_CACHE_MAX_OWNERS = 1000

# A greeting word opening a message: "Hi Sam,", "Hello", "Dear team", "Good morning".
_GREETING = re.compile(r"^\s*(hi|hello|hey|dear|greetings|good (morning|afternoon|evening))\b", re.IGNORECASE)
# A stock closing line: "Best regards,", "Kind regards", "Sincerely,", "Warm wishes".
_FORMAL_SIGNOFF = re.compile(
    r"^\s*((best|kind|warm|warmest)\s+(regards|wishes)|regards|sincerely|yours (truly|sincerely)|best wishes)\W*$",
    re.IGNORECASE,
)
# Pictographs and dingbats, the ranges emoji live in.
_EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿]")
# Phrases drafts lean on that people often delete.
_FILLERS = (
    "i hope this email finds you well",
    "i hope this finds you well",
    "i hope you're doing well",
    "i hope you are doing well",
    "just wanted to",
    "please don't hesitate to",
    "feel free to reach out",
    "let me know if you have any questions",
    "looking forward to hearing from you",
    "thanks in advance",
)


class EditRejected(ValueError):
    """The owner's edit changes more than the text of the draft."""


# ── Edits ─────────────────────────────────────────────────────────────


def apply_edits(tool: str, drafted: dict, edited: dict) -> dict:
    """The args to run: the draft with the owner's text changes. Raises EditRejected for anything else."""
    fields = DRAFT_FIELDS.get(tool)
    if not fields:
        raise EditRejected("Only a drafted mail, post or message can be edited.")
    for key, value in edited.items():
        if key in fields:
            if not isinstance(value, str):
                raise EditRejected(f"{key} must be text.")
            if len(value) > MAX_EDIT_CHARS:
                raise EditRejected(f"{key} is too long.")
        # Security: an edit approves new words, never a new destination. A changed recipient, thread or owner id
        # would let an edit send the message somewhere the owner never saw on the card.
        elif drafted.get(key) != value:
            raise EditRejected(f"Only the text can be edited, not {key}.")
    sent = {**drafted, **{key: edited[key] for key in fields if key in edited}}
    if not str(sent.get(fields[-1]) or "").strip():
        raise EditRejected("The message cannot be empty.")
    return sent


def _text_of(tool: str, args: dict) -> str:
    return "\n".join(str(args.get(field) or "") for field in DRAFT_FIELDS[tool])


def _message_of(tool: str, args: dict) -> str:
    return str(args.get(DRAFT_FIELDS[tool][-1]) or "")


def edit_ratio(before: str, after: str) -> float:
    """The share of words the owner changed, 0 (none) to 1 (all). Whitespace alone is not a change."""
    old, new = before.split(), after.split()
    if old == new:
        return 0.0
    return round(1.0 - SequenceMatcher(None, old, new, autojunk=False).ratio(), 3)


def record_edit(user_id: str, tool: str, drafted: dict, sent: dict) -> None:
    """Seal what the persona drafted next to what the owner approved. An unchanged approval is recorded too."""
    if tool not in DRAFT_FIELDS or not sealed_memory.available():
        return
    try:
        message = _message_of(tool, sent).strip()
        if not message:
            return
        payload = {
            "kind": "edit",
            "tool": tool,
            "drafted": {field: str(drafted.get(field) or "") for field in DRAFT_FIELDS[tool]},
            "sent": {field: str(sent.get(field) or "") for field in DRAFT_FIELDS[tool]},
            "edit_ratio": edit_ratio(_text_of(tool, drafted), _text_of(tool, sent)),
            "at": datetime.now(timezone.utc).isoformat(),
        }
        sealed_memory.keep_voice(user_id, message[:4000], payload)
        _forget_cached(user_id)
    except Exception:
        logger.exception("[voice] keeping an approved draft failed for user %s", user_id)


def _edits(rows: list[dict]) -> list[dict]:
    return [row for row in rows if row.get("kind") == "edit" and row.get("tool") in DRAFT_FIELDS]


def stats_from(rows: list[dict]) -> dict[str, Any]:
    """Fidelity over the stored approvals: how many went out as drafted, and the mean share of words changed
    across all of them (an unchanged draft counts as 0)."""
    ratios = [float(row.get("edit_ratio") or 0.0) for row in _edits(rows)]
    unchanged = sum(1 for ratio in ratios if ratio == 0.0)
    return {
        "drafts_approved_unchanged": unchanged,
        "drafts_edited": len(ratios) - unchanged,
        "mean_edit_ratio": round(mean(ratios), 3) if ratios else 0.0,
    }


def voice_stats(user_id: str) -> dict[str, Any]:
    try:
        rows = sealed_memory.voice_rows(user_id) if sealed_memory.available() else []
    except Exception:
        logger.exception("[voice] reading approvals for stats failed for user %s", user_id)
        rows = []
    return stats_from(rows)


# ── The style card ───────────────────────────────────────────────────


def _first_line(text: str) -> str:
    return next((line.strip() for line in text.splitlines() if line.strip()), "")


def _last_line(text: str) -> str:
    return next((line.strip() for line in reversed(text.splitlines()) if line.strip()), "")


def _signoff(text: str) -> str:
    """The closing line, when the message has one short enough to be a sign-off ("S.", "Thanks, Sam")."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) < 2:
        return ""
    last = lines[-1]
    return last if len(last) <= 24 and len(last.split()) <= 4 else ""


def _lessons_on_length(edited: list[dict]) -> list[str]:
    ratios = []
    for row in edited:
        before = len(_message_of(row["tool"], row.get("drafted") or {}).split())
        after = len(_message_of(row["tool"], row.get("sent") or {}).split())
        if before:
            ratios.append(after / before)
    if len(ratios) < MIN_EVIDENCE:
        return []
    typical = median(ratios)
    if typical < 0.8:
        return [f"Write shorter. They cut your drafts to about {round(typical * 100)}% of their length."]
    if typical > 1.25:
        return ["Say a little more. They add to your drafts before sending."]
    return []


def _lessons_on_openings(edited: list[dict]) -> list[str]:
    cut = 0
    for row in edited:
        before = _message_of(row["tool"], row.get("drafted") or {})
        after = _message_of(row["tool"], row.get("sent") or {})
        if _GREETING.match(_first_line(before)) and not _GREETING.match(_first_line(after)):
            cut += 1
    return ["Skip the greeting. Start with the point."] if cut >= MIN_EVIDENCE else []


def _lessons_on_signoffs(rows: list[dict]) -> list[str]:
    signed = [row for row in rows if row["tool"] in _SIGNED]
    endings = Counter(_signoff(_message_of(row["tool"], row.get("sent") or {})) for row in signed)
    endings.pop("", None)
    if endings:
        ending, count = endings.most_common(1)[0]
        if count >= MIN_EVIDENCE and count * 2 >= len(signed):
            return [f"Sign off as “{ending}”."]
    dropped = sum(
        1
        for row in signed
        if _FORMAL_SIGNOFF.match(_last_line(_message_of(row["tool"], row.get("drafted") or {})))
        and not _FORMAL_SIGNOFF.match(_last_line(_message_of(row["tool"], row.get("sent") or {})))
    )
    return ["Leave out closings like “Best regards”."] if dropped >= MIN_EVIDENCE else []


def _lessons_on_marks(edited: list[dict]) -> list[str]:
    lessons = []
    fewer_bangs = fewer_emoji = 0
    for row in edited:
        before = _message_of(row["tool"], row.get("drafted") or {})
        after = _message_of(row["tool"], row.get("sent") or {})
        fewer_bangs += after.count("!") < before.count("!")
        fewer_emoji += len(_EMOJI.findall(after)) < len(_EMOJI.findall(before))
    if fewer_bangs >= MIN_EVIDENCE:
        lessons.append("Go easy on exclamation marks.")
    if fewer_emoji >= MIN_EVIDENCE:
        lessons.append("No emoji.")
    return lessons


def _lessons_on_fillers(edited: list[dict]) -> list[str]:
    removed: Counter[str] = Counter()
    for row in edited:
        before = _text_of(row["tool"], row.get("drafted") or {}).lower().replace("’", "'")
        after = _text_of(row["tool"], row.get("sent") or {}).lower().replace("’", "'")
        removed.update(phrase for phrase in _FILLERS if phrase in before and phrase not in after)
    return [f"Never write “{phrase}”." for phrase, count in removed.most_common(3) if count >= MIN_EVIDENCE]


def lessons_from(rows: list[dict]) -> list[str]:
    """What the owner's approvals teach, in plain words, once each habit has been seen MIN_EVIDENCE times."""
    approved = _edits(rows)
    edited = [row for row in approved if float(row.get("edit_ratio") or 0.0) > 0.0]
    return (
        _lessons_on_length(edited)
        + _lessons_on_openings(edited)
        + _lessons_on_signoffs(approved)
        + _lessons_on_marks(edited)
        + _lessons_on_fillers(edited)
    )


def habits_from_style(style: dict[str, Any]) -> list[str]:
    """The chat heuristics of digital_twin, as short lines."""
    if float(style.get("confidence") or 0.0) < STYLE_MIN_CONFIDENCE:
        return []
    lines = [f"Tone: {style.get('tone', 'professional')}."]
    words = style.get("avg_sentence_words")
    sentences = style.get("sentence_style", "balanced")
    lines.append(f"Sentences: {sentences}, about {words} words." if words else f"Sentences: {sentences}.")
    lines.append(f"Vocabulary: {style.get('vocabulary_level', 'moderate')}.")
    phrases = [str(phrase) for phrase in style.get("common_phrases") or []][:5]
    if phrases:
        lines.append(f"Words they use a lot: {', '.join(phrases)}.")
    frequent = (style.get("formatting") or {}).get("emoji_use") == "frequent"
    lines.append("Emoji: often." if frequent else "Emoji: rarely.")
    return lines


def card_from(style: dict[str, Any], rows: list[dict]) -> str:
    """The style card as plain text, one habit per line. Lessons from edits come last: they outrank the guesses."""
    return "\n".join(f"- {line}" for line in habits_from_style(style) + lessons_from(rows))


# ── What the card and the examples are made of ───────────────────────

_cache: dict[str, tuple[float, dict[str, Any], list[str], list[dict]]] = {}
_cache_lock = threading.Lock()


def _forget_cached(user_id: str) -> None:
    with _cache_lock:
        _cache.pop(user_id, None)


def _style_for(recent: list[str], saved: dict[str, Any]) -> dict[str, Any]:
    """The saved profile, or one worked out from recent chat when none was saved yet. Never written back here."""
    if float(saved.get("confidence") or 0.0) >= STYLE_MIN_CONFIDENCE or len(recent) < digital_twin.STYLE_MIN_SAMPLES:
        return saved
    style = digital_twin._analyze_style_heuristics(recent)
    style["confidence"] = min(0.9, len(recent) / digital_twin.STYLE_SAMPLE_SIZE)
    return style


def _inputs(user_id: str) -> tuple[dict[str, Any], list[str], list[dict]]:
    """The owner's style profile, recent chat and voice rows. Blocking: call from a worker thread.

    digital_twin's readers are `async def` around blocking database calls, so they run on this thread's own loop
    rather than on the server's.
    """
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(user_id)
    if hit and hit[0] > now:
        return hit[1], hit[2], hit[3]
    recent = asyncio.run(digital_twin._get_recent_user_messages(user_id, digital_twin.STYLE_SAMPLE_SIZE))
    style = _style_for(recent, asyncio.run(digital_twin._load_style_profile(user_id)))
    rows: list[dict] = []
    if sealed_memory.available():
        try:
            rows = sealed_memory.voice_rows(user_id)
        except Exception:
            logger.exception("[voice] reading approvals failed for user %s", user_id)
    with _cache_lock:
        if len(_cache) >= _CACHE_MAX_OWNERS:
            _cache.clear()
        _cache[user_id] = (now + CACHE_SECONDS, style, recent, rows)
    return style, recent, rows


def _similar_sent(user_id: str, message: str) -> list[str]:
    """Messages the owner approved that are closest in meaning to `message`. Empty when that takes too long."""
    if not sealed_memory.available() or not message.strip():
        return []
    try:
        found = sealed_memory.voice_like(user_id, message[:2000], limit=EXAMPLES, timeout=SIMILAR_TIMEOUT)
    except Exception as e:
        logger.warning("[voice] finding similar messages failed for user %s: %s", user_id, e)
        return []
    return [
        _message_of(row["tool"], row.get("sent") or {})
        for row in found
        if row.get("tool") in DRAFT_FIELDS and float(row.get("score") or 0.0) >= EXAMPLE_THRESHOLD
    ]


def _words(text: str) -> set[str]:
    return {word.strip(".,!?;:\"'()[]").lower() for word in text.split() if len(word) > 3}


def _closest_chats(recent: list[str], message: str, limit: int) -> list[str]:
    """Recent chat lines sharing the most words with `message`, most recent first among equals."""
    wanted = _words(message)
    usable = [text for text in recent if len(text.strip()) >= 20]
    ranked = sorted(enumerate(usable), key=lambda pair: (-len(_words(pair[1]) & wanted), pair[0]))
    return [text for _, text in ranked[:limit]]


def _clip(text: str) -> str:
    text = text.strip()
    return text if len(text) <= EXAMPLE_CHARS else text[:EXAMPLE_CHARS].rstrip() + "…"


def section_from(card: str, sent: list[str], chats: list[str]) -> str:
    if not card and not sent and not chats:
        return ""
    parts = [
        "## How your principal writes",
        "Anything you write that goes out in their name (a mail, a post, a message) should read as if they wrote it. "
        "Follow these notes, taken from their own messages and from the edits they made to your drafts. They "
        "do not apply to how you talk with your principal here.",
    ]
    if card:
        parts.append(card)
    for title, texts in (("Messages they sent:", sent), ("From their chats with you:", chats)):
        if texts:
            parts.append(title)
            parts.extend(f'"""\n{_clip(text)}\n"""' for text in texts)
    return "\n".join(parts) + "\n"


async def prompt_section(user_id: str, message: str) -> str:
    """The "How your principal writes" section of the persona's prompt, or "" when nothing is known yet."""
    try:
        (style, recent, rows), sent = await asyncio.wait_for(
            asyncio.gather(asyncio.to_thread(_inputs, user_id), asyncio.to_thread(_similar_sent, user_id, message)),
            timeout=PROMPT_BUDGET,
        )
        sent = list(dict.fromkeys(text for text in sent if text.strip()))[:EXAMPLES]
        chats = _closest_chats(recent, message, EXAMPLES - len(sent))
        return section_from(card_from(style, rows), sent, chats)
    except TimeoutError:
        logger.warning("[voice] the writing section took over %ss for user %s; left out", PROMPT_BUDGET, user_id)
        return ""
    except Exception:
        logger.exception("[voice] building the writing section failed for user %s", user_id)
        return ""


async def overview(user_id: str) -> tuple[str, dict[str, Any]]:
    """The style card and the fidelity numbers, for the owner's own view."""
    style, _recent, rows = await asyncio.to_thread(_inputs, user_id)
    return card_from(style, rows), stats_from(rows)
