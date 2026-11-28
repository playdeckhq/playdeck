"""
Proactive Agent Loop — background scheduler that makes personas do things
before the user asks.

Runs per-user checks at the hours each owner picked (agent/brief_settings.py):
  1. Morning brief — calendar events + memory context
  2. Midday nudge — pending actions, stale connections, contradictions
  3. Evening recap — day summary, tomorrow prep
  4. Night job — in the owner's night window, prepares the next day and sends nothing (agent/night_job.py);
     the morning brief then opens with what it prepared

Each check is isolated — a crash for one user never affects others.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

import config
from agent import brief_settings, night_job, sealed_memory
from agent.daily_brief import generate_morning_brief, push_brief_to_user
from agent.nudge_engine import scan_nudges, push_nudge_to_user

logger = logging.getLogger(__name__)

# ── Constants ────────────────────────────────────────────────────────

# How often the main loop wakes up to check if any user needs a brief/nudge.
POLL_INTERVAL_SECONDS = 300  # 5 minutes

# How often to re-scan all active users (in seconds).
FULL_SCAN_INTERVAL_SECONDS = 3600  # 1 hour

# The loop looks at each owner once a full scan, about once an hour, so a kind stays due for three
# hours after its hour: a restart or a slow scan inside that time still sends it, late.
SEND_WINDOW = timedelta(hours=3)

# Each kind of the owner's schedule, with the name its last-sent time is stored under. The names are
# the ones used before the schedule could be changed, so a deploy does not send a kind twice in a day.
_LAST_SENT_NAMES = {"morning": "morning_brief", "nudges": "nudge_scan", "evening": "evening_recap"}
NIGHT_LAST_RUN_NAME = "night_job"

# Fast-path cache of the durable last-sent times, by (user id, kind). See `_get_last_sent`.
_last_sent: dict[tuple[str, str], float] = {}


class ProactiveAgent:
    """Manages the background proactive agent loop."""

    def __init__(self) -> None:
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        """Start the proactive agent background task."""
        if self._task is not None and not self._task.done():
            logger.info("[proactive] already running")
            return

        if not config.PROACTIVE_LOOP_ENABLED:
            logger.info("[proactive] switched off (PROACTIVE_LOOP_ENABLED) — skipping")
            return

        if not sealed_memory.available():
            logger.info("[proactive] sealed memory not set up — skipping")
            return

        self._task = asyncio.create_task(self._run_loop())
        logger.info("[proactive] started (poll=%ss, full_scan=%ss)",
                     POLL_INTERVAL_SECONDS, FULL_SCAN_INTERVAL_SECONDS)

    async def stop(self) -> None:
        """Stop the proactive agent gracefully."""
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        logger.info("[proactive] stopped")

    async def _run_loop(self) -> None:
        """Main loop — polls for users who need proactive actions."""
        last_full_scan = 0.0

        while True:
            try:
                now = datetime.now(timezone.utc).timestamp()

                # Full scan: refresh the list of active users and check all of them.
                if now - last_full_scan > FULL_SCAN_INTERVAL_SECONDS:
                    await self._full_scan()
                    last_full_scan = now
                else:
                    # Quick scan: check users whose brief/nudge windows are open.
                    await self._quick_scan()

            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("[proactive] loop iteration crashed — sleeping and retrying")

            await asyncio.sleep(POLL_INTERVAL_SECONDS)

    async def _full_scan(self) -> None:
        """Scan all active users for proactive actions."""
        active_users = await _get_active_users()
        logger.info("[proactive] full scan: %d active users", len(active_users))

        for user_id, tz_hint in active_users:
            try:
                await self._check_user(user_id, tz_hint)
            except Exception:
                logger.exception("[proactive] check failed for user %s", user_id)
            try:
                await self._check_night(user_id, tz_hint)
            except Exception:
                logger.exception("[proactive] night check failed for user %s", user_id)

    async def _quick_scan(self) -> None:
        """Check users whose windows might be open (lightweight scan)."""
        # For now, just do a full scan — optimization later.
        # The full scan already throttles per-user with last-run timestamps.
        pass

    async def _check_user(self, user_id: str, time_zone: str | None, now: datetime | None = None) -> None:
        """Send each kind of brief that is due for this owner, by their schedule and in their hours."""
        now = now or datetime.now(timezone.utc)
        try:
            schedule = await asyncio.to_thread(brief_settings.load, user_id)
        except brief_settings.NoPersona:
            return
        if schedule["paused"]:
            return

        local_now = _local_time(now, time_zone)
        runs = {"morning": self._run_morning_brief, "nudges": self._run_nudge_scan, "evening": self._run_evening_recap}
        for kind, run in runs.items():
            if not schedule[kind]["on"] or not _in_window(local_now, schedule[kind]["hour"]):
                continue
            name = _LAST_SENT_NAMES[kind]
            last = _last_sent.get((user_id, kind)) or await _get_last_sent(user_id, name)
            if not is_due(local_now, schedule[kind]["hour"], last):
                continue
            await run(user_id, time_zone)
            _last_sent[(user_id, kind)] = now.timestamp()
            await _set_last_sent(user_id, name, now.timestamp())

    async def _check_night(self, user_id: str, time_zone: str | None, now: datetime | None = None) -> None:
        """Run the night job once a night, in the owner's night window. It prepares and never sends."""
        now = now or datetime.now(timezone.utc)
        try:
            night = await asyncio.to_thread(brief_settings.load_night, user_id)
            schedule = await asyncio.to_thread(brief_settings.load, user_id)
        except brief_settings.NoPersona:
            return
        # Pausing the briefs stops the persona doing anything on its own, the night's work included.
        if not night["on"] or schedule["paused"]:
            return
        local_now = _local_time(now, time_zone)
        last = _last_sent.get((user_id, "night")) or await _get_last_sent(user_id, NIGHT_LAST_RUN_NAME)
        if not night_job.is_due(local_now, night, last):
            return
        start = night_job.window_start(local_now, night)
        if start is None:
            return
        await night_job.run(user_id, time_zone, start, night)
        _last_sent[(user_id, "night")] = now.timestamp()
        await _set_last_sent(user_id, NIGHT_LAST_RUN_NAME, now.timestamp())

    async def _run_morning_brief(self, user_id: str, time_zone: str | None) -> None:
        """Generate and push a morning brief for a user, opening with what the night job prepared."""
        try:
            opening = await night_job.section_for(user_id, time_zone)
            brief = await generate_morning_brief(user_id, time_zone, opening=opening)
            if brief:
                await push_brief_to_user(user_id, brief)
                logger.info("[proactive] morning brief sent to %s", user_id)
        except Exception:
            logger.exception("[proactive] morning brief failed for %s", user_id)

    async def _run_nudge_scan(self, user_id: str, time_zone: str | None) -> None:
        """Scan for nudges and push them to the user."""
        try:
            nudges = await scan_nudges(user_id)
            for nudge in nudges:
                await push_nudge_to_user(user_id, nudge)
                logger.info("[proactive] nudge sent to %s: %s", user_id, nudge.get("title", "?"))
        except Exception:
            logger.exception("[proactive] nudge scan failed for %s", user_id)

    async def _run_evening_recap(self, user_id: str, time_zone: str | None) -> None:
        """Generate and push an evening recap."""
        try:
            recap = await _generate_evening_recap(user_id, time_zone)
            if recap:
                await push_brief_to_user(user_id, recap, kind="evening")
                logger.info("[proactive] evening recap sent to %s", user_id)
        except Exception:
            logger.exception("[proactive] evening recap failed for %s", user_id)


