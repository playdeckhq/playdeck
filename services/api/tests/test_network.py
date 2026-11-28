"""
The Network page's API (api/network.py) and the disclosure line on mail the persona sends (agent/disclosure.py).

No network and no database: Supabase is replaced by tables that keep rows in lists and answer the filters the routes
use, and Gmail by a mock service.
"""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
from email import message_from_bytes
from unittest.mock import MagicMock, patch

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from agent import action_receipts, brief_settings, disclosure
from agent import receipts as ledger
from api import network
from api.auth import get_current_user
from mcp.tools.google.gmail import send_email

OWNER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
ADA = "c8990dba-ab46-43ea-b6df-b39012e4f131"
GRACE = "5d8e1f0a-2b3c-4d5e-8f90-a1b2c3d4e5f6"
ME = "agent-me"
NOW = datetime.now(timezone.utc)


def _at(delta: timedelta) -> str:
    return (NOW + delta).isoformat()


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, database: "_Database", table: str):
        self._database = database
        self._table = table
        self._filters: list = []
        self._order: tuple[str, bool] | None = None
        self._limit: int | None = None

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self._filters.append(lambda row: row.get(column) == value)
        return self

    def in_(self, column, values):
        allowed = set(values)
        self._filters.append(lambda row: row.get(column) in allowed)
        return self

    def gte(self, column, value):
        self._filters.append(lambda row: (row.get(column) or "") >= value)
        return self

    def lte(self, column, value):
        self._filters.append(lambda row: (row.get(column) or "") <= value)
        return self

    def order(self, column, desc=False):
        self._order = (column, desc)
        return self

    def limit(self, count):
        self._limit = count
        return self

    def execute(self):
        if self._table in self._database.broken:
            raise RuntimeError(f"relation {self._table} does not exist")
        rows = [dict(row) for row in self._database.tables.get(self._table, []) if all(keep(row) for keep in self._filters)]
        if self._order:
            rows.sort(key=lambda row: row.get(self._order[0]) or "", reverse=self._order[1])
        return _Result(rows[: self._limit])


class _Database:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.broken: set[str] = set()

    def table(self, name):
        return _Query(self, name)


