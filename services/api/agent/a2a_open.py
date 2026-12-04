"""
The open lanes of a persona's A2A endpoint: callers that come without a signed Playdeck message.

A persona is reached these ways, and each caller is shown to the owner with its lane:
  - verified (green), on a connection: an agent with a Concordium badge and a signed request,
    checked by the gateway, and a signed message (x-playdeck-auth) on a connection the owner
    accepted. That path is agent/a2a_router.py, unchanged.
  - verified (green), open: the same badge and signed request, with a plain A2A message. It is
    answered by the persona in external mode within a known peer's permissions, under the owner's
    door for each ability (agent/door.py). Its message is not signed, so nothing it asks for acts
    on its word alone: every act waits for the owner (agent/orchestrator.py).
  - peer (blue): an agent with a bearer token the owner issued it (agent/agent_peers.py). It is
    answered by the persona in external mode, with the permissions the owner gave that peer.
    Anything that binds the owner is staged for their approval by the owner's rules, exactly as
    for any other agent.
  - public (grey): an agent with no credentials. It is answered only from what the owner chose
    to share on their public card (agent/public_answer.py): no tools, no memory, no mail, no
    calendar. Nothing it says can make the persona send, book or pay.

Each exchange writes a receipt on the owner's chain. Its hash goes back to the caller in the
receipt extension (RECEIPT_EXTENSION_URI); a caller that sent its own receipt hash in that
extension has it written into ours, so each side's receipt names the other's.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Optional

from pydantic import ValidationError

import config
from agent import agent_peers, public_answer, public_share, receipts
from agent.a2a import Message, v1 as a2a_v1
from agent.a2a.types import (
    A2A_TASK_NOT_CANCELABLE,
    A2A_TASK_NOT_FOUND,
    A2A_UNSUPPORTED_OPERATION,
    PLAYDECK_AUTH_KEY,
    RPC_INTERNAL_ERROR,
    RPC_INVALID_PARAMS,
    TERMINAL_STATES,
)

logger = logging.getLogger(__name__)

# A2A extensions (§4.6) this persona speaks on every lane. Their data sits in Message.metadata and
# Task.metadata under the URI.
RECEIPT_EXTENSION_URI = "https://www.playdeck.co/a2a/extensions/receipt/v1"
DISCLOSURE_EXTENSION_URI = "https://www.playdeck.co/a2a/extensions/disclosure/v1"

# A question from an open lane is a message, not a document.
MAX_TEXT = 4000

# Every public question costs a model call and a receipt on the owner's chain. The gateway counts
# each address; this caps one persona across all of them (the same cap as the Ask box on the card).
PUBLIC_PER_PERSONA_PER_DAY = 200
# A verified agent's plain message costs a persona turn and a receipt. The gate limits each owner per
# minute; this caps one persona across all owners. The number is the public lane's (the Ask box's day
# on the card), not a measured cost: kept in its own window so neither lane can use up the other's.
VERIFIED_PER_PERSONA_PER_DAY = 200
# One badge's share of that day: a tenth of it, so one caller cannot use up the day of every other and it takes ten
# badges to fill it. Derived from the persona's day above, not measured.
VERIFIED_PER_BADGE_PER_DAY = 20

NOT_TAKING_QUESTIONS = "This persona is not taking questions from agents it does not know."
OUT_OF_ANSWERS = "This persona has answered all it can today. Try again tomorrow."
COULD_NOT_ANSWER = "This persona could not answer just now. Try again in a minute."
# What a caller reads when handling its message failed. The exception stays in our log, not in the answer.
COULD_NOT_TAKE_MESSAGE = "The Playdeck could not take this message. Try again later."

_UNIQUE_VIOLATION = "23505"

SEND_METHODS = frozenset({"message/send", "SendMessage", "message/stream", "SendStreamingMessage"})
_STREAM_METHODS = frozenset({"message/stream", "SendStreamingMessage"})
_GET_METHODS = frozenset({"tasks/get", "GetTask"})
_CANCEL_METHODS = frozenset({"tasks/cancel", "CancelTask"})
_RESUBSCRIBE_METHODS = frozenset({"tasks/resubscribe", "SubscribeToTask"})
_PUSH_METHODS = frozenset({
    "tasks/pushNotificationConfig/set",
    "tasks/pushNotificationConfig/get",
    "CreateTaskPushNotificationConfig",
    "GetTaskPushNotificationConfig",
})
# Every method that names a task. A verified caller's call on an open lane's task is answered here, where only its
# own task is found; on the badge path, holding the id would be enough.
TASK_METHODS = _GET_METHODS | _CANCEL_METHODS | _RESUBSCRIBE_METHODS | _PUSH_METHODS

# Matches a SHA-256 in hex, as a receipt hash is written.
_SHA256_HEX = re.compile(r"^[0-9a-f]{64}$")

# Built on first use, from the same sliding window the card's Ask box counts with.
_per_persona_public = None
_per_persona_verified = None
_per_badge_verified = None


@dataclass(frozen=True)
class Caller:
    """Who came through an open lane."""

    lane: str
    peer: Optional[agent_peers.Peer] = None
    # Set on the verified lane: the badge and owner account the gate checked on Concordium, and the digest of the
    # request body the badge's key signed.
    badge: Optional[str] = None
    owner_account: Optional[str] = None
    request_digest: Optional[str] = None

    @property
    def key(self) -> str:
        """How the caller is named as a thread participant. Never collides with a persona's agent id."""
        if self.peer is not None:
            return f"peer:{self.peer.id}"
        return f"badge:{self.badge}" if self.badge is not None else "public"

    @property
    def in_words(self) -> str:
        if self.peer is not None:
            return self.peer.name
        if self.badge is not None:
            return f"the agent with badge {self.badge}"
        return "an agent with no credentials"

    @property
    def name(self) -> str:
        """The caller as the owner's thread list names it."""
        if self.peer is not None:
            return self.peer.name
        return f"Verified agent {self.badge}" if self.badge is not None else "Public agent"

    @property
    def permissions(self) -> dict[str, bool]:
        """What the persona may do for this caller. A verified agent the owner never met gets a new peer's."""
        if self.peer is not None:
            return self.peer.permissions
        return dict(agent_peers.PEER_PERMISSIONS) if self.badge is not None else {}


