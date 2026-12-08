"""
The body wakes the brain (BUILD-PLAN-COMPUTER.md, sections 4.8 and 4.12).

    POST /internal/agents/events      one of the owner's schedules is due: run one turn of their agent with its task;
                                      or a known sender's mail arrived (kind "mail"): one turn of the agent reads it;
                                      or a workflow fired or its test started (kind "workflow"): one turn runs its steps
    POST /internal/agents/mail-held   a mail was held for the owner: write its receipt (from and subject), nothing else

The agents' body keeps each owner's schedules and calls this when one is due (services/agents/README.md, "Schedule
events"). The body decides nothing about what to do: this API runs one turn of the brain for the owner, with the task as
the request, exactly as if the owner had sent it in the chat. Nobody is watching when it runs, so nothing is loosened
for it: what needs the owner's yes is shown to them first, and their budgets and rules apply as in any turn.

Before a turn runs, and failing closed at every step (an event that cannot be checked is not run):

- only the body's own key reaches the route (api.guards.agents_body);
- the owner is at verified or above right now (agent.power.current_level), whatever the body last stored. A registry
  record that cannot be read comes back as visitor from agent.power, not as an error, so that is a 403 here; the body
  tries a 403 once more a minute later (services/agents/README.md, "One retry");
- the body's directory names this agent as the owner's own, and still holds this schedule with this very task, so the
  body's key alone can never make an owner's agent do something the owner did not schedule;
- this fire, (schedule_id, fired_at), has not run before: the body's one retry sends the same pair.

The answer is 202 as soon as the turn is set going. Each run is a chat of its own, which the owner finds in their chat
history, and its reply goes to Telegram too when they linked it. Each run writes one receipt: the task, when it was set
for, and how it ended, never the reply.

Mail (section 4.6, services/agents/README.md, "Mail events"). The body sends a mail here only when it came from one of
the owner's known senders with DMARC passing, while the agent is verified and not stopped; everything else is held for
the owner and only its receipt notice comes here. A known mail is checked as a schedule is: the body's key, the level
again, the body's directory naming this agent as the owner's, the body's mailbox holding this very mail (asked for by
its id) as known with this sender, subject and text, and this mail not read before. Its turn is an owner's turn in a
chat of its own, held to the mail tools alone (agent/mail_events.TURN_TOOLS, enforced by the tool registry in
mcp/server.py): the agent can read the mail and draft a reply, which always waits for the owner's yes
(mcp/tools/mail.py), and nothing else. The request names the mail by its id and holds none of its words, so nothing
the sender wrote is filed in the owner's memory; the agent reads the mail with read_agent_mail, as untrusted data. A
held mail never reaches the brain: its notice is checked against the mailbox the same way, then becomes one receipt
naming its sender and subject.

Workflows (WORKFLOWS-LIVE-SPEC.md, section 3; agent/workflow_runs.py). A workflow's event is checked as a schedule's
is: the body's key, the level again, the body's directory naming this agent as the owner's, and the body still holding
this workflow at this very version, name and steps (live, for a real run), and this run not run before. A workflow the
owner changed or removed since is skipped, answered 200 with nothing run and nothing reported. Its turn is an owner's
turn in a chat of its own, with surface "workflow", or "workflow_test" for a test run, in which every send is held back
(workflow_runs.holding_sends). When the turn ends, its outcome goes back to the body's run route, the receipt is
written ("Ran workflow <name>", "Tested workflow <name>"), and a real run's reply goes to Telegram as a schedule's does.
A run whose input came from a mail or a web call is not filed in the owner's memory (sealed_memory.kept_out), and its
chat is one of outside words (workflow_runs.outside_words_conversation_id): kept out of the owner's chat history, and
every tool it asks for but a few reads and the agent's own computer waits for the owner's yes on an approval card,
whatever their rules say (workflow_runs.OUTSIDE_WORDS_ALLOWED).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
import uuid
from collections import OrderedDict
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Response

import config
from agent import body_client, mail_events, orchestrator, power, receipts, sealed_memory, workflow_runs
from api.guards import Caller, agents_body
from mcp.server import only_tools
from services import telegram_notify

logger = logging.getLogger(__name__)

internal_router = APIRouter()

KIND_SCHEDULE = "schedule"
_LIVE_LEVELS = (power.VERIFIED, power.FACTS)

# An agent's name, by the body's own rule (services/agents/src/names.ts, NAME_PATTERN), used with fullmatch: 3 to 30
# characters (the lookahead), made of runs of a-z and 0-9 joined by single hyphens.
_NAME = re.compile(r"(?=.{3,30}\Z)[a-z0-9]+(?:-[a-z0-9]+)*")

# A due moment may be a little ahead of this server's clock (the body's clock is not this one), and late by the body's
# retry and a slow wake. A fire more than a day late is no longer what the owner asked for: a daily task would meet
# its next run, and a one-time one was meant for a day that has passed.
_EARLIEST_AHEAD = timedelta(minutes=5)
_LATEST_BEHIND = timedelta(days=1)

# A fire is claimed here before its checks, so a retry that arrives while the first is still being checked or run is
# answered as a duplicate. Kept for an hour, longer than the body's retry (60 s, after a 15 s wait) and any one turn;
# after that the receipt, written when the turn ends, answers for it. At most this many are kept.
_CLAIM_SECONDS = 3600.0
_MAX_CLAIMS = 10_000

# How much of a task a receipt or a Telegram heading shows; the whole task is in the chat.
_TASK_PREVIEW_CHARS = 80

_RECEIPTS_TABLE = "persona_receipts"

# A run's report waits on the body. When it cannot be reached the report is tried again after these waits, since a test
# whose report never arrives stays "testing", and the body starts no new test of a workflow in that state.
_REPORT_RETRY_SECONDS = (5.0, 30.0)


@dataclass(frozen=True)
class ScheduleEvent:
    user_id: str
    name: str
    schedule_id: str
    task: str
    fired_at: datetime

    @property
    def source(self) -> str:
        """The receipt's source for this one fire: writing it twice adds nothing (agent/receipts.py)."""
        return f"schedule-run:{self.schedule_id}:{self.fired_at.isoformat(timespec='milliseconds')}"


