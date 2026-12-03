"""
The owner's schedules for their agent (BUILD-PLAN-COMPUTER.md, section 4.8).

    GET    /api/agent/schedules         the owner's scheduled tasks, with when each runs next and how the last run went
    POST   /api/agent/schedules         add one: a task, and once at a moment or every day at a time (UTC)
    DELETE /api/agent/schedules/{id}    remove one

The body keeps the schedules and fires each one when it is due (services/agents/README.md, "The schedule routes"); a
due task becomes one turn of the agent (api/agent_events.py). Every route acts on the signed-in owner's own agent,
which the body's directory names, never one named in the request. Input is checked here before the body is asked, each
refusal is answered in plain words (agent_body.ask_body), and a receipt is written only for a change the body
confirmed.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException

from agent import body_client, power, receipts
from api.agent_body import ask_body, own_agent_name, require_body
from api.auth import get_current_user

router = APIRouter()

# How much of a task a receipt shows; the whole task is on the schedules page.
_TASK_PREVIEW_CHARS = 80

_VERIFY_FIRST = "Verify yourself as the owner first. Scheduled tasks need a verified owner."
_REVOKED = "Your agent's entry on Concordium is revoked, so it can take no new tasks."
_TASK_RULE = f"Write what your agent should do, in up to {body_client.MAX_TASK_CHARS} characters."
_WHEN_RULE = "Pick when it runs: once at a date and time, or every day at a time."
_TOO_SOON = "Pick a time at least a minute from now."
_TOO_FAR = "Pick a time within a year from now."
_FULL = (
    f"Your agent already has {body_client.MAX_SCHEDULES} scheduled tasks, the most it can hold. Remove one first."
)
_NOT_SAVED = "Your scheduled task could not be saved just now. Try again in a minute."
_NOT_YOURS = "That is not one of your scheduled tasks."
_SETTING_UP = "Your agent is still being set up. Try again in a minute."

# The body's reasons (services/agents/README.md, "The schedule routes") beyond the ones every owner route shares
# (agent_body.ask_body: not ready, off, stopped). The form is checked here first, so task_invalid and when_invalid mean
# the two sides disagree on it; the owner is still told what the rule is.
_CREATE_REFUSALS = {
    "task_invalid": (400, _TASK_RULE),
    "when_invalid": (400, _WHEN_RULE),
    "at_too_soon": (400, _TOO_SOON),
    "at_too_far": (400, _TOO_FAR),
    "schedule_limit": (409, _FULL),
    "level": (403, _VERIFY_FIRST),
}
# Reading and removing change nothing that needs a level, so a half-made agent is not answered with "nothing changed".
_READ_REFUSALS = {"not_ready": (409, _SETTING_UP)}
_DELETE_REFUSALS = {"schedule_id_invalid": (400, _NOT_YOURS), "not_ready": (409, _SETTING_UP)}

# The fields of a schedule the app is given, by the body's answer (services/agents/src/schedules-handlers.ts).
_SCHEDULE_FIELDS = ("id", "task", "when", "created_at", "last_run_at", "last_outcome", "next_run_at")


@router.get("/schedules")
def list_schedules(user: dict = Depends(get_current_user)) -> dict:
    """The owner's scheduled tasks, oldest first, and how many their agent may hold."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    schedules = ask_body(
        lambda: body_client.list_schedules(name), user_id, "list their schedules", refusals=_READ_REFUSALS
    )
    return {"name": name, "limit": body_client.MAX_SCHEDULES, "schedules": [_view(item) for item in schedules]}


@router.post("/schedules", status_code=201)
def create_schedule(payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """Add one scheduled task. Only a verified owner's agent takes them, and only while it is not stopped."""
    user_id = user["id"]
    require_body()
    level = power.level_of(user_id)
    if level == power.OFF:
        raise HTTPException(status_code=410, detail=_REVOKED)
    if level not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=403, detail=_VERIFY_FIRST)
    # A task or a time that breaks the rule is never repeated back: it is the owner's own text, and the rule says enough.
    try:
        task = body_client.task_text(_field(payload, "task"))
    except ValueError:
        raise HTTPException(status_code=400, detail=_TASK_RULE)
    try:
        when = body_client.schedule_when(_field(payload, "when"))
    except ValueError:
        raise HTTPException(status_code=400, detail=_WHEN_RULE)
    name = own_agent_name(user_id)
    schedule = ask_body(
        lambda: body_client.create_schedule(name, task, when),
        user_id,
        "add a schedule",
        refusals=_CREATE_REFUSALS,
        unreachable=_NOT_SAVED,
    )
    # The body makes a new id for every schedule, so the source is this create's alone.
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what=f"Scheduled a task: {_preview(task)}",
        detail=_when_words(when),
        source=f"schedule:{schedule['id']}",
    )
    return {"name": name, "schedule": _view(schedule)}


@router.delete("/schedules/{schedule_id}")
def delete_schedule(schedule_id: str, user: dict = Depends(get_current_user)) -> dict:
    """Remove one scheduled task. Removing one that is already gone is not an error."""
    user_id = user["id"]
    try:
        ref = body_client.schedule_ref(schedule_id)
    except ValueError:
        raise HTTPException(status_code=400, detail=_NOT_YOURS)
    name = own_agent_name(user_id)
    # Read first, so the receipt can name the task the owner removed.
    schedules = ask_body(
        lambda: body_client.list_schedules(name), user_id, "list their schedules", refusals=_READ_REFUSALS
    )
    task = next((item.get("task") for item in schedules if item.get("id") == ref), None)
    removed = ask_body(
        lambda: body_client.delete_schedule(name, ref), user_id, "remove a schedule", refusals=_DELETE_REFUSALS
    )
    if removed:
        what = f"Removed a scheduled task: {_preview(task)}" if isinstance(task, str) else "Removed a scheduled task"
        receipts.record(
            user_id,
            kind="action",
            decided_by="you",
            outcome="done",
            what=what,
            detail="removed it from your agent's schedule",
            source=f"schedule-removed:{ref}",
        )
    return {"name": name, "id": ref, "removed": removed}


def _view(schedule: dict) -> dict:
    """A schedule field by field, so nothing the body adds later reaches the app unless it is listed here."""
    return {field: schedule.get(field) for field in _SCHEDULE_FIELDS}


def _when_words(when: dict) -> str:
    """When a schedule runs, after the word "You" on the receipts page. Times are in UTC, as the body keeps them."""
    if when["kind"] == "daily":
        return f"set it to run every day at {when['time']} UTC"
    moment = datetime.fromisoformat(when["at"])
    return f"set it to run once, on {moment.strftime('%Y-%m-%d at %H:%M')} UTC"


def _preview(task: str) -> str:
    line = " ".join(task.split())
    return line if len(line) <= _TASK_PREVIEW_CHARS else line[: _TASK_PREVIEW_CHARS - 1].rstrip() + "…"


def _field(payload: Any, key: str) -> Any:
    """One field of a JSON object the request carried, or None when it carried no object."""
    return payload.get(key) if isinstance(payload, dict) else None