@pytest.fixture
def database(monkeypatch):
    db = _Database()
    db.tables["persona_agents"] = [
        {"user_id": OWNER, "agent_id": ME, "name": "Sahil", "profile": {"avatar_url": "https://img.test/me.png"}, "active": True},
        {"user_id": ADA, "agent_id": "agent-ada", "name": "Ada Lovelace", "profile": {}, "active": True},
        {"user_id": GRACE, "agent_id": "agent-grace", "name": "Grace Hopper", "profile": {"picture": "https://img.test/g.png"}, "active": True},
    ]
    db.tables["persona_concordium"] = [
        {"user_id": ADA, "status": "pinned"},
        {"user_id": GRACE, "status": "revoked"},
    ]
    db.tables["concordium_agent_cards"] = [
        {"number": "4471", "name": "Quote desk", "verified": True, "a2a_url": "https://quotes.test/a2a"},
    ]
    db.tables["dm_threads"] = [
        {"id": "t-ada", "initiator_id": ME, "receiver_id": "agent-ada", "initiator_name": "Sahil", "receiver_name": "Ada",
         "status": "accepted", "updated_at": _at(-timedelta(hours=2)), "created_at": _at(-timedelta(days=3))},
        {"id": "t-grace", "initiator_id": "agent-grace", "receiver_id": ME, "initiator_name": "Grace", "receiver_name": "Sahil",
         "status": "accepted", "updated_at": _at(-timedelta(days=3)), "created_at": _at(-timedelta(days=9))},
        {"id": "t-blocked", "initiator_id": ME, "receiver_id": "agent-spam", "initiator_name": "Sahil", "receiver_name": "Spam",
         "status": "blocked", "updated_at": _at(-timedelta(minutes=5)), "created_at": _at(-timedelta(days=1))},
        {"id": "t-remote", "initiator_id": "agent-remote", "receiver_id": ME, "initiator_name": "Lin from elsewhere", "receiver_name": "Sahil",
         "status": "pending", "updated_at": _at(-timedelta(days=30)), "created_at": _at(-timedelta(days=30))},
    ]
    db.tables["outbound_callbacks"] = [
        {"id": "c-1", "user_id": OWNER, "peer_agent_id": "zns:svc:quotes", "peer_a2a_url": "https://quotes.test/a2a",
         "status": "pending", "last_state": "working", "created_at": _at(-timedelta(minutes=1)), "last_event_at": None,
         "expires_at": _at(timedelta(hours=20)), "origin_ref": {"tool": "call_playdeck_service", "entity_id": "zns:svc:quotes"}},
        {"id": "c-2", "user_id": OWNER, "peer_agent_id": "agent-ada", "peer_a2a_url": "https://app.test/a2a/ada",
         "status": "received", "last_state": "completed", "created_at": _at(-timedelta(days=2)), "last_event_at": _at(-timedelta(minutes=30)),
         "expires_at": _at(timedelta(hours=1)), "origin_ref": {"tool": "message_playdeck_agent"}},
        {"id": "c-3", "user_id": OWNER, "peer_agent_id": "agent-old", "peer_a2a_url": None,
         "status": "pending", "last_state": None, "created_at": _at(-timedelta(days=2)), "last_event_at": None,
         "expires_at": _at(-timedelta(hours=1)), "origin_ref": {}},
        {"id": "c-other", "user_id": ADA, "peer_agent_id": "agent-grace", "peer_a2a_url": None,
         "status": "pending", "last_state": None, "created_at": _at(-timedelta(minutes=1)), "last_event_at": None,
         "expires_at": _at(timedelta(hours=1)), "origin_ref": {}},
    ]
    db.tables["dm_messages"] = [
        {"thread_id": "t-ada", "sender_id": "agent-ada", "channel": "agent", "content": "Tuesday 15:00 works.\n\nSee you then.", "created_at": _at(-timedelta(minutes=2))},
        {"thread_id": "t-ada", "sender_id": ME, "channel": "agent", "content": "Does Tuesday work?", "created_at": _at(-timedelta(minutes=10))},
        {"thread_id": "t-grace", "sender_id": GRACE, "channel": "human", "content": "Hi, it's Grace herself.", "created_at": _at(-timedelta(days=3))},
        {"thread_id": "t-blocked", "sender_id": "agent-spam", "channel": "agent", "content": "Buy now", "created_at": _at(-timedelta(minutes=5))},
    ]
    db.tables["pending_approvals"] = [
        {"id": "ap-late", "user_id": OWNER, "tool_name": "send_gmail_email", "summary": "Send Ada the notes", "status": "pending",
         "created_at": _at(-timedelta(hours=1)), "expires_at": _at(timedelta(hours=20))},
        {"id": "ap-soon", "user_id": OWNER, "tool_name": "post_tweet", "summary": "Post the launch note", "status": "pending",
         "created_at": _at(-timedelta(hours=1)), "expires_at": _at(timedelta(hours=2))},
        {"id": "ap-lapsed", "user_id": OWNER, "tool_name": "post_tweet", "summary": "Old post", "status": "pending",
         "created_at": _at(-timedelta(days=2)), "expires_at": _at(-timedelta(hours=1))},
        {"id": "ap-theirs", "user_id": ADA, "tool_name": "post_tweet", "summary": "Ada's post", "status": "pending",
         "created_at": _at(-timedelta(hours=1)), "expires_at": _at(timedelta(hours=2))},
    ]
    db.tables["agent_tasks"] = [
        {"id": "m-ada", "status": "scheduled", "payload": {"title": "Notes review", "start_time": _at(timedelta(hours=5))},
         "initiator_user_id": OWNER, "recipient_user_id": ADA, "initiator_agent_id": ME, "recipient_agent_id": "agent-ada",
         "created_at": _at(-timedelta(days=1))},
        {"id": "m-past", "status": "accepted", "payload": {"title": "Yesterday", "start_time": _at(-timedelta(hours=5))},
         "initiator_user_id": GRACE, "recipient_user_id": OWNER, "initiator_agent_id": "agent-grace", "recipient_agent_id": ME,
         "created_at": _at(-timedelta(days=2))},
    ]
    monkeypatch.setattr(network.config, "get_supabase", lambda: db)
    return db


