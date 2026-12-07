"""The public Verify page's checks: each passes, fails or is not available, and none leaks what is private."""

from __future__ import annotations

import copy
import json
import threading

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import erc8004
from agent.a2a import card, card_signature
from agent.concordium import gate, registration, service
from agent.concordium.registration import ChainState
from agent.playdeck_identity import keypair_from_seed
from api import public_verify
from api import receipts as receipts_api
from services import vault_client

USER = "98de3320-8822-4c2e-9fe1-445841c5410c"
BASE = "https://gate.example.test/api/persona"
CARD_URL = f"{BASE}/{USER}/.well-known/agent-card.json"
REGISTRATION_URL = f"{BASE}/{USER}/.well-known/agent-registration.json"
BADGE = "JyP9YKdMU6vqcwZE7jxPm"
OWNER = "3fNm7dtiExampleOwnerAccount"
RECEIPT_HASH = "a" * 64
TRANSACTION = "b" * 64
COMPOSE_HASH = "c" * 64
# Words only the owner may read. They must never reach the public answer.
PRIVATE_WORDS = "Sent the pilot terms to Acme"
KEYPAIR = keypair_from_seed(bytes(range(32)))
OTHER_KEYPAIR = keypair_from_seed(bytes(range(1, 33)))


def _card(keypair=KEYPAIR) -> dict:
    unsigned = {
        "name": "Dana Park",
        "description": "Builds bridges.",
        "supportedInterfaces": [{"url": f"{BASE}/{USER}/a2a/v1", "protocolBinding": "JSONRPC", "protocolVersion": "1.0"}],
        "version": "1.0",
        "capabilities": {"streaming": True, "pushNotifications": True},
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [{"id": "general", "name": "General", "description": "Anything.", "tags": ["general"]}],
        "x-playdeck": {"publicKey": keypair.public_key_string},
    }
    signature = card_signature.sign_card(unsigned, keypair, jku=f"{BASE}/{USER}/.well-known/jwks.json")
    return {**unsigned, "signatures": [signature]}


def _registration_file() -> dict:
    return {
        "type": erc8004.REGISTRATION_TYPE,
        "name": "Dana Park",
        "services": [{"name": "A2A", "endpoint": CARD_URL, "version": "1.0"}],
        "registrations": [{"agentId": 42, "agentRegistry": "ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0"}],
    }


def _trusted_vault() -> vault_client.VaultStatus:
    return vault_client.VaultStatus(
        configured=True,
        reachable=True,
        compose_hash=COMPOSE_HASH,
        quote_verified=True,
        bound_to_key=True,
        code_matches=True,
        checked_at="2026-11-21T09:00:00Z",
        evidence={"nonce": "n", "quote": "q" * 40, "verifier": {"verified": True, "tee": "TDX"}},
    )


class _World:
    """Everything the checks read, standing in for the vault, the gateway, the chain and the web."""

    def __init__(self):
        self.vault = _trusted_vault()
        self.listing = {
            "available": True,
            "receipts": [
                {"hash": "d" * 64, "at": "2026-11-21T10:00:00.000Z", "kind": "decision", "what": "Not anchored yet", "anchor": None},
                {"hash": RECEIPT_HASH, "at": "2026-11-21T08:00:00.000Z", "kind": "decision", "what": PRIVATE_WORDS, "detail": "secret detail", "anchor": TRANSACTION},
            ],
        }
        self.receipt_check = {"found": True, "anchored": True, "own_chain": True, "in_record": True, "on_chain": True, "transaction": TRANSACTION, "sound": True}
        self.record = {"badge": BADGE, "status": "pinned", "owner_account": OWNER, "token_id": "42", "network": "testnet", "key_namespace": "eip155:84532", "key_address": "0xabc"}
        self.badge_check = {"token_id": 42, "badge_valid": True, "issues": [], "on_chain": {"owner_account": OWNER, "status": "Active"}}
        self.chain = ChainState(owner=OWNER, token_id="42", badge=BADGE)
        self.documents = {CARD_URL: (200, json.dumps(_card())), REGISTRATION_URL: (200, json.dumps(_registration_file()))}
        self.persona = {"user_id": USER, "active": True}