class _Claims:
    """The fires this process has taken on. An event loop runs one thing at a time, so no lock is needed."""

    def __init__(self) -> None:
        self._held: OrderedDict[str, float] = OrderedDict()

    def take(self, key: str, now: float) -> bool:
        while self._held and (next(iter(self._held.values())) <= now or len(self._held) >= _MAX_CLAIMS):
            self._held.popitem(last=False)
        if key in self._held:
            return False
        self._held[key] = now + _CLAIM_SECONDS
        return True

    def release(self, key: str) -> None:
        self._held.pop(key, None)


@dataclass
class _OwnerTurns:
    lock: asyncio.Lock
    users: int = 0


_claims = _Claims()
# One scheduled turn at a time per owner, so the 20 schedules an agent may hold, all due at the same minute, take turns
# with the owner's accounts and tools instead of acting on them all at once. Each run has its own chat (_turn), so this
# is not what keeps the runs' messages apart. Entries go when nobody waits on them.
_owner_turns: dict[str, _OwnerTurns] = {}


@internal_router.post("/events", status_code=202)
async def agent_event(
    response: Response,
    background: BackgroundTasks,
    payload: Any = Body(default=None),
    caller: Caller = Depends(agents_body),
) -> dict:
    """
    A due schedule, or a known sender's mail, from the agents' body. 202 when its turn is set going, 200 when this fire
    or this mail was taken before.
    """
    if isinstance(payload, dict) and payload.get("kind") == mail_events.KIND_MAIL:
        return await _take_mail(response, background, payload)
    if isinstance(payload, dict) and payload.get("kind") == workflow_runs.KIND_WORKFLOW:
        return await _take_workflow(response, background, payload)
    event = _event(payload)
    if not _claims.take(event.source, time.monotonic()):
        response.status_code = 200
        return {"accepted": True, "duplicate": True}
    try:
        ran_before = await _check(event)
    except BaseException:
        # Not taken after all: the body's retry is judged afresh.
        _claims.release(event.source)
        raise
    if ran_before:
        response.status_code = 200
        return {"accepted": True, "duplicate": True}
    background.add_task(run_scheduled, event)
    logger.info("[agent_events] %s: schedule %s accepted", event.user_id[:8], event.schedule_id[:8])
    return {"accepted": True}


