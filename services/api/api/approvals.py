"""
Approvals API — exposes the pending_approvals table to the frontend.

The orchestrator stages commitment-class tool calls (propose_meeting, etc.)
as rows in pending_approvals instead of firing them. The user resolves
each row via this endpoint; on approve we run the original tool with the
saved args, on decline we mark it as such and (if a thread is attached)
push a polite refusal back to the foreign agent.
"""

import asyncio
import json
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel

import config
from api.auth import get_current_user
from agent import action_receipts, persona_voice, receipts
from agent.persona_manager import get_persona_status

logger = logging.getLogger(__name__)
router = APIRouter()


def _sb():
    return config.get_supabase()


# Security: the release key is what lets the decide path run a staged mail or browser action, and nothing else may
# hold it. A list for a browser carries what the owner reads on the card, so the key is left on the server.
_SERVER_ONLY_ARGS = frozenset({"release_key"})


def shown_to_owner(row: dict) -> dict:
    """An approval as the owner's browser gets it: the row as stored, without the args only the server may hold."""
    args = row.get("tool_args")
    if not isinstance(args, dict) or _SERVER_ONLY_ARGS.isdisjoint(args):
        return row
    return {**row, "tool_args": {key: value for key, value in args.items() if key not in _SERVER_ONLY_ARGS}}


class DecideRequest(BaseModel):
    decision: str  # "approve" or "decline"
    # The owner's own wording for a drafted mail, post or message, sent in place of the draft. Only its text may
    # differ from the draft (persona_voice.apply_edits).
    edited_args: dict | None = None


# The app each approvable tool acts on, by the name its logo is filed under in the app.
_APP_OF_TOOL = {
    "message_a2a_agent": "agents",
    "use_brought_tool": "agents",
    "propose_meeting": "calendar",
    "propose_group_meeting": "calendar",
    "create_calendar_event": "calendar",
    "delete_calendar_event": "calendar",
    "send_gmail_email": "gmail",
    "post_tweet": "x",
    "send_twitter_dm": "x",
    "post_to_linkedin": "linkedin",
    "send_linkedin_dm": "linkedin",
}


def _edited_summary(summary: str, drafted: dict, sent: dict) -> str:
    """The approval's one-line summary as it was actually sent: the record must show the owner's subject, not the draft's."""
    old, new = drafted.get("subject"), sent.get("subject")
    if isinstance(old, str) and isinstance(new, str) and old and old != new and old in summary:
        summary = summary.replace(old, new)
    return f"{summary} (edited by you)" if summary else "Edited by you"


def _write_receipt(user_id: str, approval: dict, outcome: str) -> None:
    """One receipt for the owner's answer. `outcome` is done, failed or declined."""
    tool_name = approval.get("tool_name") or ""
    receipts.record(
        user_id,
        kind="decision",
        decided_by="you",
        outcome=outcome,
        what=approval.get("summary") or f"Run {tool_name}",
        app=_APP_OF_TOOL.get(tool_name),
        # An approval is decided once, so its receipt is written once even if this runs twice.
        source=f"approval:{approval['id']}",
    )


@router.get("/")
def list_approvals(user: dict = Depends(get_current_user)):
    """Return all not-yet-decided approvals for the current user, freshest first."""
    sb = _sb()
    r = (
        sb.table("pending_approvals")
        .select("*")
        .eq("user_id", user["id"])
        .eq("status", "pending")
        .order("created_at", desc=True)
        .execute()
    )
    rows = r.data or []
    # Filter out expired rows in-line (cheaper than running a maintenance job).
    now = datetime.now(timezone.utc)
    fresh: list[dict] = []
    expired_ids: list[str] = []
    for row in rows:
        try:
            exp = datetime.fromisoformat(row["expires_at"].replace("Z", "+00:00"))
        except Exception:
            exp = None
        if exp and exp < now:
            expired_ids.append(row["id"])
        else:
            fresh.append(row)
    if expired_ids:
        sb.table("pending_approvals").update({"status": "expired"}).in_("id", expired_ids).execute()
    return {"approvals": [shown_to_owner(row) for row in fresh]}


@router.post("/{approval_id}/decide")
async def decide(
    approval_id: str,
    body: DecideRequest,
    background_tasks: BackgroundTasks,
    user: dict = Depends(get_current_user),
):
    """Approve or decline a pending tool call.

    On approve we re-run the tool with the saved args via the MCP server;
    if the underlying tool succeeds we record its result on the row and
    return it. On decline we drop a system-style row into the originating
    thread (when there is one) so the foreign agent's user can see the
    polite no.
    """
    return await decide_approval(user["id"], approval_id, body.decision, body.edited_args, background_tasks)