@pytest.fixture
def world(monkeypatch):
    state = _World()
    public_verify._cache.clear()
    public_verify._HITS.clear()
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(config, "VAULT_EXPECTED_COMPOSE_HASH", COMPOSE_HASH)
    monkeypatch.setattr(vault_client, "check", lambda force=False: state.vault)
    monkeypatch.setattr(receipts_api, "_read", lambda _user_id: state.listing)
    monkeypatch.setattr(receipts_api, "_check", lambda _user_id, _hash: state.receipt_check)
    monkeypatch.setattr(registration, "load_record", lambda _user_id: state.record)
    monkeypatch.setattr(registration, "key_of", lambda _user_id: object())
    monkeypatch.setattr(registration, "read_chain", lambda _key: state.chain)
    monkeypatch.setattr(service, "check_badge", lambda _badge: state.badge_check)
    monkeypatch.setattr(card, "active_persona", lambda _user_id: state.persona)
    monkeypatch.setattr(card, "card_url", lambda user_id: f"{BASE}/{user_id}/.well-known/agent-card.json")
    monkeypatch.setattr(card, "build_persona_jwks", lambda _user_id: {"keys": [card_signature.public_jwk(KEYPAIR)]})

    def fetch(url: str) -> httpx.Response:
        if url not in state.documents:
            raise httpx.ConnectError("no route to host")
        status, text = state.documents[url]
        return httpx.Response(status, text=text, request=httpx.Request("GET", url))

    monkeypatch.setattr(public_verify, "_fetch", fetch)
    return state


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(public_verify.router, prefix="/api/public")
    return TestClient(app)


def _verify(user_id: str = USER) -> dict:
    response = _client().get(f"/api/public/verify/{user_id}")
    assert response.status_code == 200, response.text
    return response.json()


def _by_id(answer: dict) -> dict[str, dict]:
    return {check["id"]: check for check in answer["checks"]}


def test_every_check_passes_for_a_persona_whose_proofs_all_hold(world):
    answer = _verify()
    checks = _by_id(answer)
    assert list(checks) == ["vault", "receipts", "owner", "card", "registration"]
    assert {check_id: check["status"] for check_id, check in checks.items()} == dict.fromkeys(checks, "pass")
    assert answer["card_url"] == CARD_URL
    # The newest anchored receipt is the one checked, not the newer one still waiting for its anchor.
    assert checks["receipts"]["details"]["hash"] == RECEIPT_HASH
    assert checks["receipts"]["link"]["url"] == f"https://ccdexplorer.io/testnet/transaction/{TRANSACTION}"
    assert checks["owner"]["link"]["url"].endswith(f"/v1/check-badge/{BADGE}?network=testnet")
    assert checks["card"]["details"]["key"] == KEYPAIR.public_key_string
    assert all(check["checked_by"] == "server" and check["evidence"] and check["source"] for check in checks.values())


def test_a_vault_that_is_not_running_is_not_available_rather_than_failed(world):
    world.vault = vault_client.VaultStatus(configured=True, problem="the vault did not answer")
    vault = _by_id(_verify())["vault"]
    assert vault["status"] == "unavailable"
    assert vault["evidence"] == "The sealed vault is not running right now."


def test_a_vault_running_other_code_fails(world):
    world.vault.code_matches = False
    world.vault.problem = "the vault runs code other than the expected compose hash"
    vault = _by_id(_verify())["vault"]
    assert vault["status"] == "fail"
    assert "expected compose hash" in vault["evidence"]


def test_a_persona_with_no_badge_is_not_available_with_the_reason_said_plainly(world):
    world.record = {"status": "key_bound", "badge": None}
    owner = _by_id(_verify())["owner"]
    assert owner["status"] == "unavailable"
    assert owner["evidence"] == "This agent is not registered on Concordium yet."


def test_a_badge_whose_key_is_bound_to_someone_else_fails(world):
    world.chain = ChainState(owner="3SomeoneElse", token_id="42", badge=BADGE)
    owner = _by_id(_verify())["owner"]
    assert owner["status"] == "fail"
    assert "Key Registry" in owner["evidence"]


