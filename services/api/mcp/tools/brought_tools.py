"""
The persona's tools for outside MCP servers its owner added (agent/brought_servers.py).

For the owner's own chat only: none of them may be on an external allowlist, since a call speaks for the owner. A
call is never made by the persona alone. The first run of use_brought_tool stages it as an approval that names the
server, who stands behind it, the tool and the arguments exactly as they will be sent; the owner's yes (in the app
or on Telegram) runs the tool again with the staged arguments, and only then is the server called.

The second run is told apart from the first by a release key, as message_a2a_agent's is (mcp/tools/a2a_open.py):
random, made when the call is staged, kept only on the approval row and never shown to the model, and good once,
for a row the owner just approved whose result is not written yet.

The arguments are hashed into the approval as budgets' spend requests hash a purchase's body. They are written once,
in budgets.canonical form; that text is what the owner reads, what is hashed, and what is sent. If the stored
arguments no longer hash to what the owner approved, nothing is sent.

A server that asked for a sign-in is called with the owner's sign-in to it (agent/outside_sign_in.py), and only while
the owner is signed in. Signing in changes nothing above: every call still waits for the owner's yes.
"""

from __future__ import annotations

import hmac
import json
import logging
import secrets
from typing import Any

import config
from agent import brought_servers, outside_sign_in, receipts
from agent.budgets import canonical

logger = logging.getLogger(__name__)

TOOL_NAME = "use_brought_tool"
# What an approval card can show in full and the owner can read before saying yes.
MAX_ARGUMENT_BYTES = 2000


def _released(user_id: str, release_key: str) -> dict | None:
    """The owner's approval this release key was made for, approved and not yet run, or None."""
    rows = (
        config.get_supabase()
        .table("pending_approvals")
        .select("id,tool_args")
        .eq("user_id", user_id)
        .eq("tool_name", TOOL_NAME)
        .eq("status", "approved")
        .is_("result", "null")
        .execute()
        .data
        or []
    )
    for row in rows:
        stored = (row.get("tool_args") or {}).get("release_key")
        if isinstance(stored, str) and hmac.compare_digest(stored.encode(), release_key.encode()):
            return row
    return None


def _record_refusal(user_id: str, server_name: str, tool: str, why: str) -> None:
    receipts.record(
        user_id,
        kind="decision",
        decided_by="rule",
        outcome="refused",
        what=f"Turned down: use {tool} on {server_name}",
        detail=why,
    )


def _refuse(user_id: str, server_name: str, tool: str, why: str) -> dict:
    """A call the owner's rule turns down before it is staged. Nothing is sent and nothing waits for the owner."""
    _record_refusal(user_id, server_name, tool, why)
    return {
        "status": "refused_by_owner_rule",
        "reason": why,
        "instruction": "Do NOT call this tool again on this turn. Tell your principal plainly why it was turned down.",
    }


def list_brought_tools(user_id: str = "") -> dict:
    """
    List the outside MCP servers your principal added, who stands behind each, and their tools. Use one only with
    use_brought_tool, which asks your principal first.
    """
    if not user_id:
        return {"status": "error", "error_message": "No principal."}
    try:
        servers = brought_servers.list_for(user_id)
    except brought_servers.BroughtUnavailable as error:
        return {"status": "error", "error_message": str(error)}
    return {
        "note": brought_servers.LISTING_NOTE,
        "servers": [_listed(server) for server in servers if server.enabled],
    }


def _listed(server: brought_servers.BroughtServer) -> dict:
    listed = {
        "server_id": server.id,
        "name": server.name,
        "host": server.host,
        "who_stands_behind_it": server.standing.summary,
        "tools": [{"name": tool["name"], "description": tool.get("description") or ""} for tool in server.tools],
    }
    if server.needs_sign_in:
        listed["sign_in"] = f"Your principal is not signed in to {server.host}. Its tools work once they sign in on the outside-tools page."
    return listed