# ── Helpers ──────────────────────────────────────────────────────────


async def _get_last_sent(user_id: str, kind: str) -> float:
    """Durable per-user last-sent timestamp for a proactive push kind
    ("morning_brief" | "nudge_scan" | "evening_recap").

    The in-memory `_last_*` dicts are only a fast-path cache — they reset
    to empty on every process restart (this process restarts often), so
    relying on them alone would let a restart mid-window re-send the same
    brief/nudge. This reads the durable copy from `persona_agents.profile`
    (reusing the existing JSONB column, no schema change) whenever the
    in-memory cache doesn't already have an answer.
    """
    try:
        from agent.persona_manager import get_persona_status
        persona = await asyncio.to_thread(get_persona_status, user_id)
        profile = persona.get("profile") if persona else None
        if not isinstance(profile, dict):
            return 0.0
        return float(profile.get(f"last_{kind}_at") or 0)
    except Exception as e:
        logger.debug("[proactive] last-sent lookup failed for %s/%s: %s", user_id, kind, e)
        return 0.0


async def _set_last_sent(user_id: str, kind: str, ts: float) -> None:
    """Persist the last-sent timestamp so it survives a restart. See `_get_last_sent`."""
    try:
        sb = config.get_supabase()
        from agent.persona_manager import get_persona_status
        persona = await asyncio.to_thread(get_persona_status, user_id)
        profile = persona.get("profile") if persona else None
        if not isinstance(profile, dict):
            profile = {}
        profile[f"last_{kind}_at"] = ts
        await asyncio.to_thread(
            lambda: sb.table("persona_agents").update({"profile": profile}).eq("user_id", user_id).execute()
        )
    except Exception as e:
        logger.warning("[proactive] failed to persist last-sent for %s/%s: %s", user_id, kind, e)


