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

Each habit the edits show becomes a stored lesson (table persona_lessons, its words sealed like the edits) the first
time it is seen often enough. It starts as "proposed" and is used at once; the owner can Keep it, so it stays even
after their edits stop showing it, or Remove it, so it is never used or proposed again.

Nothing here may break a chat or an approval: the public functions log and return empty on any failure.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import threading
import time
import uuid
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from difflib import SequenceMatcher
from statistics import mean, median
from typing import Any

from cryptography.exceptions import InvalidTag

import config
from agent import digital_twin, sealed_memory

logger = logging.getLogger(__name__)

# The text fields of each tool that drafts something in the owner's name, in the order they are shown. The last
# one is the message itself. These and only these may differ between the draft and what the owner approves.
DRAFT_FIELDS: dict[str, tuple[str, ...]] = {
    "send_gmail_email": ("subject", "body"),
    "post_tweet": ("text",),
    "message_a2a_agent": ("text",),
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
# How many before/after pairs a lesson keeps to show the owner what taught it, and how long each side may be.
EVIDENCE_EXAMPLES = 2
EXAMPLE_CLIP = 160
LESSONS_TABLE = "persona_lessons"
# The sealed collection name a lesson's words are bound to (sealed_memory's associated data).
LESSONS_COLLECTION = "lessons"
LESSON_DECISIONS = ("kept", "removed")
# Postgres' code for breaking a unique constraint: another writer stored the same lesson first.
_UNIQUE_VIOLATION = "23505"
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


@dataclass(frozen=True)
class Lesson:
    """One habit the owner's edits show. `rule` names the habit and never carries the owner's own words."""

    rule: str
    text: str
    # How many of the owner's approvals show it.
    evidence: int
    # (draft, what was sent) pairs that show it, newest first. An empty "sent" means the owner cut it.
    examples: tuple[tuple[str, str], ...] = ()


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
    """Seal what the persona drafted next to what the owner approved. An unchanged approval is recorded too; an
    edited one also stores any lesson it completes (learn_lessons)."""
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
    except sealed_memory.MemoryWiped:
        # The owner switched memory off with a wipe: their edits are not kept. Logged once by sealed_memory.
        return
    except Exception:
        logger.exception("[voice] keeping an approved draft failed for user %s", user_id)
        return
    if payload["edit_ratio"] > 0:
        learn_lessons(user_id)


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


def _clip_example(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= EXAMPLE_CLIP else text[:EXAMPLE_CLIP].rstrip() + "…"


def _examples(pairs: list[tuple[str, str]]) -> tuple[tuple[str, str], ...]:
    """Up to EVIDENCE_EXAMPLES before/after pairs, newest first (voice rows come newest first)."""
    return tuple((_clip_example(before), _clip_example(after)) for before, after in pairs[:EVIDENCE_EXAMPLES])


def _drafted_and_sent(row: dict) -> tuple[str, str]:
    return _message_of(row["tool"], row.get("drafted") or {}), _message_of(row["tool"], row.get("sent") or {})


def _lessons_on_length(edited: list[dict]) -> list[Lesson]:
    measured = []
    for row in edited:
        before, after = _drafted_and_sent(row)
        if before.split():
            measured.append((len(after.split()) / len(before.split()), before, after))
    if len(measured) < MIN_EVIDENCE:
        return []
    typical = median(ratio for ratio, _, _ in measured)
    if typical < 0.8:
        shorter = [(before, after) for ratio, before, after in measured if ratio < 1]
        text = f"Write shorter. They cut your drafts to about {round(typical * 100)}% of their length."
        return [Lesson("length:shorter", text, len(shorter), _examples(shorter))]
    if typical > 1.25:
        longer = [(before, after) for ratio, before, after in measured if ratio > 1]
        return [Lesson("length:longer", "Say a little more. They add to your drafts before sending.", len(longer), _examples(longer))]
    return []


def _lessons_on_openings(edited: list[dict]) -> list[Lesson]:
    cut = []
    for row in edited:
        before, after = _drafted_and_sent(row)
        if _GREETING.match(_first_line(before)) and not _GREETING.match(_first_line(after)):
            cut.append((_first_line(before), _first_line(after)))
    if len(cut) < MIN_EVIDENCE:
        return []
    return [Lesson("opening:skip-greeting", "Skip the greeting. Start with the point.", len(cut), _examples(cut))]


def _lessons_on_signoffs(rows: list[dict]) -> list[Lesson]:
    signed = [row for row in rows if row["tool"] in _SIGNED]
    endings = Counter(_signoff(_message_of(row["tool"], row.get("sent") or {})) for row in signed)
    endings.pop("", None)
    if endings:
        ending, count = endings.most_common(1)[0]
        if count >= MIN_EVIDENCE and count * 2 >= len(signed):
            pairs = [
                (_last_line(before), _last_line(after))
                for before, after in map(_drafted_and_sent, signed)
                if _signoff(after) == ending and _last_line(before) != _last_line(after)
            ]
            # The rule's name must not carry the owner's words, so the sign-off is named by a hash of it.
            rule = "signoff:" + hashlib.sha256(ending.lower().encode()).hexdigest()[:16]
            return [Lesson(rule, f"Sign off as “{ending}”.", count, _examples(pairs))]
    dropped = [
        (_last_line(before), _last_line(after))
        for before, after in map(_drafted_and_sent, signed)
        if _FORMAL_SIGNOFF.match(_last_line(before)) and not _FORMAL_SIGNOFF.match(_last_line(after))
    ]
    if len(dropped) < MIN_EVIDENCE:
        return []
    return [Lesson("signoff:no-formal", "Leave out closings like “Best regards”.", len(dropped), _examples(dropped))]


def _lessons_on_marks(edited: list[dict]) -> list[Lesson]:
    fewer_bangs, fewer_emoji = [], []
    for row in edited:
        before, after = _drafted_and_sent(row)
        if after.count("!") < before.count("!"):
            fewer_bangs.append((before, after))
        if len(_EMOJI.findall(after)) < len(_EMOJI.findall(before)):
            fewer_emoji.append((before, after))
    lessons = []
    if len(fewer_bangs) >= MIN_EVIDENCE:
        lessons.append(Lesson("marks:fewer-exclamations", "Go easy on exclamation marks.", len(fewer_bangs), _examples(fewer_bangs)))
    if len(fewer_emoji) >= MIN_EVIDENCE:
        lessons.append(Lesson("marks:no-emoji", "No emoji.", len(fewer_emoji), _examples(fewer_emoji)))
    return lessons


def _around(text: str, phrase: str) -> str:
    """The stretch of `text` around the first place `phrase` appears in it, any case."""
    at = text.lower().replace("’", "'").find(phrase)
    if at < 0:
        return ""
    start = max(0, at - 40)
    return ("…" if start else "") + text[start : at + len(phrase) + 40]


def _lessons_on_fillers(edited: list[dict]) -> list[Lesson]:
    removed: dict[str, list[tuple[str, str]]] = {}
    for row in edited:
        before = _text_of(row["tool"], row.get("drafted") or {})
        after = _text_of(row["tool"], row.get("sent") or {})
        plain_before, plain_after = before.lower().replace("’", "'"), after.lower().replace("’", "'")
        for phrase in _FILLERS:
            if phrase in plain_before and phrase not in plain_after:
                removed.setdefault(phrase, []).append((_around(before, phrase), ""))
    ranked = sorted(removed.items(), key=lambda item: -len(item[1]))[:3]
    return [
        Lesson("filler:" + phrase.replace("'", "").replace(" ", "-"), f"Never write “{phrase}”.", len(pairs), _examples(pairs))
        for phrase, pairs in ranked
        if len(pairs) >= MIN_EVIDENCE
    ]


def detect_lessons(rows: list[dict]) -> list[Lesson]:
    """What the owner's approvals teach, once each habit has been seen MIN_EVIDENCE times.

    Every lesson is one of the fixed sentences above, filled in at most with a sign-off the owner wrote. A lesson
    changes how the persona words things and nothing else: it never names a tool, an app or an address.
    """
    approved = _edits(rows)
    edited = [row for row in approved if float(row.get("edit_ratio") or 0.0) > 0.0]
    return (
        _lessons_on_length(edited)
        + _lessons_on_openings(edited)
        + _lessons_on_signoffs(approved)
        + _lessons_on_marks(edited)
        + _lessons_on_fillers(edited)
    )


def lessons_from(rows: list[dict]) -> list[str]:
    """What the owner's approvals teach, in plain words."""
    return [lesson.text for lesson in detect_lessons(rows)]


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


def card_from(style: dict[str, Any], rows: list[dict], stored: list[dict] | None = None) -> str:
    """The style card as plain text, one habit per line. Lessons from edits come last: they outrank the guesses.

    `stored` are the owner's saved lessons (stored_lessons). One they removed is left out even while their edits
    still show it; one they kept stays even after their recent edits stop showing it.
    """
    decided = stored or []
    removed = {lesson["rule"] for lesson in decided if lesson["status"] == "removed"}
    seen = [lesson for lesson in detect_lessons(rows) if lesson.rule not in removed]
    seen_rules = {lesson.rule for lesson in seen}
    kept = [l["text"] for l in decided if l["status"] == "kept" and l["rule"] not in seen_rules and l.get("text")]
    lines = habits_from_style(style) + [lesson.text for lesson in seen] + kept
    return "\n".join(f"- {line}" for line in lines)


# ── Stored lessons ───────────────────────────────────────────────────


def _lessons_table():
    return config.get_supabase().table(LESSONS_TABLE)


def _lesson_view(row: dict, payload: dict) -> dict:
    return {
        "id": row["id"],
        "rule": row["rule"],
        "status": row["status"],
        "text": str(payload.get("text") or ""),
        "examples": [{"before": before, "after": after} for before, after in payload.get("examples") or []],
        "evidence": int(row.get("evidence") or 0),
        "first_seen": row.get("first_seen"),
        "last_seen": row.get("last_seen"),
        "decided_at": row.get("decided_at"),
        "sealed_by": sealed_memory.sealed_by(row["sealed"]),
    }


def _seal_lesson(user_id: str, lesson_id: str, lesson: Lesson) -> str:
    payload = {"text": lesson.text, "examples": [list(pair) for pair in lesson.examples]}
    return sealed_memory.seal(user_id, LESSONS_COLLECTION, lesson_id, payload)


def stored_lessons(user_id: str) -> list[dict]:
    """The owner's lessons, newest first, opened. Raises when the lessons table cannot be read (not migrated yet).

    A lesson still sealed with the server key is sealed again under the vault-held key when the vault is up.
    """
    rows = _lessons_table().select("*").eq("user_id", user_id).order("first_seen", desc=True).execute().data or []
    lessons = []
    for row in rows:
        try:
            payload = sealed_memory.unseal(user_id, LESSONS_COLLECTION, row["id"], row["sealed"])
        except sealed_memory.MemoryWiped:
            return []
        except sealed_memory.VaultLocked:
            logger.warning("[voice] lesson %s of user %s waits for the vault to open it", row["id"], user_id)
            continue
        except InvalidTag:
            # Sealed under a key a wipe deleted: it never opens again, by design.
            continue
        if sealed_memory.sealed_by(row["sealed"]) == sealed_memory.SEALED_BY_SERVER:
            row = _move_lesson_to_vault(user_id, row, payload)
        lessons.append(_lesson_view(row, payload))
    return lessons


def _move_lesson_to_vault(user_id: str, row: dict, payload: dict) -> dict:
    if not sealed_memory.vault_holds_key(user_id):
        return row
    try:
        sealed = sealed_memory.seal(user_id, LESSONS_COLLECTION, row["id"], payload)
        # Only if the row is as it was read: a newer write wins over this move.
        _lessons_table().update({"sealed": sealed}).eq("id", row["id"]).eq("sealed", row["sealed"]).execute()
        return {**row, "sealed": sealed}
    except Exception:
        logger.exception("[voice] moving lesson %s of user %s to the vault-held key failed", row["id"], user_id)
        return row


def sync_lessons(user_id: str, rows: list[dict]) -> list[dict]:
    """Store what the owner's approvals teach. Returns the lessons stored for the first time, as proposed.

    A lesson already stored keeps its status (a removed one is never proposed again); its evidence and examples are
    brought up to date.
    """
    stored = {row["rule"]: row for row in _lessons_table().select("id,rule,evidence").eq("user_id", user_id).execute().data or []}
    now = datetime.now(timezone.utc).isoformat()
    added = []
    for lesson in detect_lessons(rows):
        have = stored.get(lesson.rule)
        if have is not None:
            if int(have.get("evidence") or 0) != lesson.evidence:
                _lessons_table().update({
                    "evidence": lesson.evidence,
                    "last_seen": now,
                    "sealed": _seal_lesson(user_id, have["id"], lesson),
                }).eq("id", have["id"]).eq("user_id", user_id).execute()
            continue
        lesson_id = str(uuid.uuid4())
        row = {
            "id": lesson_id,
            "user_id": user_id,
            "rule": lesson.rule,
            "status": "proposed",
            "evidence": lesson.evidence,
            "sealed": _seal_lesson(user_id, lesson_id, lesson),
            "first_seen": now,
            "last_seen": now,
        }
        try:
            _lessons_table().insert(row).execute()
        except Exception as error:
            if getattr(error, "code", None) == _UNIQUE_VIOLATION:
                continue
            raise
        added.append(_lesson_view(row, {"text": lesson.text, "examples": lesson.examples}))
    return added


def _lesson_digest(text: str) -> str:
    return hashlib.sha256(text.strip().encode()).hexdigest()


def learn_lessons(user_id: str, rows: list[dict] | None = None) -> list[dict]:
    """Store any new lesson the owner's approvals (their voice rows, read when not given) teach, with a receipt
    each. Never raises; [] on any failure."""
    from agent import receipts

    try:
        added = sync_lessons(user_id, sealed_memory.voice_rows(user_id) if rows is None else rows)
    except Exception:
        logger.exception("[voice] storing lessons failed for user %s", user_id)
        return []
    for lesson in added:
        receipts.record(
            user_id,
            kind="action",
            decided_by="rule",
            outcome="done",
            what="Learned something about how you write",
            detail=f"sealed lesson sha256:{_lesson_digest(lesson['text'])}, seen in {lesson['evidence']} of your edits",
            app="memory",
            source=f"lesson:learned:{lesson['id']}",
        )
    if added:
        _forget_cached(user_id)
    return added


def decide_lesson(user_id: str, lesson_id: str, decision: str) -> dict | None:
    """Keep or remove one of the owner's lessons. None when it is not theirs."""
    if decision not in LESSON_DECISIONS:
        raise ValueError(f"a lesson is kept or removed, not {decision!r}")
    from agent import receipts

    rows = _lessons_table().select("*").eq("id", lesson_id).eq("user_id", user_id).execute().data
    if not rows:
        return None
    now = datetime.now(timezone.utc).isoformat()
    _lessons_table().update({"status": decision, "decided_at": now}).eq("id", lesson_id).eq("user_id", user_id).execute()
    _forget_cached(user_id)
    row = {**rows[0], "status": decision, "decided_at": now}
    payload = sealed_memory.unseal(user_id, LESSONS_COLLECTION, lesson_id, row["sealed"])
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Kept a lesson about how you write" if decision == "kept" else "Stopped using a lesson about how you write",
        detail=f"sealed lesson sha256:{_lesson_digest(str(payload.get('text') or ''))}",
        app="memory",
    )
    return _lesson_view(row, payload)


# ── What the card and the examples are made of ───────────────────────

_cache: dict[str, tuple[float, dict[str, Any], list[str], list[dict], list[dict]]] = {}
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


def _stored_or_none(user_id: str) -> list[dict]:
    try:
        return stored_lessons(user_id)
    except Exception as error:
        # Most often the lessons table is not there yet. The card then uses every habit the edits show, as before.
        logger.warning("[voice] reading stored lessons failed for user %s: %s: %s", user_id, type(error).__name__, error)
        return []


def _inputs(user_id: str) -> tuple[dict[str, Any], list[str], list[dict], list[dict]]:
    """The owner's style profile, recent chat, voice rows and stored lessons. Blocking: call from a worker thread.

    digital_twin's readers are `async def` around blocking database calls, so they run on this thread's own loop
    rather than on the server's.
    """
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(user_id)
    if hit and hit[0] > now:
        return hit[1], hit[2], hit[3], hit[4]
    recent = asyncio.run(digital_twin._get_recent_user_messages(user_id, digital_twin.STYLE_SAMPLE_SIZE))
    style = _style_for(recent, asyncio.run(digital_twin._load_style_profile(user_id)))
    rows: list[dict] = []
    stored: list[dict] = []
    if sealed_memory.available():
        try:
            rows = sealed_memory.voice_rows(user_id)
        except Exception:
            logger.exception("[voice] reading approvals failed for user %s", user_id)
        stored = _stored_or_none(user_id)
    with _cache_lock:
        if len(_cache) >= _CACHE_MAX_OWNERS:
            _cache.clear()
        _cache[user_id] = (now + CACHE_SECONDS, style, recent, rows, stored)
    return style, recent, rows, stored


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
        (style, recent, rows, stored), sent = await asyncio.wait_for(
            asyncio.gather(asyncio.to_thread(_inputs, user_id), asyncio.to_thread(_similar_sent, user_id, message)),
            timeout=PROMPT_BUDGET,
        )
        sent = list(dict.fromkeys(text for text in sent if text.strip()))[:EXAMPLES]
        chats = _closest_chats(recent, message, EXAMPLES - len(sent))
        return section_from(card_from(style, rows, stored), sent, chats)
    except TimeoutError:
        logger.warning("[voice] the writing section took over %ss for user %s; left out", PROMPT_BUDGET, user_id)
        return ""
    except Exception:
        logger.exception("[voice] building the writing section failed for user %s", user_id)
        return ""


async def overview(user_id: str) -> tuple[str, dict[str, Any]]:
    """The style card and the fidelity numbers, for the owner's own view."""
    style, _recent, rows, stored = await asyncio.to_thread(_inputs, user_id)
    return card_from(style, rows, stored), stats_from(rows)