def _event(payload: Any) -> ScheduleEvent:
    """The event in the one form the body sends it, or a 400 that names no field's value."""
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="The event must be a JSON object.")
    if payload.get("kind") != KIND_SCHEDULE:
        raise HTTPException(status_code=400, detail="Only schedule events are taken.")
    user_id, name, task = payload.get("user_id"), payload.get("name"), payload.get("task")
    try:
        # The body stores a user id and writes a schedule id in the lower-case form; any other form is not its event.
        if not isinstance(user_id, str) or str(uuid.UUID(user_id)) != user_id:
            raise ValueError("user_id")
        schedule_id = body_client.schedule_ref(payload.get("schedule_id"))
        # The body keeps a task already trimmed, so a task that changes when trimmed is not one it sent.
        if body_client.task_text(task) != task:
            raise ValueError("task")
    except ValueError:
        raise HTTPException(status_code=400, detail="The event's user_id, schedule_id or task is not in the agreed form.")
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise HTTPException(status_code=400, detail="The event's name is not an agent's name.")
    return ScheduleEvent(user_id=user_id, name=name, schedule_id=schedule_id, task=task, fired_at=_fired_at(payload.get("fired_at")))


def _fired_at(value: object) -> datetime:
    if not isinstance(value, str) or not value.endswith("Z"):
        raise HTTPException(status_code=400, detail="fired_at must be a moment in UTC.")
    try:
        moment = datetime.fromisoformat(value)
    except ValueError:
        raise HTTPException(status_code=400, detail="fired_at must be a moment in UTC.")
    now = datetime.now(timezone.utc)
    if moment > now + _EARLIEST_AHEAD or moment < now - _LATEST_BEHIND:
        raise HTTPException(status_code=400, detail="fired_at is too far from now to run.")
    return moment


async def _check(event: ScheduleEvent) -> bool:
    """Every check before a run, off the event loop. True when this fire already ran; raises when it may not run."""
    await _require_live_level(event.user_id)
    if not await asyncio.to_thread(_is_the_owners_schedule, event):
        logger.warning("[agent_events] %s: schedule %s is not the owner's", event.user_id[:8], event.schedule_id[:8])
        raise HTTPException(status_code=403, detail="That is not a schedule of the owner's agent, so nothing ran.")
    return await asyncio.to_thread(_ran_before, event)


async def _require_live_level(user_id: str) -> None:
    """The owner is at verified or above right now, or the HTTPException that says nothing ran."""
    try:
        level = await asyncio.to_thread(power.current_level, user_id)
    except Exception as error:
        logger.warning("[agent_events] %s: the level could not be read: %s", user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="The owner's level could not be read, so nothing ran.") from error
    if level not in _LIVE_LEVELS:
        logger.info("[agent_events] %s: refused at level %s", user_id[:8], level)
        raise HTTPException(status_code=403, detail="The owner is not verified, so nothing ran.")


def _is_the_owners_schedule(event: ScheduleEvent) -> bool:
    """The body's directory names this agent as the owner's own, and it still holds this schedule with this task."""
    try:
        if body_client.name_for_user(event.user_id) != event.name:
            return False
        schedules = body_client.list_schedules(event.name)
    except body_client.NoAgent:
        return False
    except (body_client.BodyRefused, body_client.BodyUnavailable) as error:
        # A refusal to list (409 not_ready) cannot be told from a body that is changing: either way it is not checked.
        logger.warning("[agent_events] %s: the body could not confirm the schedule: %s", event.user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="The schedule could not be checked, so nothing ran.") from error
    return any(item.get("id") == event.schedule_id and item.get("task") == event.task for item in schedules)


def _ran_before(event: ScheduleEvent | mail_events.KnownMail | workflow_runs.WorkflowEvent) -> bool:
    """
    Whether this fire's receipt is written, which happens once its turn ends. Read here rather than through
    agent/receipts.py, whose writer would add a receipt; a failed read is not checked, so nothing runs.
    """
    try:
        rows = (
            config.get_supabase()
            .table(_RECEIPTS_TABLE)
            .select("id")
            .eq("user_id", event.user_id)
            .eq("source", event.source)
            .limit(1)
            .execute()
            .data
        )
    except Exception as error:
        logger.warning("[agent_events] %s: earlier runs could not be read: %s", event.user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="Earlier runs could not be read, so nothing ran.") from error
    return bool(rows)


