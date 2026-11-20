"""
Meetings REST API — thin wrappers around services.meetings.

These endpoints power the MessagesPanel ticket card UI. They let the
frontend create, accept/counter/decline, and list meeting proposals
WITHOUT invoking the LLM. The orchestrator uses the same underlying
service module via mcp/tools/scheduling.py so the rules stay in one
place.
"""

from __future__ import annotations

import asyncio
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from agent import action_receipts

from api.guards import (
    Caller,
    assert_thread_participant,
    current_caller,
    ensure_actor,
    self_or_service,
    task_participant,
    thread_participant,
)
from services import meetings as meetings_svc

router = APIRouter()


# ── Models ───────────────────────────────────────────────────────────

class ProposalPayload(BaseModel):
    title: str
    start_time: str   # ISO-8601
    end_time: str     # ISO-8601
    location: Optional[str] = ""
    description: Optional[str] = ""


class ProposalCreate(BaseModel):
    thread_id: str
    actor_user_id: str
    payload: ProposalPayload


class ProposalRespond(BaseModel):
    actor_user_id: str
    action: str  # 'accept' | 'counter' | 'decline' | 'cancel'
    edits: Optional[dict] = None


# ── Routes ───────────────────────────────────────────────────────────

@router.post("")
async def create_meeting(req: ProposalCreate, caller: Caller = Depends(current_caller)):
    """Create a meeting proposal on a thread. Called by the UI when the
    user skips the AI and proposes a time manually."""
    ensure_actor(caller, req.actor_user_id)
    await assert_thread_participant(caller, req.thread_id)
    try:
        row = meetings_svc.create_proposal(
            thread_id=req.thread_id,
            actor_user_id=req.actor_user_id,
            payload=req.payload.model_dump(),
        )
    except meetings_svc.MeetingError as e:
        raise HTTPException(status_code=400, detail=str(e))
    # The owner did this with their own hand, so no persona turn wrote it down.
    await asyncio.to_thread(action_receipts.after_the_fact, lambda: _write_proposed(req.actor_user_id, row), "a meeting proposed in the app")
    return {"status": "ok", "task": row}


def _write_proposed(actor_user_id: str, row: dict) -> None:
    action_receipts.record_meeting_proposed(
        actor_user_id, meetings_svc.meeting_title(row), meetings_svc.other_participant_name(row, actor_user_id)
    )


def _write_answer(actor_user_id: str, action: str, row: dict) -> None:
    action_receipts.record_meeting_answer(
        actor_user_id,
        action,
        meetings_svc.meeting_title(row),
        meetings_svc.other_participant_name(row, actor_user_id),
        booking_failed=row.get("status") == "book_failed",
    )


@router.post("/{task_id}/respond")
async def respond_to_meeting_route(
    task_id: str, req: ProposalRespond, caller: Caller = Depends(task_participant),
):
    """Accept, counter, decline, or cancel an existing proposal."""
    ensure_actor(caller, req.actor_user_id)
    try:
        row = meetings_svc.respond_to_proposal(
            task_id=task_id,
            actor_user_id=req.actor_user_id,
            action=req.action,
            edits=req.edits,
        )
    except meetings_svc.MeetingError as e:
        raise HTTPException(status_code=400, detail=str(e))
    await asyncio.to_thread(action_receipts.after_the_fact, lambda: _write_answer(req.actor_user_id, req.action, row), "a meeting answered in the app")
    return {"status": "ok", "task": row}


@router.get("/thread/{thread_id}")
def list_thread_meetings(
    thread_id: str, include_resolved: bool = False, caller: Caller = Depends(thread_participant),
):
    """Return all meeting tickets on a thread. Used by MessagesPanel on open."""
    rows = meetings_svc.list_for_thread(thread_id, include_resolved=include_resolved)
    return {"status": "ok", "tasks": rows}


@router.get("/pending/{user_id}")
def list_pending_meetings_route(user_id: str, caller: Caller = Depends(self_or_service())):
    """Return tickets awaiting the user's action (and those they're waiting on)."""
    return {"status": "ok", **meetings_svc.list_pending_for_user(user_id)}


@router.get("/{task_id}")
def get_meeting(task_id: str, caller: Caller = Depends(task_participant)):
    row = meetings_svc.get(task_id)
    if not row:
        raise HTTPException(status_code=404, detail="Task not found")
    return {"status": "ok", "task": row}