async def decide_approval(
    user_id: str,
    approval_id: str,
    decision: str,
    edited_args: dict | None,
    background_tasks: BackgroundTasks,
) -> dict:
    """The owner's answer to one of their approvals, the same whether it comes from the app or from Telegram.

    Raises HTTPException exactly as the decide endpoint answers: 404 when the approval is not this owner's,
    409 when it was already decided, 422 for an edit that changes more than the text.
    """
    if decision not in ("approve", "decline"):
        raise HTTPException(status_code=400, detail="decision must be 'approve' or 'decline'")
    if edited_args is not None and decision != "approve":
        raise HTTPException(status_code=422, detail="Edits can only be approved.")

    sb = _sb()
    row = (
        sb.table("pending_approvals")
        .select("*")
        .eq("id", approval_id)
        .eq("user_id", user_id)
        .execute()
    )
    if not row.data:
        raise HTTPException(status_code=404, detail="Approval not found")
    approval = row.data[0]
    if approval["status"] != "pending":
        raise HTTPException(status_code=409, detail=f"Already {approval['status']}")

    drafted_args: dict = approval.get("tool_args") or {}
    sent_args = drafted_args
    if edited_args is not None:
        try:
            sent_args = persona_voice.apply_edits(approval.get("tool_name") or "", drafted_args, edited_args)
        except persona_voice.EditRejected as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        if sent_args != drafted_args:
            approval = {**approval, "summary": _edited_summary(approval.get("summary") or "", drafted_args, sent_args)}

    decided_at = datetime.now(timezone.utc).isoformat()

    if decision == "approve":
        # Claim the row before the tool runs. Two taps at once (app and Telegram, or a double click) both read it as
        # pending above; only the one whose update still finds it pending may send, so a mail never goes out twice.
        claimed = (
            sb.table("pending_approvals")
            .update({"status": "approved", "decided_at": decided_at})
            .eq("id", approval_id)
            .eq("user_id", user_id)
            .eq("status", "pending")
            .execute()
        )
        if not claimed.data:
            raise HTTPException(status_code=409, detail="Already decided")
        try:
            from mcp.server import mcp_server
            tool_name: str = approval["tool_name"]
            result = await asyncio.to_thread(mcp_server._call, tool_name, sent_args)
            sb.table("pending_approvals").update({
                "tool_args": sent_args,
                "summary": approval.get("summary"),
                "result": result if isinstance(result, (dict, list)) else {"value": str(result)},
            }).eq("id", approval_id).execute()
            # "Done" is claimed only when the tool says the action went through.
            went_through = not action_receipts.failed(result)
            await asyncio.to_thread(_write_receipt, user_id, approval, "done" if went_through else "failed")
            if went_through and tool_name in persona_voice.DRAFT_FIELDS:
                # After the response: sealing the draft waits on the embedding model, the owner should not.
                background_tasks.add_task(persona_voice.record_edit, user_id, tool_name, drafted_args, sent_args)
            return {"status": "approved", "result": result}
        except Exception as e:
            logger.error(f"[approvals] tool {approval.get('tool_name')} crashed on approve: {e}")
            sb.table("pending_approvals").update({
                "result": {"error": f"Tool execution failed: {e}"},
            }).eq("id", approval_id).execute()
            # The owner said yes and the action did not go through. The receipt says exactly that.
            await asyncio.to_thread(_write_receipt, user_id, approval, "failed")
            raise HTTPException(status_code=500, detail="That did not go through. Your receipts show it as failed.") from e

    # Decline path. Drop a system note on the source thread so the foreign
    # side sees a polite refusal in their UI, then mark the row.
    thread_id = approval.get("thread_id")
    if thread_id:
        try:
            persona = get_persona_status(user_id)
            my_agent_id = persona.get("agent_id", user_id)
            sb.table("dm_messages").insert({
                "thread_id": thread_id,
                "sender_id": my_agent_id,
                "sender_type": "system",
                "channel": "agent",
                "content": "My principal isn't able to commit to that right now.",
            }).execute()
        except Exception as e:
            logger.warning(f"[approvals] couldn't post decline note to thread {thread_id}: {e}")

    sb.table("pending_approvals").update({
        "status": "declined",
        "decided_at": decided_at,
    }).eq("id", approval_id).execute()
    await asyncio.to_thread(_write_receipt, user_id, approval, "declined")
    return {"status": "declined"}