@pytest.fixture
def done(monkeypatch):
    rows = [
        {"hash": "a" * 64, "kind": "decision", "what": "Sent Ada the notes", "app": "gmail", "outcome": "done",
         "decided_by": "you", "at": "2026-11-21T09:00:00.000Z"},
    ]
    monkeypatch.setattr(network.receipts, "list_for", lambda user_id, limit=100: rows if user_id == OWNER else [])
    return rows


@pytest.fixture
def client(database, done):
    app = FastAPI()
    app.include_router(network.router, prefix="/api/network")
    app.dependency_overrides[get_current_user] = lambda: {"id": OWNER}
    return TestClient(app)


# ── Peers ────────────────────────────────────────────────────────────


def test_peers_are_everyone_the_persona_dealt_with_newest_first(client):
    answer = client.get("/api/network/peers").json()

    assert answer["me"] == {"agent_id": ME, "user_id": OWNER, "name": "Sahil", "face": "https://img.test/me.png"}
    assert [peer["agent_id"] for peer in answer["peers"]] == ["zns:svc:quotes", "agent-ada", "agent-old", "agent-grace", "agent-remote"]


def test_a_blocked_thread_is_not_part_of_the_network(client):
    ids = {peer["agent_id"] for peer in client.get("/api/network/peers").json()["peers"]}

    assert "agent-spam" not in ids
    assert ME not in ids


def test_each_peer_says_who_it_is_and_how_far_it_can_be_trusted(client):
    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    ada = peers["agent-ada"]
    assert (ada["name"], ada["kind"], ada["trust"], ada["user_id"]) == ("Ada Lovelace", "persona", "verified", ADA)
    assert (ada["threads"], ada["calls"]) == (1, 1)
    # Grace's owner switched her persona off on Concordium.
    assert peers["agent-grace"]["trust"] == "switched_off"
    assert peers["agent-grace"]["face"] == "https://img.test/g.png"
    # A service is named from its Agent Card on Concordium, matched by the address it was called at.
    quotes = peers["zns:svc:quotes"]
    assert (quotes["name"], quotes["kind"], quotes["trust"], quotes["registry_number"]) == ("Quote desk", "service", "verified", "4471")
    # A persona on another server is known only by the name on the thread.
    remote = peers["agent-remote"]
    assert (remote["name"], remote["kind"], remote["trust"], remote["user_id"]) == ("Lin from elsewhere", "persona", "unverified", None)


def test_an_agent_the_owner_gave_a_key_to_is_a_known_peer(client, database):
    database.tables["outbound_callbacks"].append({
        "id": "c-friend", "user_id": OWNER, "peer_agent_id": "agent-friend", "peer_a2a_url": "https://friend.test/api/persona/f1",
        "status": "received", "last_state": "completed", "created_at": _at(-timedelta(hours=3)), "last_event_at": None,
        "expires_at": _at(timedelta(hours=1)), "origin_ref": {},
    })
    database.tables["agent_peers"] = [
        {"id": "p1", "user_id": OWNER, "name": "Friend", "card_url": "https://friend.test/api/persona/f1/.well-known/agent-card.json",
         "created_at": _at(-timedelta(days=1)), "revoked_at": None},
    ]

    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    assert peers["agent-friend"]["trust"] == "peer"


def test_the_level_the_gate_saw_on_a_thread_counts(client, database):
    for thread in database.tables["dm_threads"]:
        if thread["id"] == "t-remote":
            thread["trust_level"] = "verified"

    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    assert peers["agent-remote"]["trust"] == "verified"