def test_a_badge_concordium_does_not_accept_fails_with_its_first_issue(world):
    world.badge_check = {**world.badge_check, "badge_valid": False, "issues": ["hash_matches_on_chain failed"]}
    owner = _by_id(_verify())["owner"]
    assert owner["status"] == "fail"
    assert "hash_matches_on_chain failed" in owner["evidence"]


def test_a_registry_service_that_does_not_answer_is_not_available(world, monkeypatch):
    def unreachable(_badge):
        raise service.RegistryError("check-badge: the registry service is unreachable (ConnectError)")

    monkeypatch.setattr(service, "check_badge", unreachable)
    owner = _by_id(_verify())["owner"]
    assert owner["status"] == "unavailable"
    assert owner["evidence"] == "Concordium's badge check did not answer."


def _key_registry_that_fails(times: int):
    """A Key Registry read that raises for its first `times` calls and then answers; it counts every call."""
    calls = {"count": 0}

    def read(_key):
        calls["count"] += 1
        if calls["count"] <= times:
            raise service.RegistryError("owner_of_key: the registry service answered 502")
        return ChainState(owner=OWNER, token_id="42", badge=BADGE)

    return read, calls


def test_one_failed_key_registry_read_is_tried_again(world, monkeypatch):
    read, calls = _key_registry_that_fails(times=1)
    monkeypatch.setattr(registration, "read_chain", read)
    assert _by_id(_verify())["owner"]["status"] == "pass"
    assert calls["count"] == 2


def test_a_key_registry_that_does_not_answer_does_not_hide_a_good_badge(world, monkeypatch):
    read, calls = _key_registry_that_fails(times=99)
    monkeypatch.setattr(registration, "read_chain", read)
    owner = _by_id(_verify())["owner"]
    assert calls["count"] == public_verify._KEY_REGISTRY_TRIES
    assert owner["status"] == "unavailable"
    assert owner["evidence"].startswith("Concordium's badge check passed for agent 42, but the Key Registry could not be read")
    assert "registry service did not answer" not in owner["evidence"]
    # What the badge check found is still shown; only the binding is unknown.
    assert (owner["details"]["badge_valid"], owner["details"]["owner_account"], owner["details"]["key_bound_to"]) == (True, OWNER, None)


def test_a_key_registry_read_that_runs_over_is_given_up_on_and_tried_once_more(world, monkeypatch):
    release = threading.Event()
    calls = {"count": 0}

    def stuck(_key):
        calls["count"] += 1
        release.wait(timeout=5.0)
        return world.chain

    monkeypatch.setattr(public_verify, "_KEY_REGISTRY_READ_SECONDS", 0.05)
    monkeypatch.setattr(registration, "read_chain", stuck)
    try:
        owner = _by_id(_verify())["owner"]
    finally:
        release.set()
    assert calls["count"] == 2
    assert owner["status"] == "unavailable"
    assert "did not come back within 0.05 seconds" in owner["evidence"]


def test_a_bad_badge_still_fails_when_the_key_registry_does_not_answer(world, monkeypatch):
    world.badge_check = {**world.badge_check, "badge_valid": False, "issues": ["hash_matches_on_chain failed"]}
    read, _calls = _key_registry_that_fails(times=99)
    monkeypatch.setattr(registration, "read_chain", read)
    owner = _by_id(_verify())["owner"]
    assert owner["status"] == "fail"
    assert "hash_matches_on_chain failed" in owner["evidence"]


def test_an_agent_with_no_active_key_says_so_and_keeps_the_badge_result(world, monkeypatch):
    def no_key(_user_id):
        raise registration.RegistrationError("Create your agent first.")

    monkeypatch.setattr(registration, "key_of", no_key)
    owner = _by_id(_verify())["owner"]
    assert owner["status"] == "unavailable"
    assert "no active key to look up in the Key Registry" in owner["evidence"]
    assert owner["details"]["badge_valid"] is True


def test_a_tampered_card_fails(world):
    tampered = _card()
    tampered["name"] = "Someone Else"
    world.documents[CARD_URL] = (200, json.dumps(tampered))
    assert _by_id(_verify())["card"]["status"] == "fail"


def test_a_card_signed_by_another_key_fails(world):
    world.documents[CARD_URL] = (200, json.dumps(_card(OTHER_KEYPAIR)))
    assert _by_id(_verify())["card"]["status"] == "fail"