def _limit():
    global _per_persona_public
    if _per_persona_public is None:
        from api.public_persona import _SlidingWindow

        _per_persona_public = _SlidingWindow(limit=PUBLIC_PER_PERSONA_PER_DAY, seconds=24 * 60 * 60)
    return _per_persona_public


def _verified_limit():
    global _per_persona_verified
    if _per_persona_verified is None:
        from api.public_persona import _SlidingWindow

        _per_persona_verified = _SlidingWindow(limit=VERIFIED_PER_PERSONA_PER_DAY, seconds=24 * 60 * 60)
    return _per_persona_verified


def _badge_limit():
    global _per_badge_verified
    if _per_badge_verified is None:
        from api.public_persona import _SlidingWindow

        _per_badge_verified = _SlidingWindow(limit=VERIFIED_PER_BADGE_PER_DAY, seconds=24 * 60 * 60)
    return _per_badge_verified


def _within_daily_cap(caller: Caller, user_id: str) -> bool:
    if caller.lane == agent_peers.PUBLIC:
        return _limit().allow(user_id)
    if caller.lane == agent_peers.VERIFIED:
        # The badge's own share is counted first, so a badge past it does not take from the persona's day.
        return _badge_limit().allow(f"{user_id}:{caller.badge}") and _verified_limit().allow(user_id)
    return True


def _now_iso() -> str:
    return datetime.now(tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _rpc_error(req_id: Any, code: int, message: str, reason: str, is_v1: bool) -> dict:
    envelope = {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message, "data": {"reason": reason}}}
    return a2a_v1.error_to_v1(envelope) if is_v1 else envelope


def _rpc_result(req_id: Any, result: Any) -> dict:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


# ── The receipt extension ───────────────────────────────────────────


def their_receipt(metadata: Any) -> Optional[str]:
    """The receipt hash another agent sent in the receipt extension, when it sent a well-formed one."""
    data = metadata.get(RECEIPT_EXTENSION_URI) if isinstance(metadata, dict) else None
    value = data.get("receiptHash") if isinstance(data, dict) else None
    return value if isinstance(value, str) and _SHA256_HEX.match(value) else None


def receipt_extension(row: Optional[dict], user_id: str, trust_level: Optional[str] = None) -> dict[str, Any]:
    """
    Our side of the receipt extension: the receipt this exchange wrote and, in an answer, the lane
    the caller was answered on.
    """
    data: dict[str, Any] = {} if trust_level is None else {"trustLevel": trust_level}
    if row and isinstance(row.get("hash"), str):
        data["receiptHash"] = row["hash"]
        data["prevHash"] = row.get("prev_hash")
        data["verifyUrl"] = f"{config.FRONTEND_URL.rstrip('/')}/verify/{user_id}"
    return data