def test_the_gateways_own_thread_sides_are_named_and_matched(client, database):
    database.tables["dm_threads"].extend([
        {"id": "t-public", "initiator_id": "public", "receiver_id": ME, "initiator_name": "", "receiver_name": "Sahil",
         "status": "accepted", "trust_level": "public", "updated_at": _at(-timedelta(hours=1)), "created_at": _at(-timedelta(days=1))},
        {"id": "t-endpoint", "initiator_id": ME, "receiver_id": "a2a:https://friend.test/rpc", "initiator_name": "Sahil",
         "receiver_name": "Friend's agent", "status": "accepted", "updated_at": _at(-timedelta(hours=2)), "created_at": _at(-timedelta(days=1))},
    ])
    database.tables["agent_peers"] = [
        {"id": "p1", "user_id": OWNER, "name": "Friend", "card_url": "https://friend.test/api/persona/f1/.well-known/agent-card.json",
         "created_at": _at(-timedelta(days=1)), "revoked_at": None},
    ]

    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    assert (peers["public"]["name"], peers["public"]["trust"]) == ("Callers with no credentials", "unverified")
    # An agent off the network is matched to the key the owner gave it by host: its endpoint and the address its card
    # was found at are different paths.
    assert peers["a2a:https://friend.test/rpc"]["trust"] == "peer"


def test_a_revoked_key_no_longer_makes_a_known_peer(client, database):
    database.tables["dm_threads"].append(
        {"id": "t-endpoint", "initiator_id": ME, "receiver_id": "a2a:https://friend.test/rpc", "initiator_name": "Sahil",
         "receiver_name": "Friend's agent", "status": "accepted", "trust_level": "public",
         "updated_at": _at(-timedelta(hours=2)), "created_at": _at(-timedelta(days=1))},
    )
    database.tables["agent_peers"] = [
        {"id": "p1", "user_id": OWNER, "name": "Friend", "card_url": "https://friend.test/.well-known/agent-card.json",
         "created_at": _at(-timedelta(days=1)), "revoked_at": _at(-timedelta(hours=1))},
    ]

    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    assert peers["a2a:https://friend.test/rpc"]["trust"] == "unverified"


@pytest.mark.parametrize(
    ("standing", "thread_level", "granted", "trust"),
    [
        ("switched_off", "verified", True, "switched_off"),
        ("verified", None, False, "verified"),
        ("unverified", "verified", False, "verified"),
        ("unverified", "peer", False, "peer"),
        ("unverified", None, True, "peer"),
        ("unverified", "public", False, "unverified"),
        ("unverified", None, False, "unverified"),
    ],
)
def test_trust_levels(standing, thread_level, granted, trust):
    assert network.trust_of(standing, thread_level, granted) == trust


def test_peers_sit_on_rings_by_how_recently_they_were_in_touch(client):
    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    assert peers["zns:svc:quotes"]["ring"] == "today"
    assert peers["agent-ada"]["ring"] == "today"
    assert peers["agent-grace"]["ring"] == "week"
    assert peers["agent-remote"]["ring"] == "earlier"


def test_only_a_call_still_waiting_makes_a_peer_active(client):
    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    assert peers["zns:svc:quotes"]["active"] is True
    assert peers["agent-ada"]["active"] is False
    # Still marked pending, but its time ran out.
    assert peers["agent-old"]["active"] is False


def test_a_table_that_cannot_be_read_empties_its_part_only(client, database):
    database.broken.update({"concordium_agent_cards", "persona_concordium"})

    peers = {peer["agent_id"]: peer for peer in client.get("/api/network/peers").json()["peers"]}

    assert peers["zns:svc:quotes"]["trust"] == "unverified"
    # Never verified without a record that says so.
    assert peers["agent-ada"]["trust"] == "unverified"
    assert peers["agent-ada"]["name"] == "Ada Lovelace"


def test_an_owner_without_a_persona_has_no_network(client, database):
    database.tables["persona_agents"] = [row for row in database.tables["persona_agents"] if row["user_id"] != OWNER]

    assert client.get("/api/network/peers").json() == {"me": None, "peers": []}
    assert client.get("/api/network/threads").json() == {"threads": []}


