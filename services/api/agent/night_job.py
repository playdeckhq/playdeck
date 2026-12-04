"""
The night job: while the owner sleeps, the persona gets the coming day ready. It only prepares. It never sends,
books or pays anything.

In the owner's night window (agent/brief_settings.py, 01:00 to 05:00 local unless they move it), once a night:

  - drafts a reply to each email waiting on the owner, into their Gmail Drafts (agent/inbox_drafts.py),
  - writes short prep notes for the meetings of the day they wake into, from what the persona remembers and the
    last mail on the subject,
  - lists follow-ups the owner may owe, from what the persona remembers, each on one night only.

Each prepared item leaves a receipt, and the run leaves one more. What was prepared is kept as the night's report,
and the next morning brief opens with it as "While you slept". A night with nothing prepared keeps no report and
sends nothing.
"""

from __future__ import annotations

import asyncio
import logging
import re
from datetime import date, datetime, time, timedelta, timezone
from email.utils import parseaddr
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import config
from agent import brief_settings, daily_brief, inbox_drafts, receipts
from agent import rules as owner_rules
from mcp.tools.google import calendar, gmail

logger = logging.getLogger(__name__)

NIGHT_DRAFTS = 5
MAX_MEETINGS = 5
MAX_FOLLOW_UPS = 3
# What a promise the owner made reads like, as a memory search. Higher than the brief's snapshot threshold: a fact
# merely about work is not a promise.
FOLLOW_UP_QUERY = "promised to send, said I would follow up, owe a reply, will get back to them"
FOLLOW_UP_THRESHOLD = 0.35
# A follow-up's receipt is written under "night:<day>:follow-up:<memory id>". What comes after this mark is the id
# the job knows a follow-up by on later nights (api/network.py builds the same source to find the receipt).
_FOLLOW_UP_MARK = ":follow-up:"
NOTE_CHARS = 160

GMAIL_DRAFTS_URL = "https://mail.google.com/mail/u/0/#drafts"
_GMAIL_THREAD_URL = "https://mail.google.com/mail/u/0/#all/{thread_id}"
_CALENDAR_DAY_URL = "https://calendar.google.com/calendar/r/day/{day.year}/{day.month}/{day.day}"
# Characters that start or end Telegram Markdown. Names and subjects come from other people's mail, so they are
# taken out rather than allowed to break or restyle the brief.
_MARKDOWN = re.compile(r"[*_`\[\]]")
# Characters that would change a Gmail search: quotes, brackets and operators.
_SEARCH_SYNTAX = re.compile(r"[\"'(){}:<>\-]")


def _zone(time_zone: str | None):
    if not time_zone:
        return timezone.utc
    try:
        return ZoneInfo(time_zone)
    except (ZoneInfoNotFoundError, ValueError):
        return timezone.utc


def _length(night: dict) -> timedelta:
    return timedelta(hours=(night["end"] - night["start"]) % 24)


def window_start(local_now: datetime, night: dict) -> datetime | None:
    """When tonight's window opened, in local time, or None when the owner's clock is outside it."""
    start = local_now.replace(hour=night["start"], minute=0, second=0, microsecond=0)
    if start > local_now:
        start -= timedelta(days=1)
    # Measured in UTC so a clock change inside the window does not stretch or shrink it.
    if local_now.astimezone(timezone.utc) - start.astimezone(timezone.utc) >= _length(night):
        return None
    return start


def is_due(local_now: datetime, night: dict, last_run_at: float) -> bool:
    """Whether the job should run now: the window is open and it has not run since it opened."""
    start = window_start(local_now, night)
    return start is not None and last_run_at < start.astimezone(timezone.utc).timestamp()


def morning_of(start: datetime, night: dict) -> date:
    """The day the owner wakes into: the local date the window ends on."""
    return (start + _length(night)).date()


def _plain(text: str) -> str:
    return " ".join(_MARKDOWN.sub(" ", text or "").split())


def _clip(text: str, limit: int = NOTE_CHARS) -> str:
    text = _plain(text)
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


# ── Preparing ────────────────────────────────────────────────────────


async def _draft_replies(user_id: str) -> list[dict]:
    # An owner who switched mail off has said the persona has no business in their outbox, drafts included.
    mode = await asyncio.to_thread(owner_rules.mode_for_tool, user_id, "send_gmail_email")
    if mode == owner_rules.NEVER:
        return []
    drafted = await inbox_drafts.draft_replies(user_id, NIGHT_DRAFTS)
    if not drafted.get("success"):
        logger.info("[night] no drafts for %s: %s", user_id, drafted.get("error"))
        return []
    return [
        {
            "to": parseaddr(draft["to"])[0] or parseaddr(draft["to"])[1],
            "subject": draft["subject"],
            "thread_id": draft["thread_id"],
            "blanks": len(draft["blanks"]),
        }
        for draft in drafted["drafts"]
    ]


