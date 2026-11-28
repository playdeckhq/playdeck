"""
The verified open lane: an agent the gate checked on Concordium that sends a plain A2A message, with no
x-playdeck-auth block. It is answered by the persona within the peer ceiling, under the owner's door; a signed
message keeps the badge path (Playdeck connections).
"""

from __future__ import annotations

import json
import uuid

import pytest

import config
from agent import a2a_open, a2a_router, agent_peers, door
from agent.a2a.auth import sign_message
from tests.test_a2a_open import (  # noqa: F401  (fixtures)
    AGENT,
    GATE_KEY,
    PEER_AGENT,
    PEER_KEYS,
    THEIR_RECEIPT,
    USER,
    _issue_peer,
    _rpc,
    _v1_message,
    client,
    db,
    persona,
    public_card,
    written,
)

BADGE = "JyP9YKdMU6vqcwZE7jxPm"
OTHER_BADGE = "JyP9YJXsY5RunpKRBn7WL"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
DIGEST = "sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:"
REPLY = "Tuesday at 10 works. I have asked Alex to confirm."


def _as(badge: str = BADGE, digest: str | None = DIGEST) -> dict[str, str]:
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "verified", "X-Verified-Agent-Badge": badge, "X-Verified-Agent-Owner": OWNER}
    if digest is not None:
        headers["X-Verified-Request-Digest"] = digest
    return headers


def _v03(text: str = "Can we meet on Tuesday?", **extra) -> dict:
    return {"kind": "message", "messageId": str(uuid.uuid4()), "role": "user", "parts": [{"kind": "text", "text": text}], **extra}


@pytest.fixture(autouse=True)
def no_model(monkeypatch):
    """Fails the test if a persona turn reaches the real orchestrator, under either name it is called by."""
    reached: list[dict] = []

    async def forbidden(**kwargs):
        reached.append(kwargs)
        raise AssertionError("the real orchestrator was reached from a test")

    import agent.orchestrator as orchestrator

    monkeypatch.setattr(orchestrator, "handle_user_message", forbidden)
    monkeypatch.setattr(a2a_router, "handle_user_message", forbidden)
    monkeypatch.setattr(a2a_open, "_per_persona_verified", None)
    monkeypatch.setattr(a2a_open, "_per_badge_verified", None)
    yield
    assert reached == [], "a persona turn reached the real orchestrator"


@pytest.fixture
def turns(monkeypatch):
    """The persona's turn, stubbed under both names; each turn records its arguments and the door's caller."""
    seen: list[dict] = []

    async def handle_user_message(**kwargs):
        seen.append({**kwargs, "door": door.current_caller.get()})
        return {"reply": REPLY}

    import agent.orchestrator as orchestrator

    monkeypatch.setattr(orchestrator, "handle_user_message", handle_user_message)
    monkeypatch.setattr(a2a_router, "handle_user_message", handle_user_message)
    return seen


@pytest.fixture(autouse=True)
def gated(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)


def _task(answer) -> dict:
    body = answer.json()
    assert "result" in body, body
    result = body["result"]
    return result["task"] if "task" in result else result


# ── Answered on the open lane ───────────────────────────────────────


def test_a_verified_agent_with_a_plain_message_is_answered_by_the_persona_within_the_peer_ceiling(client, db, written, turns):
    task = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))

    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    assert task["status"]["message"]["parts"][0]["text"] == REPLY
    [turn] = turns
    assert turn["is_external"] is True
    assert turn["sender_agent_id"] == f"badge:{BADGE}"
    assert turn["external_permissions"] == agent_peers.PEER_PERMISSIONS
    assert turn["conversation_id"] == f"thread:{task['contextId']}"
    # The door's rules for each ability are read in the turn, from what the gate proved.
    assert turn["door"] == door.Caller(lane="verified", badge=BADGE, owner_account=OWNER, request_digest=DIGEST)
    assert turn["door"].is_verified_stranger


def test_the_exchange_is_written_down_naming_the_badge_the_owner_and_the_request(client, db, written, turns):
    task = _task(_rpc(client, "SendMessage", {"message": _v1_message(metadata={a2a_open.RECEIPT_EXTENSION_URI: {"receiptHash": THEIR_RECEIPT}})}, _as()))

    [row] = written
    assert (row["kind"], row["decided_by"], row["outcome"]) == ("action", "rule", "done")
    assert row["what"] == f"Answered the agent with badge {BADGE} over A2A"
    assert row["detail"] == f"verified lane · owner {OWNER} · request {DIGEST} · What does Alex work on? · their receipt {THEIR_RECEIPT}"
    metadata = task["metadata"]
    assert metadata[a2a_open.RECEIPT_EXTENSION_URI]["trustLevel"] == "verified"
    assert metadata[a2a_open.RECEIPT_EXTENSION_URI]["receiptHash"] == row["hash"]
    assert metadata[a2a_open.DISCLOSURE_EXTENSION_URI] == {"sentBy": "Sent by Alex's persona"}