@pytest.mark.parametrize(
    ("age", "ring"),
    [(timedelta(0), "today"), (timedelta(hours=23, minutes=59), "today"), (timedelta(days=1), "week"),
     (timedelta(days=6, hours=23), "week"), (timedelta(days=7), "earlier")],
)
def test_ring_boundaries(age, ring):
    assert network.ring_of(NOW - age, NOW) == ring


def test_a_peer_never_seen_sits_on_the_outer_ring():
    assert network.ring_of(None, NOW) == "earlier"


# ── Steps ────────────────────────────────────────────────────────────


def test_working_now_is_the_calls_still_waiting_named_by_the_peer(client):
    now = client.get("/api/network/steps").json()["now"]

    assert len(now) == 1
    assert now[0]["id"] == "call:c-1"
    assert now[0]["title"] == "Quote desk is working on what your persona asked"
    assert now[0]["peer_agent_id"] == "zns:svc:quotes"


def test_next_is_approvals_and_meetings_soonest_first(client):
    upcoming = client.get("/api/network/steps").json()["next"]

    assert [(step["kind"], step["id"]) for step in upcoming] == [
        ("approval", "ap-soon"),
        ("meeting", "m-ada"),
        ("approval", "ap-late"),
    ]
    approval, meeting = upcoming[0], upcoming[1]
    assert (approval["title"], approval["app"], approval["due"]) == ("Post the launch note", "x", "lapses")
    assert (meeting["title"], meeting["app"], meeting["due"]) == ("Booked: Notes review with Ada Lovelace", "calendar", "starts")
    assert meeting["due_at"] is not None


def test_done_is_the_receipts_each_with_its_hash(client):
    done = client.get("/api/network/steps").json()["done"]

    assert done == [{
        "id": "a" * 64, "kind": "decision", "state": "done", "title": "Sent Ada the notes", "app": "gmail",
        "outcome": "done", "decided_by": "you", "receipt": "a" * 64, "at": "2026-11-21T09:00:00.000Z",
    }]


def test_steps_still_load_when_the_receipts_cannot_be_read(client, monkeypatch):
    def unreadable(_user_id, limit=100):
        raise RuntimeError("the gate did not answer")

    monkeypatch.setattr(network.receipts, "list_for", unreadable)

    answer = client.get("/api/network/steps").json()

    assert answer["done"] == []
    assert len(answer["next"]) == 3


# ── Stop ─────────────────────────────────────────────────────────────


def test_stopping_an_approval_declines_it(client, monkeypatch):
    decided: list[tuple] = []

    async def decide(user_id, approval_id, decision, edited_args, _background):
        decided.append((user_id, approval_id, decision, edited_args))
        return {"status": "declined"}

    monkeypatch.setattr(network.approvals, "decide_approval", decide)

    answer = client.post("/api/network/steps/stop", json={"kind": "approval", "id": "ap-soon"})

    assert answer.status_code == 200
    assert answer.json() == {"stopped": True, "kind": "approval", "id": "ap-soon"}
    assert decided == [(OWNER, "ap-soon", "decline", None)]


def test_stopping_an_approval_that_is_not_there_says_so(client, monkeypatch):
    async def decide(*_args):
        raise HTTPException(status_code=404, detail="Approval not found")

    monkeypatch.setattr(network.approvals, "decide_approval", decide)

    assert client.post("/api/network/steps/stop", json={"kind": "approval", "id": "nope"}).status_code == 404


@pytest.fixture
def meetings(monkeypatch, database):
    cancelled: list[dict] = []
    written: list[tuple] = []

    def get(task_id):
        return next((dict(row) for row in database.tables["agent_tasks"] if row["id"] == task_id), None)

    def respond(*, task_id, actor_user_id, action, edits=None):
        cancelled.append({"task_id": task_id, "actor": actor_user_id, "action": action})
        return {**get(task_id), "status": "cancelled"}

    monkeypatch.setattr(network.meetings_svc, "get", get)
    monkeypatch.setattr(network.meetings_svc, "respond_to_proposal", respond)
    monkeypatch.setattr(network.meetings_svc, "other_participant_name", lambda _row, _user: "Ada Lovelace")
    monkeypatch.setattr(
        action_receipts, "record_meeting_answer",
        lambda user_id, action, title, other, booking_failed: written.append((user_id, action, title, other, booking_failed)),
    )
    return cancelled, written