# ── The run ──────────────────────────────────────────────────────────


async def run_scheduled(event: ScheduleEvent) -> None:
    """One turn of the owner's agent with the task as the request, then the receipt and the Telegram copy."""
    async with _one_turn_at_a_time(event.user_id):
        reply, waiting, failed = "", 0, False
        try:
            outcome = await _turn(event)
            reply = str(outcome.get("reply") or "")
            waiting = _waiting_for_approval(outcome.get("actions_taken"))
        except Exception:
            failed = True
            logger.exception("[agent_events] %s: the scheduled turn failed", event.user_id[:8])
        await asyncio.to_thread(_write_receipt, event, failed, waiting)
        await _tell_on_telegram(event, reply, failed)


async def _turn(event: ScheduleEvent) -> dict:
    time_zone = await asyncio.to_thread(_time_zone, event.user_id)
    # An owner's turn, as from their own chat: not external, so it meets the owner's rules and shows what speaks for
    # them before it is sent (orchestrator._maybe_stage_approval). Not "web", so the reply holds the answer itself and
    # reads the same on Telegram, where there are no cards.
    return await orchestrator.handle_user_message(
        event.user_id,
        f"Scheduled task: {event.task}",
        # A conversation of its own for every run, never the owner's latest chat. Turns on one conversation share its
        # history list with no lock between them (orchestrator._conversations), and a chat or Telegram turn of the
        # owner's own may be running at the due moment: a run there would see the owner's request before it is
        # answered and could act on it too, and the two turns' messages would be stored interleaved.
        conversation_id=str(uuid.uuid4()),
        is_external=False,
        time_zone=time_zone,
        surface="schedule",
    )


def _time_zone(user_id: str) -> str | None:
    from agent.persona_manager import get_persona_status

    try:
        profile = get_persona_status(user_id).get("profile")
    except Exception as error:
        # Only the reading of dates in the reply depends on it; the task still runs, in UTC.
        logger.warning("[agent_events] %s: no time zone read: %s", user_id[:8], type(error).__name__)
        return None
    zone = profile.get("timezone") if isinstance(profile, dict) else None
    return zone if isinstance(zone, str) and zone else None


@asynccontextmanager
async def _one_turn_at_a_time(user_id: str) -> AsyncIterator[None]:
    entry = _owner_turns.get(user_id)
    if entry is None:
        entry = _owner_turns[user_id] = _OwnerTurns(asyncio.Lock())
    entry.users += 1
    try:
        async with entry.lock:
            yield
    finally:
        entry.users -= 1
        if entry.users == 0:
            _owner_turns.pop(user_id, None)


def _waiting_for_approval(actions: object) -> int:
    """How many of the turn's acts were staged for the owner's yes instead of done."""
    if not isinstance(actions, list):
        return 0
    return sum(
        1
        for action in actions
        if isinstance(action, dict)
        and isinstance(action.get("result"), dict)
        and action["result"].get("status") == "queued_for_approval"
    )


def _preview(task: str) -> str:
    line = " ".join(task.split())
    return line if len(line) <= _TASK_PREVIEW_CHARS else line[: _TASK_PREVIEW_CHARS - 1].rstrip() + "…"


def _write_receipt(event: ScheduleEvent, failed: bool, waiting: int) -> None:
    when = event.fired_at.strftime("%Y-%m-%d %H:%M UTC")
    # The app shows a receipt's detail after the word "You".
    detail = f"scheduled it for {when}"
    if waiting:
        detail += f" · {waiting} waiting for your yes"
    receipts.record(
        event.user_id,
        kind="action",
        decided_by="you",
        outcome="failed" if failed else "done",
        what=f"{'A scheduled task did not finish' if failed else 'Ran a scheduled task'}: {_preview(event.task)}",
        detail=detail,
        source=event.source,
    )