def test_a_card_that_cannot_be_fetched_is_not_available(world):
    del world.documents[CARD_URL]
    card_check = _by_id(_verify())["card"]
    assert card_check["status"] == "unavailable"
    assert "could not be fetched" in card_check["evidence"]


def test_a_registration_file_that_names_another_card_fails(world):
    other = copy.deepcopy(_registration_file())
    other["services"][0]["endpoint"] = "https://elsewhere.test/agent-card.json"
    world.documents[REGISTRATION_URL] = (200, json.dumps(other))
    assert _by_id(_verify())["registration"]["status"] == "fail"


def test_a_registration_file_not_served_yet_is_not_available(world):
    world.documents[REGISTRATION_URL] = (404, json.dumps({"error": "not_found"}))
    assert _by_id(_verify())["registration"]["status"] == "unavailable"


def test_a_receipt_the_chain_does_not_carry_fails(world):
    world.receipt_check = {**world.receipt_check, "on_chain": False, "sound": False}
    receipts = _by_id(_verify())["receipts"]
    assert receipts["status"] == "fail"
    assert "transaction" in receipts["evidence"]


def test_a_sound_receipt_is_said_to_be_covered_through_the_chain_not_carried(world):
    # The transaction holds the record's head when the anchor was made, not the receipt's own hash.
    receipts = _by_id(_verify())["receipts"]
    assert "covered through the hash chain" in receipts["evidence"] and "carried" not in receipts["evidence"]
    assert "head hash" not in receipts["evidence"]

    head = "c" * 64
    world.receipt_check = {**world.receipt_check, "anchored_head": head, "anchored_count": 41}
    public_verify._cache.clear()
    receipts = _by_id(_verify())["receipts"]
    assert receipts["evidence"].endswith(f"which holds head hash {head[:10]}…{head[-4:]} (line 41 of the gateway's record).")
    assert (receipts["details"]["anchored_head"], receipts["details"]["anchored_count"]) == (head, 41)


def test_no_anchored_receipt_yet_is_not_available(world):
    for receipt in world.listing["receipts"]:
        receipt["anchor"] = None
    assert _by_id(_verify())["receipts"]["status"] == "unavailable"


def test_a_gateway_that_does_not_answer_is_not_available(world, monkeypatch):
    def unreachable(_user_id):
        raise gate.GateUnavailable("The gate could not be reached (ConnectError).")

    monkeypatch.setattr(receipts_api, "_read", unreachable)
    assert _by_id(_verify())["receipts"]["status"] == "unavailable"


def test_a_check_that_breaks_unexpectedly_does_not_take_the_others_down(world, monkeypatch):
    def broken(_user_id):
        raise RuntimeError("database is away")

    monkeypatch.setattr(registration, "load_record", broken)
    checks = _by_id(_verify())
    assert checks["owner"]["status"] == "unavailable"
    assert checks["vault"]["status"] == "pass"


def test_the_answer_carries_nothing_private(world):
    text = json.dumps(_verify())
    for private in (PRIVATE_WORDS, "secret detail", '"what"', '"detail"', '"quote"', '"nonce"'):
        assert private not in text
    assert config.VAULT_API_SECRET == "" or config.VAULT_API_SECRET not in text


def test_the_answer_is_kept_for_a_minute(world, monkeypatch):
    calls = []
    monkeypatch.setattr(vault_client, "check", lambda force=False: calls.append(1) or world.vault)
    first, second = _verify(), _verify()
    assert first == second
    assert len(calls) == 1


def test_an_unknown_persona_and_a_malformed_id_are_not_found(world):
    world.persona = None
    assert _client().get(f"/api/public/verify/{USER}").status_code == 404
    assert _client().get("/api/public/verify/not-a-user").status_code == 404


def test_fresh_checks_are_limited_per_caller(world, monkeypatch):
    monkeypatch.setattr(public_verify, "_MAX_FRESH_PER_WINDOW", 1)
    client = _client()
    other = "11111111-2222-3333-4444-555555555555"
    assert client.get(f"/api/public/verify/{USER}").status_code == 200
    # The same persona again comes from the cache and does not count.
    assert client.get(f"/api/public/verify/{USER}").status_code == 200
    assert client.get(f"/api/public/verify/{other}").status_code == 429