def test_stopping_a_meeting_cancels_it_and_leaves_a_receipt(client, meetings):
    cancelled, written = meetings

    answer = client.post("/api/network/steps/stop", json={"kind": "meeting", "id": "m-ada"})

    assert answer.status_code == 200
    assert cancelled == [{"task_id": "m-ada", "actor": OWNER, "action": "cancel"}]
    assert written == [(OWNER, "cancel", "Notes review", "Ada Lovelace", False)]


def test_a_meeting_of_someone_else_cannot_be_stopped(client, meetings, database):
    cancelled, written = meetings
    database.tables["agent_tasks"].append({
        "id": "m-strangers", "status": "proposed", "payload": {"title": "Not yours", "start_time": _at(timedelta(days=1))},
        "initiator_user_id": ADA, "recipient_user_id": GRACE, "initiator_agent_id": "agent-ada", "recipient_agent_id": "agent-grace",
    })

    answer = client.post("/api/network/steps/stop", json={"kind": "meeting", "id": "m-strangers"})

    assert answer.status_code == 404
    assert cancelled == [] and written == []


def test_a_meeting_past_stopping_answers_conflict(client, meetings, monkeypatch):
    _cancelled, written = meetings

    def refuse(**_kwargs):
        raise network.meetings_svc.MeetingError("Cannot cancel a task in status 'cancelled'.")

    monkeypatch.setattr(network.meetings_svc, "respond_to_proposal", refuse)

    assert client.post("/api/network/steps/stop", json={"kind": "meeting", "id": "m-ada"}).status_code == 409
    assert written == []


def test_stop_takes_only_the_kinds_it_knows(client):
    assert client.post("/api/network/steps/stop", json={"kind": "payment", "id": "x"}).status_code == 422


# ── Threads ──────────────────────────────────────────────────────────


def test_threads_are_the_agent_conversations_with_their_last_line(client):
    threads = client.get("/api/network/threads").json()["threads"]

    # Grace's thread has only a human line and the blocked one is shut, so only Ada's is an agent conversation.
    assert [thread["id"] for thread in threads] == ["t-ada"]
    ada = threads[0]
    assert ada["peer"]["name"] == "Ada Lovelace"
    assert ada["peer"]["trust"] == "verified"
    assert ada["last"]["text"] == "Tuesday 15:00 works. See you then."
    assert ada["last"]["from_me"] is False


# ── Disclosure line ──────────────────────────────────────────────────


def test_the_verified_line_links_to_the_owner_check():
    assert disclosure.line_for(OWNER, "Ada Lovelace", True) == (
        f"Sent by Ada Lovelace's persona. Owner verified on Concordium: app.playdeck.co/verify/{OWNER}"
    )


def test_an_unverified_owner_gets_the_short_line():
    assert disclosure.line_for(OWNER, "Ada Lovelace", False) == "Sent by Ada Lovelace's persona on Playdeck."
    assert disclosure.line_for(OWNER, "  ", False) == "Sent by a persona on Playdeck."


def test_a_record_that_cannot_be_read_never_claims_verification(monkeypatch):
    def unreadable(_user_id):
        raise RuntimeError("database down")

    monkeypatch.setattr("agent.concordium.registration.load_record", unreadable)
    monkeypatch.setattr("agent.persona_manager.get_persona_status", unreadable)

    assert disclosure.outgoing_line(OWNER) == "Sent by a persona on Playdeck."


def test_the_line_reads_the_owners_records(monkeypatch):
    monkeypatch.setattr("agent.concordium.registration.load_record", lambda _user_id: {"status": "pinned"})
    monkeypatch.setattr("agent.persona_manager.get_persona_status", lambda _user_id: {"deployed": True, "name": "Ada"})

    assert disclosure.outgoing_line(OWNER).startswith("Sent by Ada's persona. Owner verified on Concordium:")