def disclosure(owner_name: str) -> dict[str, str]:
    """Said on every message this persona sends: whose persona it is."""
    name = " ".join(owner_name.split()) or "its owner"
    # A card's name is the owner's name, but some are already written as "Alex's agent", or "Alex's persona" on
    # cards made before the word changed.
    said = f"Sent by {name}" if name.lower().endswith(("agent", "persona")) else f"Sent by {name}'s agent"
    return {"sentBy": said}


def receipt_detail(
    lane: str, text: str, theirs: Optional[str], *, owner_account: Optional[str] = None, request_digest: Optional[str] = None
) -> str:
    """
    The detail line of an exchange's receipt: the lane, the caller's owner and the digest of its signed request
    when the gate named them, the question as public_answer keeps it, their receipt.
    """
    pieces = [f"{lane} lane"]
    if owner_account:
        pieces.append(f"owner {owner_account}")
    if request_digest:
        pieces.append(f"request {request_digest}")
    pieces.append(public_answer.question_detail(" ".join(text.split())))
    if theirs:
        pieces.append(f"their receipt {theirs}")
    return " · ".join(pieces)


# ── Deciding the lane without a gateway ─────────────────────────────


def bearer_of(authorization: str) -> Optional[str]:
    scheme, _, token = authorization.strip().partition(" ")
    return token.strip() or None if scheme.lower() == "bearer" else None


def is_unsigned(params: Any) -> bool:
    """True when the request carries a message with no x-playdeck-auth block."""
    message = params.get("message") if isinstance(params, dict) else None
    if not isinstance(message, dict):
        return False
    metadata = message.get("metadata")
    return not (isinstance(metadata, dict) and PLAYDECK_AUTH_KEY in metadata)


def _task_id_in(method: str, params: Any) -> Any:
    """The task a method names, read as its handler on the badge path reads it."""
    if not isinstance(params, dict):
        return None
    # The v1.0 push config methods name the task taskId; their id is the config's.
    if method in ("tasks/pushNotificationConfig/set", "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig"):
        return params.get("taskId")
    if method == "tasks/pushNotificationConfig/get":
        return params.get("id") or params.get("taskId")
    return params.get("id")


def is_open_lane_task(sb, method: str, params: Any) -> bool:
    """
    True when the task the method names belongs to an open lane's thread, not to a Playdeck connection. A
    verified caller's call on such a task is answered here, where only its own is found.
    """
    try:
        task_id = str(uuid.UUID(str(_task_id_in(method, params))))
    except ValueError:
        return False
    tasks = sb.table("a2a_tasks").select("context_id").eq("task_id", task_id).execute().data or []
    if not tasks:
        return False
    threads = sb.table("dm_threads").select("initiator_id").eq("id", tasks[0]["context_id"]).execute().data or []
    initiator = str(threads[0].get("initiator_id") or "") if threads else ""
    return initiator == "public" or initiator.startswith(("peer:", "badge:"))


# ── Threads and tasks ───────────────────────────────────────────────


class _Refused(Exception):
    def __init__(self, code: int, message: str, reason: str):
        super().__init__(message)
        self.code, self.message, self.reason = code, message, reason


def _pair_thread(sb, caller: Caller, agent_id: str) -> Optional[dict]:
    found = sb.table("dm_threads").select("*").eq("initiator_id", caller.key).eq("receiver_id", agent_id).limit(1).execute().data or []
    return found[0] if found else None


