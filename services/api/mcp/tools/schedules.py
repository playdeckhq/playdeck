"""
The agent's tools for its owner's schedules (BUILD-PLAN-COMPUTER.md, section 4.8).

    create_schedule   one task the agent carries out by itself later: once at a moment, or every day at a time (UTC)
    list_schedules    the owner's scheduled tasks, with when each runs next and how its last run went
    delete_schedule   remove one by its id

Each one goes through the owner's own schedule routes (api/agent_schedules.py), called as the turn's owner, so the agent
meets exactly the checks the owner meets on the schedules page: a verified owner, the task's and the time's form, the
body's limit of 20 schedules, and a receipt written only for a change the body confirmed. The input is checked here
first as well, only so the model is told the form it must use rather than the owner's words for it.

Whose schedules: the caller's own, always. The orchestrator writes the turn's owner into `user_id` over anything the
model wrote, and the agent is the one the body's directory names for that owner. No tool takes an agent's name.

Which turns: only the owner's own (agent/orchestrator.py, OWNER_TURN_TOOLS). A turn from another agent, a schedule or a
mail is never offered these tools, and is refused them when it names one anyway.

The tools' docstrings list their arguments with no "Args:" line: the registry reads each indented "name: words" line as
that argument's description for the model, and an "Args:" line would take the first argument's line as its own.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone

from fastapi import HTTPException

from agent import body_client
from api import agent_schedules

TOOLS = ("create_schedule", "list_schedules", "delete_schedule")

_NO_PRINCIPAL = "There is no principal to act for, so nothing was done."
_WHEN_FORM = (
    'Nothing was scheduled: when must be {"kind": "daily", "time": "HH:MM"} for every day, or {"kind": "once", "at": '
    '"YYYY-MM-DDTHH:MMZ"} for one time, both in UTC. Convert your principal\'s time from their time zone first.'
)
_ID_FORM = "Nothing was removed: schedule_id must be the id of one of your agent's scheduled tasks, as list_schedules gives it."

# The statuses the owner's schedule routes refuse with, as a code the model can tell apart. Their words go with it.
_CODES = {
    400: "invalid",
    403: "not_verified",
    404: "no_agent",
    409: "refused",
    410: "off",
    423: "stopped",
    429: "over_cap",
    503: "unavailable",
}


def create_schedule(task: str, when: dict, user_id: str = "") -> dict:
    """
    Make one scheduled task for your agent.

        task: The complete instruction a later turn will carry out with no memory of this chat: what to do, with every path, link and recipient, and what to save where or whom to tell. At most 2000 characters.
        when: {"kind": "daily", "time": "HH:MM"} to run every day, or {"kind": "once", "at": "YYYY-MM-DDTHH:MMZ"} to run one time; both in UTC.
    """
    if not user_id:
        return _error("no_principal", _NO_PRINCIPAL)
    try:
        body_client.task_text(task)
    except ValueError as error:
        return _error(
            "task_invalid",
            f"Nothing was scheduled: {error}. Write the task as text of at most {body_client.MAX_TASK_CHARS} characters.",
        )
    try:
        moment = body_client.schedule_when(_as_object(when))
    except ValueError:
        return _error("when_invalid", _WHEN_FORM)
    try:
        answer = agent_schedules.create_schedule({"task": task, "when": moment}, user={"id": user_id})
    except HTTPException as refused:
        return _refusal(refused, "Nothing was scheduled")
    return {"status": "done", "schedule": _for_model(answer["schedule"])}


def list_schedules(user_id: str = "") -> dict:
    """
    List your agent's scheduled tasks.
    """
    if not user_id:
        return _error("no_principal", _NO_PRINCIPAL)
    try:
        answer = agent_schedules.list_schedules(user={"id": user_id})
    except HTTPException as refused:
        return _refusal(refused, "The scheduled tasks could not be read")
    schedules = [_for_model(schedule) for schedule in answer["schedules"]]
    return {"status": "done", "count": len(schedules), "limit": answer["limit"], "schedules": schedules}


def delete_schedule(schedule_id: str, user_id: str = "") -> dict:
    """
    Remove one of your agent's scheduled tasks.

        schedule_id: The task's id, from list_schedules or create_schedule.
    """
    if not user_id:
        return _error("no_principal", _NO_PRINCIPAL)
    try:
        body_client.schedule_ref(schedule_id)
    except ValueError:
        return _error("schedule_id_invalid", _ID_FORM)
    try:
        answer = agent_schedules.delete_schedule(schedule_id, user={"id": user_id})
    except HTTPException as refused:
        return _refusal(refused, "Nothing was removed")
    if not answer["removed"]:
        return {"status": "done", "id": answer["id"], "removed": False, "note": "There was no such scheduled task, so nothing needed removing."}
    return {"status": "done", "id": answer["id"], "removed": True}


def _for_model(schedule: dict) -> dict:
    return {
        "id": schedule.get("id"),
        "task": schedule.get("task"),
        "when": schedule.get("when"),
        "next_run_at": _utc(schedule.get("next_run_at")),
        "last_run_at": _utc(schedule.get("last_run_at")),
        "last_outcome": schedule.get("last_outcome"),
    }


def _utc(epoch_ms: object) -> str | None:
    """
    A moment of the body's, which it keeps in milliseconds since 1970 (services/agents/src/schedules-handlers.ts), in
    the UTC form the model reads and writes `when` in. None when there is none.
    """
    if isinstance(epoch_ms, bool) or not isinstance(epoch_ms, int):
        return None
    try:
        return datetime.fromtimestamp(epoch_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    except (OverflowError, OSError, ValueError):
        return None


def _as_object(when: object) -> object:
    """Some models send an object argument as JSON text; such text is read as the object it spells."""
    if not isinstance(when, str):
        return when
    try:
        return json.loads(when)
    except ValueError:
        return when


def _refusal(refused: HTTPException, nothing_done: str) -> dict:
    """An owner route's refusal as a tool error. Its words are written for the owner, so the model is told to pass them on."""
    words = refused.detail if isinstance(refused.detail, str) else "Your agent's schedule could not be changed just now."
    return _error(_CODES.get(refused.status_code, "refused"), f"{nothing_done}. Tell your principal: {words}")


def _error(code: str, message: str) -> dict:
    return {"status": "error", "error": code, "error_message": message}