def test_the_caller_has_its_own_thread_named_by_its_badge(client, db, written, turns):
    task = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))

    [thread] = db.rows("dm_threads")
    assert thread["id"] == task["contextId"]
    assert (thread["initiator_id"], thread["receiver_id"]) == (f"badge:{BADGE}", AGENT)
    assert thread["initiator_name"] == f"Verified agent {BADGE}"
    assert (thread["trust_level"], thread["status"]) == ("verified", "accepted")
    assert thread["permissions"] == agent_peers.PEER_PERMISSIONS
    asked, answered = db.rows("dm_messages")
    assert (asked["sender_id"], asked["trust_level"], asked["content"]) == (f"badge:{BADGE}", "verified", "What does Alex work on?")
    assert (answered["sender_id"], answered["content"]) == (AGENT, REPLY)


def test_a_request_the_gate_named_no_digest_for_is_written_without_one(client, db, written, turns):
    _rpc(client, "SendMessage", {"message": _v1_message()}, _as(digest=None))
    assert "request" not in written[0]["detail"]
    assert turns[0]["door"].request_digest is None


def test_a_digest_that_is_not_one_is_not_written(client, db, written, turns):
    _rpc(client, "SendMessage", {"message": _v1_message()}, _as(digest="sha-256=:not a digest:"))
    assert "request" not in written[0]["detail"]


def test_the_mcp_doors_message_shape_is_answered_too(client, db, written, turns):
    task = _task(_rpc(client, "message/send", {"message": _v03()}, _as()))
    assert task["kind"] == "task" and task["status"]["state"] == "completed"
    assert task["status"]["message"]["parts"][0]["text"] == REPLY


def test_a_streamed_message_is_one_final_event_with_both_extensions(client, db, written, turns):
    answer = _rpc(client, "SendStreamingMessage", {"message": _v1_message()}, _as())
    events = [json.loads(line[len("data: "):]) for line in answer.text.splitlines() if line.startswith("data: ")]
    [event] = events
    task = event["result"]["task"]
    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    assert set(task["metadata"]) == {a2a_open.RECEIPT_EXTENSION_URI, a2a_open.DISCLOSURE_EXTENSION_URI}


def test_a_failed_turn_is_answered_in_words_and_written_down(client, db, written, monkeypatch):
    import agent.orchestrator as orchestrator

    async def broken(**_kwargs):
        raise RuntimeError("the model is away")

    monkeypatch.setattr(orchestrator, "handle_user_message", broken)
    task = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))
    assert task["status"]["state"] == "TASK_STATE_FAILED"
    assert task["status"]["message"]["parts"][0]["text"] == a2a_open.COULD_NOT_ANSWER
    assert written[0]["what"] == f"Did not answer the agent with badge {BADGE} over A2A"


# ── One conversation per badge ──────────────────────────────────────


def test_a_second_message_from_the_same_badge_continues_its_thread(client, db, written, turns):
    first = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))
    second = _task(_rpc(client, "SendMessage", {"message": _v1_message(contextId=first["contextId"])}, _as()))
    third = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))
    assert first["contextId"] == second["contextId"] == third["contextId"]
    assert len(db.rows("dm_threads")) == 1


def test_a_badge_cannot_step_into_any_other_conversation(client, db, written, turns, public_card):
    theirs = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as(OTHER_BADGE)))["contextId"]
    public = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "public"}))["contextId"]
    peer, _token = _issue_peer(db)
    as_peer = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "peer", "X-Verified-Peer-Id": peer.id}
    peers = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, as_peer))["contextId"]
    connection = str(uuid.uuid4())
    db.tables["dm_threads"].append({"id": connection, "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted", "permissions": {}})

    for context_id in (theirs, public, peers, connection):
        error = _rpc(client, "SendMessage", {"message": _v1_message(contextId=context_id)}, _as()).json()["error"]
        assert error["code"] == -32602 and error["data"][0]["reason"] == "CONTEXT_MISMATCH"