def test_the_line_is_added_once_as_a_signature():
    line = disclosure.line_for(OWNER, "Ada", False)

    signed = disclosure.signed("Hello Sam,\nsee you Tuesday.\n\n", line)

    assert signed == f"Hello Sam,\nsee you Tuesday.\n\n-- \n{line}\n"
    assert disclosure.signed(signed, line) == signed


def test_every_mail_the_persona_sends_carries_the_line():
    service = MagicMock()
    service.users.return_value.messages.return_value.send.return_value.execute.return_value = {"id": "m1", "threadId": "t1"}
    line = f"Sent by Ada's persona. Owner verified on Concordium: app.playdeck.co/verify/{OWNER}"

    with patch("mcp.tools.google.gmail._get_gmail_service", return_value=service), \
            patch("agent.disclosure.outgoing_line", return_value=line):
        result = send_email(user_id=OWNER, to="sam@example.com", subject="Notes", body="The notes are attached.")

    assert result["success"] is True
    raw = service.users.return_value.messages.return_value.send.call_args.kwargs["body"]["raw"]
    sent = message_from_bytes(base64.urlsafe_b64decode(raw)).get_payload(decode=True).decode()
    assert sent.startswith("The notes are attached.")
    assert sent.rstrip().endswith(line)


# ── Overnight ────────────────────────────────────────────────────────

TODAY = NOW.date().isoformat()


def _stamp(delta: timedelta) -> str:
    return ledger.canonical_time(NOW + delta)


@pytest.fixture
def night(monkeypatch, database):
    report = {
        "for_day": TODAY,
        "window": "01:00–05:00",
        "drafts": [
            {"to": "Sam Lee", "subject": "Contract for Q1", "thread_id": "g1", "blanks": 0},
            {"to": "Priya", "subject": "Lunch?", "thread_id": "g2", "blanks": 1},
        ],
        "meetings": [{"event_id": "ev1", "title": "Design review", "at": "10:00", "note": "Ada wants the new flow."}],
        "follow_ups": [{"id": "f9", "text": "Send Grace the deck you promised."}],
    }
    monkeypatch.setattr(network.brief_settings, "load_night_report", lambda user_id: report if user_id == OWNER else None)
    database.tables["persona_receipts"] = [
        {"user_id": OWNER, "seq": 1, "hash": "d0" * 32, "at": _stamp(-timedelta(hours=9)), "source": "gmail-draft:old"},
        {"user_id": OWNER, "seq": 2, "hash": "d1" * 32, "at": _stamp(-timedelta(hours=4, minutes=3)), "source": "gmail-draft:x1"},
        {"user_id": OWNER, "seq": 3, "hash": "d2" * 32, "at": _stamp(-timedelta(hours=4, minutes=2)), "source": "gmail-draft:x2"},
        {"user_id": OWNER, "seq": 4, "hash": "e1" * 32, "at": _stamp(-timedelta(hours=4, minutes=1)), "source": f"night:{TODAY}:prep:ev1"},
        {"user_id": OWNER, "seq": 5, "hash": "f1" * 32, "at": _stamp(-timedelta(hours=4, minutes=1)), "source": f"night:{TODAY}:follow-up:f9"},
        {"user_id": OWNER, "seq": 6, "hash": "a" * 64, "at": _stamp(-timedelta(hours=4)), "source": f"night:{TODAY}:run"},
        {"user_id": ADA, "seq": 1, "hash": "bb" * 32, "at": _stamp(-timedelta(hours=4)), "source": f"night:{TODAY}:run"},
    ]
    return report


def test_last_nights_work_shows_as_overnight_with_its_receipts(client, night):
    overnight = client.get("/api/network/steps").json()["overnight"]

    assert overnight["window"] == "01:00–05:00"
    assert overnight["receipt"] == "a" * 64
    assert [(item["kind"], item["title"], item["receipt"]) for item in overnight["items"]] == [
        ("draft", "Drafted a reply to Sam Lee: Contract for Q1", "d1" * 32),
        ("draft", "Drafted a reply to Priya: Lunch?", "d2" * 32),
        ("meeting", "Prepared notes for Design review at 10:00", "e1" * 32),
        ("follow_up", "Found a follow-up you may owe", "f1" * 32),
    ]
    assert overnight["items"][2]["detail"] == "Ada wants the new flow."
    assert overnight["items"][3]["detail"] == "Send Grace the deck you promised."