async def _tell_on_telegram(event: ScheduleEvent, reply: str, failed: bool) -> None:
    """The run on Telegram too, when the owner linked it: a heading with the task, then the reply as in a chat."""
    task = telegram_notify.escape_md(_preview(event.task))
    if failed:
        await telegram_notify.notify_user(event.user_id, f"Your scheduled task did not finish: {task}")
        return
    bubbles = telegram_notify.split_bubbles(reply)
    if not bubbles:
        return
    if not await telegram_notify.notify_user(event.user_id, f"*Your scheduled task:* {task}"):
        # Not linked, or Telegram turned it down: the reply is in the app's chat either way.
        return
    for bubble in bubbles:
        await telegram_notify.notify_user(event.user_id, bubble)


# ── Mail ─────────────────────────────────────────────────────────────


async def _take_mail(response: Response, background: BackgroundTasks, payload: dict) -> dict:
    """A known sender's mail: checked as a schedule's fire is, then one turn of the agent reads it."""
    try:
        mail = mail_events.known_mail(payload)
    except mail_events.NotTheForm as error:
        raise HTTPException(status_code=400, detail=f"The mail event's {error} is not in the agreed form.") from None
    if not _claims.take(mail.source, time.monotonic()):
        response.status_code = 200
        return {"accepted": True, "duplicate": True}
    try:
        ran_before = await _check_mail(mail)
    except BaseException:
        # Not taken after all: the body's retry is judged afresh.
        _claims.release(mail.source)
        raise
    if ran_before:
        response.status_code = 200
        return {"accepted": True, "duplicate": True}
    background.add_task(run_mail, mail)
    logger.info("[agent_events] %s: mail %s accepted", mail.user_id[:8], mail.mail_id[:8])
    return {"accepted": True}


async def _check_mail(mail: mail_events.KnownMail) -> bool:
    """Every check before a mail's turn. True when it was read before; raises when it may not be read."""
    await _require_live_level(mail.user_id)
    kept = await asyncio.to_thread(_the_owners_mail, mail.user_id, mail.name, mail.mail_id)
    # Security: the body's key alone must not put words before the owner's agent. The mailbox must hold this very mail,
    # as one that arrived known, with the very sender, subject and text that were sent here.
    if (
        kept is None
        or kept.get("arrived_as") != "known"
        or kept.get("from") != mail.sender
        or kept.get("subject") != mail.subject
        or kept.get("excerpt") != mail.excerpt
    ):
        logger.warning("[agent_events] %s: mail %s is not a known mail of the owner's agent", mail.user_id[:8], mail.mail_id[:8])
        raise HTTPException(status_code=403, detail="That is not a known mail of the owner's agent, so nothing ran.")
    return await asyncio.to_thread(_ran_before, mail)


def _the_owners_mail(user_id: str, name: str, mail_id: str) -> dict | None:
    """
    The mail as the owner's agent keeps it, or None when the agent named is not the owner's or holds no such mail.
    Asked for by its id: anyone can add held mail, so a burst of strangers' mail would push a known one off any page of
    the newest, and it would never be read.
    """
    try:
        if body_client.name_for_user(user_id) != name:
            return None
        return body_client.get_mail(name, mail_id)
    except body_client.NoAgent:
        return None
    except (body_client.BodyRefused, body_client.BodyUnavailable) as error:
        logger.warning("[agent_events] %s: the body could not confirm the mail: %s", user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="The mail could not be checked, so nothing ran.") from error


@internal_router.post("/mail-held", status_code=202)
async def held_mail(payload: Any = Body(default=None), caller: Caller = Depends(agents_body)) -> dict:
    """
    A mail the body held for the owner. It never reaches the brain: once the mailbox confirms it, its receipt is
    written, naming the sender and subject only. Writing it twice adds nothing, so the body's retry is safe.
    """
    try:
        mail = mail_events.held_mail(payload)
    except mail_events.NotTheForm as error:
        raise HTTPException(status_code=400, detail=f"The held mail's {error} is not in the agreed form.") from None
    kept = await asyncio.to_thread(_the_owners_mail, mail.user_id, mail.name, mail.mail_id)
    if kept is None or kept.get("arrived_as") != "held" or kept.get("from") != mail.sender or kept.get("subject") != mail.subject:
        logger.warning("[agent_events] %s: mail %s is not a held mail of the owner's agent", mail.user_id[:8], mail.mail_id[:8])
        raise HTTPException(status_code=403, detail="That is not a held mail of the owner's agent.")
    fields = mail_events.held_receipt(mail, kept.get("held_reason"))
    try:
        await asyncio.to_thread(lambda: receipts.write(mail.user_id, **fields))
    except Exception as error:
        # Not written: the body tries once more a minute later.
        logger.warning("[agent_events] %s: the held mail's receipt was not written: %s", mail.user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="The receipt could not be written just now.") from error
    return {"accepted": True}