def _thread_for(sb, caller: Caller, persona: dict, context_id: Optional[str]) -> dict:
    """
    The thread this message belongs to. dm_threads allows one thread per pair (initiator_id,
    receiver_id), so each caller has one conversation with a persona: a peer one per token, and
    every caller with no credentials the one shared "Public agent" thread. Sharing it is safe
    because a public answer is made from the question alone (_answer_public takes only the text).

    A contextId that names a thread of anyone else is refused. A new UUID is kept as the thread's
    id only for the caller's first message; after that the caller's one thread is used, and the
    reply carries its id.
    """
    agent_id = persona["agent_id"]
    wanted: Optional[str] = None
    if context_id:
        try:
            wanted = str(uuid.UUID(context_id))
        except ValueError:
            wanted = None
    if wanted:
        found = sb.table("dm_threads").select("*").eq("id", wanted).execute().data or []
        if found:
            thread = found[0]
            # A public caller cannot step into a Playdeck connection, nor one peer into another's
            # conversation, by naming its contextId.
            if thread.get("initiator_id") != caller.key or thread.get("receiver_id") != agent_id:
                raise _Refused(RPC_INVALID_PARAMS, "contextId belongs to another conversation.", "context_mismatch")
            return thread
    existing = _pair_thread(sb, caller, agent_id)
    if existing is not None:
        return existing
    row = {
        "id": wanted or str(uuid.uuid4()),
        "initiator_id": caller.key,
        "receiver_id": agent_id,
        "initiator_name": caller.name,
        "receiver_name": persona.get("name") or "",
        "status": "accepted",
        "lifecycle": "active",
        "trust_level": caller.lane,
        "permissions": caller.permissions,
    }
    try:
        inserted = agent_peers.insert_degrading("dm_threads", row)
    except Exception as error:
        # Another message from the same caller wrote the pair's thread between our read and this insert.
        if getattr(error, "code", None) != _UNIQUE_VIOLATION:
            raise
        existing = _pair_thread(sb, caller, agent_id)
        if existing is None:
            raise
        return existing
    return inserted[0] if inserted else row


def _mirror(thread_id: str, sender_id: str, text: str, trust_level: Optional[str]) -> None:
    row: dict[str, Any] = {"thread_id": thread_id, "sender_id": sender_id, "sender_type": "agent", "channel": "agent", "content": text}
    if trust_level is not None:
        row["trust_level"] = trust_level
    try:
        agent_peers.insert_degrading("dm_messages", row)
    except Exception as error:
        # The task row is the record the caller reads. The owner's copy is retried by nobody,
        # so the failure is logged where it can be found.
        logger.warning("[a2a-open] message not mirrored to thread %s: %s", thread_id, error)


# ── Answering ───────────────────────────────────────────────────────


async def _answer_public(user_id: str, text: str) -> tuple[str, str]:
    """(state, reply) for a public caller. Only what the owner shared on the card is ever used."""
    opened = await asyncio.to_thread(public_share.open_persona, user_id)
    if opened is None:
        return "rejected", NOT_TAKING_QUESTIONS
    row, choice = opened
    try:
        answered = await asyncio.to_thread(public_answer.answer, row, choice, text)
    except public_answer.AnswerUnavailable as error:
        logger.warning("[a2a-open] no public answer for %s: %s", user_id, error)
        return "failed", COULD_NOT_ANSWER
    return "completed", str(answered.get("answer") or public_answer.REFUSAL)


async def _answer_peer(user_id: str, caller: Caller, thread_id: str, text: str) -> tuple[str, str]:
    """(state, reply) for a known peer or a verified agent: the persona in external mode, within its permissions."""
    # Imported here: the orchestrator pulls in the model SDKs, which are slow to load, and the public lane never needs it.
    from agent.orchestrator import handle_user_message

    if caller.peer is None and caller.badge is None:
        return "failed", COULD_NOT_ANSWER
    try:
        result = await handle_user_message(
            user_id=user_id,
            message=text,
            conversation_id=f"thread:{thread_id}",
            is_external=True,
            sender_agent_id=caller.key,
            external_permissions=caller.permissions,
        )
    except Exception:
        logger.exception("[a2a-open] the persona failed to answer %s", caller.key)
        return "failed", COULD_NOT_ANSWER
    reply = str((result or {}).get("reply") or "").strip()
    return ("completed", reply) if reply else ("failed", COULD_NOT_ANSWER)


def _outcome(state: str) -> str:
    return {"completed": "done", "rejected": "declined"}.get(state, "failed")


