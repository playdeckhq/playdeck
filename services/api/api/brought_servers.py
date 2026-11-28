"""
Outside MCP servers, for the owner: see who stands behind one, add it, and let the persona use its tools, asking
every time.

    POST   /api/brought-servers/check              {url} -> who stands behind it; nothing is sent to the server
    GET    /api/brought-servers/                   the owner's servers
    POST   /api/brought-servers/                   {url}: check, start a session, list its tools, keep it; a server
                                                   that asks for a sign-in is kept waiting for one
    PATCH  /api/brought-servers/{server_id}        {enabled}: switch a server on or off
    POST   /api/brought-servers/{server_id}/refresh  read who stands behind it and its tools again
    DELETE /api/brought-servers/{server_id}        remove a server, and revoke the owner's sign-in to it
    GET    /api/brought-servers/{server_id}/calls  the newest calls the persona asked for, and what came of them
    POST   /api/brought-servers/{server_id}/sign-in   -> {authorize_url}: where the owner's browser goes to sign in
    POST   /api/brought-servers/sign-in/finish        {state, code, iss, error, error_description}: what the sign-in
                                                      server sent back, handed over by the app's callback page
    POST   /api/brought-servers/{server_id}/sign-out  revoke and delete the owner's sign-in
    PUT    /api/brought-servers/{server_id}/client    {client_id, client_secret?}: a client the owner registered

Adding, switching and removing a server each leave a receipt; so do signing in and signing out
(agent/outside_sign_in.py), and every call and every refusal (mcp/tools/brought_tools.py). No answer here carries a
token or a client secret.
"""

from __future__ import annotations

import asyncio
import logging
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

import config
from agent import brought_servers, outside_sign_in
from api.auth import get_current_user
from mcp.tools.brought_tools import TOOL_NAME
from services import public_address

logger = logging.getLogger(__name__)

router = APIRouter()

_NOT_SET_UP = "Outside tools are not set up on this server yet."
_MAX_CALLS = 20
# Rows read to find one server's calls among all of the owner's outside calls.
_CALLS_SCANNED = 200
_ANSWER_SHOWN = 1000


class ServerAddress(BaseModel):
    url: str = Field(min_length=1, max_length=brought_servers.MAX_URL)


class ServerSwitch(BaseModel):
    enabled: bool


class PastedClient(BaseModel):
    client_id: str = Field(min_length=1, max_length=outside_sign_in.MAX_CLIENT_ID)
    # No length rule here: a refused value would be echoed back in the error. outside_sign_in.set_client checks it.
    client_secret: str | None = None


class SignInAnswer(BaseModel):
    """What a sign-in server sent the owner's browser back with, as the app's callback page read it off the address."""

    # No length rules here either: outside_sign_in.finish checks every value, and a refused code is not echoed.
    state: str | None = None
    code: str | None = None
    iss: str | None = None
    error: str | None = None
    error_description: str | None = None


def _uuid_or_404(server_id: str) -> None:
    try:
        uuid.UUID(server_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="No such server.")


# What the owner can act on: another address, a sign-in, a client id. Anything else is the server's fault.
_OWNER_CAN_ACT = ("blocked", "needs_sign_in", "paid", "bad_reply", "sign_in_unsupported", "needs_client", "sign_in_again")


def _mcp_error(error: brought_servers.McpError) -> HTTPException:
    status = 422 if error.code in _OWNER_CAN_ACT else 502
    return HTTPException(status_code=status, detail=str(error))


@router.post("/check")
async def check(body: ServerAddress, user: dict = Depends(get_current_user)):
    try:
        address = brought_servers.normalized(body.url)
        standing = await asyncio.to_thread(brought_servers.stands_behind, address)
    except public_address.BlockedAddress as error:
        raise HTTPException(status_code=422, detail=str(error))
    return {"url": address, "standing": standing.as_dict()}


@router.get("/")
async def list_servers(user: dict = Depends(get_current_user)):
    try:
        owned = await asyncio.to_thread(brought_servers.list_for, user["id"])
    except brought_servers.BroughtUnavailable:
        return {"servers": [], "available": False}
    return {
        "servers": [server.public_view() for server in owned],
        "available": True,
        # The address an owner registers with a sign-in server that does not let Playdeck register itself.
        "sign_in_callback": outside_sign_in.callback_address(),
    }


@router.post("/")
async def add_server(body: ServerAddress, user: dict = Depends(get_current_user)):
    try:
        added = await asyncio.to_thread(brought_servers.add, user["id"], body.url, outside_sign_in.record_for_new_server)
    except public_address.BlockedAddress as error:
        raise HTTPException(status_code=422, detail=str(error))
    except brought_servers.McpError as error:
        raise _mcp_error(error)
    except (brought_servers.AlreadyAdded, brought_servers.TooManyServers) as error:
        raise HTTPException(status_code=409, detail=str(error))
    except brought_servers.BroughtUnavailable:
        raise HTTPException(status_code=503, detail=_NOT_SET_UP)
    return {"server": added.public_view()}


@router.patch("/{server_id}")
async def switch_server(server_id: str, body: ServerSwitch, user: dict = Depends(get_current_user)):
    _uuid_or_404(server_id)
    switched = await asyncio.to_thread(brought_servers.set_enabled, user["id"], server_id, body.enabled)
    if switched is None:
        raise HTTPException(status_code=404, detail="No such server.")
    return {"server": switched.public_view()}


