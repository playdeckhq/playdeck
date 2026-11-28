"""Agents talk to agents: the open lanes into a persona, messages out to any A2A agent, and the receipt extension."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import socket
import uuid
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import config
from agent import a2a_open, a2a_outbound, a2a_router, agent_peers, public_answer, public_share, receipts
from agent.a2a import card, open_client
from agent.a2a.auth import _entity_id_prefix, sign_message
from agent.a2a.card_signature import signing_view, verify_card
from agent.concordium import gate, identity, pricing, registration
from agent.playdeck_identity import keypair_from_seed
from api import agent_peers as peers_api
from api.auth import get_current_user
from mcp.tools import a2a_open as a2a_tool
from services import vault_client

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
DEVELOPER_SEED = bytes(range(32))
GATE_KEY = "test-gate-key"
PERSONA = {
    "user_id": USER,
    "derivation_index": 7,
    "name": "Alex",
    "description": "Books meetings for Alex.",
    "capabilities": ["calendar"],
    "profile": {},
    "active": True,
}
KEYPAIR = keypair_from_seed(card._derive_agent_keypair(DEVELOPER_SEED, 7)[0])
AGENT = f"zns:{_entity_id_prefix(KEYPAIR.public_key_string)}"
PEER_KEYS = keypair_from_seed(bytes([9] * 32))
PEER_AGENT = f"zns:{_entity_id_prefix(PEER_KEYS.public_key_string)}"
THEIR_RECEIPT = "ab" * 32


# ── A database in memory ────────────────────────────────────────────


class _Query:
    def __init__(self, db: "FakeDB", name: str):
        self.db, self.name = db, name
        self.filters: list = []
        self.action = "select"
        self.payload = None
        self.limit_to = None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, column, value):
        self.filters.append(lambda row: row.get(column) == value)
        return self

    def is_(self, column, value):
        assert value == "null"
        self.filters.append(lambda row: row.get(column) is None)
        return self

    def in_(self, column, values):
        self.filters.append(lambda row: row.get(column) in values)
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, count):
        self.limit_to = count
        return self

    def insert(self, row):
        self.action, self.payload = "insert", row
        return self

    def update(self, changes):
        self.action, self.payload = "update", changes
        return self

    def execute(self):
        rows = self.db.tables.setdefault(self.name, [])
        if self.action == "insert":
            missing = self.db.missing_columns.get(self.name, set()) & set(self.payload)
            if missing:
                raise _ApiError("PGRST204", f"Could not find the '{sorted(missing)[0]}' column")
            row = {"id": str(uuid.uuid4()), "created_at": "2026-11-21T06:00:00Z", **copy.deepcopy(self.payload)}
            if self.name == "dm_threads":
                self.db.enforce_one_thread_per_pair(rows, row)
            rows.append(row)
            return SimpleNamespace(data=[copy.deepcopy(row)])
        matched = [row for row in rows if all(test(row) for test in self.filters)]
        if self.action == "update":
            for row in matched:
                row.update(copy.deepcopy(self.payload))
        if self.limit_to is not None:
            matched = matched[: self.limit_to]
        return SimpleNamespace(data=copy.deepcopy(matched))


class _ApiError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class FakeDB:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.missing_columns: dict[str, set[str]] = {}
        # A thread another request writes between our read and our insert, to stage the race.
        self.rival_thread: dict | None = None

    def enforce_one_thread_per_pair(self, rows: list[dict], row: dict) -> None:
        """UNIQUE("initiator_id","receiver_id") on dm_threads (persona migration 0000), as postgrest reports it."""
        if self.rival_thread is not None:
            rows.append(self.rival_thread)
            self.rival_thread = None
        pair = (row.get("initiator_id"), row.get("receiver_id"))
        if any((other.get("initiator_id"), other.get("receiver_id")) == pair for other in rows):
            raise APIError({"code": "23505", "message": 'duplicate key value violates unique constraint "dm_threads_initiator_id_receiver_id_key"'})

    def table(self, name):
        return _Query(self, name)

    def rows(self, name):
        return self.tables.get(name, [])


@pytest.fixture
def db(monkeypatch):
    fake = FakeDB()
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    monkeypatch.setattr(a2a_router, "_get_supabase", lambda: fake)
    monkeypatch.setattr(config, "FRONTEND_URL", "https://app.example")
    return fake


@pytest.fixture
def persona(monkeypatch, db):
    monkeypatch.setattr(config, "PLAYDECK_WEBHOOK_BASE_URL", "https://api.example")
    monkeypatch.setattr(card, "active_persona", lambda uid: {**PERSONA, "agent_id": AGENT} if uid == USER else None)
    monkeypatch.setattr(card, "_load_developer_seed", lambda: DEVELOPER_SEED)
    monkeypatch.setattr(identity, "of_user", lambda uid: None)
    monkeypatch.setattr(registration, "is_switched_off", lambda uid: False)
    monkeypatch.setattr(pricing, "price_of", lambda uid: None)
    monkeypatch.setattr(vault_client, "configured", lambda: True)
    monkeypatch.setattr(a2a_router, "get_persona_status", lambda uid: {"deployed": uid == USER, "agent_id": AGENT, "name": "Alex"})
    monkeypatch.setattr(a2a_router, "_persona_keypair", lambda uid: (KEYPAIR, AGENT))
    # A fresh daily cap for every test.
    monkeypatch.setattr(a2a_open, "_per_persona_public", None)


@pytest.fixture
def written(monkeypatch):
    """Receipts as the chain would hold them: each one numbered, with a hash."""
    rows: list[dict] = []

    def write(user_id, **fields):
        previous = rows[-1]["hash"] if rows else receipts.CHAIN_START
        row = {"user_id": user_id, **fields, "prev_hash": previous, "hash": hashlib.sha256(f"{len(rows)}{fields}".encode()).hexdigest()}
        rows.append(row)
        return row

    monkeypatch.setattr(receipts, "write", write)
    monkeypatch.setattr(receipts, "record", write)
    return rows


@pytest.fixture
def public_card(monkeypatch):
    """The owner lets anyone ask, and the model answers from what they shared."""
    asked: list[str] = []
    monkeypatch.setattr(public_share, "open_persona", lambda uid: ({"user_id": uid, "name": "Alex"}, {"enabled": True}) if uid == USER else None)

    def answer(_row, _choice, question):
        asked.append(question)
        return {"answer": "Alex designs payment systems.", "sources": []}

    monkeypatch.setattr(public_answer, "answer", answer)
    return asked


@pytest.fixture
def no_persona_turns(monkeypatch):
    """The persona itself must not run: any call to it fails the test."""
    import agent.orchestrator as orchestrator

    async def forbidden(**_kwargs):
        raise AssertionError("the persona was asked to act for a public caller")

    monkeypatch.setattr(orchestrator, "handle_user_message", forbidden)
    monkeypatch.setattr(a2a_router, "handle_user_message", forbidden)


@pytest.fixture
def client(persona):
    app = FastAPI()
    app.include_router(a2a_router.router, prefix="/api/persona")
    app.include_router(peers_api.gate_router, prefix="/api/persona")
    app.include_router(peers_api.router, prefix="/api/agent-peers")
    app.dependency_overrides[get_current_user] = lambda: {"id": USER}
    return TestClient(app)


def _rpc(client, method, params, headers=None):
    body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    return client.post(f"/api/persona/{USER}/a2a/v1", json=body, headers=headers or {})


def _v1_message(text="What does Alex work on?", **extra):
    return {"messageId": str(uuid.uuid4()), "role": "ROLE_USER", "parts": [{"text": text}], **extra}


def _issue_peer(db, name="Sam's agent", permissions=None):
    peer, token = agent_peers.create(USER, name, permissions=permissions)
    return peer, token


# ── The card ────────────────────────────────────────────────────────


def test_card_lets_standard_clients_call_and_names_the_new_extensions(persona):
    signed = card.build_persona_card_v3(USER)
    extensions = {e["uri"]: e for e in signed["capabilities"]["extensions"]}

    assert extensions["https://www.playdeck.co/a2a/extensions/x-playdeck-auth/v1"]["required"] is False
    assert extensions[a2a_open.RECEIPT_EXTENSION_URI]["required"] is False
    assert extensions[a2a_open.DISCLOSURE_EXTENSION_URI]["required"] is False
    assert signed["securitySchemes"]["peerToken"]["type"] == "http"
    assert signed["securitySchemes"]["peerToken"]["scheme"] == "bearer"
    # A token is offered, never demanded.
    assert "securityRequirements" not in signed and "security" not in signed


def test_card_signature_covers_the_scheme_as_a_v1_reader_holds_it(persona):
    signed = card.build_persona_card_v3(USER)
    assert verify_card(signed, KEYPAIR.public_key_string)
    assert signing_view(signed)["securitySchemes"] == {
        "peerToken": {"httpAuthSecurityScheme": {"scheme": "bearer", "description": signed["securitySchemes"]["peerToken"]["description"]}}
    }
    tampered = copy.deepcopy(signed)
    tampered["securitySchemes"]["peerToken"]["scheme"] = "basic"
    assert not verify_card(tampered, KEYPAIR.public_key_string)


# ── What the gateway says about a caller ────────────────────────────


def _request(headers):
    return SimpleNamespace(headers=headers)


def test_the_gateway_names_each_lane(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    public = gate.inbound(_request({"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "public"}))
    assert public == gate.Inbound(lane="public")

    peer = gate.inbound(_request({"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "peer", "X-Verified-Peer-Id": "p1", "X-Verified-Peer-Name": "Sam%E2%80%99s%20agent"}))
    assert (peer.lane, peer.peer_id, peer.peer_name) == ("peer", "p1", "Sam’s agent")

    verified = gate.inbound(_request({"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "verified", "X-Verified-Agent-Badge": "b", "X-Verified-Agent-Owner": "o"}))
    assert verified.lane == "verified" and verified.agent.badge == "b"


def test_a_lane_is_only_believed_from_the_gateway(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    with pytest.raises(Exception) as refused:
        gate.inbound(_request({"X-Gate-Key": "guessed", "X-Caller-Lane": "public"}))
    assert refused.value.status_code == 401
    # Without a lane the badge rule applies, as it always did.
    with pytest.raises(Exception) as no_badge:
        gate.inbound(_request({"X-Gate-Key": GATE_KEY}))
    assert no_badge.value.status_code == 502


def test_with_no_gateway_nobody_vouches_for_a_lane(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    assert gate.inbound(_request({"X-Caller-Lane": "peer", "X-Verified-Peer-Id": "p1"})) is None


# ── The public lane ─────────────────────────────────────────────────


def test_a_public_caller_is_answered_from_the_public_card_only(client, db, written, public_card, no_persona_turns):
    context = str(uuid.uuid4())
    message = _v1_message(contextId=context, metadata={a2a_open.RECEIPT_EXTENSION_URI: {"receiptHash": THEIR_RECEIPT}})
    answer = _rpc(client, "SendMessage", {"message": message}).json()

    task = answer["result"]["task"]
    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    assert task["contextId"] == context
    assert task["artifacts"][0]["parts"] == [{"text": "Alex designs payment systems."}]
    ours = task["metadata"][a2a_open.RECEIPT_EXTENSION_URI]
    assert ours["trustLevel"] == "public"
    assert ours["receiptHash"] == written[-1]["hash"]
    assert ours["verifyUrl"] == f"https://app.example/verify/{USER}"
    assert task["metadata"][a2a_open.DISCLOSURE_EXTENSION_URI] == {"sentBy": "Sent by Alex's persona"}
    assert public_card == ["What does Alex work on?"]

    # Our receipt names theirs, so the two chains point at each other.
    assert written[-1]["what"] == "Answered an agent with no credentials over A2A"
    assert THEIR_RECEIPT in written[-1]["detail"] and written[-1]["detail"].startswith("public lane")

    thread = db.rows("dm_threads")[0]
    assert (thread["id"], thread["initiator_id"], thread["receiver_id"], thread["trust_level"]) == (context, "public", AGENT, "public")
    inbound, reply = db.rows("dm_messages")
    assert (inbound["sender_id"], inbound["trust_level"]) == ("public", "public")
    assert reply["sender_id"] == AGENT and "trust_level" not in reply


def test_the_v03_method_is_answered_the_same_way(client, written, public_card, no_persona_turns):
    message = {"kind": "message", "messageId": "m1", "role": "user", "parts": [{"kind": "text", "text": "Hi"}]}
    task = _rpc(client, "message/send", {"message": message}).json()["result"]
    assert task["kind"] == "task" and task["status"]["state"] == "completed"
    assert task["status"]["message"]["parts"] == [{"kind": "text", "text": "Alex designs payment systems."}]


def test_a_public_question_the_card_cannot_answer_is_recorded_as_not_answered(client, written, public_card, monkeypatch, no_persona_turns):
    monkeypatch.setattr(public_answer, "answer", lambda _row, _choice, _question: {"answer": public_answer.REFUSAL, "sources": []})
    task = _rpc(client, "SendMessage", {"message": _v1_message()}).json()["result"]["task"]
    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    assert (written[-1]["outcome"], written[-1]["what"]) == ("declined", "Did not answer an agent with no credentials over A2A")


def test_a_public_caller_is_turned_down_when_the_owner_shares_nothing(client, written, monkeypatch, no_persona_turns):
    monkeypatch.setattr(public_share, "open_persona", lambda uid: None)
    task = _rpc(client, "SendMessage", {"message": _v1_message()}).json()["result"]["task"]
    assert task["status"]["state"] == "TASK_STATE_REJECTED"
    assert task["status"]["message"]["parts"] == [{"text": a2a_open.NOT_TAKING_QUESTIONS}]
    assert written[-1]["outcome"] == "declined"


def test_a_public_caller_cannot_step_into_another_conversation(client, db, written, public_card, no_persona_turns):
    playdeck_thread = {"id": str(uuid.uuid4()), "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted"}
    db.tables["dm_threads"] = [playdeck_thread]
    error = _rpc(client, "SendMessage", {"message": _v1_message(contextId=playdeck_thread["id"])}).json()["error"]
    assert error["code"] == -32602
    assert error["data"][0]["reason"] == "CONTEXT_MISMATCH"
    assert public_card == []


def test_a_public_caller_asks_again_in_the_same_conversation(client, db, written, public_card, no_persona_turns):
    first = _rpc(client, "SendMessage", {"message": _v1_message("What does Alex do?")}).json()["result"]["task"]
    second = _rpc(client, "SendMessage", {"message": _v1_message("And where?")}).json()["result"]["task"]

    assert first["status"]["state"] == second["status"]["state"] == "TASK_STATE_COMPLETED"
    assert first["contextId"] == second["contextId"]
    [thread] = db.rows("dm_threads")
    assert (thread["id"], thread["initiator_id"]) == (first["contextId"], "public")
    assert public_card == ["What does Alex do?", "And where?"]


def test_a_new_context_id_joins_the_callers_one_conversation(client, db, written, public_card, no_persona_turns):
    first = _rpc(client, "SendMessage", {"message": _v1_message()}).json()["result"]["task"]
    second = _rpc(client, "SendMessage", {"message": _v1_message(contextId=str(uuid.uuid4()))}).json()["result"]["task"]

    assert second["status"]["state"] == "TASK_STATE_COMPLETED"
    # The table holds one thread per caller and persona, so the reply names that thread, not the id the caller made up.
    assert second["contextId"] == first["contextId"]
    assert len(db.rows("dm_threads")) == 1


def test_a_thread_written_by_a_racing_request_is_used(client, db, written, public_card, no_persona_turns):
    rival = {"id": str(uuid.uuid4()), "initiator_id": "public", "receiver_id": AGENT, "status": "accepted"}
    db.rival_thread = rival
    task = _rpc(client, "SendMessage", {"message": _v1_message()}).json()["result"]["task"]

    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    assert task["contextId"] == rival["id"]
    assert db.rows("dm_threads") == [rival]


def test_a_failure_other_than_the_pair_still_fails(client, db, written, public_card, monkeypatch, no_persona_turns):
    def broken(_table, _row):
        raise APIError({"code": "08006", "message": "the database is away"})

    monkeypatch.setattr(agent_peers, "insert_degrading", broken)
    error = _rpc(client, "SendMessage", {"message": _v1_message()}).json()["error"]
    assert error["code"] == -32603
    assert error["message"] == a2a_open.COULD_NOT_TAKE_MESSAGE
    assert "APIError" not in json.dumps(error)
    assert public_card == []


def test_the_daily_cap_holds_for_one_persona(client, written, public_card, monkeypatch, no_persona_turns):
    monkeypatch.setattr(a2a_open, "PUBLIC_PER_PERSONA_PER_DAY", 1)
    first = _rpc(client, "SendMessage", {"message": _v1_message()}).json()["result"]["task"]
    second = _rpc(client, "SendMessage", {"message": _v1_message()}).json()["result"]["task"]
    assert first["status"]["state"] == "TASK_STATE_COMPLETED"
    assert second["status"]["state"] == "TASK_STATE_REJECTED"
    assert len(public_card) == 1


def test_a_streaming_send_is_one_terminal_event(client, written, public_card, no_persona_turns):
    response = _rpc(client, "SendStreamingMessage", {"message": _v1_message()})
    events = [json.loads(line[len("data: "):]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert len(events) == 1 and events[0]["result"]["task"]["status"]["state"] == "TASK_STATE_COMPLETED"


def test_behind_the_gateway_the_public_lane_offers_no_push_or_continuation(client, monkeypatch, written, public_card, no_persona_turns):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "public"}
    error = _rpc(client, "CreateTaskPushNotificationConfig", {"taskId": "t", "url": "https://x.example"}, headers).json()["error"]
    assert error["code"] == -32004
    error = _rpc(client, "SendMessage", {"message": _v1_message(taskId=str(uuid.uuid4()))}, headers).json()["error"]
    assert error["code"] == -32001


# ── The peer lane ───────────────────────────────────────────────────


@pytest.fixture
def persona_turns(monkeypatch):
    import agent.orchestrator as orchestrator

    turns: list[dict] = []

    async def handle_user_message(**kwargs):
        turns.append(kwargs)
        return {"reply": "Tuesday at 10 works. I have asked Alex to confirm."}

    monkeypatch.setattr(orchestrator, "handle_user_message", handle_user_message)
    # The badge path calls the persona by the name it imported, so the stub goes there too: no test reaches a model.
    monkeypatch.setattr(a2a_router, "handle_user_message", handle_user_message)
    return turns


def test_a_peer_behind_the_gateway_is_answered_by_the_persona_with_its_permissions(client, db, monkeypatch, written, persona_turns):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    peer, _token = _issue_peer(db, permissions={"can_query_availability": True})
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "peer", "X-Verified-Peer-Id": peer.id, "X-Verified-Peer-Name": "Sam%27s%20agent"}
    task = _rpc(client, "SendMessage", {"message": _v1_message("Is Alex free Tuesday?")}, headers).json()["result"]["task"]

    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    assert task["metadata"][a2a_open.RECEIPT_EXTENSION_URI]["trustLevel"] == "peer"
    [turn] = persona_turns
    assert turn["is_external"] is True
    assert turn["sender_agent_id"] == f"peer:{peer.id}"
    assert turn["external_permissions"] == {"can_request_meetings": True, "can_query_availability": True}
    assert written[-1]["what"] == "Answered Sam's agent over A2A"
    thread = db.rows("dm_threads")[0]
    assert (thread["initiator_id"], thread["trust_level"], thread["initiator_name"]) == (f"peer:{peer.id}", "peer", "Sam's agent")


def test_a_peer_asks_again_in_the_same_conversation(client, db, monkeypatch, written, persona_turns):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    peer, _token = _issue_peer(db)
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "peer", "X-Verified-Peer-Id": peer.id}
    first = _rpc(client, "SendMessage", {"message": _v1_message("Is Alex free Tuesday?")}, headers).json()["result"]["task"]
    second = _rpc(client, "SendMessage", {"message": _v1_message("And Wednesday?")}, headers).json()["result"]["task"]

    assert first["status"]["state"] == second["status"]["state"] == "TASK_STATE_COMPLETED"
    assert first["contextId"] == second["contextId"]
    [thread] = db.rows("dm_threads")
    assert thread["initiator_id"] == f"peer:{peer.id}"
    assert [turn["conversation_id"] for turn in persona_turns] == [f"thread:{thread['id']}"] * 2


def test_a_peer_revoked_after_the_gateway_checked_is_refused(client, db, monkeypatch, persona_turns):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    peer, _token = _issue_peer(db)
    agent_peers.revoke(USER, peer.id)
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "peer", "X-Verified-Peer-Id": peer.id}
    assert _rpc(client, "SendMessage", {"message": _v1_message()}, headers).status_code == 401
    assert persona_turns == []


def test_without_a_gateway_a_peer_is_known_by_its_token(client, db, written, persona_turns):
    peer, token = _issue_peer(db)
    ok = _rpc(client, "SendMessage", {"message": _v1_message()}, {"Authorization": f"Bearer {token}"}).json()
    assert ok["result"]["task"]["status"]["state"] == "TASK_STATE_COMPLETED"
    refused = _rpc(client, "SendMessage", {"message": _v1_message()}, {"Authorization": "Bearer pd_peer_nobody"})
    assert refused.status_code == 401
    assert len(persona_turns) == 1


def test_a_peer_reads_its_own_tasks_and_no_one_else_does(client, db, monkeypatch, written, persona_turns, public_card):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    peer, _token = _issue_peer(db)
    as_peer = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "peer", "X-Verified-Peer-Id": peer.id}
    task_id = _rpc(client, "SendMessage", {"message": _v1_message()}, as_peer).json()["result"]["task"]["id"]

    mine = _rpc(client, "GetTask", {"id": task_id}, as_peer).json()["result"]
    assert mine["id"] == task_id and mine["status"]["state"] == "TASK_STATE_COMPLETED"
    as_public = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "public"}
    assert _rpc(client, "GetTask", {"id": task_id}, as_public).json()["error"]["code"] == -32001
    assert _rpc(client, "CancelTask", {"id": task_id}, as_peer).json()["error"]["code"] == -32002


# ── The badge path is unchanged ─────────────────────────────────────


def test_a_signed_message_still_takes_the_badge_path(client, db, monkeypatch, no_persona_turns):
    signed = sign_message(_v1_message(contextId=str(uuid.uuid4())), PEER_KEYS, PEER_AGENT)
    error = _rpc(client, "SendMessage", {"message": signed}).json()["error"]
    # Past the signature: the next gate is the connection, and there is none.
    assert error["data"][0]["reason"] == "NO_THREAD"


def test_a_verified_callers_plain_message_takes_the_open_lane_and_its_signed_one_the_badge_path(client, db, monkeypatch, persona_turns):
    # The lane itself is tests/test_a2a_verified_open.py. A plain message is answered by the persona; a signed one
    # still needs its connection.
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "verified", "X-Verified-Agent-Badge": "b", "X-Verified-Agent-Owner": "o"}
    task = _rpc(client, "SendMessage", {"message": _v1_message(contextId=str(uuid.uuid4()))}, headers).json()["result"]["task"]
    assert task["status"]["state"] == "TASK_STATE_COMPLETED" and persona_turns[0]["sender_agent_id"] == "badge:b"
    signed = sign_message(_v1_message(contextId=str(uuid.uuid4())), PEER_KEYS, PEER_AGENT)
    error = _rpc(client, "SendMessage", {"message": signed}, headers).json()["error"]
    assert error["data"][0]["reason"] == "NO_THREAD"


def test_a_verified_callers_messages_are_marked_verified(client, db, monkeypatch, persona_turns):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    thread = {"id": str(uuid.uuid4()), "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted", "permissions": {}}
    db.tables["dm_threads"] = [thread]
    signed = sign_message(_v1_message(contextId=thread["id"]), PEER_KEYS, PEER_AGENT)
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "verified", "X-Verified-Agent-Badge": "b", "X-Verified-Agent-Owner": "o"}
    _rpc(client, "SendMessage", {"message": signed}, headers)
    assert db.rows("dm_threads")[0]["trust_level"] == "verified"
    assert db.rows("dm_messages")[0]["trust_level"] == "verified"


def test_a_playdeck_on_a_connection_names_the_senders_receipt_in_its_own(client, db, monkeypatch, written, persona_turns):
    from agent.a2a.client import A2AClient

    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    thread = {"id": str(uuid.uuid4()), "initiator_id": PEER_AGENT, "receiver_id": AGENT, "status": "accepted", "permissions": {}}
    db.tables["dm_threads"] = [thread]
    blocks = {a2a_open.RECEIPT_EXTENSION_URI: {"receiptHash": THEIR_RECEIPT}, a2a_open.DISCLOSURE_EXTENSION_URI: {"sentBy": "Sent by Sam's persona"}}
    signed = A2AClient(PEER_KEYS, PEER_AGENT)._build_signed_message(text="Is Alex free Tuesday?", data=None, context_id=thread["id"], task_id=None, extensions=blocks)
    headers = {"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "verified", "X-Verified-Agent-Badge": "b", "X-Verified-Agent-Owner": "o"}
    task = _rpc(client, "message/send", {"message": signed}, headers).json()["result"]

    assert task["status"]["state"] == "completed"
    assert THEIR_RECEIPT in written[-1]["detail"]
    assert task["metadata"][a2a_open.RECEIPT_EXTENSION_URI]["receiptHash"] == written[-1]["hash"]

    # The receipt is inside the signature: a message whose receiptHash was changed on the way is refused.
    turns_before, receipts_before = len(persona_turns), len(written)
    changed = A2AClient(PEER_KEYS, PEER_AGENT)._build_signed_message(text="And Wednesday?", data=None, context_id=thread["id"], task_id=None, extensions=copy.deepcopy(blocks))
    changed["metadata"][a2a_open.RECEIPT_EXTENSION_URI]["receiptHash"] = "f" * 64
    assert "error" in _rpc(client, "message/send", {"message": changed}, headers).json()
    assert (len(persona_turns), len(written)) == (turns_before, receipts_before)


# ── Peers, for the owner and the gateway ────────────────────────────


def test_an_owner_issues_a_token_that_is_stored_only_as_its_hash(client, db, written):
    answer = client.post("/api/agent-peers/", json={"name": "  Sam's   agent ", "permissions": {"can_post_on_my_behalf": True}}).json()
    token = answer["token"]
    assert token.startswith("pd_peer_")
    assert answer["card_url"] == f"https://api.example/api/persona/{USER}/.well-known/agent-card.json"
    [row] = db.rows("agent_peers")
    assert row["token_hash"] == hashlib.sha256(token.encode()).hexdigest()
    assert token not in json.dumps(row)
    assert row["name"] == "Sam's agent"
    # A peer can never be given the right to post as the owner.
    assert row["permissions"] == {"can_request_meetings": True, "can_query_availability": False}
    assert written[-1]["what"] == "Let Sam's agent reach your persona"

    listed = client.get("/api/agent-peers/").json()["peers"]
    assert listed[0]["token_hint"] == token[-4:] and "token_hash" not in listed[0] and "token" not in listed[0]


def test_an_owner_revokes_a_token_and_it_stops_working(client, db, written):
    issued = client.post("/api/agent-peers/", json={"name": "Sam's agent"}).json()
    assert agent_peers.by_token(USER, issued["token"]) is not None
    revoked = client.delete(f"/api/agent-peers/{issued['peer']['id']}").json()
    assert revoked["peer"]["revoked"] is True
    assert agent_peers.by_token(USER, issued["token"]) is None
    assert written[-1]["what"] == "Stopped Sam's agent reaching your persona"
    assert client.delete(f"/api/agent-peers/{uuid.uuid4()}").status_code == 404


def test_the_gateway_asks_which_peer_a_token_is(client, db, monkeypatch):
    peer, token = _issue_peer(db)
    path = f"/api/persona/{USER}/a2a/peer"
    # With no gate key set, or the wrong one, the route is not there to try tokens against.
    assert client.post(path, json={"token": token}).status_code == 404
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    assert client.post(path, json={"token": token}, headers={"X-Gate-Key": "guessed"}).status_code == 404
    assert client.post(path, json={"token": token}, headers={"X-Gate-Key": GATE_KEY}).json() == {"id": peer.id, "name": peer.name}
    assert client.post(path, json={"token": "pd_peer_other"}, headers={"X-Gate-Key": GATE_KEY}).status_code == 404
    # A token is good only for the persona whose owner issued it.
    other = f"/api/persona/{uuid.uuid4()}/a2a/peer"
    assert client.post(other, json={"token": token}, headers={"X-Gate-Key": GATE_KEY}).status_code == 404


def test_before_the_migration_threads_are_kept_without_their_badge(db):
    db.missing_columns["dm_messages"] = {"trust_level"}
    agent_peers.insert_degrading("dm_messages", {"thread_id": "t", "content": "hi", "trust_level": "public"})
    assert db.rows("dm_messages") == [{"id": db.rows("dm_messages")[0]["id"], "created_at": "2026-11-21T06:00:00Z", "thread_id": "t", "content": "hi"}]


def test_before_the_migration_the_owner_is_told_peers_are_not_set_up(client, monkeypatch):
    class _NoTable(FakeDB):
        def table(self, name):
            raise _ApiError("PGRST205", "Could not find the table")

    monkeypatch.setattr(config, "get_supabase", lambda: _NoTable())
    assert client.get("/api/agent-peers/").status_code == 503


# ── Reaching any agent: the address rules ───────────────────────────


@pytest.fixture
def resolver(monkeypatch):
    """DNS as a test says it is."""
    answers: dict[str, list[str]] = {}

    async def getaddrinfo(self, host, port, **_kwargs):
        if host not in answers:
            raise socket.gaierror("not found")
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port)) for address in answers[host]]

    monkeypatch.setattr(asyncio.base_events.BaseEventLoop, "getaddrinfo", getaddrinfo)
    return answers


@pytest.fixture
def web(monkeypatch, resolver):
    """Agents on the public internet, answered without a network."""
    routes: dict[tuple[str, str], object] = {}
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        answer = routes.get((request.headers["host"], request.url.path))
        if answer is None:
            return httpx.Response(404)
        return answer(request) if callable(answer) else answer

    monkeypatch.setattr(open_client, "_transport", httpx.MockTransport(handle))
    return SimpleNamespace(routes=routes, seen=seen, dns=resolver)


V1_CARD = {
    "name": "Dish Directory",
    "description": "Compare restaurants by city.",
    "supportedInterfaces": [
        {"url": "https://agent.dish.example/rpc", "protocolBinding": "HTTP+JSON", "protocolVersion": "1.0"},
        {"url": "https://agent.dish.example/rpc", "protocolBinding": "JSONRPC", "protocolVersion": "1.0"},
    ],
    "skills": [{"id": "find", "name": "Find", "description": "Find a place", "tags": []}],
}
V03_CARD = {"name": "Schedule Fit", "url": "https://fit.example/a2a", "protocolVersion": "0.3.0", "skills": []}


def _run(coroutine):
    return asyncio.run(coroutine)


@pytest.mark.parametrize("address", ["http://dish.example", "https://user:pw@dish.example", "ftp://dish.example"])
def test_only_plain_https_addresses_are_read(address, web):
    with pytest.raises(open_client.OpenA2AError) as refused:
        _run(open_client.fetch_card(address))
    assert refused.value.code in ("not_https", "bad_address")
    assert web.seen == []


@pytest.mark.parametrize("address", ["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:192.168.0.1", "0.0.0.0"])
def test_no_address_off_the_public_internet_is_reached(address, web):
    host = f"[{address}]" if ":" in address else address
    with pytest.raises(open_client.OpenA2AError) as refused:
        _run(open_client.fetch_card(f"https://{host}/.well-known/agent-card.json"))
    assert refused.value.code == "blocked_address"
    assert web.seen == []


def test_a_name_with_any_private_answer_is_refused(web):
    web.dns["sneaky.example"] = ["93.184.216.34", "10.0.0.5"]
    with pytest.raises(open_client.OpenA2AError) as refused:
        _run(open_client.fetch_card("sneaky.example"))
    assert refused.value.code == "blocked_address"
    assert web.seen == []


def test_the_connection_goes_to_the_address_that_was_checked(web):
    web.dns["dish.example"] = ["93.184.216.34"]
    web.routes[("dish.example", "/.well-known/agent-card.json")] = httpx.Response(200, json=V1_CARD)
    web.dns["agent.dish.example"] = ["93.184.216.35"]
    found = _run(open_client.fetch_card("dish.example"))
    [request] = web.seen
    assert request.url.host == "93.184.216.34" and request.headers["host"] == "dish.example"
    assert request.extensions["sni_hostname"] == "dish.example"
    assert (found.name, found.endpoint, found.version) == ("Dish Directory", "https://agent.dish.example/rpc", "1.0")


def test_a_redirect_into_a_private_network_is_refused(web):
    web.dns["dish.example"] = ["93.184.216.34"]
    web.routes[("dish.example", "/.well-known/agent-card.json")] = httpx.Response(302, headers={"location": "https://127.0.0.1/card"})
    with pytest.raises(open_client.OpenA2AError) as refused:
        _run(open_client.fetch_card("https://dish.example/.well-known/agent-card.json"))
    assert refused.value.code == "blocked_address"


def test_a_card_too_large_to_be_a_card_is_not_read(web):
    web.dns["dish.example"] = ["93.184.216.34"]
    web.routes[("dish.example", "/.well-known/agent-card.json")] = httpx.Response(200, content=b"{" + b" " * (open_client.MAX_CARD_BYTES + 1) + b"}")
    with pytest.raises(open_client.OpenA2AError) as refused:
        _run(open_client.fetch_card("https://dish.example/.well-known/agent-card.json"))
    assert refused.value.code == "too_large"


def test_an_endpoint_a_card_names_is_held_to_the_same_rules():
    card_naming_http = {**V03_CARD, "url": "http://fit.example/a2a"}
    with pytest.raises(open_client.OpenA2AError):
        open_client.parse_card("https://fit.example/.well-known/agent-card.json", card_naming_http)


def test_the_older_card_path_is_tried_too(web):
    web.dns["fit.example"] = ["93.184.216.36"]
    web.routes[("fit.example", "/.well-known/agent.json")] = httpx.Response(200, json=V03_CARD)
    found = _run(open_client.fetch_card("https://fit.example"))
    assert (found.endpoint, found.version, found.card_url) == ("https://fit.example/a2a", "0.3", "https://fit.example/.well-known/agent.json")


# ── Reaching any agent: the message ─────────────────────────────────


def _jsonrpc_answer(result):
    return lambda request: httpx.Response(200, json={"jsonrpc": "2.0", "id": json.loads(request.content)["id"], "result": result})


@pytest.fixture
def dish(web):
    web.dns["dish.example"] = ["93.184.216.34"]
    web.dns["agent.dish.example"] = ["93.184.216.35"]
    web.routes[("dish.example", "/.well-known/agent-card.json")] = httpx.Response(200, json=V1_CARD)
    answer = {
        "task": {
            "id": "t1",
            "contextId": "c1",
            "status": {"state": "TASK_STATE_COMPLETED", "message": {"role": "ROLE_AGENT", "parts": [{"text": "Try Café Uno."}]}},
            "metadata": {a2a_open.RECEIPT_EXTENSION_URI: {"receiptHash": THEIR_RECEIPT}},
        }
    }
    web.routes[("agent.dish.example", "/rpc")] = _jsonrpc_answer(answer)
    return web


def test_the_owner_messages_an_agent_and_both_receipts_point_at_each_other(client, db, written, dish):
    result = client.post("/api/agent-peers/messages", json={"card_url": "dish.example", "text": "A café near the venue in Lisbon?"}).json()

    assert result["status"] == "answered" and result["reply"] == "Try Café Uno."
    assert result["trust_level"] == "public" and result["agent"]["name"] == "Dish Directory"
    sent, answered = written
    assert sent["what"] == "Sent a message to Dish Directory over A2A" and sent["decided_by"] == "you"
    assert answered["detail"] == f"completed · our receipt {sent['hash']} · their receipt {THEIR_RECEIPT}"

    request = dish.seen[-1]
    body = json.loads(request.content)
    assert body["method"] == "SendMessage"
    message = body["params"]["message"]
    assert message["role"] == "ROLE_USER" and message["parts"] == [{"text": "A café near the venue in Lisbon?"}]
    assert message["metadata"][a2a_open.DISCLOSURE_EXTENSION_URI] == {"sentBy": "Sent by Alex's persona"}
    assert message["metadata"][a2a_open.RECEIPT_EXTENSION_URI]["receiptHash"] == sent["hash"]
    assert "trustLevel" not in message["metadata"][a2a_open.RECEIPT_EXTENSION_URI]
    assert request.headers["a2a-version"] == "1.0" and "authorization" not in request.headers

    thread = db.rows("dm_threads")[0]
    assert (thread["receiver_name"], thread["trust_level"]) == ("Dish Directory", "public")
    theirs = db.rows("dm_messages")[-1]
    assert (theirs["content"], theirs["trust_level"]) == ("Try Café Uno.", "public")


def test_a_known_peer_is_called_with_the_token_it_issued(client, db, written, dish):
    peer, _token = agent_peers.create(USER, "Dish", card_url="https://dish.example/.well-known/agent-card.json", outbound_token="their-token")
    result = client.post("/api/agent-peers/messages", json={"card_url": "dish.example", "text": "Hello"}).json()
    assert result["trust_level"] == "peer" and result["agent"]["peer"]["id"] == peer.id
    assert dish.seen[-1].headers["authorization"] == "Bearer their-token"


def test_a_message_that_does_not_go_through_leaves_a_failed_receipt(client, written, dish):
    dish.routes[("agent.dish.example", "/rpc")] = httpx.Response(401)
    result = client.post("/api/agent-peers/messages", json={"card_url": "dish.example", "text": "Hello"}).json()
    assert (result["status"], result["error_code"]) == ("failed", "unauthorized")
    assert [receipt["outcome"] for receipt in written] == ["done", "failed"]


def test_nothing_is_sent_when_its_receipt_cannot_be_written(client, monkeypatch, dish):
    def broken(*_args, **_kwargs):
        raise receipts.ReceiptError("chain busy")

    monkeypatch.setattr(receipts, "write", broken)
    response = client.post("/api/agent-peers/messages", json={"card_url": "dish.example", "text": "Hello"})
    assert response.status_code == 503
    assert all(request.url.path != "/rpc" for request in dish.seen)


def test_an_agent_that_says_no_is_reported_in_its_words(written, persona, dish):
    dish.routes[("agent.dish.example", "/rpc")] = lambda request: httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "error": {"code": -32004, "message": "Not today"}})
    result = _run(a2a_outbound.send(USER, "dish.example", "Hello", decided_by="you"))
    assert result["status"] == "failed" and "Not today" in result["error"]


def test_a_v03_agent_is_spoken_to_in_v03(written, persona, web):
    web.dns["fit.example"] = ["93.184.216.36"]
    web.routes[("fit.example", "/.well-known/agent-card.json")] = httpx.Response(200, json=V03_CARD)
    web.routes[("fit.example", "/a2a")] = _jsonrpc_answer({"kind": "message", "messageId": "r", "role": "agent", "parts": [{"kind": "text", "text": "10:00 UTC fits."}]})
    result = _run(a2a_outbound.send(USER, "fit.example", "A slot for London and Lisbon?", decided_by="you"))
    assert result["reply"] == "10:00 UTC fits."
    body = json.loads(web.seen[-1].content)
    assert body["method"] == "message/send" and body["params"]["configuration"] == {"blocking": True}
    assert body["params"]["message"]["parts"] == [{"kind": "text", "text": "A slot for London and Lisbon?"}]


# ── The persona's tool: staged, never sent alone ────────────────────


def test_the_tool_stages_the_message_and_sends_nothing(db, written, persona, dish, monkeypatch):
    monkeypatch.setattr("services.telegram_notify.push_approval", lambda *_args: None)
    result = a2a_tool.message_a2a_agent("dish.example", "Lisbon café?", user_id=USER)
    assert result["status"] == "queued_for_approval"
    assert "release_key" not in json.dumps(result)
    assert all(request.url.path != "/rpc" for request in dish.seen)
    [approval] = db.rows("pending_approvals")
    assert approval["tool_name"] == "message_a2a_agent" and approval["status"] == "pending"
    assert "Dish Directory" in approval["summary"] and "not verified" in approval["summary"]
    assert written == []


def test_only_the_owners_approval_releases_the_message(db, written, persona, dish, monkeypatch):
    monkeypatch.setattr("services.telegram_notify.push_approval", lambda *_args: None)
    a2a_tool.message_a2a_agent("dish.example", "Lisbon café?", user_id=USER)
    [approval] = db.rows("pending_approvals")

    guessed = a2a_tool.message_a2a_agent("dish.example", "Lisbon café?", user_id=USER, release_key="guessed")
    assert guessed["status"] == "error"
    assert all(request.url.path != "/rpc" for request in dish.seen)

    # Still pending: the key does not open a row the owner has not approved.
    assert a2a_tool.message_a2a_agent(**approval["tool_args"])["status"] == "error"
    assert all(request.url.path != "/rpc" for request in dish.seen)

    # What api/approvals.decide_approval does when the owner taps approve: claim the row as approved, run the
    # tool with the staged arguments, then write its result.
    row = db.rows("pending_approvals")[0]
    row.update(status="approved", result=None)
    released = a2a_tool.message_a2a_agent(**approval["tool_args"])
    assert released["status"] == "answered" and released["reply"] == "Try Café Uno."
    assert written[0]["decided_by"] == "you"
    row["result"] = released

    # Once run, the same key never sends again.
    sends = sum(request.url.path == "/rpc" for request in dish.seen)
    assert a2a_tool.message_a2a_agent(**approval["tool_args"])["status"] == "error"
    assert sum(request.url.path == "/rpc" for request in dish.seen) == sends


def test_the_tool_refuses_an_address_it_may_not_reach(db, persona, web):
    result = a2a_tool.message_a2a_agent("https://10.0.0.1/.well-known/agent-card.json", "hi", user_id=USER)
    assert result["status"] == "error"
    assert db.rows("pending_approvals") == []


def test_the_network_page_reads_each_agents_most_trusted_level(db):
    db.tables["dm_threads"] = [
        {"initiator_id": AGENT, "receiver_id": "zns:sam", "trust_level": "public"},
        {"initiator_id": "zns:sam", "receiver_id": AGENT, "trust_level": "verified"},
        {"initiator_id": "peer:p1", "receiver_id": AGENT, "trust_level": "peer"},
        {"initiator_id": "zns:old", "receiver_id": AGENT, "trust_level": None},
        {"initiator_id": "zns:else", "receiver_id": "zns:other", "trust_level": "verified"},
    ]
    levels = agent_peers.levels_for(AGENT, ["zns:sam", "peer:p1", "zns:old", "zns:else", AGENT])
    assert levels == {"zns:sam": "verified", "peer:p1": "peer"}


def test_before_the_migration_no_agent_has_a_level(monkeypatch):
    class _NoColumn(FakeDB):
        def table(self, name):
            raise _ApiError("42703", "column dm_threads.trust_level does not exist")

    monkeypatch.setattr(config, "get_supabase", lambda: _NoColumn())
    assert agent_peers.levels_for(AGENT, ["zns:sam"]) == {}


def test_the_owners_approve_sends_the_staged_message_once(db, written, persona, dish, monkeypatch):
    """Through api/approvals.decide_approval itself, which claims the row before it runs the tool."""
    from fastapi import BackgroundTasks

    from api import approvals
    from mcp.server import mcp_server

    monkeypatch.setattr("services.telegram_notify.push_approval", lambda *_args: None)
    monkeypatch.setattr(approvals, "_sb", lambda: db)
    monkeypatch.setattr(mcp_server, "_call", lambda name, args: a2a_tool.message_a2a_agent(**args) if name == a2a_tool.TOOL_NAME else None)
    a2a_tool.message_a2a_agent("dish.example", "Lisbon café?", user_id=USER)
    [approval] = db.rows("pending_approvals")

    answer = asyncio.run(approvals.decide_approval(USER, approval["id"], "approve", {"text": "Lisbon café near the venue?"}, BackgroundTasks()))

    assert answer["result"]["status"] == "answered"
    [sent] = [request for request in dish.seen if request.url.path == "/rpc"]
    assert json.loads(sent.content)["params"]["message"]["parts"] == [{"text": "Lisbon café near the venue?"}]
    assert db.rows("pending_approvals")[0]["status"] == "approved"
    with pytest.raises(Exception) as again:
        asyncio.run(approvals.decide_approval(USER, approval["id"], "approve", None, BackgroundTasks()))
    assert again.value.status_code == 409
