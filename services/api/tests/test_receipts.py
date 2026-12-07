"""
Receipts: the owner's own chain (agent/receipts.py), the hooks that write to it, and the route
that shows it together with the gate's record (api/receipts.py).

No network and no database: Supabase is replaced by a table that keeps rows in a list and
enforces the same unique constraints as the real one, and the gateway by plain functions.
"""

from __future__ import annotations

import asyncio
import hashlib
from datetime import datetime, timezone

import pytest
from fastapi import HTTPException

import config
from agent import action_receipts
from agent import receipts as ledger
from agent.concordium import gate
from api import approvals as approvals_api
from api import receipts as receipts_api
from api.guards import Caller

# Taken before any fixture runs: conftest.py switches `record` off for every other test file.
REAL_RECORD = ledger.record

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER_USER = "c8990dba-ab46-43ea-b6df-b39012e4f131"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
NOON = datetime(2026, 11, 19, 12, 0, 0, 123456, tzinfo=timezone.utc)


class _Conflict(Exception):
    """What Postgres answers when a row would break a unique constraint."""

    code = "23505"


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    """One call chain on the fake table: filters, order and limit, then a read or a write."""

    def __init__(self, table: "_ReceiptsTable"):
        self._table = table
        self._filters: list = []
        self._order: tuple[str, bool] | None = None
        self._limit: int | None = None
        self._write = None

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self._filters.append(lambda row: row.get(column) == value)
        return self

    def is_(self, column, value):
        assert value == "null"
        self._filters.append(lambda row: row.get(column) is None)
        return self

    def order(self, column, desc=False):
        self._order = (column, desc)
        return self

    def lte(self, column, value):
        self._filters.append(lambda row: row.get(column) <= value)
        return self

    def limit(self, count):
        self._limit = count
        return self

    def insert(self, row):
        self._write = ("insert", row)
        return self

    def update(self, values):
        self._write = ("update", values)
        return self

    def execute(self):
        if self._write and self._write[0] == "insert":
            return _Result([self._table.insert(self._write[1])])
        rows = [row for row in self._table.rows if all(keep(row) for keep in self._filters)]
        if self._write and self._write[0] == "update":
            for row in rows:
                row.update(self._write[1])
            return _Result(rows)
        if self._order:
            rows.sort(key=lambda row: row[self._order[0]], reverse=self._order[1])
        return _Result([dict(row) for row in rows[: self._limit]])


class _ReceiptsTable:
    def __init__(self):
        self.rows: list[dict] = []
        # Rows another writer slips in just before the next insert, to play two writers at once.
        self.racing: list[dict] = []

    def insert(self, row: dict) -> dict:
        if self.racing:
            self.rows.append(self.racing.pop(0))
        for other in self.rows:
            same_owner = other["user_id"] == row["user_id"]
            if same_owner and other["seq"] == row["seq"]:
                raise _Conflict("persona_receipts_user_seq_key")
            if same_owner and row.get("source") is not None and other.get("source") == row["source"]:
                raise _Conflict("persona_receipts_user_source_key")
            if other["hash"] == row["hash"]:
                raise _Conflict("persona_receipts_hash_key")
        saved = {"id": f"row-{len(self.rows) + 1}", "witnessed_at": None, **row}
        self.rows.append(saved)
        return dict(saved)


class _Database:
    def __init__(self):
        self.receipts = _ReceiptsTable()

    def table(self, name):
        assert name == "persona_receipts"
        return _Query(self.receipts)


@pytest.fixture
def database(monkeypatch):
    database = _Database()
    monkeypatch.setattr(config, "get_supabase", lambda: database)
    # No gateway unless a test brings one.
    monkeypatch.setattr(gate, "witness", lambda _user_id, _digest: False)
    return database


def _approve(user_id: str = USER, **fields) -> dict:
    return ledger.write(user_id, **{"kind": "decision", "decided_by": "you", "outcome": "done", "what": "Sent the pilot terms", **fields})


# ── The hash ──────────────────────────────────────────────────────────


def test_the_hash_is_what_the_module_says_it_is():
    # Written out by hand from the rule in agent/receipts.py, so a change to the rule cannot pass unnoticed.
    payload = f'["{USER}","2026-11-19T12:00:00.123Z","decision","you","done","Sent the pilot terms to Émile",null,"gmail"]'
    expected = hashlib.sha256(("0" * 64 + payload).encode("utf-8")).hexdigest()
    assert (
        ledger.receipt_hash(
            ledger.CHAIN_START,
            owner=USER,
            at="2026-11-19T12:00:00.123Z",
            kind="decision",
            decided_by="you",
            outcome="done",
            what="Sent the pilot terms to Émile",
            detail=None,
            app="gmail",
        )
        == expected
    )