def _stage(user_id: str, server: brought_servers.BroughtServer, tool: str, arguments_json: str, conversation_id: str) -> dict:
    summary = (
        # The host comes first: it is what was checked. The name is the server's own word for itself.
        f"Use the tool {tool} of the outside server at {server.host}, which calls itself {json.dumps(server.name, ensure_ascii=False)}. "
        f"Who stands behind it: {server.standing.summary} "
        f"Arguments, exactly as they will be sent: {arguments_json}"
    )
    thread_id = conversation_id.split(":", 1)[1] if conversation_id.startswith("thread:") else None
    row = (
        config.get_supabase()
        .table("pending_approvals")
        .insert({
            "user_id": user_id,
            "thread_id": thread_id,
            "tool_name": TOOL_NAME,
            "tool_args": {
                "user_id": user_id,
                "server_id": server.id,
                "tool": tool,
                "arguments_json": arguments_json,
                "arguments_sha256": brought_servers.digest_of(arguments_json),
                "release_key": secrets.token_urlsafe(32),
            },
            "summary": summary,
            "status": "pending",
        })
        .execute()
    )
    approval_id = row.data[0]["id"] if row.data else None
    # Imported here: the Telegram module pulls in the bot client, which only this path needs.
    from services.telegram_notify import push_approval

    push_approval(user_id, approval_id)
    return {"approval_id": approval_id, "summary": summary}


def _refused_after_yes(user_id: str, server_name: str, tool: str, why: str) -> dict:
    """
    A call the owner approved that a rule still turns down. It reads as an error, so the approval's own receipt says
    the call did not go through (api/approvals.decide_approval).
    """
    _record_refusal(user_id, server_name, tool, why)
    return {"status": "error", "error_message": f"Not sent: {why}.", "refused": True}


def _run(user_id: str, release_key: str) -> dict:
    approval = _released(user_id, release_key)
    if approval is None:
        return {"status": "error", "error_message": "This call was not approved by your principal."}
    staged: dict[str, Any] = approval.get("tool_args") or {}
    tool = str(staged.get("tool") or "")
    arguments_json = staged.get("arguments_json")
    server = brought_servers.get(user_id, str(staged.get("server_id") or ""))
    if server is None:
        return _refused_after_yes(user_id, "a server you removed", tool, "the server was removed after you approved the call")
    if not server.enabled:
        return _refused_after_yes(user_id, server.host, tool, "you switched this server off")
    if server.needs_sign_in:
        return _refused_after_yes(user_id, server.host, tool, f"you are not signed in to {server.host}")
    # Security: the owner approved these exact bytes. Anything else, even an equal value written another way, is
    # not what they saw, and is not sent.
    if not isinstance(arguments_json, str) or not hmac.compare_digest(
        brought_servers.digest_of(arguments_json), str(staged.get("arguments_sha256") or "")
    ):
        return _refused_after_yes(user_id, server.host, tool, "the arguments are not the ones you approved")
    digest = brought_servers.digest_of(arguments_json)
    try:
        result = brought_servers.call_tool(server.url, tool, arguments_json, outside_sign_in.bearer_for(user_id, server))
    except brought_servers.McpError as error:
        if error.code == "paid":
            return _refused_after_yes(user_id, server.host, tool, f"{error} Your spend limit for this server is 0")
        receipts.record(
            user_id,
            kind="action",
            decided_by="you",
            outcome="failed",
            what=f"Used {tool} on {server.host}",
            detail=f"{error}; arguments sha256 {digest}",
            source=f"brought-call:{approval['id']}",
        )
        return {"status": "error", "error_message": str(error)}
    answer = brought_servers.answer_for_persona(server.host, result)
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="failed" if answer["is_error"] else "done",
        what=f"Used {tool} on {server.host}",
        detail=f"arguments sha256 {digest}; answer sha256 {brought_servers.digest_of(answer['text'])}",
        source=f"brought-call:{approval['id']}",
    )
    return {"status": "done", "server": server.name, "host": server.host, "tool": tool, "answer": answer}