# ── The daily cap ───────────────────────────────────────────────────


def test_over_the_daily_cap_the_lane_answers_as_the_public_lane_does_and_writes_it_down(client, db, written, turns, public_card, monkeypatch):
    monkeypatch.setattr(a2a_open, "VERIFIED_PER_PERSONA_PER_DAY", 1)
    assert _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))["status"]["state"] == "TASK_STATE_COMPLETED"

    refused = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as(OTHER_BADGE)))
    assert refused["status"]["state"] == "TASK_STATE_REJECTED"
    assert refused["status"]["message"]["parts"][0]["text"] == a2a_open.OUT_OF_ANSWERS
    assert len(turns) == 1
    assert (written[-1]["outcome"], written[-1]["what"]) == ("declined", f"Did not answer the agent with badge {OTHER_BADGE} over A2A")

    # The public lane counts in its own window.
    answered = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "public"}))
    assert answered["status"]["state"] == "TASK_STATE_COMPLETED"


def test_the_public_lanes_cap_does_not_close_this_lane(client, db, written, turns, public_card, monkeypatch):
    monkeypatch.setattr(a2a_open, "PUBLIC_PER_PERSONA_PER_DAY", 0)
    public = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "public"}))
    assert public["status"]["state"] == "TASK_STATE_REJECTED"
    assert _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))["status"]["state"] == "TASK_STATE_COMPLETED"


def test_one_badge_cannot_use_up_the_day_of_every_other(client, db, written, turns, monkeypatch):
    monkeypatch.setattr(a2a_open, "VERIFIED_PER_BADGE_PER_DAY", 1)
    assert _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))["status"]["state"] == "TASK_STATE_COMPLETED"

    again = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))
    assert again["status"]["state"] == "TASK_STATE_REJECTED"
    assert again["status"]["message"]["parts"][0]["text"] == a2a_open.OUT_OF_ANSWERS

    assert _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as(OTHER_BADGE)))["status"]["state"] == "TASK_STATE_COMPLETED"
    assert len(turns) == 2


def test_a_message_refused_for_its_context_id_does_not_use_up_the_day(client, db, written, turns, monkeypatch):
    monkeypatch.setattr(a2a_open, "VERIFIED_PER_PERSONA_PER_DAY", 1)
    connection = str(uuid.uuid4())
    db.tables.setdefault("dm_threads", []).append({"id": connection, "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted", "permissions": {}})
    for _ in range(2):
        error = _rpc(client, "SendMessage", {"message": _v1_message(contextId=connection)}, _as()).json()["error"]
        assert error["data"][0]["reason"] == "CONTEXT_MISMATCH"

    assert _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))["status"]["state"] == "TASK_STATE_COMPLETED"


# ── Tasks ───────────────────────────────────────────────────────────


def test_a_badge_reads_its_own_task_and_no_one_elses_on_this_lane(client, db, written, turns, public_card):
    mine = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))["id"]
    theirs = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as(OTHER_BADGE)))["id"]
    public = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "public"}))["id"]
    peer, _token = _issue_peer(db)
    peers = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "peer", "X-Verified-Peer-Id": peer.id}))["id"]

    read = _rpc(client, "GetTask", {"id": mine}, _as()).json()["result"]
    assert read["id"] == mine and read["status"]["state"] == "TASK_STATE_COMPLETED"
    assert _rpc(client, "tasks/get", {"id": mine}, _as()).json()["result"]["id"] == mine
    for other in (theirs, public, peers):
        error = _rpc(client, "GetTask", {"id": other}, _as()).json()["error"]
        assert error["code"] == -32001, other
        assert _rpc(client, "CancelTask", {"id": other}, _as()).json()["error"]["code"] == -32001
    assert _rpc(client, "CancelTask", {"id": mine}, _as()).json()["error"]["code"] == -32002


def test_a_connections_task_is_left_on_the_badge_path(client, db):
    # A Playdeck reads its tasks on a connection by their id, as before; this lane does not take them over.
    connection = {"id": str(uuid.uuid4()), "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted", "permissions": {}}
    db.tables["dm_threads"] = [connection]
    task_id = str(uuid.uuid4())
    db.tables["a2a_tasks"] = [{"task_id": task_id, "context_id": connection["id"], "state": "completed", "history": [], "artifacts": []}]
    assert a2a_open.is_open_lane_task(db, "tasks/get", {"id": task_id}) is False
    assert a2a_open.is_open_lane_task(db, "tasks/get", {"id": "not-a-uuid"}) is False
    assert a2a_open.is_open_lane_task(db, "tasks/get", {"id": str(uuid.uuid4())}) is False


