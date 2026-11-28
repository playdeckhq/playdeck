"""The owner's record export: every receipt with its hash and anchor, a chain anyone can recheck, no legal overclaim."""

from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import receipts
from agent.concordium import gate, identity
from api import account_export, record_export
from api.auth import get_current_user

OWNER = "11111111-1111-1111-1111-111111111111"
ANCHOR = "49c28a4aa84bc0e0d6f1384cb699db21050c3aeafd1e069ebb2d54eb788939a6"


def _rows() -> list[dict]:
    rows, previous = [], receipts.CHAIN_START
    for seq, (what, at) in enumerate(
        [("Approved the reply to Dana", "2026-11-19T02:36:46.123Z"), ("Refused an <unknown> agent", "2026-11-19T03:00:00.000Z")],
        start=1,
    ):
        fields = {"kind": "decision", "decided_by": "you" if seq == 1 else "rule", "outcome": "done", "what": what, "detail": None, "app": None}
        digest = receipts.receipt_hash(previous, owner=OWNER, at=at, **fields)
        rows.append({"user_id": OWNER, "seq": seq, "at": at, "prev_hash": previous, "hash": digest, "source": None, **fields})
        previous = digest
    return rows


@pytest.fixture
def stored(monkeypatch):
    rows = _rows()
    written: list[dict] = []
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(account_export, "_own_receipts", lambda _user_id: rows)
    monkeypatch.setattr(identity, "of_user", lambda _user_id: None)
    monkeypatch.setattr(
        gate,
        "record_of",
        lambda _user_id: gate.GateRecord(
            calls=[{"hash": "c" * 64, "at": "2026-11-19T04:00:00.000Z", "allowed": False, "error": "agent_proof_required", "anchoredIn": ANCHOR}],
            witnessed={rows[0]["hash"]: ANCHOR},
        ),
    )
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append({"user_id": user_id, **fields}))
    return rows, written


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(record_export.router, prefix="/api/account")
    app.dependency_overrides[get_current_user] = lambda: {"id": OWNER}
    return TestClient(app)


def test_the_json_record_carries_every_event_with_its_hash_and_anchor(stored):
    rows, written = stored
    response = _client().get("/api/account/record.json")
    assert response.status_code == 200
    assert response.headers["content-disposition"].startswith('attachment; filename="playdeck-record-')
    record = response.json()
    assert record["integrity"]["chain_holds"] is True
    assert record["integrity"]["anchors_read"] is True
    first, second = record["events"]
    assert (first["hash"], first["previous_hash"], first["decided_by"]) == (rows[0]["hash"], receipts.CHAIN_START, "the owner")
    assert first["anchor_url"] == f"https://ccdexplorer.io/testnet/transaction/{ANCHOR}"
    assert (second["decided_by"], second["anchor_transaction"]) == ("a rule the owner set", None)
    assert record["calls_to_your_playdeck"][0]["reason"] == "agent_proof_required"
    assert written and written[0]["what"] == "Exported your record of decisions"


def test_a_changed_event_shows_in_the_record(stored):
    rows, _ = stored
    rows[0]["what"] = "Approved nothing"
    assert _client().get("/api/account/record.json").json()["integrity"]["chain_holds"] is False


def test_the_record_never_says_it_is_required_today(stored):
    text = _client().get("/api/account/record.json").text.lower()
    assert "2 december 2027" in text
    assert "shaped for" in text
    for overclaim in ("required by", "compliant with", "complies with", "mandatory"):
        assert overclaim not in text


def test_the_page_escapes_what_it_shows_and_links_the_anchor(stored):
    page = _client().get("/api/account/record.html").text
    assert "Refused an &lt;unknown&gt; agent" in page
    assert "<unknown>" not in page
    assert f"https://ccdexplorer.io/testnet/transaction/{ANCHOR}" in page
    assert "The chain of hashes holds" in page


def test_a_gateway_that_does_not_answer_still_gives_the_record_without_anchors(stored, monkeypatch):
    def unreachable(_user_id):
        raise gate.GateUnavailable("The gate could not be reached (ConnectError).")

    monkeypatch.setattr(gate, "record_of", unreachable)
    record = _client().get("/api/account/record.json").json()
    assert record["integrity"]["anchors_read"] is False
    assert [event["anchor_transaction"] for event in record["events"]] == [None, None]


def test_nothing_private_is_in_the_record(stored):
    text = json.dumps(_client().get("/api/account/record.json").json())
    for private in ("memory", "token", "access_token", "mail"):
        assert private not in text.lower()