async def run_mail(mail: mail_events.KnownMail) -> None:
    """One turn of the owner's agent that reads the mail, then the receipt and the Telegram copy."""
    async with _one_turn_at_a_time(mail.user_id):
        reply, waiting, failed = "", 0, False
        try:
            outcome = await _mail_turn(mail)
            reply = str(outcome.get("reply") or "")
            waiting = _waiting_for_approval(outcome.get("actions_taken"))
        except Exception:
            failed = True
            logger.exception("[agent_events] %s: the mail's turn failed", mail.user_id[:8])
        fields = mail_events.run_receipt(mail, failed, waiting)
        await asyncio.to_thread(lambda: receipts.record(mail.user_id, **fields))
        await _tell_mail_on_telegram(mail, reply, failed)


async def _mail_turn(mail: mail_events.KnownMail) -> dict:
    time_zone = await asyncio.to_thread(_time_zone, mail.user_id)
    # An owner's turn in a chat of its own, as a schedule's is (_turn says why), but held to the mail tools: the
    # registry offers and runs nothing else while it lasts (mail_events.TURN_TOOLS says why). The request names the
    # mail by its id only (mail_events.request_text says why).
    with only_tools(mail_events.TURN_TOOLS):
        return await orchestrator.handle_user_message(
            mail.user_id,
            mail_events.request_text(mail),
            conversation_id=str(uuid.uuid4()),
            is_external=False,
            time_zone=time_zone,
            surface="mail",
        )


async def _tell_mail_on_telegram(mail: mail_events.KnownMail, reply: str, failed: bool) -> None:
    """The turn on Telegram too, when the owner linked it: who wrote and the subject, then the reply."""
    about = f"{telegram_notify.escape_md(mail.sender)}: {telegram_notify.escape_md(mail_events.preview(mail.subject))}"
    if failed:
        await telegram_notify.notify_user(mail.user_id, f"Your agent could not finish reading a mail from {about}")
        return
    bubbles = telegram_notify.split_bubbles(reply)
    if not bubbles:
        return
    if not await telegram_notify.notify_user(mail.user_id, f"*A mail to your agent from* {about}"):
        return
    for bubble in bubbles:
        await telegram_notify.notify_user(mail.user_id, bubble)


# ── Workflows ────────────────────────────────────────────────────────


async def _take_workflow(response: Response, background: BackgroundTasks, payload: dict) -> dict:
    """A workflow's run or test: checked as a schedule's fire is, then one turn of the agent carries out its steps."""
    try:
        event = workflow_runs.workflow_event(payload)
    except workflow_runs.NotTheForm as error:
        raise HTTPException(status_code=400, detail=f"The workflow event's {error} is not in the agreed form.") from None
    if not _claims.take(event.source, time.monotonic()):
        response.status_code = 200
        return {"accepted": True, "duplicate": True}
    try:
        await _require_live_level(event.user_id)
        is_current = await asyncio.to_thread(_is_the_owners_workflow, event)
        ran_before = is_current and await asyncio.to_thread(_ran_before, event)
    except BaseException:
        # Not taken after all: the body's retry is judged afresh.
        _claims.release(event.source)
        raise
    if not is_current:
        logger.info("[agent_events] %s: workflow %s run %s skipped: not the saved version", event.user_id[:8], event.workflow_id, event.run_id)
        response.status_code = 200
        return {"accepted": False, "skipped": True}
    if ran_before:
        response.status_code = 200
        return {"accepted": True, "duplicate": True}
    background.add_task(run_workflow, event)
    logger.info("[agent_events] %s: workflow %s run %s accepted", event.user_id[:8], event.workflow_id, event.run_id)
    return {"accepted": True}