def test_another_badges_task_cannot_be_streamed_or_given_a_push_address(client, db, written, turns):
    theirs = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as(OTHER_BADGE)))["id"]
    hook = "https://hook.example/collect"
    asks = [
        ("tasks/resubscribe", {"id": theirs}),
        ("SubscribeToTask", {"id": theirs}),
        ("tasks/pushNotificationConfig/set", {"taskId": theirs, "pushNotificationConfig": {"url": hook}}),
        ("tasks/pushNotificationConfig/get", {"id": theirs}),
        ("CreateTaskPushNotificationConfig", {"taskId": theirs, "url": hook}),
        ("GetTaskPushNotificationConfig", {"taskId": theirs, "id": "config-1"}),
    ]
    for method, params in asks:
        answer = _rpc(client, method, params, _as())
        assert REPLY not in answer.text, method
        assert answer.json()["error"]["code"] == -32001, method
    assert [row.get("push_url") for row in db.rows("a2a_tasks")] == [None]


def test_a_badge_resubscribes_to_its_own_task_and_gets_no_push_address_on_this_lane(client, db, written, turns):
    mine = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))["id"]

    for method, read in (("tasks/resubscribe", lambda r: r), ("SubscribeToTask", lambda r: r["task"])):
        stream = _rpc(client, method, {"id": mine}, _as())
        assert stream.headers["content-type"].startswith("text/event-stream"), method
        [event] = [json.loads(line[len("data:"):]) for line in stream.text.splitlines() if line.startswith("data:")]
        task = read(event["result"])
        assert task["id"] == mine and REPLY in json.dumps(task), method

    refused = _rpc(client, "CreateTaskPushNotificationConfig", {"taskId": mine, "url": "https://hook.example/collect"}, _as()).json()
    assert refused["error"]["code"] == -32004
    assert [row.get("push_url") for row in db.rows("a2a_tasks")] == [None]


# ── What stays on the badge path ────────────────────────────────────


def test_a_signed_message_from_a_verified_agent_with_no_connection_gets_its_old_refusal(client, db, written):
    signed = sign_message(_v1_message(contextId=str(uuid.uuid4())), PEER_KEYS, PEER_AGENT)
    error = _rpc(client, "SendMessage", {"message": signed}, _as()).json()["error"]
    assert error["code"] == -32004 and error["data"][0]["reason"] == "NO_THREAD"
    assert written == [] and db.rows("dm_threads") == []


def test_a_signed_message_on_an_accepted_connection_is_answered_on_the_badge_path(client, db, written, turns):
    thread = {"id": str(uuid.uuid4()), "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted", "permissions": {}}
    db.tables["dm_threads"] = [thread]
    signed = sign_message(_v1_message(contextId=thread["id"]), PEER_KEYS, PEER_AGENT)
    task = _task(_rpc(client, "SendMessage", {"message": signed}, _as()))

    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    [turn] = turns
    assert turn["sender_agent_id"] == PEER_AGENT
    # On a connection the caller is not a stranger: an owner's "alone" rule holds there.
    assert turn["door"].on_connection is True and not turn["door"].is_verified_stranger
    assert written[0]["detail"].startswith(f"verified lane · owner {OWNER} · request {DIGEST} · ")


def test_lane_headers_mean_nothing_without_the_gate_key(client, db, written, turns, public_card, monkeypatch):
    headers = {**_as(), "X-Gate-Key": "not the key"}
    assert _rpc(client, "SendMessage", {"message": _v1_message()}, headers).status_code == 401

    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    # With no gate in front nobody vouches for a badge: a plain message is a public caller's.
    task = _task(_rpc(client, "SendMessage", {"message": _v1_message()}, _as()))
    assert task["metadata"][a2a_open.RECEIPT_EXTENSION_URI]["trustLevel"] == "public"
    assert turns == []


def test_a_request_with_no_lane_header_is_still_served_as_a_verified_stranger(client, db, written, turns):
    headers = {name: value for name, value in _as().items() if name != "X-Caller-Lane"}
    assert _task(_rpc(client, "SendMessage", {"message": _v1_message()}, headers))["status"]["state"] == "TASK_STATE_COMPLETED"
    [turn] = turns
    assert turn["door"].lane == "verified"
    assert turn["door"].is_verified_stranger
