"""
Playdeck paying the fee for an owner's registry calls (agent/concordium/sponsoring.py). The gateway is a function
that answers as the real one does; nothing leaves the machine.
"""

from __future__ import annotations

import hashlib
import hmac
import re

import httpx
import pytest

import config
from agent import receipts
from agent.concordium import registration, sponsoring

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER_USER = "9a41d2f0-5b7e-4c1a-8e3d-2f6b7c8d9e0a"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
SPONSOR = "2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr"
STRANGER = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
TX = "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d"
REGISTER = {"contract_address": {"index": 12802, "subindex": 0}, "receive_name": "CIS-8004.register", "parameter_hex": "00", "suggested_energy": 5000}


@pytest.fixture
def world(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "https://gate.internal")
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "gate-key")
    record: dict = {"owner_account": None}
    monkeypatch.setattr(registration, "load_record", lambda user_id: record)
    sent: list[dict] = []
    answer = {"status": 200, "body": {"sponsored": True, "sponsor": SPONSOR, "transaction": '{"version":1}', "expiry": "1800000000"}}

    def post(url, headers=None, json=None, timeout=None):
        sent.append({"url": url, "headers": headers, "json": json})
        if answer["status"] == "down":
            raise httpx.ConnectError("no route")
        return httpx.Response(answer["status"], json=answer["body"], request=httpx.Request("POST", url))

    monkeypatch.setattr(sponsoring.httpx, "post", post)
    written: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append(fields) or {"hash": "ab" * 32, **fields})
    return {"record": record, "sent": sent, "answer": answer, "written": written}


def test_a_registry_step_is_passed_to_the_gate_with_the_owner_as_sender(world):
    answer = sponsoring.sponsor(USER, OWNER, REGISTER)
    assert answer == {"sponsored": True, "sponsor": SPONSOR, "transaction": '{"version":1}', "expiry": "1800000000"}
    (sent,) = world["sent"]
    assert sent["url"] == "https://gate.internal/internal/sponsor" and sent["headers"] == {"X-Gate-Key": "gate-key"}
    assert sent["json"] == {"caller": sent["json"]["caller"], "sender": OWNER, "network": "testnet", "call": REGISTER}


def test_each_request_names_who_asked_by_a_keyed_hash_never_the_user_id(world):
    # The gateway counts free calls per caller. Before a key is bound a call may name any sender, so a signed-in
    # stranger can name the owner's account: the request still names the stranger, and only their calls are spent.
    sponsoring.sponsor(USER, OWNER, REGISTER)
    sponsoring.sponsor(USER, OWNER, REGISTER)
    sponsoring.sponsor(OTHER_USER, OWNER, REGISTER)
    owners, again, strangers = (sent["json"]["caller"] for sent in world["sent"])
    assert owners == again == hmac.new(b"gate-key", b"playdeck-sponsor-caller:" + USER.encode(), hashlib.sha256).hexdigest()
    # The form the gateway takes: 64 lower-case hex characters.
    assert re.fullmatch(r"[0-9a-f]{64}", owners) and re.fullmatch(r"[0-9a-f]{64}", strangers)
    assert strangers != owners
    assert USER not in str(world["sent"]) and OTHER_USER not in str(world["sent"])


def test_anything_but_a_registry_owner_call_is_not_passed_on(world):
    transfer = {**REGISTER, "receive_name": "CIS-8004.transfer"}
    elsewhere = {**REGISTER, "contract_address": {"index": 1, "subindex": 0}}
    assert sponsoring.sponsor(USER, OWNER, transfer)["sponsored"] is False
    assert sponsoring.sponsor(USER, OWNER, elsewhere)["sponsored"] is False
    assert world["sent"] == []


def test_once_bound_only_the_owner_gets_its_fees_paid(world):
    world["record"]["owner_account"] = OWNER
    with pytest.raises(registration.RegistrationError):
        sponsoring.sponsor(USER, STRANGER, REGISTER)
    assert world["sent"] == []


@pytest.mark.parametrize(
    ("status", "body", "reason"),
    [
        (429, {"sponsored": False, "reason": "this account has had 10 free transactions today"}, "10 free transactions"),
        (403, {"sponsored": False, "reason": "the registry would refuse this call: RejectedReceive"}, "RejectedReceive"),
        ("down", None, "could not be reached"),
    ],
)
def test_a_refusal_or_a_gate_that_is_down_leaves_the_owner_to_pay(world, status, body, reason):
    world["answer"].update(status=status, body=body)
    answer = sponsoring.sponsor(USER, OWNER, REGISTER)
    assert answer["sponsored"] is False and reason in answer["reason"]


def test_without_a_gate_nothing_is_sponsored(world, monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "")
    assert sponsoring.sponsor(USER, OWNER, REGISTER) == {"sponsored": False, "reason": "This server has no fee payer set up."}


def test_a_sent_step_leaves_a_receipt_naming_sender_and_sponsor(world):
    sponsoring.record_sent(USER, step="register", transaction=TX, sender=OWNER, sponsor_account=SPONSOR)
    sponsoring.record_sent(USER, step="switch_off", transaction="cd" * 32, sender=OWNER, sponsor_account=None)
    paid, unpaid = world["written"]
    assert paid["what"] == "You registered your persona in the Agent Registry on Concordium"
    assert f"signed in your wallet by {OWNER}; Playdeck paid the fee as sponsor ({SPONSOR})" in paid["detail"]
    assert paid["source"] == f"concordium:{TX}" and paid["kind"] == "permission"
    assert "you paid the fee" in unpaid["detail"] and unpaid["kind"] == "action"
    with pytest.raises(registration.RegistrationError):
        sponsoring.record_sent(USER, step="transfer", transaction=TX, sender=OWNER, sponsor_account=None)
