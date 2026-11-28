"""A call keeps the door it came to, and on the Agent ID lane who stood behind it, on its way to the app (api/receipts.py)."""

from __future__ import annotations

from api import receipts as receipts_api

PERSON = {
    "owner": "0x1111111111111111111111111111111111111111",
    "key": "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
    "chain": "eip155:56",
    "ledger": "0x00000000000000000000000000000000000000aa",
    "restsOn": "Agent ID (one per user, non-transferable), read from BNB Chain",
}
CALL = {"at": "2026-11-22T10:00:00.000Z", "allowed": True, "error": None, "level": "agent-id", "peer": None, "badge": None, "ownerAccount": None, "hash": "a" * 64, "prev": "0" * 64, "anchoredIn": None}


def test_the_person_block_reaches_the_app_and_no_agent_is_made_up():
    shown = receipts_api._from_call({**CALL, "person": PERSON})
    assert shown["person"] == {"owner": PERSON["owner"], "key": PERSON["key"], "chain": "eip155:56", "ledger": PERSON["ledger"], "rests_on": PERSON["restsOn"]}
    # No badge, so no agent and no owner account: nothing here is verified on Concordium.
    assert shown["agent"] is None and shown["kind"] == "call" and shown["allowed"] is True


def test_every_other_call_has_none():
    assert receipts_api._from_call(CALL)["person"] is None
    assert receipts_api._from_call({**CALL, "person": None})["person"] is None
    badge_call = receipts_api._from_call({**CALL, "badge": "JyP9YKdMU6vqcwZE7jxPm", "ownerAccount": "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"})
    assert badge_call["person"] is None and badge_call["agent"]["badge"] == "JyP9YKdMU6vqcwZE7jxPm"


def test_half_a_block_is_not_shown_as_one():
    for broken in ("0x1111", {**PERSON, "owner": ""}, {**PERSON, "ledger": None}, {key: value for key, value in PERSON.items() if key != "chain"}):
        assert receipts_api._from_call({**CALL, "person": broken})["person"] is None
    assert receipts_api._from_call({**CALL, "person": {**PERSON, "restsOn": 7}})["person"]["rests_on"] is None


def test_each_door_is_passed_on_as_the_gate_named_it():
    assert receipts_api._from_call({**CALL, "level": "public"})["lane"] == "public"
    peer = receipts_api._from_call({**CALL, "level": "peer", "peer": "0b7a3c6e-2d5f-4f7a-9c1e-6b1d2e3f4a5b"})
    assert (peer["lane"], peer["peer"]) == ("peer", "0b7a3c6e-2d5f-4f7a-9c1e-6b1d2e3f4a5b")
    badge = receipts_api._from_call({**CALL, "level": "verified", "badge": "JyP9YKdMU6vqcwZE7jxPm", "ownerAccount": "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"})
    assert badge["lane"] == "verified" and badge["agent"]["badge"] == "JyP9YKdMU6vqcwZE7jxPm" and badge["peer"] is None
    assert receipts_api._from_call({**CALL, "person": PERSON})["lane"] == "agent-id"


def test_a_call_the_gate_named_no_door_for_says_so_and_is_not_given_one():
    # Let through with no badge and no door: the gate could not check. The app says that only for this.
    for unnamed in ({**CALL, "level": None}, {key: value for key, value in CALL.items() if key != "level"}, {**CALL, "level": ""}, {**CALL, "level": 7}):
        shown = receipts_api._from_call(unnamed)
        assert shown["lane"] is None and shown["agent"] is None and shown["person"] is None
    # A door a later gate adds is passed on as it is. The app says it does not know it.
    assert receipts_api._from_call({**CALL, "level": "something new"})["lane"] == "something new"
