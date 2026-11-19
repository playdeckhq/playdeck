"""
The vault without the hardware: keys, sealing, use, signing, rules and the wipe.

    cd services/vault && VAULT_DEV_FAKE=1 VAULT_API_SECRET=test VAULT_DATA=/tmp/vault-test .venv/bin/pytest -q
"""

from __future__ import annotations

import hashlib
import importlib
import json
import os
import sys
import tempfile

import httpx
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi.testclient import TestClient

SECRET = "test-secret"


@pytest.fixture()
def vault(monkeypatch):
    # given a fresh data directory and no hardware
    data = tempfile.mkdtemp(prefix="vault-test-")
    monkeypatch.setenv("VAULT_DEV_FAKE", "1")
    monkeypatch.setenv("VAULT_API_SECRET", SECRET)
    monkeypatch.setenv("VAULT_DATA", data)
    sys.modules.pop("vault", None)
    module = importlib.import_module("vault")
    yield module, TestClient(module.app)


def api(client: TestClient):
    return {"X-Vault-Key": SECRET}


def test_identity_gives_a_public_key_that_signs_receipts(vault):
    module, client = vault
    # given the vault is up
    # when its identity and a signed receipt are fetched
    identity = client.get("/identity").json()
    signed = client.post("/sign", json={"persona": "p1", "payload": {"what": "sent mail"}}, headers=api(client)).json()
    # then the signature checks against the identity's key
    public = Ed25519PublicKey.from_public_bytes(bytes.fromhex(identity["vault_key"]))
    body = module.canonical({"persona": "p1", "what": "sent mail"})
    public.verify(bytes.fromhex(signed["signature"]), body)


def test_attestation_binds_the_key_and_the_nonce(vault):
    module, client = vault
    # given a caller's nonce
    nonce = "0a" * 16
    # when the attestation is asked for
    answer = client.get("/attestation", params={"nonce": nonce}).json()
    # then report_data is the hash of the vault key and that nonce
    expected = hashlib.sha256(bytes.fromhex(answer["vault_key"]) + bytes.fromhex(nonce)).hexdigest()
    assert answer["report_data"] == expected


def test_attestation_refuses_a_bad_nonce(vault):
    _, client = vault
    # when the nonce is not hex, or too short
    # then the request is refused
    assert client.get("/attestation", params={"nonce": "zz"}).status_code == 400


def test_sealed_token_is_never_returned(vault):
    _, client = vault
    # given a sealed token
    client.post("/seal", json={"persona": "p1", "name": "google", "value": "ya29.secret", "hosts": ["gmail.googleapis.com"]}, headers=api(client))
    # when the sealed list is read
    listing = client.get("/sealed/p1", headers=api(client)).json()
    # then the value is nowhere in the answer
    assert "ya29.secret" not in json.dumps(listing) and listing["tokens"][0]["name"] == "google"


def test_use_sends_the_token_only_to_an_allowed_host(vault, monkeypatch):
    module, client = vault
    client.post("/seal", json={"persona": "p1", "name": "google", "value": "ya29.secret", "hosts": ["gmail.googleapis.com"]}, headers=api(client))
    seen = {}

    def fake_request(method, url, headers=None, json=None, timeout=None):
        seen.update(method=method, url=url, auth=headers.get("Authorization"))
        return httpx.Response(200, json={"ok": True}, request=httpx.Request(method, url))

    monkeypatch.setattr(module.httpx, "request", fake_request)
    # when the API uses the token against the allowed host
    allowed = client.post("/use", json={"persona": "p1", "name": "google", "method": "get", "url": "https://gmail.googleapis.com/gmail/v1/users/me/labels"}, headers=api(client))
    # and against another host
    refused = client.post("/use", json={"persona": "p1", "name": "google", "method": "GET", "url": "https://evil.example/steal"}, headers=api(client))
    # then the token went to Google only, as a bearer header
    assert (allowed.json()["status"], seen["auth"], refused.status_code) == (200, "Bearer ya29.secret", 403)


def test_rules_decide_before_the_model_acts(vault):
    _, client = vault
    # given rules: mail allowed, payments wait for the owner, spend capped
    client.put("/rules/p1", json={"max_spend_micro_ccd": 1_000_000, "allowed_apps": ["google"], "needs_approval": ["pay"]}, headers=api(client))

    def decide(action):
        return client.post("/decide", json={"persona": "p1", "action": action}, headers=api(client)).json()["decision"]

    # when four actions are proposed
    verdicts = [
        decide({"kind": "send_mail", "app": "google"}),
        decide({"kind": "send_mail", "app": "notion"}),
        decide({"kind": "pay", "app": "", "amount_micro_ccd": 10}),
        decide({"kind": "tip", "app": "google", "amount_micro_ccd": 5_000_000}),
    ]
    # then each gets the verdict its rule gives
    assert verdicts == ["allow", "deny", "approve", "deny"]


def test_no_rules_means_nothing_is_allowed(vault):
    _, client = vault
    # given a persona with no rules
    # when any action is proposed
    verdict = client.post("/decide", json={"persona": "new", "action": {"kind": "send_mail", "app": "google"}}, headers=api(client)).json()
    # then it is denied
    assert verdict["decision"] == "deny"


def test_wipe_removes_tokens_and_stops_signing(vault):
    _, client = vault
    # given a persona with a token and rules
    client.post("/seal", json={"persona": "p1", "name": "google", "value": "t", "hosts": ["gmail.googleapis.com"]}, headers=api(client))
    client.put("/rules/p1", json={"allowed_apps": ["google"]}, headers=api(client))
    # when the off switch is thrown
    receipt = client.post("/wipe", json={"persona": "p1", "reason": "revoked on Concordium"}, headers=api(client)).json()
    # then the token is gone, nothing is allowed, and the vault will not sign for it again
    after = (
        receipt["tokens_wiped"],
        client.get("/sealed/p1", headers=api(client)).json()["tokens"],
        client.post("/decide", json={"persona": "p1", "action": {"kind": "send_mail", "app": "google"}}, headers=api(client)).json()["decision"],
        client.post("/sign", json={"persona": "p1", "payload": {}}, headers=api(client)).status_code,
    )
    assert after == (1, [], "deny", 410)


def test_api_routes_need_the_secret(vault):
    _, client = vault
    # when the secret is missing or wrong
    # then the route is refused
    assert client.get("/sealed/p1").status_code == 401 and client.get("/sealed/p1", headers={"X-Vault-Key": "nope"}).status_code == 401


def test_keys_survive_a_restart(vault, monkeypatch):
    module, client = vault
    # given a token sealed before a restart
    client.post("/seal", json={"persona": "p1", "name": "google", "value": "same", "hosts": ["gmail.googleapis.com"]}, headers=api(client))
    first_key = client.get("/identity").json()["vault_key"]
    # when the vault starts again on the same data
    sys.modules.pop("vault", None)
    again = importlib.import_module("vault")
    client2 = TestClient(again.app)
    seen = {}
    monkeypatch.setattr(again.httpx, "request", lambda m, u, headers=None, json=None, timeout=None: (seen.update(auth=headers["Authorization"]), httpx.Response(200, request=httpx.Request(m, u)))[1])
    client2.post("/use", json={"persona": "p1", "name": "google", "method": "GET", "url": "https://gmail.googleapis.com/x"}, headers=api(client2))
    # then the same key is back and the old token still opens
    assert (client2.get("/identity").json()["vault_key"], seen["auth"]) == (first_key, "Bearer same")