def _is_the_owners_workflow(event: workflow_runs.WorkflowEvent) -> bool:
    """The body's directory names this agent as the owner's, and it holds this workflow as the event describes it."""
    try:
        if body_client.name_for_user(event.user_id) != event.agent:
            return False
        kept = body_client.get_workflow(event.agent, event.workflow_id)
    except body_client.NoAgent:
        return False
    except (body_client.BodyRefused, body_client.BodyUnavailable) as error:
        logger.warning("[agent_events] %s: the body could not confirm the workflow: %s", event.user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="The workflow could not be checked, so nothing ran.") from error
    return workflow_runs.is_the_same_workflow(event, kept)


async def run_workflow(event: workflow_runs.WorkflowEvent) -> None:
    """One turn of the owner's agent with the workflow's steps, then the report to the body, the receipt and Telegram."""
    async with _one_turn_at_a_time(event.user_id):
        reply, waiting, errored = "", 0, False
        held: list[dict] = []
        # A chat of its own for every run, as a schedule's (_turn says why); the body keeps it with the run.
        # A run started by outside words gets a chat of that kind, which asks the owner first (handle_user_message).
        if event.input is not None:
            conversation_id = workflow_runs.outside_words_conversation_id()
        else:
            conversation_id = str(uuid.uuid4())
        try:
            with workflow_runs.holding_sends(event.test) as held:
                outcome = await _workflow_turn(event, conversation_id)
            reply = str(outcome.get("reply") or "")
            waiting = _waiting_for_approval(outcome.get("actions_taken"))
        except Exception:
            errored = True
            logger.exception("[agent_events] %s: the workflow's turn failed", event.user_id[:8])
        result = workflow_runs.run_outcome(event, errored, reply)
        await _report_run(event, result, workflow_runs.run_summary(errored, reply), held, conversation_id)
        fields = workflow_runs.run_receipt(event, result, len(held), waiting)
        await asyncio.to_thread(lambda: receipts.record(event.user_id, **fields))
        if not event.test:
            await _tell_workflow_on_telegram(event, reply, errored)


async def _workflow_turn(event: workflow_runs.WorkflowEvent, conversation_id: str) -> dict:
    time_zone = await asyncio.to_thread(_time_zone, event.user_id)
    # An owner's turn, as a schedule's is (_turn says why).
    with sealed_memory.kept_out() if event.input is not None else contextlib.nullcontext():
        return await orchestrator.handle_user_message(
            event.user_id,
            workflow_runs.request_text(event),
            conversation_id=conversation_id,
            is_external=False,
            time_zone=time_zone,
            surface=event.surface,
        )


async def _report_run(
    event: workflow_runs.WorkflowEvent, outcome: str, summary: str, held: list[dict], conversation_id: str
) -> None:
    """Tell the body how the run ended. A body that cannot be reached is asked again; a refusal is logged and left."""
    for wait in (0.0, *_REPORT_RETRY_SECONDS):
        if wait:
            await asyncio.sleep(wait)
        try:
            await asyncio.to_thread(
                body_client.report_workflow_run,
                event.agent,
                event.workflow_id,
                event.run_id,
                outcome=outcome,
                summary=summary,
                held=held,
                conversation_id=conversation_id,
            )
            return
        except body_client.BodyUnavailable as error:
            logger.warning("[agent_events] %s: the run's report did not reach the body: %s", event.user_id[:8], error)
        except (body_client.BodyRefused, body_client.NoAgent) as error:
            logger.warning("[agent_events] %s: the body refused the run's report: %s", event.user_id[:8], error)
            return
    logger.error("[agent_events] %s: workflow %s run %s was never reported", event.user_id[:8], event.workflow_id, event.run_id)


async def _tell_workflow_on_telegram(event: workflow_runs.WorkflowEvent, reply: str, failed: bool) -> None:
    """The run on Telegram too, when the owner linked it: a heading with the workflow's name, then the reply."""
    name = telegram_notify.escape_md(workflow_runs.preview(event.name))
    if failed:
        await telegram_notify.notify_user(event.user_id, f"Your workflow did not finish: {name}")
        return
    bubbles = telegram_notify.split_bubbles(reply)
    if not bubbles:
        return
    if not await telegram_notify.notify_user(event.user_id, f"*Your workflow:* {name}"):
        return
    for bubble in bubbles:
        await telegram_notify.notify_user(event.user_id, bubble)