@router.post("/{server_id}/refresh")
async def refresh_server(server_id: str, user: dict = Depends(get_current_user)):
    _uuid_or_404(server_id)
    try:
        refreshed = await asyncio.to_thread(outside_sign_in.refresh, user["id"], server_id)
    except public_address.BlockedAddress as error:
        raise HTTPException(status_code=422, detail=str(error))
    except brought_servers.McpError as error:
        raise _mcp_error(error)
    except brought_servers.BroughtUnavailable as error:
        raise HTTPException(status_code=503, detail=str(error))
    if refreshed is None:
        raise HTTPException(status_code=404, detail="No such server.")
    return {"server": refreshed.public_view()}


@router.delete("/{server_id}")
async def remove_server(server_id: str, user: dict = Depends(get_current_user)):
    _uuid_or_404(server_id)
    if not await asyncio.to_thread(outside_sign_in.remove, user["id"], server_id):
        raise HTTPException(status_code=404, detail="No such server.")
    return {"removed": True}


# ── Signing in to a server that asks for it (agent/outside_sign_in.py) ──


@router.post("/sign-in/finish")
async def finish_sign_in(body: SignInAnswer, user: dict = Depends(get_current_user)):
    """
    Finish a sign-in with what the sign-in server sent back. The sign-in server sends the owner's browser to the
    app's callback page, which hands the answer over here in the owner's own session: it is finished only for the
    account that started it (outside_sign_in.finish). Every refusal answers alike, whoever the state was made for.
    """
    finished = await asyncio.to_thread(
        outside_sign_in.finish, user["id"], body.state, body.code, body.iss, body.error, body.error_description
    )
    return {"is_done": finished.is_done, "server": finished.server_id, "detail": finished.detail}


@router.post("/{server_id}/sign-in")
async def start_sign_in(server_id: str, user: dict = Depends(get_current_user)):
    _uuid_or_404(server_id)
    try:
        address = await asyncio.to_thread(outside_sign_in.start, user["id"], server_id)
    except brought_servers.McpError as error:
        raise _mcp_error(error)
    except outside_sign_in.SignInConflict as error:
        raise HTTPException(status_code=409, detail=str(error))
    except (outside_sign_in.SignInUnavailable, brought_servers.BroughtUnavailable) as error:
        raise HTTPException(status_code=503, detail=str(error))
    if address is None:
        raise HTTPException(status_code=404, detail="No such server.")
    return {"authorize_url": address}


@router.post("/{server_id}/sign-out")
async def sign_out(server_id: str, user: dict = Depends(get_current_user)):
    _uuid_or_404(server_id)
    try:
        signed_out = await asyncio.to_thread(outside_sign_in.sign_out, user["id"], server_id)
    except outside_sign_in.SignInConflict as error:
        raise HTTPException(status_code=409, detail=str(error))
    except brought_servers.BroughtUnavailable as error:
        raise HTTPException(status_code=503, detail=str(error))
    if signed_out is None:
        raise HTTPException(status_code=404, detail="No such server.")
    return {"server": signed_out.public_view()}


@router.put("/{server_id}/client")
async def set_client(server_id: str, body: PastedClient, user: dict = Depends(get_current_user)):
    _uuid_or_404(server_id)
    try:
        updated = await asyncio.to_thread(outside_sign_in.set_client, user["id"], server_id, body.client_id, body.client_secret)
    except ValueError as error:
        status = 409 if isinstance(error, outside_sign_in.SignInConflict) else 422
        raise HTTPException(status_code=status, detail=str(error))
    except brought_servers.McpError as error:
        raise _mcp_error(error)
    except (outside_sign_in.SignInUnavailable, brought_servers.BroughtUnavailable) as error:
        raise HTTPException(status_code=503, detail=str(error))
    if updated is None:
        raise HTTPException(status_code=404, detail="No such server.")
    return {"server": updated.public_view()}


def _call_view(row: dict) -> dict:
    staged = row.get("tool_args") or {}
    result = row.get("result") if isinstance(row.get("result"), dict) else None
    answer = result.get("answer") if result and isinstance(result.get("answer"), dict) else None
    if row.get("status") != "approved" or result is None:
        outcome = row.get("status")
    elif answer is not None:
        outcome = "failed" if answer.get("is_error") else "done"
    else:
        outcome = "refused" if result.get("refused") is True else "failed"
    return {
        "approval_id": row["id"],
        "at": row.get("decided_at") or row.get("created_at"),
        "tool": staged.get("tool"),
        "arguments_json": staged.get("arguments_json"),
        "arguments_sha256": staged.get("arguments_sha256"),
        "status": row.get("status"),
        "outcome": outcome,
        "answer": str(answer.get("text") or "")[:_ANSWER_SHOWN] if answer else None,
        "reason": (result.get("reason") or result.get("error_message")) if result and answer is None else None,
    }


def _calls(user_id: str, server_id: str) -> list[dict]:
    rows = (
        config.get_supabase()
        .table("pending_approvals")
        .select("id,status,tool_args,result,created_at,decided_at")
        .eq("user_id", user_id)
        .eq("tool_name", TOOL_NAME)
        .order("created_at", desc=True)
        .limit(_CALLS_SCANNED)
        .execute()
        .data
        or []
    )
    mine = [row for row in rows if (row.get("tool_args") or {}).get("server_id") == server_id]
    return [_call_view(row) for row in mine[:_MAX_CALLS]]


@router.get("/{server_id}/calls")
async def server_calls(server_id: str, user: dict = Depends(get_current_user)):
    _uuid_or_404(server_id)
    if await asyncio.to_thread(brought_servers.get, user["id"], server_id) is None:
        raise HTTPException(status_code=404, detail="No such server.")
    return {"calls": await asyncio.to_thread(_calls, user["id"], server_id)}