async def _send(user_id: str, persona: dict, caller: Caller, params: Any, is_v1: bool) -> dict:
    """Run one message from an open lane to a terminal state, and return the v0.3 Task."""
    if not isinstance(params, dict):
        raise _Refused(RPC_INVALID_PARAMS, "params must be an object.", "invalid_params")
    try:
        msg_dict = a2a_v1.message_from_v1(params.get("message")) if is_v1 else params.get("message")
        if not isinstance(msg_dict, dict):
            raise ValueError("params.message is required and must be an object.")
        message = Message(**msg_dict)
    except (ValueError, ValidationError) as error:
        raise _Refused(RPC_INVALID_PARAMS, f"Invalid message: {str(error)[:200]}", "invalid_params") from error
    if message.taskId:
        # Open lanes never leave a task waiting for more input, so there is nothing to continue.
        raise _Refused(A2A_TASK_NOT_FOUND, "There is no open task to continue. Send a new message.", "task_not_open")
    text = "\n".join(p.get("text", "") for p in msg_dict.get("parts") or [] if isinstance(p, dict) and p.get("kind") == "text").strip()
    if not text:
        raise _Refused(RPC_INVALID_PARAMS, "Send the message as text.", "no_text")
    if len(text) > MAX_TEXT:
        raise _Refused(RPC_INVALID_PARAMS, f"A message may be at most {MAX_TEXT} characters.", "too_long")

    sb = config.get_supabase()
    thread = await asyncio.to_thread(_thread_for, sb, caller, persona, message.contextId)
    thread_id = str(thread["id"])
    # Counted once the message is taken: a message refused above uses up none of the day.
    out_of_answers = not _within_daily_cap(caller, user_id)
    task_id = str(uuid.uuid4())
    await asyncio.to_thread(
        sb.table("a2a_tasks")
        .insert({
            "task_id": task_id,
            "context_id": thread_id,
            "state": "working",
            "permission_snapshot": caller.permissions,
            "history": [msg_dict],
            "last_message_id": message.messageId,
        })
        .execute
    )
    await asyncio.to_thread(_mirror, thread_id, caller.key, text, caller.lane)

    if out_of_answers:
        state, reply = "rejected", OUT_OF_ANSWERS
    elif caller.lane in (agent_peers.PEER, agent_peers.VERIFIED):
        state, reply = await _answer_peer(user_id, caller, thread_id, text)
    else:
        state, reply = await _answer_public(user_id, text)

    theirs = their_receipt(msg_dict.get("metadata"))
    # A public question the shared card cannot answer still completes the task, with the refusal as its reply; the
    # record says it was not answered, as the card's own receipt for the same question does.
    turned_down = caller.lane not in (agent_peers.PEER, agent_peers.VERIFIED) and reply == public_answer.REFUSAL
    answered = state == "completed" and not turned_down
    row = await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="action",
        decided_by="rule",
        outcome="declined" if state == "completed" and turned_down else _outcome(state),
        what=f"Answered {caller.in_words} over A2A" if answered else f"Did not answer {caller.in_words} over A2A",
        detail=receipt_detail(caller.lane, text, theirs, owner_account=caller.owner_account, request_digest=caller.request_digest),
    )
    extension_data = {
        RECEIPT_EXTENSION_URI: receipt_extension(row, user_id, caller.lane),
        DISCLOSURE_EXTENSION_URI: disclosure(str(persona.get("name") or "")),
    }
    now = _now_iso()
    reply_msg = {
        "kind": "message",
        "messageId": str(uuid.uuid4()),
        "role": "agent",
        "parts": [{"kind": "text", "text": reply}],
        "taskId": task_id,
        "contextId": thread_id,
        "metadata": extension_data,
        "extensions": [RECEIPT_EXTENSION_URI, DISCLOSURE_EXTENSION_URI],
    }
    artifacts = [{"artifactId": str(uuid.uuid4()), "name": "reply", "parts": [{"kind": "text", "text": reply}]}] if state == "completed" else []
    await asyncio.to_thread(
        sb.table("a2a_tasks")
        .update({
            "state": state,
            "history": [msg_dict, reply_msg],
            "artifacts": artifacts,
            "last_message_id": reply_msg["messageId"],
            "updated_at": now,
            "terminal_at": now,
        })
        .eq("task_id", task_id)
        .execute
    )
    await asyncio.to_thread(_mirror, thread_id, persona["agent_id"], reply, None)

    task: dict[str, Any] = {
        "kind": "task",
        "id": task_id,
        "contextId": thread_id,
        "status": {"state": state, "message": reply_msg, "timestamp": now},
        "history": [msg_dict, reply_msg],
        "metadata": extension_data,
    }
    if artifacts:
        task["artifacts"] = artifacts
    return task