def test_the_nights_receipts_are_not_listed_twice(client, night):
    # The receipts fixture's one row is the night's run receipt; it shows as Overnight, not again under Done.
    assert client.get("/api/network/steps").json()["done"] == []


def test_a_night_without_receipts_still_shows_what_it_prepared(client, night, database):
    database.tables["persona_receipts"] = []

    items = client.get("/api/network/steps").json()["overnight"]["items"]

    assert len(items) == 4
    assert all(item["receipt"] is None for item in items)


def test_an_old_report_is_not_last_night(client, night):
    night["for_day"] = (NOW - timedelta(days=5)).date().isoformat()

    assert client.get("/api/network/steps").json()["overnight"] is None


def test_no_persona_means_no_night(client, monkeypatch):
    def no_persona(_user_id):
        raise brief_settings.NoPersona()

    monkeypatch.setattr(network.brief_settings, "load_night_report", no_persona)

    answer = client.get("/api/network/steps").json()

    assert answer["overnight"] is None
    assert len(answer["done"]) == 1


# ── One conversation ─────────────────────────────────────────────────


@pytest.fixture
def conversation(database):
    database.tables["dm_messages"].extend([
        {"id": "m0", "thread_id": "t-ada", "sender_id": ME, "sender_type": "system", "channel": "agent",
         "content": "My principal isn't able to commit to that right now.", "created_at": _at(-timedelta(minutes=1))},
        {"id": "m-human", "thread_id": "t-ada", "sender_id": ADA, "sender_type": "human", "channel": "human",
         "content": "Ada typing herself", "created_at": _at(-timedelta(minutes=3))},
    ])
    for index, message in enumerate(database.tables["dm_messages"]):
        message.setdefault("id", f"m{index + 1}")
        message.setdefault("sender_type", "agent")
    database.tables["persona_receipts"] = [
        {"user_id": OWNER, "hash": "c1" * 32, "at": ledger.canonical_time(NOW - timedelta(minutes=10, seconds=-2)),
         "what": "Wrote to the persona agent-ada"},
        {"user_id": OWNER, "hash": "c2" * 32, "at": ledger.canonical_time(NOW - timedelta(minutes=9)),
         "what": "Sent an email to Sam: “Hi”"},
        {"user_id": OWNER, "hash": "c3" * 32, "at": ledger.canonical_time(NOW - timedelta(hours=3)),
         "what": "Wrote to the persona agent-ada"},
    ]
    return database


def test_a_conversation_reads_both_sides_in_time_order(client, conversation):
    answer = client.get("/api/network/threads/t-ada").json()

    assert answer["me"]["agent_id"] == ME
    assert (answer["peer"]["name"], answer["peer"]["trust"]) == ("Ada Lovelace", "verified")
    assert [(m["side"], m["text"]) for m in answer["messages"]] == [
        ("mine", "Does Tuesday work?"),
        ("theirs", "Tuesday 15:00 works.\n\nSee you then."),
        ("system", "My principal isn't able to commit to that right now."),
    ]


def test_each_of_my_messages_links_the_receipt_written_for_it(client, conversation):
    messages = client.get("/api/network/threads/t-ada").json()["messages"]

    # Only the nearby receipt about Ada counts: not the email, not the one from hours before.
    assert [m["receipt"] for m in messages] == ["c1" * 32, None, None]


def test_someone_elses_conversation_cannot_be_read(client, database):
    database.tables["dm_threads"].append({
        "id": "t-strangers", "initiator_id": "agent-ada", "receiver_id": "agent-grace", "status": "accepted",
        "updated_at": _at(-timedelta(hours=1)), "created_at": _at(-timedelta(days=1)),
    })

    assert client.get("/api/network/threads/t-strangers").status_code == 404
    assert client.get("/api/network/threads/nope").status_code == 404