def _local_time(now: datetime, time_zone: str | None) -> datetime:
    """The owner's local time. Falls back to UTC for a missing or unknown zone."""
    if not time_zone:
        return now.astimezone(timezone.utc)
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
    try:
        return now.astimezone(ZoneInfo(time_zone))
    except (ZoneInfoNotFoundError, ValueError):
        logger.debug("[proactive] unknown time zone %r, using UTC", time_zone)
        return now.astimezone(timezone.utc)


def _slot_start(local_now: datetime, hour: int) -> datetime:
    """The latest moment the local clock read `hour` o'clock, today or, before that hour, yesterday."""
    start = local_now.replace(hour=hour, minute=0, second=0, microsecond=0)
    if start > local_now:
        start -= timedelta(days=1)
    return start


def _in_window(local_now: datetime, hour: int) -> bool:
    start = _slot_start(local_now, hour)
    # Measured in UTC so a clock change inside the window does not stretch or shrink it.
    return local_now.astimezone(timezone.utc) - start.astimezone(timezone.utc) < SEND_WINDOW


def is_due(local_now: datetime, hour: int, last_sent_at: float) -> bool:
    """
    Whether a kind set for `hour` should be sent now: its window is open and nothing of that kind
    went out since the window a day before this one closed. So a kind goes out once a day, a late
    send after midnight still counts for the day before, and moving the hour later on a day the
    kind was already sent waits for the next day.
    """
    if not _in_window(local_now, hour):
        return False
    start = _slot_start(local_now, hour).astimezone(timezone.utc)
    previous_window_closed = start - (timedelta(days=1) - SEND_WINDOW)
    return last_sent_at < previous_window_closed.timestamp()


async def _get_active_users() -> list[tuple[str, str | None]]:
    """Owners with an active persona, a linked Telegram chat and a known time zone.

    Without Telegram there is nowhere to push to, and without a zone the brief would land at UTC hours
    (the middle of the afternoon in India), so both are skipped rather than guessed.
    """
    try:
        sb = config.get_supabase()
        linked = await asyncio.to_thread(lambda: sb.table("telegram_links").select("user_id").execute())
        linked_ids = [row["user_id"] for row in (linked.data or []) if row.get("user_id")]
        if not linked_ids:
            return []
        rows = await asyncio.to_thread(
            lambda: sb.table("persona_agents")
            .select("user_id, profile")
            .eq("active", True)
            .in_("user_id", linked_ids)
            .execute()
        )
        users: list[tuple[str, str | None]] = []
        for row in (rows.data or []):
            profile = row.get("profile") or {}
            tz = profile.get("timezone") if isinstance(profile, dict) else None
            if tz:
                users.append((row["user_id"], tz))
            else:
                logger.info("[proactive] %s has Telegram but no time zone yet: skipped", row["user_id"])
        return users
    except Exception as e:
        logger.warning("[proactive] failed to fetch active users: %s", e)
        return []


async def _generate_evening_recap(
    user_id: str, time_zone: str | None
) -> str | None:
    """Generate an evening recap — what happened today, what's up tomorrow."""
    from agent.daily_brief import generate_morning_brief

    # For now, reuse morning brief logic but label it as evening.
    # Future: add "what got done today" from chat history / todos.
    brief = await generate_morning_brief(user_id, time_zone)
    if not brief:
        return None

    evening_lines = [
        "**Evening recap**",
        "",
        brief.replace("Morning brief for", "Evening recap for"),
    ]
    return "\n".join(evening_lines)


# ── Singleton ────────────────────────────────────────────────────────

_proactive_agent: ProactiveAgent | None = None


def get_proactive_agent() -> ProactiveAgent:
    global _proactive_agent
    if _proactive_agent is None:
        _proactive_agent = ProactiveAgent()
    return _proactive_agent