def test_a_time_goes_into_the_hash_as_utc_with_three_decimals():
    paris = datetime.fromisoformat("2026-11-19T13:00:00.123456+01:00")
    assert ledger.canonical_time(paris) == "2026-11-19T12:00:00.123Z"
    assert ledger.canonical_time(datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)) == "2026-01-02T03:04:05.000Z"


# ── Writing ───────────────────────────────────────────────────────────


def test_the_first_receipt_starts_the_chain_and_the_next_names_it(database):
    first = _approve(now=NOON)
    second = _approve(what="Booked the pricing call", app="calendar")

    assert (first["seq"], first["prev_hash"], first["at"]) == (1, ledger.CHAIN_START, "2026-11-19T12:00:00.123Z")
    assert (second["seq"], second["prev_hash"]) == (2, first["hash"])
    assert ledger.holds(sorted(database.receipts.rows, key=lambda row: row["seq"]))


def test_each_owner_has_a_chain_of_their_own(database):
    # The same decision at the same instant: the owner is part of the hash, so the two receipts still differ.
    mine = _approve(USER, now=NOON)
    theirs = _approve(OTHER_USER, now=NOON)
    assert (theirs["seq"], theirs["prev_hash"]) == (1, ledger.CHAIN_START)
    assert theirs["hash"] != mine["hash"]


def test_a_changed_row_breaks_the_chain(database):
    _approve()
    _approve(what="Booked the pricing call")
    rows = sorted(database.receipts.rows, key=lambda row: row["seq"])
    rows[0]["what"] = "Sent nothing at all"
    assert not ledger.holds(rows)


def test_the_same_cause_is_written_once(database):
    first = _approve(source="approval:42")
    again = _approve(source="approval:42", outcome="declined")
    assert again["hash"] == first["hash"]
    assert len(database.receipts.rows) == 1


def test_a_writer_that_lost_the_race_takes_the_next_place(database):
    first = _approve()
    # Another writer adds receipt 2 between this writer's read and its insert.
    racing_hash = ledger.receipt_hash(first["hash"], owner=USER, at="2026-11-19T12:00:01.000Z", kind="action", decided_by="rule", outcome="done", what="Answered a question", detail="public notes are open", app=None)
    database.receipts.racing.append(
        {"id": "raced", "user_id": USER, "seq": 2, "at": "2026-11-19T12:00:01.000Z", "kind": "action", "decided_by": "rule", "outcome": "done", "what": "Answered a question", "detail": "public notes are open", "app": None, "source": None, "prev_hash": first["hash"], "hash": racing_hash, "witnessed_at": None}
    )
    mine = _approve(what="Booked the pricing call")

    assert (mine["seq"], mine["prev_hash"]) == (3, racing_hash)
    assert ledger.holds(sorted(database.receipts.rows, key=lambda row: row["seq"]))


def test_a_receipt_is_one_line_however_it_was_given(database):
    saved = _approve(what="  Sent the\n  pilot terms\t to Emma  ")
    assert saved["what"] == "Sent the pilot terms to Emma"
    long = _approve(what="x" * 500)
    assert len(long["what"]) == 300 and long["what"].endswith("…")


@pytest.mark.parametrize("bad", [{"kind": "gossip"}, {"decided_by": "nobody"}, {"outcome": "maybe"}, {"what": "   "}])
def test_what_is_not_a_receipt_is_refused(database, bad):
    with pytest.raises(ValueError):
        _approve(**bad)
    assert database.receipts.rows == []


def test_recording_never_raises_and_says_nothing_was_written(database, monkeypatch):
    def broken():
        raise RuntimeError("database is down")

    monkeypatch.setattr(config, "get_supabase", broken)
    assert REAL_RECORD(USER, kind="decision", decided_by="you", outcome="done", what="Sent the pilot terms") is None


# ── The gateway vouching for a receipt ────────────────────────────────


def test_a_receipt_is_marked_once_the_gateway_took_its_hash(database, monkeypatch):
    taken = []
    monkeypatch.setattr(gate, "witness", lambda user_id, digest: taken.append((user_id, digest)) or True)
    saved = _approve()
    assert taken == [(USER, saved["hash"])]
    assert database.receipts.rows[0]["witnessed_at"] is not None


def test_a_receipt_the_gateway_missed_is_handed_over_when_the_owner_next_looks(database, monkeypatch):
    def unreachable(_user_id, _digest):
        raise gate.GateUnavailable("The gate could not be reached (ConnectError).")

    monkeypatch.setattr(gate, "witness", unreachable)
    saved = _approve()
    assert database.receipts.rows[0]["witnessed_at"] is None

    taken = []
    monkeypatch.setattr(gate, "witness", lambda user_id, digest: taken.append(digest) or True)
    listed = ledger.list_for(USER)
    assert taken == [saved["hash"]]
    assert listed[0]["witnessed_at"] is not None


