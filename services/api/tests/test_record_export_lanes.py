"""The exported record says of each call what the receipts page says: which door the caller came to, and on whose word."""

from __future__ import annotations

import json

from agent.concordium import gate
from api import record_export
from tests.test_record_export import ANCHOR, _client, stored  # noqa: F401  (stored is a fixture these tests use)

BADGE = "JyP9YKdMU6vqcwZE7jxPm"
ACCOUNT = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
PEER = "0b7a3c6e-2d5f-4f7a-9c1e-6b1d2e3f4a5b"
PERSON = {
    "owner": "0x1111111111111111111111111111111111111111",
    "key": "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    "chain": "eip155:56",
    "ledger": "0x00000000000000000000000000000000000000aa",
    "restsOn": "Agent ID (one per user, non-transferable), read from BNB Chain",
}


def _line(**fields) -> dict:
    return {"hash": "c" * 64, "prev": "b" * 64, "at": "2026-11-22T10:00:00.000Z", "allowed": True, "error": None, "level": None, "peer": None, "badge": None, "ownerAccount": None, "anchoredIn": ANCHOR, **fields}


def _exported(monkeypatch, *lines) -> list[dict]:
    monkeypatch.setattr(gate, "record_of", lambda _user_id: gate.GateRecord(calls=list(lines), witnessed={}))
    return _client().get("/api/account/record.json").json()["calls_to_your_playdeck"]


def test_each_call_names_its_door_in_the_words_of_the_receipts_page(stored, monkeypatch):  # noqa: F811
    badge, known, public, holder, stand_in = _exported(
        monkeypatch,
        _line(level="verified", badge=BADGE, ownerAccount=ACCOUNT),
        _line(level="peer", peer=PEER),
        _line(level="public"),
        _line(level="agent-id", person=PERSON),
        _line(level="agent-id", person={**PERSON, "chain": "eip155:97", "restsOn": "a test stand-in for Agent ID, read from the BNB Chain test network"}),
    )
    assert (badge["lane"], badge["let_in_by"], badge["caller_badge"], badge["caller_owner_account"]) == ("verified", "verified owner on Concordium", BADGE, ACCOUNT)
    assert (known["lane"], known["let_in_by"], known["peer_id"]) == ("peer", "known agent, added by the owner", PEER)
    assert (public["lane"], public["let_in_by"]) == ("public", "no proof asked: the owner's door asks for none")
    assert (holder["lane"], holder["let_in_by"]) == ("agent-id", "Agent ID holders, read from BNB Chain")
    assert holder["person"] == {"owner": PERSON["owner"], "key": PERSON["key"], "chain": "eip155:56", "ledger": PERSON["ledger"], "rests_on": PERSON["restsOn"]}
    # An Agent ID caller has no badge and no Concordium account in the file, and the stand-in is never called Agent ID.
    assert holder["caller_badge"] is None and holder["caller_owner_account"] is None
    assert stand_in["let_in_by"] == "a test stand-in for Agent ID, read from the BNB Chain test network"
    for call in (known, public, holder, stand_in):
        assert "Concordium" not in call["let_in_by"]


def test_unchecked_is_said_only_of_a_call_the_gate_named_no_door_for(stored, monkeypatch):  # noqa: F811
    unnamed, later_door, half_named = _exported(monkeypatch, _line(), _line(level="something new"), _line(level="agent-id", person={**PERSON, "ledger": ""}))
    assert (unnamed["lane"], unnamed["let_in_by"]) == (None, "unchecked: Concordium was unreachable")
    assert (later_door["lane"], later_door["let_in_by"]) == ("something new", "the record does not say by which door")
    # Half a person block is not shown as one, and the file does not make up who vouched.
    assert half_named["person"] is None and half_named["let_in_by"] == "the record does not say by which door"


def test_a_refusal_has_its_reason_and_no_door_it_was_let_in_by(stored, monkeypatch):  # noqa: F811
    (refused,) = _exported(monkeypatch, _line(allowed=False, error="agent_id_not_bound", level="agent-id"))
    assert (refused["allowed"], refused["reason"], refused["lane"], refused["let_in_by"], refused["person"]) == (False, "agent_id_not_bound", "agent-id", None, None)


def test_the_file_says_its_version_and_what_a_calls_hash_covers(stored):  # noqa: F811
    record = _client().get("/api/account/record.json").json()
    assert record["format"] == "playdeck-record/1.1"
    note = record["integrity"]["calls_note"]
    assert "cannot be recomputed" in note and "BNB Chain" in note and "says nothing about Concordium" in note
    # The call from the fixture, written before the gate named doors, keeps every field it had.
    old = record["calls_to_your_playdeck"][0]
    assert (old["reason"], old["hash"], old["anchor_transaction"], old["let_in_by"]) == ("agent_proof_required", "c" * 64, ANCHOR, None)


def test_the_new_words_keep_the_file_free_of_what_must_not_be_in_it(stored, monkeypatch):  # noqa: F811
    monkeypatch.setattr(gate, "record_of", lambda _user_id: gate.GateRecord(calls=[_line(level="peer", peer=PEER), _line(level="agent-id", person=PERSON)], witnessed={}))
    text = json.dumps(_client().get("/api/account/record.json").json()).lower()
    for private in ("memory", "token", "access_token", "mail"):
        assert private not in text
    assert "kyc" not in text and record_export.FORMAT in json.dumps(_client().get("/api/account/record.json").json())
