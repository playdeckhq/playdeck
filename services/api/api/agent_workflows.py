"""
The owner's workflows for their agent (WORKFLOWS-LIVE-SPEC.md, section 3).

    GET    /api/agent/workflows                the owner's workflows and how many their agent may hold
    GET    /api/agent/workflows/{id}           one workflow, with its steps, versions, last test and last runs
    POST   /api/agent/workflows/{id}/test      start its test run again (sends held back)
    POST   /api/agent/workflows/{id}/run       run a live one now, by hand
    POST   /api/agent/workflows/{id}/pause     stop a live one from firing on its trigger
    POST   /api/agent/workflows/{id}/resume    let a paused one fire again
    DELETE /api/agent/workflows/{id}           remove one

The body keeps the workflows, starts their test runs and fires the live ones (services/agents); every run becomes one
turn of the agent (api/agent_events.py). The answers are the body's, passed through as it gives them: the private web
link of a workflow that has one is in them, for the owner only. Workflows are saved and changed by the agent in the
owner's chat (mcp/tools/workflows.py), through create_for_owner and update_for_owner below, which take the same checks.

Every route acts on the signed-in owner's own agent, which the body's directory names, never one named in the request.
Each refusal is answered in plain words (agent_body.ask_body), and a receipt is written only for a change the body
confirmed; a run writes its own receipt when it ends.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from agent import body_client, power, receipts
from api.agent_body import ask_body, own_agent_name, require_body
from api.auth import get_current_user

router = APIRouter()

_NAME_PREVIEW_CHARS = 80

_VERIFY_FIRST = "Verify yourself as the owner first. Workflows need a verified owner."
_REVOKED = "Your agent's entry on Concordium is revoked, so it can take no new workflows."
_NOT_YOURS = "That is not one of your workflows."
_SETTING_UP = "Your agent is still being set up. Try again in a minute."
_FORM = (
    f"A workflow needs a name of up to {body_client.MAX_WORKFLOW_NAME_CHARS} characters, 1 to "
    f"{body_client.MAX_WORKFLOW_STEPS} steps of up to {body_client.MAX_WORKFLOW_STEP_CHARS} characters each, and a "
    "trigger: by hand, on a schedule (a time, weekdays and a time zone), on mail from up to "
    f"{body_client.MAX_WORKFLOW_SENDERS} senders, or on its private web link."
)
_FULL = f"Your agent already has {body_client.MAX_WORKFLOWS} workflows, the most it can hold. Remove one first."
_TESTING = "A test of this workflow is running now. Wait for it to end."
_NOT_LIVE = "Only a live workflow runs by hand. Test it first: it goes live when the test passes."
_NOT_PAUSED = "Only a paused workflow can be resumed."
_NOT_SAVED = "Your workflow could not be saved just now. Try again in a minute."

_NOT_FOUND = {body_client.WORKFLOW_NOT_FOUND: (404, _NOT_YOURS)}
_READ_REFUSALS = {**_NOT_FOUND, "not_ready": (409, _SETTING_UP)}
# The body's reasons for refusing a workflow's form. The form is checked here first, so these mean the two sides
# disagree on it; the owner is still told what the rule is.
_FORM_REFUSALS = {
    code: (400, _FORM)
    for code in ("invalid", "name_invalid", "steps_invalid", "trigger_invalid", "time_invalid", "days_invalid",
                 "zone_invalid", "from_invalid", "nothing_to_change")
}
_WRITE_REFUSALS = {
    **_NOT_FOUND,
    **_FORM_REFUSALS,
    "workflow_limit": (409, _FULL),
    "testing": (409, _TESTING),
    "level": (403, _VERIFY_FIRST),
}
_RUN_REFUSALS = {**_NOT_FOUND, "not_live": (409, _NOT_LIVE), "level": (403, _VERIFY_FIRST)}
_RESUME_REFUSALS = {**_NOT_FOUND, "not_paused": (409, _NOT_PAUSED)}


@router.get("/workflows")
def list_workflows(user: dict = Depends(get_current_user)) -> dict:
    """The owner's workflows, as the body keeps them, and how many their agent may hold."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    answer = ask_body(lambda: body_client.list_workflows(name), user_id, "list their workflows", refusals=_READ_REFUSALS)
    return {"name": name, "limit": answer["limit"], "workflows": answer["workflows"]}


@router.get("/workflows/{workflow_id}")
def get_workflow(workflow_id: str, user: dict = Depends(get_current_user)) -> dict:
    """One of the owner's workflows, as the body keeps it."""
    user_id = user["id"]
    ref = _ref(workflow_id)
    name = own_agent_name(user_id)
    workflow = ask_body(lambda: body_client.get_workflow(name, ref), user_id, "read a workflow", refusals=_READ_REFUSALS)
    if workflow is None:
        raise HTTPException(status_code=404, detail=_NOT_YOURS)
    return workflow


@router.post("/workflows/{workflow_id}/test")
def test_workflow(workflow_id: str, user: dict = Depends(get_current_user)) -> dict:
    """Start the workflow's test run again. Its sends are held back; it goes live if the test passes."""
    user_id = user["id"]
    ref = _ref(workflow_id)
    _require_verified(user_id)
    name = own_agent_name(user_id)
    return ask_body(
        lambda: body_client.start_workflow_test(name, ref), user_id, "test a workflow", refusals=_WRITE_REFUSALS
    )