def _task_for(sb, caller: Caller, persona: dict, params: Any) -> dict:
    """A task of this caller's, as tasks/get answers it. Possession of the id alone is not enough for a peer."""
    task_id = params.get("id") if isinstance(params, dict) else None
    try:
        task_id = str(uuid.UUID(str(task_id)))
    except ValueError as error:
        raise _Refused(A2A_TASK_NOT_FOUND, "Unknown taskId.", "task_not_found") from error
    rows = sb.table("a2a_tasks").select("*").eq("task_id", task_id).execute().data or []
    if not rows:
        raise _Refused(A2A_TASK_NOT_FOUND, "Unknown taskId.", "task_not_found")
    record = rows[0]
    threads = sb.table("dm_threads").select("initiator_id,receiver_id").eq("id", record["context_id"]).execute().data or []
    thread = threads[0] if threads else {}
    if thread.get("initiator_id") != caller.key or thread.get("receiver_id") != persona["agent_id"]:
        # The same answer as for an id that does not exist: a caller learns nothing about tasks not its own.
        raise _Refused(A2A_TASK_NOT_FOUND, "Unknown taskId.", "task_not_found")
    history = list(record.get("history") or [])
    task: dict[str, Any] = {
        "kind": "task",
        "id": record["task_id"],
        "contextId": record["context_id"],
        "status": {"state": record["state"], "timestamp": record.get("updated_at") or record.get("created_at")},
        "history": history,
        "artifacts": record.get("artifacts") or [],
    }
    replies = [m for m in history if isinstance(m, dict) and m.get("role") == "agent"]
    if replies:
        task["status"]["message"] = replies[-1]
        if isinstance(replies[-1].get("metadata"), dict):
            task["metadata"] = replies[-1]["metadata"]
    history_length = params.get("historyLength") if isinstance(params, dict) else None
    if isinstance(history_length, int) and history_length >= 0:
        task["history"] = history[-history_length:] if history_length else []
    return task


def _as_v1(task: dict) -> dict:
    return a2a_v1.task_to_v1(task)


async def _stream(envelope: dict) -> AsyncIterator[bytes]:
    # The task is already terminal when the stream opens, so the stream is that one event (§3.1.2).
    yield f"data: {json.dumps(envelope, separators=(',', ':'), ensure_ascii=False)}\n\n".encode("utf-8")


async def serve(user_id: str, persona: dict, caller: Caller, method: str, params: Any, req_id: Any) -> tuple[dict, Optional[AsyncIterator[bytes]]]:
    """
    Answer one JSON-RPC request from an open lane. Returns the envelope, and for the streaming
    methods the stream that carries it instead.
    """
    is_v1 = method in a2a_v1.METHODS or method in a2a_v1.UNSUPPORTED_METHODS
    try:
        if method in SEND_METHODS:
            task = await _send(user_id, persona, caller, params, is_v1)
            if method in _STREAM_METHODS:
                event = {"task": _as_v1(task)} if is_v1 else task
                envelope = _rpc_result(req_id, event)
                return envelope, _stream(envelope)
            return _rpc_result(req_id, {"task": _as_v1(task)} if is_v1 else task), None
        if method in _GET_METHODS:
            task = await asyncio.to_thread(_task_for, config.get_supabase(), caller, persona, params)
            return _rpc_result(req_id, _as_v1(task) if is_v1 else task), None
        # Only a verified caller is routed here for these; the public and peer lanes keep their old refusal below.
        if method in _RESUBSCRIBE_METHODS and caller.lane == agent_peers.VERIFIED:
            task = await asyncio.to_thread(_task_for, config.get_supabase(), caller, persona, params)
            envelope = _rpc_result(req_id, {"task": _as_v1(task)} if is_v1 else task)
            return envelope, _stream(envelope)
        if method in _PUSH_METHODS and caller.lane == agent_peers.VERIFIED:
            await asyncio.to_thread(_task_for, config.get_supabase(), caller, persona, {"id": _task_id_in(method, params)})
            raise _Refused(
                A2A_UNSUPPORTED_OPERATION,
                "This lane sends no push notifications. Its tasks end in the answer; read one again with tasks/get.",
                "unsupported_operation",
            )
        if method in _CANCEL_METHODS:
            task = await asyncio.to_thread(_task_for, config.get_supabase(), caller, persona, params)
            state = task["status"]["state"]
            if state in TERMINAL_STATES:
                raise _Refused(A2A_TASK_NOT_CANCELABLE, f"The task is already {state}.", "not_cancelable")
            raise _Refused(A2A_TASK_NOT_CANCELABLE, "Tasks on this lane run to the end.", "not_cancelable")
        raise _Refused(
            A2A_UNSUPPORTED_OPERATION,
            f"{method} is offered to agents with a Concordium badge only.",
            "unsupported_operation",
        )
    except _Refused as refused:
        return _rpc_error(req_id, refused.code, refused.message, refused.reason, is_v1), None
    except Exception as error:
        logger.exception("[a2a-open] %s from the %s lane crashed", method, caller.lane)
        return _rpc_error(req_id, RPC_INTERNAL_ERROR, COULD_NOT_TAKE_MESSAGE, "internal_error", is_v1), None