# ── Apps connected and removed ────────────────────────────────────────


def test_connecting_and_removing_an_app_each_leave_a_receipt(database, monkeypatch):
    monkeypatch.setattr(ledger, "record", REAL_RECORD)
    ledger.record_connection(USER, "github", True)
    ledger.record_connection(USER, "github", False)
    assert [(row["kind"], row["what"], row["detail"], row["app"]) for row in database.receipts.rows] == [
        ("permission", "Connected GitHub", "granted", "github"),
        ("permission", "Removed GitHub", "removed", "github"),
    ]


def test_a_google_receipt_names_what_was_actually_granted(database, monkeypatch):
    monkeypatch.setattr(ledger, "record", REAL_RECORD)
    ledger.record_connection(USER, "google", True, "openid https://www.googleapis.com/auth/gmail.send")
    ledger.record_connection(USER, "google", True, "https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.send")
    assert [(row["what"], row["app"]) for row in database.receipts.rows] == [
        ("Connected Gmail", "gmail"),
        ("Connected Google Calendar and Gmail", "calendar"),
    ]


# ── The owner's answer to an approval ─────────────────────────────────


def test_an_approval_leaves_one_receipt_that_names_the_app(database, monkeypatch):
    monkeypatch.setattr(ledger, "record", REAL_RECORD)
    approval = {"id": "a1", "tool_name": "send_gmail_email", "summary": "Send the pilot terms to Emma Clarke"}
    approvals_api._write_receipt(USER, approval, "done")
    approvals_api._write_receipt(USER, approval, "done")

    (row,) = database.receipts.rows
    assert (row["kind"], row["decided_by"], row["outcome"], row["what"], row["app"], row["source"]) == (
        "decision",
        "you",
        "done",
        "Send the pilot terms to Emma Clarke",
        "gmail",
        "approval:a1",
    )


@pytest.mark.parametrize(
    ("result", "failed"),
    [
        ({"status": "success", "event_id": "e1"}, False),
        ({"status": "error", "error_message": "Google is not connected."}, True),
        ({"error": "Tool execution failed"}, True),
        # A tool that crashed: the orchestrator's stand-in result.
        ({"success": False, "error": "Could not post", "error_message": "The service did not answer."}, True),
        ({"success": True}, False),
        ("sent", False),
        (None, False),
    ],
)
def test_a_tool_that_reports_failure_is_not_written_down_as_done(result, failed):
    assert action_receipts.failed(result) is failed


# ── What the app is shown ─────────────────────────────────────────────

LET_THROUGH = {"at": "2026-11-19T11:00:00.000Z", "allowed": True, "error": None, "badge": "JyP9YJXsY5RunpKRBn7WL", "ownerAccount": OWNER, "hash": "b" * 64, "prev": "a" * 64, "anchoredIn": "49c28a4a"}
UNSIGNED = {"at": "2026-11-19T13:00:00.000Z", "allowed": False, "error": "agent_proof_required", "badge": None, "ownerAccount": None, "hash": "c" * 64, "prev": "b" * 64, "anchoredIn": None}


def _list(user_id: str = USER) -> dict:
    return asyncio.run(receipts_api.list_receipts(user_id, caller=Caller(user_id=user_id)))


def test_calls_and_the_owners_own_receipts_come_as_one_list_newest_first(database, monkeypatch):
    saved = _approve(now=NOON, app="gmail", source="approval:1")
    monkeypatch.setattr(gate, "record_of", lambda _user_id: gate.GateRecord(calls=[UNSIGNED, LET_THROUGH], witnessed={saved["hash"]: "tx-9"}))

    answer = _list()
    assert answer["available"] is True
    assert [receipt["kind"] for receipt in answer["receipts"]] == ["call", "decision", "call"]
    unsigned, mine, let_through = answer["receipts"]
    assert mine == {
        "hash": saved["hash"],
        "previous": ledger.CHAIN_START,
        "at": "2026-11-19T12:00:00.123Z",
        "kind": "decision",
        "decided_by": "you",
        "outcome": "done",
        "what": "Sent the pilot terms",
        "detail": None,
        "app": "gmail",
        "payment": None,
        "transaction": None,
        "anchor": "tx-9",
    }
    assert (unsigned["allowed"], unsigned["reason"], unsigned["agent"]) == (False, "agent_proof_required", None)
    assert let_through["agent"] == {"badge": "JyP9YJXsY5RunpKRBn7WL", "owner_account": OWNER}
    assert let_through["anchor"] == "49c28a4a"