def _day_bounds(day: date, time_zone: str | None) -> tuple[str, str]:
    zone = _zone(time_zone)
    start = datetime.combine(day, time.min, tzinfo=zone)
    end = datetime.combine(day + timedelta(days=1), time.min, tzinfo=zone)
    return start.isoformat(), end.isoformat()


def _last_mail_about(user_id: str, title: str) -> str:
    words = _SEARCH_SYNTAX.sub(" ", title).split()
    if not words:
        return ""
    found = gmail.search_emails(user_id, f"subject:({' '.join(words)}) newer_than:30d", 1)
    if not found.get("success") or not found.get("messages"):
        return ""
    return found["messages"][0].get("snippet", "")


async def _meeting_note(user_id: str, title: str) -> str:
    facts = await daily_brief._recall(user_id, title, 1, daily_brief.PERSON_THRESHOLD)
    mail = await asyncio.to_thread(_last_mail_about, user_id, title)
    parts = [_clip(facts[0]["fact"]) if facts else "", f"Last mail: {_clip(mail)}" if mail.strip() else ""]
    return " · ".join(part for part in parts if part)


async def _prep_meetings(user_id: str, time_zone: str | None, day: date) -> list[dict]:
    time_min, time_max = _day_bounds(day, time_zone)
    listed = await asyncio.to_thread(
        calendar.list_events, user_id=user_id, max_results=10, time_min=time_min, time_max=time_max
    )
    if not listed.get("success"):
        logger.info("[night] no calendar for %s: %s", user_id, listed.get("error"))
        return []
    prepared = []
    for event in listed.get("events") or []:
        start = event.get("start") or ""
        # An all-day event has a date and no time: a holiday or a reminder, not a meeting to prepare for.
        if "T" not in start:
            continue
        title = event.get("summary") or "(No title)"
        note = await _meeting_note(user_id, title)
        if not note:
            continue
        local = datetime.fromisoformat(start.replace("Z", "+00:00")).astimezone(_zone(time_zone))
        prepared.append({"event_id": event.get("id"), "title": title, "at": local.strftime("%H:%M"), "note": note})
        if len(prepared) >= MAX_MEETINGS:
            break
    return prepared


def _told_before(user_id: str) -> set[str]:
    """
    The memory ids of the follow-ups an earlier night already told the owner, from the receipts those nights left.

    Memory answers the same question with the same best matches every night, so without this the same promises were
    told again every morning. Raises when the receipts cannot be read: that night then lists no follow-ups (_step)
    rather than repeat old ones.
    """
    rows = (
        config.get_supabase().table("persona_receipts").select("source")
        .eq("user_id", user_id).like("source", f"night:%{_FOLLOW_UP_MARK}%").execute().data
        or []
    )
    return {str(row.get("source") or "").partition(_FOLLOW_UP_MARK)[2] for row in rows}


async def _find_follow_ups(user_id: str) -> list[dict]:
    told = await asyncio.to_thread(_told_before, user_id)
    # A promise told on an earlier night stays among memory's best matches for good. Room is asked for those as well,
    # or three old ones would shut out every new one.
    facts = await daily_brief._recall(user_id, FOLLOW_UP_QUERY, MAX_FOLLOW_UPS + len(told), FOLLOW_UP_THRESHOLD)
    # A fact without an id cannot be known again, so it is listed as before.
    new = [fact for fact in facts if fact.get("fact") and (fact.get("id") is None or str(fact["id"]) not in told)]
    return [{"id": fact.get("id"), "text": _clip(fact["fact"])} for fact in new[:MAX_FOLLOW_UPS]]


def _record_items(user_id: str, day: str, meetings: list[dict], follow_ups: list[dict]) -> None:
    """One receipt per meeting note and follow-up. Each draft already has its own from agent/inbox_drafts.py."""
    for meeting in meetings:
        receipts.record(
            user_id,
            kind="action",
            decided_by="rule",
            outcome="done",
            what=f"Prepared notes for {meeting['title']} at {meeting['at']}",
            detail="for your morning brief; nothing was sent or booked",
            app="calendar",
            source=f"night:{day}:prep:{meeting['event_id']}",
        )
    for index, follow_up in enumerate(follow_ups):
        receipts.record(
            user_id,
            kind="action",
            decided_by="rule",
            outcome="done",
            what="Found a follow-up you may owe",
            detail="a suggestion in your morning brief; nothing was sent",
            source=f"night:{day}{_FOLLOW_UP_MARK}{follow_up['id'] or index}",
        )


