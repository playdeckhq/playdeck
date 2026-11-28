"""The badge path keeps the card's two promises: every answer carries its receipt and says whose persona sent it."""

from __future__ import annotations

import asyncio
import contextvars
import copy
import json
import uuid

import pytest

import config
from agent import a2a_open, a2a_router
from agent.a2a.auth import PlaydeckAuthError, sign_message, verify_message
from tests.test_a2a_open import (  # noqa: F401  (pytest fixtures, used by name)
    AGENT,
    GATE_KEY,
    PEER_AGENT,
    PEER_KEYS,
    THEIR_RECEIPT,
    USER,
    _rpc,
    client,
    db,
    persona,
    written,
)

GATE_HEADERS = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "verified", "X-Verified-Agent-Badge": "JyP9YKdMU6vqcwZE7jxPm", "X-Verified-Agent-Owner": "3fNm7dtiVA"}
BOTH = [a2a_open.RECEIPT_EXTENSION_URI, a2a_open.DISCLOSURE_EXTENSION_URI]


@pytest.fixture
def connection(db, monkeypatch):
    """An accepted connection between the calling agent and the persona, behind the gate."""
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    thread = {"id": str(uuid.uuid4()), "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted", "permissions": {}}
    db.tables["dm_threads"] = [thread]
    return thread


@pytest.fixture
def answers(monkeypatch):
    """What the persona answers, set per test. The router holds its own reference to the handler."""
    said: dict = {"reply": {"reply": "Thursday at 10 works."}}

    async def handle_user_message(**_kwargs):
        if isinstance(said["reply"], Exception):
            raise said["reply"]
        return said["reply"]

    monkeypatch.setattr(a2a_router, "handle_user_message", handle_user_message)
    return said


def _signed(context_id: str, metadata: dict | None = None) -> dict:
    message = {
        "kind": "message",
        "messageId": str(uuid.uuid4()),
        "role": "user",
        "parts": [{"kind": "text", "text": "Is Thursday at 10 still good?"}],
        "contextId": context_id,
        **({"metadata": metadata} if metadata else {}),
    }
    return sign_message(message, PEER_KEYS, PEER_AGENT)


def _send(client, thread, metadata=None) -> dict:
    return _rpc(client, "message/send", {"message": _signed(thread["id"], metadata)}, GATE_HEADERS).json()["result"]


def _assert_carries_the_receipt_written(metadata: dict, row: dict) -> None:
    assert metadata[a2a_open.RECEIPT_EXTENSION_URI] == {
        "trustLevel": "verified",
        "receiptHash": row["hash"],
        "prevHash": row["prev_hash"],
        "verifyUrl": f"https://app.example/verify/{USER}",
    }
    assert metadata[a2a_open.DISCLOSURE_EXTENSION_URI] == {"sentBy": "Sent by Alex's persona"}


def test_a_verified_answer_carries_its_receipt_and_who_sent_it(client, connection, written, answers):
    task = _send(client, connection)

    [row] = written
    assert row["kind"] == "action" and row["outcome"] == "done"
    assert row["detail"].startswith("verified lane")
    reply = task["status"]["message"]
    _assert_carries_the_receipt_written(reply["metadata"], row)
    assert reply["extensions"] == BOTH
    _assert_carries_the_receipt_written(task["metadata"], row)


def test_their_receipt_is_written_into_ours(client, connection, written, answers):
    _send(client, connection, {a2a_open.RECEIPT_EXTENSION_URI: {"receiptHash": THEIR_RECEIPT}})

    [row] = written
    assert f"their receipt {THEIR_RECEIPT}" in row["detail"]


@pytest.mark.parametrize(
    ("said", "state", "outcome"),
    [
        ({"reply": "Thursday at 10 works."}, "completed", "done"),
        (RuntimeError("the model is down"), "failed", "failed"),
        ({"reply": "Which Thursday?", "interruption": "input-required"}, "input-required", "done"),
        ({"reply": "Alex has to sign in first.", "interruption": "auth-required"}, "auth-required", "done"),
    ],
)
def test_every_state_the_badge_path_returns_carries_both(client, connection, written, answers, said, state, outcome):
    answers["reply"] = said
    task = _send(client, connection)

    assert task["status"]["state"] == state
    [row] = written
    assert row["outcome"] == outcome
    _assert_carries_the_receipt_written(task["status"]["message"]["metadata"], row)


def test_the_extension_data_is_inside_the_signature(client, connection, written, answers):
    reply = _send(client, connection)["status"]["message"]

    assert verify_message(copy.deepcopy(reply), mode="strict")["signed"] is True
    tampered = copy.deepcopy(reply)
    tampered["metadata"][a2a_open.RECEIPT_EXTENSION_URI]["receiptHash"] = THEIR_RECEIPT
    with pytest.raises(PlaydeckAuthError) as refused:
        verify_message(tampered, mode="strict")
    assert refused.value.reason == "bad_signature"


def test_a_v1_answer_carries_both(client, connection, written, answers):
    message = sign_message(
        {"messageId": str(uuid.uuid4()), "role": "ROLE_USER", "parts": [{"text": "Is Thursday at 10 still good?"}], "contextId": connection["id"]},
        PEER_KEYS,
        PEER_AGENT,
    )
    task = _rpc(client, "SendMessage", {"message": message}, GATE_HEADERS).json()["result"]["task"]

    [row] = written
    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    _assert_carries_the_receipt_written(task["status"]["message"]["metadata"], row)
    _assert_carries_the_receipt_written(task["metadata"], row)
    assert verify_message(copy.deepcopy(task["status"]["message"]), mode="strict")["signed"] is True


def test_a_stream_ends_with_both(client, connection, written, answers):
    body = {"jsonrpc": "2.0", "id": 1, "method": "message/stream", "params": {"message": _signed(connection["id"])}}
    with client.stream("POST", f"/api/persona/{USER}/a2a/v1", json=body, headers=GATE_HEADERS) as response:
        events = [json.loads(line[len("data: "):]) for line in response.iter_lines() if line.startswith("data: ")]

    final = events[-1]["result"]
    assert final["kind"] == "status-update" and final["final"] is True
    [row] = written
    _assert_carries_the_receipt_written(final["status"]["message"]["metadata"], row)


def test_a_push_carries_both(client, connection, written, answers, monkeypatch):
    """Answered in the background, the result reaches the caller by push only."""
    scheduled: list[tuple[contextvars.Context, object]] = []
    pushed: list[dict] = []

    # Each background coroutine runs later, in the context it was scheduled from, as asyncio.create_task would run it.
    monkeypatch.setattr(a2a_router, "_track_push_task", lambda coro: scheduled.append((contextvars.copy_context(), coro)))

    async def deliver(_user_id, _task_id, _url, _token, event):
        pushed.append(event)

    monkeypatch.setattr(a2a_router, "_deliver_push_for_task", deliver)
    params = {"message": _signed(connection["id"]), "configuration": {"pushNotificationConfig": {"url": "https://caller.example/push"}}}
    task = _rpc(client, "message/send", params, GATE_HEADERS).json()["result"]
    assert task["status"]["state"] == "working"

    while scheduled:
        context, coro = scheduled.pop(0)
        context.run(asyncio.run, coro)

    [event] = pushed
    [row] = written
    assert event["status"]["state"] == "completed"
    _assert_carries_the_receipt_written(event["status"]["message"]["metadata"], row)
