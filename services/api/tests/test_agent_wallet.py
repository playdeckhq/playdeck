"""
Pointing the persona's agentWallet at its own account (agent/concordium/agent_wallet.py). The registry service and
the vault are stubs that answer as the real ones do; nothing leaves the machine.
"""

from __future__ import annotations

import struct

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from agent import receipts
from agent.concordium import agent_wallet, registration, sellers, service
from services import vault_client

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
VAULT_ACCOUNT = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"
STRANGER = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
NOW_MS = 1_795_000_000_000
MESSAGE = struct.pack("<26sQ32s32sQQQQ32s", b"CIS-8004/v1/setAgentWallet", 1259, b"\x01" * 32, b"\x02" * 32, 0, NOW_MS + 600_000, 12802, 0, b"\x42" * 32)


@pytest.fixture
def world(monkeypatch):
    key = Ed25519PrivateKey.generate()
    public = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()
    state = {"agent": {"token_id": 1259, "status": "Active", "owner_account": OWNER, "agent_wallet": OWNER}, "vault": VAULT_ACCOUNT, "signs": "yes"}
    calls: list[tuple[str, dict]] = []

    def call(tool, **arguments):
        calls.append((tool, arguments))
        if tool == "agent_of":
            return state["agent"]
        if tool == "set_agent_wallet_canonical_bytes":
            return {"byte_length": 162, "bytes_hex": MESSAGE.hex(), "owner_account": OWNER, "wallet_set_nonce": 0}
        if tool == "build_set_agent_wallet":
            return {"contract_address": {"index": 12802, "subindex": 0}, "receive_name": "CIS-8004.setAgentWallet", "parameter_hex": "08", "suggested_energy": 30000}
        raise AssertionError(tool)

    def vault_sign(persona, *, token_id, owner, message_hex):
        if state["signs"] == "outdated":
            raise vault_client.VaultOutdated("the vault has no /wallet/agent-wallet-sign yet")
        signature = key.sign(bytes.fromhex(message_hex)) if state["signs"] == "yes" else bytes(64)
        return {"account": VAULT_ACCOUNT, "signature": signature.hex(), "public_key": public}

    monkeypatch.setattr(service, "call", call)
    monkeypatch.setattr(registration, "load_record", lambda user_id: {"token_id": "1259"})
    monkeypatch.setattr(vault_client, "wallet_address", lambda persona: state["vault"])
    monkeypatch.setattr(vault_client, "wallet_agent_wallet_sign", vault_sign)
    written: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append(fields) or fields)
    return {"state": state, "calls": calls, "written": written}


def prepare():
    return agent_wallet.prepare(USER, OWNER, now_ms=lambda: NOW_MS)


def test_the_owner_gets_a_call_naming_the_persona_account_with_its_signature(world):
    answer = prepare()
    assert answer["status"] == "ready" and answer["wallet"] == VAULT_ACCOUNT
    assert answer["transaction"]["receive_name"] == "CIS-8004.setAgentWallet"
    built = dict(world["calls"])["build_set_agent_wallet"]
    assert built["new_wallet"] == VAULT_ACCOUNT and built["sender"] == OWNER and built["deadline_unix_ms"] == NOW_MS + 600_000
    (receipt,) = world["written"]
    assert receipt["what"] == "Your persona's account agreed to receive its payments"


def test_until_the_vault_is_redeployed_the_wallet_stays_the_owner_account(world):
    world["state"]["signs"] = "outdated"
    answer = prepare()
    assert answer == {"status": "unavailable", "reason": answer["reason"], "wallet": OWNER, "transaction": None}
    assert "stay with your account" in answer["reason"]
    assert "build_set_agent_wallet" not in dict(world["calls"]) and world["written"] == []


def test_a_signature_that_does_not_hold_never_reaches_the_owner(world):
    world["state"]["signs"] = "bad"
    with pytest.raises(vault_client.VaultUnavailable):
        prepare()
    assert "build_set_agent_wallet" not in dict(world["calls"])


def test_nothing_to_do_when_chain_already_names_the_persona_account(world):
    world["state"]["agent"]["agent_wallet"] = VAULT_ACCOUNT
    assert prepare()["status"] == "done"


def test_no_persona_wallet_or_vault_down_keeps_the_owner_account(world, monkeypatch):
    world["state"]["vault"] = None
    assert prepare()["status"] == "unavailable"

    def down(persona):
        raise vault_client.VaultUnavailable("the vault did not answer: ConnectError")

    monkeypatch.setattr(vault_client, "wallet_address", down)
    assert prepare()["status"] == "unavailable"


@pytest.mark.parametrize(("change", "words"), [({"owner_account": STRANGER}, "Only the account"), ({"status": "Revoked"}, "not show this persona as active")])
def test_only_the_owner_of_an_active_agent_can_move_its_wallet(world, change, words):
    world["state"]["agent"].update(change)
    with pytest.raises(registration.RegistrationError, match=words):
        prepare()


def test_after_the_move_the_wallet_is_read_from_chain_again(world, monkeypatch):
    forgotten: list[str] = []
    monkeypatch.setattr(sellers, "forget_wallet", forgotten.append)
    agent_wallet.moved(USER)
    assert forgotten == ["1259"]


@pytest.mark.parametrize(("status", "detail", "outdated"), [(404, "Not Found", True), (404, "no such token", False), (403, "the message names another owner", False)])
def test_a_vault_without_the_route_is_told_apart_from_a_refusal(monkeypatch, status, detail, outdated):
    import httpx

    monkeypatch.setattr(vault_client, "check", lambda force=False: type("Trusted", (), {"trusted": True, "problem": None})())
    monkeypatch.setattr(vault_client.httpx, "request", lambda method, url, **kwargs: httpx.Response(status, json={"detail": detail}))
    with pytest.raises(vault_client.VaultUnavailable) as raised:
        vault_client.wallet_agent_wallet_sign(USER, token_id="1259", owner=OWNER, message_hex=MESSAGE.hex())
    assert isinstance(raised.value, vault_client.VaultOutdated) is outdated