def _record_run(user_id: str, report: dict) -> None:
    receipts.record(
        user_id,
        kind="action",
        decided_by="rule",
        outcome="done",
        what=(
            f"Worked overnight: {len(report['drafts'])} replies drafted, {len(report['meetings'])} meetings prepared, "
            f"{len(report['follow_ups'])} follow-ups found"
        ),
        detail="prepared only; nothing was sent, booked or paid",
        source=f"night:{report['for_day']}:run",
    )


async def _step(name: str, user_id: str, work) -> list[dict]:
    """One part of the night's work. A part that fails leaves the others to run."""
    try:
        return await work
    except Exception:
        logger.exception("[night] %s failed for %s", name, user_id)
        return []


async def run(user_id: str, time_zone: str | None, start: datetime, night: dict) -> dict | None:
    """Prepare the day the owner wakes into. Returns the report, or None when there was nothing to prepare."""
    day = morning_of(start, night)
    drafts = await _step("drafting replies", user_id, _draft_replies(user_id))
    meetings = await _step("meeting prep", user_id, _prep_meetings(user_id, time_zone, day))
    follow_ups = await _step("follow-ups", user_id, _find_follow_ups(user_id))
    if not (drafts or meetings or follow_ups):
        logger.info("[night] nothing to prepare for %s", user_id)
        return None

    report = {
        "for_day": day.isoformat(),
        "window": f"{night['start']:02d}:00–{night['end']:02d}:00",
        "drafts": drafts,
        "meetings": meetings,
        "follow_ups": follow_ups,
    }
    await asyncio.to_thread(_record_items, user_id, report["for_day"], meetings, follow_ups)
    await asyncio.to_thread(_record_run, user_id, report)
    await asyncio.to_thread(brief_settings.save_night_report, user_id, report)
    logger.info("[night] prepared %d drafts, %d meetings, %d follow-ups for %s",
                len(drafts), len(meetings), len(follow_ups), user_id)
    return report


# ── The morning report ───────────────────────────────────────────────


def _receipts_url() -> str:
    return f"{config.FRONTEND_URL.rstrip('/')}/dashboard/receipts"


def _plural(count: int, one: str, many: str) -> str:
    return f"{count} {one if count == 1 else many}"


def _draft_lines(drafts: list[dict]) -> list[str]:
    lines = [f"- Drafted {_plural(len(drafts), 'reply', 'replies')} in your Gmail ([open drafts]({GMAIL_DRAFTS_URL}))"]
    for draft in drafts:
        blanks = f", {_plural(draft['blanks'], 'blank', 'blanks')} to fill" if draft.get("blanks") else ""
        link = _GMAIL_THREAD_URL.format(thread_id=draft["thread_id"])
        lines.append(f"  - {_plain(draft['to'])}: {_plain(draft['subject'])} ([open]({link})){blanks}")
    return lines


def _meeting_lines(meetings: list[dict], day: date) -> list[str]:
    link = _CALENDAR_DAY_URL.format(day=day)
    lines = [f"- Prepared notes for {_plural(len(meetings), 'meeting', 'meetings')} today ([calendar]({link}))"]
    lines.extend(f"  - {m['at']} {_plain(m['title'])}: {m['note']}" for m in meetings)
    return lines


def _follow_up_lines(follow_ups: list[dict]) -> list[str]:
    lines = [f"- {_plural(len(follow_ups), 'follow-up', 'follow-ups')} you may owe"]
    lines.extend(f"  - {item['text']}" for item in follow_ups)
    return lines


def while_you_slept(report: dict | None, today: date) -> str | None:
    """The "While you slept" section for this morning's brief, or None when last night prepared nothing for today."""
    if not report or report.get("for_day") != today.isoformat():
        return None
    lines: list[str] = []
    if report.get("drafts"):
        lines += _draft_lines(report["drafts"])
    if report.get("meetings"):
        lines += _meeting_lines(report["meetings"], today)
    if report.get("follow_ups"):
        lines += _follow_up_lines(report["follow_ups"])
    if not lines:
        return None
    return "\n".join([
        "### While you slept",
        f"Worked {report['window']}. Nothing was sent, booked or paid.",
        *lines,
        f"Every item has a receipt: [receipts]({_receipts_url()})",
    ])


async def section_for(user_id: str, time_zone: str | None) -> str | None:
    """This morning's "While you slept" section for the owner, or None. Never raises: the brief goes out without it."""
    try:
        report = await asyncio.to_thread(brief_settings.load_night_report, user_id)
        return while_you_slept(report, datetime.now(_zone(time_zone)).date())
    except Exception:
        logger.exception("[night] reading last night's report failed for %s", user_id)
        return None