def test_a_payment_names_its_transaction(database, monkeypatch):
    _approve(kind="action", decided_by="rule", what="Paid 0.02 CCD to 3PCgZj…wN2BsL for atlas.example.com", detail="payments up to 0.05 CCD", source="payment:5d3fe4e7")
    monkeypatch.setattr(gate, "record_of", lambda _user_id: None)
    (receipt,) = _list()["receipts"]
    assert (receipt["kind"], receipt["decided_by"], receipt["payment"]) == ("action", "rule", "5d3fe4e7")


def test_with_no_gate_the_owners_own_receipts_still_show_and_none_is_anchored(database, monkeypatch):
    _approve()
    monkeypatch.setattr(gate, "record_of", lambda _user_id: None)
    answer = _list()
    assert answer["available"] is False
    assert [(receipt["kind"], receipt["anchor"]) for receipt in answer["receipts"]] == [("decision", None)]


def test_a_gate_that_does_not_answer_is_an_error_not_an_empty_list(database, monkeypatch):
    def unreachable(_user_id):
        raise gate.GateUnavailable("The gate could not be reached (ConnectError).")

    monkeypatch.setattr(gate, "record_of", unreachable)
    with pytest.raises(HTTPException) as raised:
        _list()
    assert raised.value.status_code == 502


# ── Checking one receipt against the chain ────────────────────────────


def _check(receipt_hash: str, user_id: str = USER) -> dict:
    return asyncio.run(receipts_api.check_receipt(user_id, receipt_hash, caller=Caller(user_id=user_id)))


def test_a_receipt_whose_record_and_anchor_agree_is_sound(database, monkeypatch):
    _approve()
    saved = _approve(what="Booked the pricing call")
    monkeypatch.setattr(gate, "check", lambda user_id, receipt_hash: {"found": True, "anchored": True, "inRecord": True, "onChain": True, "transaction": "tx-9"})
    assert _check(saved["hash"]) == {
        "found": True,
        "anchored": True,
        "own_chain": True,
        "in_record": True,
        "on_chain": True,
        "transaction": "tx-9",
        "anchored_head": None,
        "anchored_count": None,
        "sound": True,
    }


def test_the_anchored_head_and_its_count_are_passed_on_when_the_gateway_says_them(database, monkeypatch):
    saved = _approve()
    head = "e" * 64
    answer = {"found": True, "anchored": True, "inRecord": True, "onChain": True, "transaction": "tx-9", "head": head, "count": 7}
    monkeypatch.setattr(gate, "check", lambda user_id, receipt_hash: answer)
    assert (_check(saved["hash"])["anchored_head"], _check(saved["hash"])["anchored_count"]) == (head, 7)

    # Anything else in their place is not shown as what the chain holds.
    answer.update(head="not a hash", count=True)
    assert (_check(saved["hash"])["anchored_head"], _check(saved["hash"])["anchored_count"]) == (None, None)


def test_a_receipt_that_is_not_anchored_yet_is_not_called_sound(database, monkeypatch):
    saved = _approve()
    monkeypatch.setattr(gate, "check", lambda user_id, receipt_hash: {"found": True, "anchored": False})
    answer = _check(saved["hash"])
    assert (answer["anchored"], answer["sound"], answer["in_record"]) == (False, False, None)


def test_a_changed_receipt_in_the_owners_chain_shows(database, monkeypatch):
    first = _approve()
    second = _approve(what="Booked the pricing call")
    database.receipts.rows[0]["what"] = "Sent nothing at all"
    monkeypatch.setattr(gate, "check", lambda user_id, receipt_hash: {"found": True, "anchored": True, "inRecord": True, "onChain": True, "transaction": "tx-9"})
    assert _check(second["hash"])["own_chain"] is False
    assert _check(second["hash"])["sound"] is False
    assert _check(first["hash"])["own_chain"] is False


def test_a_call_to_the_persona_is_checked_by_the_gateway_alone(database, monkeypatch):
    monkeypatch.setattr(gate, "check", lambda user_id, receipt_hash: {"found": True, "anchored": True, "inRecord": True, "onChain": False, "transaction": "tx-9"})
    answer = _check("b" * 64)
    assert (answer["own_chain"], answer["on_chain"], answer["sound"]) == (None, False, False)


def test_a_hash_nobody_has_is_not_found(database, monkeypatch):
    monkeypatch.setattr(gate, "check", lambda user_id, receipt_hash: {"found": False})
    assert _check("d" * 64)["found"] is False


def test_what_is_not_a_hash_is_refused_before_anything_is_asked(database, monkeypatch):
    monkeypatch.setattr(gate, "check", lambda user_id, receipt_hash: pytest.fail("the gateway was asked"))
    with pytest.raises(HTTPException) as raised:
        _check("../../internal/calls")
    assert raised.value.status_code == 400