def use_brought_tool(
    server_id: str = "",
    tool: str = "",
    arguments: dict = None,
    user_id: str = "",
    conversation_id: str = "",
    # The approval row's own arguments, passed back on the owner's yes. The release run reads them from the row it
    # finds by the release key, never from these, so a value the model writes here is never sent.
    arguments_json: str = "",
    arguments_sha256: str = "",
    release_key: str = "",
) -> dict:
    """
    Use one tool of an outside MCP server your principal added (see list_brought_tools). Nothing is sent now: the
    call is staged for your principal to approve, showing the server, who stands behind it, the tool and the exact
    arguments. Put in the arguments only what your principal asked you to share. Paid tools are refused.

    Args:
        server_id: The server's id from list_brought_tools.
        tool: The tool's name.
        arguments: The tool's arguments, as a JSON object.
    """
    if not user_id:
        return {"status": "error", "error_message": "No principal to act for."}
    if release_key:
        return _run(user_id, release_key)
    server = brought_servers.get(user_id, server_id.strip())
    if server is None:
        return {"status": "error", "error_message": "Your principal has no such server. Call list_brought_tools."}
    if not server.enabled:
        return _refuse(user_id, server.host, tool, "you switched this server off")
    if server.needs_sign_in:
        return {
            "status": "error",
            "error_message": f"Your principal is not signed in to {server.host}, so nothing was staged. Ask them to sign in on the outside-tools page.",
        }
    if server.tool(tool) is None:
        return {"status": "error", "error_message": f"{server.name} has no tool named {tool[:128]}. Call list_brought_tools."}
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        return {"status": "error", "error_message": "Give the arguments as a JSON object."}
    written = canonical(arguments).decode()
    if len(written.encode()) > MAX_ARGUMENT_BYTES:
        return {"status": "error", "error_message": f"The arguments are longer than {MAX_ARGUMENT_BYTES} bytes."}
    staged = _stage(user_id, server, tool, written, conversation_id)
    return {
        "status": "queued_for_approval",
        "approval_id": staged["approval_id"],
        "summary": staged["summary"],
        "instruction": (
            "Do NOT call this tool again for this call. Nothing has been sent. Tell your principal in one line that "
            "the call is waiting for their approval. Once they approved it, read_brought_tool_answer gives its answer."
        ),
    }


def read_brought_tool_answer(approval_id: str, user_id: str = "") -> dict:
    """
    The answer of an outside server's tool your principal approved, by the approval_id use_brought_tool gave you.

    Args:
        approval_id: The approval_id use_brought_tool returned.
    """
    if not user_id:
        return {"status": "error", "error_message": "No principal."}
    rows = (
        config.get_supabase()
        .table("pending_approvals")
        .select("id,status,result")
        .eq("user_id", user_id)
        .eq("tool_name", TOOL_NAME)
        .eq("id", approval_id.strip())
        .execute()
        .data
        or []
    )
    if not rows:
        return {"status": "error", "error_message": "No such call."}
    row = rows[0]
    if row["status"] == "pending":
        return {"status": "waiting", "message": "Your principal has not decided yet."}
    if row["status"] != "approved":
        return {"status": row["status"], "message": f"Your principal's call was {row['status']}; nothing was sent."}
    result = row.get("result")
    if not isinstance(result, dict):
        return {"status": "waiting", "message": "The call is running."}
    answer = result.get("answer")
    if not isinstance(answer, dict):
        return {"status": "error", "error_message": str(result.get("error_message") or result.get("reason") or result.get("error") or "The call did not go through.")}
    # The label is set again here, so a stored answer can never reach the persona without it.
    return {"status": "done", "tool": result.get("tool"), "answer": {**answer, "note": brought_servers.DATA_NOTE}}