@router.post("/workflows/{workflow_id}/run")
def run_workflow(workflow_id: str, user: dict = Depends(get_current_user)) -> dict:
    """Run a live workflow now. The run writes its own receipt when it ends."""
    user_id = user["id"]
    ref = _ref(workflow_id)
    _require_verified(user_id)
    name = own_agent_name(user_id)
    return ask_body(lambda: body_client.run_workflow(name, ref), user_id, "run a workflow", refusals=_RUN_REFUSALS)


@router.post("/workflows/{workflow_id}/pause")
def pause_workflow(workflow_id: str, user: dict = Depends(get_current_user)) -> dict:
    """Stop a live workflow from firing on its trigger until it is resumed."""
    user_id = user["id"]
    ref = _ref(workflow_id)
    name = own_agent_name(user_id)
    workflow = ask_body(lambda: body_client.pause_workflow(name, ref), user_id, "pause a workflow", refusals=_READ_REFUSALS)
    _record(user_id, f"Paused workflow {_preview(workflow.get('name'))}", "stopped it from running on its trigger")
    return workflow


@router.post("/workflows/{workflow_id}/resume")
def resume_workflow(workflow_id: str, user: dict = Depends(get_current_user)) -> dict:
    """Let a paused workflow fire on its trigger again."""
    user_id = user["id"]
    ref = _ref(workflow_id)
    name = own_agent_name(user_id)
    workflow = ask_body(
        lambda: body_client.resume_workflow(name, ref), user_id, "resume a workflow", refusals=_RESUME_REFUSALS
    )
    _record(user_id, f"Resumed workflow {_preview(workflow.get('name'))}", "let it run on its trigger again")
    return workflow


@router.delete("/workflows/{workflow_id}")
def delete_workflow(workflow_id: str, user: dict = Depends(get_current_user)) -> dict:
    """Remove one workflow. Removing one that is already gone is not an error."""
    user_id = user["id"]
    ref = _ref(workflow_id)
    name = own_agent_name(user_id)
    # Read first, so the receipt can name the workflow the owner removed.
    kept = ask_body(lambda: body_client.get_workflow(name, ref), user_id, "read a workflow", refusals=_READ_REFUSALS)
    removed = ask_body(
        lambda: body_client.delete_workflow(name, ref), user_id, "remove a workflow", refusals=_READ_REFUSALS
    )
    if removed:
        title = kept.get("name") if isinstance(kept, dict) else None
        what = f"Removed workflow {_preview(title)}" if isinstance(title, str) else "Removed a workflow"
        _record(user_id, what, "removed it from your agent", source=f"workflow-removed:{ref}")
    return {"name": name, "id": ref, "removed": removed}


# ── Saving and changing, for the agent's tools ──────────────────────


def create_for_owner(user_id: str, *, title: str, steps: list[str], trigger: dict) -> dict:
    """
    Save a new workflow for this owner's agent, which starts its test run at once. Raises HTTPException with the
    owner's words for every refusal, as the routes do. The caller checked the form first (body_client's checks).
    """
    require_body()
    _require_verified(user_id)
    name = own_agent_name(user_id)
    workflow = ask_body(
        lambda: body_client.create_workflow(name, title=title, steps=steps, trigger=trigger),
        user_id,
        "save a workflow",
        refusals=_WRITE_REFUSALS,
        unreachable=_NOT_SAVED,
    )
    _record_version(user_id, workflow, f"Saved workflow {_preview(workflow.get('name'))}")
    return workflow


def update_for_owner(user_id: str, workflow_id: str, changes: dict) -> dict:
    """Change a workflow's name, steps or trigger: a new version, tested at once. Raises HTTPException as the routes do."""
    ref = _ref(workflow_id)
    require_body()
    _require_verified(user_id)
    name = own_agent_name(user_id)
    workflow = ask_body(
        lambda: body_client.update_workflow(name, ref, changes),
        user_id,
        "change a workflow",
        refusals=_WRITE_REFUSALS,
        unreachable=_NOT_SAVED,
    )
    _record_version(user_id, workflow, f"Changed workflow {_preview(workflow.get('name'))}")
    return workflow


def _record_version(user_id: str, workflow: dict, what: str) -> None:
    version = workflow.get("version")
    # The body makes a new version for every change, so the source is this save's alone.
    source = f"workflow:{workflow.get('id')}:v{version}" if isinstance(version, int) else None
    _record(user_id, what, "saved it; its test run starts now, with every send held back", source=source)


def _require_verified(user_id: str) -> None:
    level = power.level_of(user_id)
    if level == power.OFF:
        raise HTTPException(status_code=410, detail=_REVOKED)
    if level not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=403, detail=_VERIFY_FIRST)


def _ref(workflow_id: str) -> str:
    try:
        return body_client.workflow_ref(workflow_id)
    except ValueError:
        raise HTTPException(status_code=400, detail=_NOT_YOURS) from None


def _record(user_id: str, what: str, detail: str, *, source: str | None = None) -> None:
    # The app shows a receipt's detail after the word "You".
    receipts.record(user_id, kind="action", decided_by="you", outcome="done", what=what, detail=detail, source=source)


def _preview(name: object) -> str:
    if not isinstance(name, str) or not name.strip():
        return "with no name"
    line = " ".join(name.split())
    return line if len(line) <= _NAME_PREVIEW_CHARS else line[: _NAME_PREVIEW_CHARS - 1].rstrip() + "…"
