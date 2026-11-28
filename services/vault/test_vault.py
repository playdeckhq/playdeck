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


# ---------------------------------------------------------------- memory


def _b64(data: bytes) -> str:
    import base64

    return base64.b64encode(data).decode()


def _unb64(text: str) -> bytes:
    import base64

    return base64.b64decode(text)


def test_memory_opens_only_for_the_persona_it_was_sealed_for(vault):
    _, client = vault
    # given a note sealed for p1
    sealed = client.post("/memory/seal", json={"persona": "p1", "data": _b64(b"likes long walks")}, headers=api(client)).json()["data"]
    # when p1 and p2 each try to open it
    mine = client.post("/memory/open", json={"persona": "p1", "data": sealed}, headers=api(client))
    theirs = client.post("/memory/open", json={"persona": "p2", "data": sealed}, headers=api(client))
    # then only p1 gets the note back, and the sealed bytes do not carry it in the clear
    assert (_unb64(mine.json()["data"]), theirs.status_code) == (b"likes long walks", 422)
    assert b"long walks" not in _unb64(sealed)


def test_memory_sealed_twice_differs_and_survives_a_restart(vault):
    _, client = vault
    # given the same note sealed twice
    one = client.post("/memory/seal", json={"persona": "p1", "data": _b64(b"x")}, headers=api(client)).json()["data"]
    two = client.post("/memory/seal", json={"persona": "p1", "data": _b64(b"x")}, headers=api(client)).json()["data"]
    # when the vault restarts on the same data
    sys.modules.pop("vault", None)
    again = TestClient(importlib.import_module("vault").app)
    opened = again.post("/memory/open", json={"persona": "p1", "data": one}, headers=api(again)).json()["data"]
    # then each sealing used a fresh nonce, and the key is the same after the restart
    assert one != two and _unb64(opened) == b"x"


def test_memory_refuses_tampering_and_a_switched_off_persona(vault):
    _, client = vault
    sealed = bytearray(_unb64(client.post("/memory/seal", json={"persona": "p1", "data": _b64(b"note")}, headers=api(client)).json()["data"]))
    sealed[-1] ^= 1
    # when a byte is changed, and when the persona was wiped
    changed = client.post("/memory/open", json={"persona": "p1", "data": _b64(bytes(sealed))}, headers=api(client)).status_code
    client.post("/wipe", json={"persona": "p1", "reason": "stop"}, headers=api(client))
    after = client.post("/memory/seal", json={"persona": "p1", "data": _b64(b"note")}, headers=api(client)).status_code
    # then neither opens
    assert (changed, after) == (422, 410)


def test_memory_routes_need_the_secret(vault):
    _, client = vault
    assert client.post("/memory/seal", json={"persona": "p1", "data": _b64(b"x")}).status_code == 401


# ---------------------------------------------------------------- wallet

from cryptography.hazmat.primitives import hashes as _hashes, serialization as _serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec as _ec  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402

# A real testnet account and its bytes, as Concordium's own tool shows them.
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
OWNER_BYTES = "5e8719cbfec3d09b2591db5c0dd34406bed70f7c0dcb679835c7259c7f7b2151"
PAYEE = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"
ORIGIN = "https://app.playdeck.co"
RP_ID = "app.playdeck.co"
# The seller's facilitator: the address @concordium/web-sdk gives for 32 bytes of 3s.
SPONSOR = "2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr"


def test_addresses_read_and_write_as_concordium_does(vault):
    module, _ = vault
    # The three addresses @concordium/web-sdk gives for 32 bytes of 1s, 2s and 3s.
    assert module.address_text(bytes([1]) * 32) == "2xBpaHottqhwFZURMZW4uZduQvpxNDSy46iXMYs9kceNGaPpZX"
    assert module.address_bytes(OWNER).hex() == OWNER_BYTES
    with pytest.raises(ValueError):
        module.address_bytes(OWNER[:-1] + ("t" if OWNER[-1] != "t" else "u"))


def test_a_sponsored_transfer_is_signed_exactly_as_the_concordium_sdk_signs_it(vault):
    module, _ = vault
    # given the transfer @concordium/web-sdk 12 builds for these fields, signed with a key of 32 bytes of 0x11
    digest, unsigned = module.sponsored_transfer(
        sender=module.address_text(bytes([1]) * 32),
        to=module.address_text(bytes([2]) * 32),
        micro_ccd=20000,
        memo=bytes.fromhex("647400000000"),
        nonce=7,
        expiry=1800000000,
        sponsor=module.address_text(bytes([3]) * 32),
    )
    signature = Ed25519PrivateKey.from_private_bytes(bytes([0x11]) * 32).sign(digest).hex()
    # then the signature is the SDK's, byte for byte, and the JSON is the SDK's toJSON
    assert signature == (
        "638f2c02f570f493382af73cbdd34c5e00d9fef78a86092c9e984f4a8b8ced9e"
        "82799230ca607f369b9e47202f67ef32f2f1f998a4fbd888738995590e275f08"
    )
    assert unsigned["payload"] == {"type": "transferWithMemo", "toAddress": module.address_text(bytes([2]) * 32), "memo": "0006647400000000", "amount": "20000"}
    assert unsigned["header"]["sponsor"] == {"account": module.address_text(bytes([3]) * 32), "numSignatures": 1}


class _Device:
    """A passkey on the owner's phone: a P-256 key that signs what WebAuthn asks it to."""

    def __init__(self, credential_id: str = "cred-1"):
        self.credential_id = credential_id
        self.key = _ec.generate_private_key(_ec.SECP256R1())

    def public_der_b64(self) -> str:
        return _b64(self.key.public_key().public_bytes(_serialization.Encoding.DER, _serialization.PublicFormat.SubjectPublicKeyInfo))

    def assert_(self, challenge: bytes, *, origin: str = ORIGIN, flags: int = 0x05) -> dict:
        import base64

        def b64url(data: bytes) -> str:
            return base64.urlsafe_b64encode(data).decode().rstrip("=")

        client_data = json.dumps({"type": "webauthn.get", "challenge": b64url(challenge), "origin": origin}).encode()
        auth = hashlib.sha256(RP_ID.encode()).digest() + bytes([flags]) + (1).to_bytes(4, "big")
        signature = self.key.sign(auth + hashlib.sha256(client_data).digest(), _ec.ECDSA(_hashes.SHA256()))
        return {"credential_id": self.credential_id, "client_data_json": b64url(client_data), "authenticator_data": b64url(auth), "signature": b64url(signature)}


def _spend(module, persona="p1", amount="20000", minutes=5, asset="CCD"):
    from datetime import datetime, timedelta, timezone

    request = {
        "v": 1,
        "id": "spend-1",
        "persona": persona,
        "budget_id": "budget-1",
        "task": "Weather for the trip",
        "url": "https://weather.example/today",
        "host": "weather.example",
        "payee": PAYEE,
        "asset": asset,
        "amount_micro_ccd": amount,
        "network": module.CONCORDIUM_TESTNET,
        "expires_at": (datetime.now(timezone.utc) + timedelta(minutes=minutes)).isoformat(timespec="seconds"),
        "nonce": "ab" * 8,
    }
    return request, hashlib.sha256(module.canonical(request)).hexdigest()


def _ready_wallet(client, device: _Device, limit: int = 1_000_000):
    client.put("/rules/p1", json={"max_spend_micro_ccd": limit}, headers=api(client))
    client.post("/wallet/bind", json={"persona": "p1", "account": OWNER}, headers=api(client))
    client.post("/wallet/passkey", json={"persona": "p1", "credential_id": device.credential_id, "public_key": device.public_der_b64(), "rp_id": RP_ID, "origins": [ORIGIN]}, headers=api(client))


def _sign(client, request, spend_hash, assertion, sponsor=SPONSOR):
    import time

    body = {
        "persona": "p1",
        "spend_id": request["id"],
        "spend_hash": spend_hash,
        "request": request,
        "assertion": assertion,
        "receipt_hash": "c" * 64,
        "transfer": {"sponsor": sponsor, "nonce": 3, "expiry": int(time.time()) + 120},
    }
    return client.post("/wallet/sign", json=body, headers=api(client))


def test_the_persona_key_is_its_own_and_is_never_returned(vault):
    module, client = vault
    # when two personas' wallets are read
    one = client.get("/wallet/p1", headers=api(client)).json()
    two = client.get("/wallet/p2", headers=api(client)).json()
    # then each has its own public key, and the private half appears nowhere
    private = module.keys.wallet_key("p1").private_bytes(_serialization.Encoding.Raw, _serialization.PrivateFormat.Raw, _serialization.NoEncryption()).hex()
    assert one["public_key"] != two["public_key"] and private not in json.dumps(one)
    assert (one["account"], one["key_source"]) == (None, "derived")


def test_an_approved_spend_is_signed_once_for_the_exact_payee_and_amount(vault):
    module, client = vault
    device = _Device()
    _ready_wallet(client, device)
    request, spend_hash = _spend(module)
    # when the owner's passkey approved this exact spend
    first = _sign(client, request, spend_hash, device.assert_(bytes.fromhex(spend_hash)))
    again = _sign(client, request, spend_hash, device.assert_(bytes.fromhex(spend_hash)))
    # then the transfer pays the approved payee the approved amount, with the receipt hash in the memo
    signed = first.json()["signed_transaction"]
    assert first.status_code == 200 and again.status_code == 409
    assert (signed["header"]["sender"], signed["payload"]["toAddress"], signed["payload"]["amount"]) == (OWNER, PAYEE, "20000")
    assert ("playdeck receipt " + "c" * 64).encode().hex() in signed["payload"]["memo"]
    # and the signature checks against the persona's own key
    public = module.keys.wallet_key("p1").public_key()
    digest, _ = module.sponsored_transfer(sender=OWNER, to=PAYEE, micro_ccd=20000, memo=bytes.fromhex(signed["payload"]["memo"])[2:], nonce=3, expiry=signed["header"]["expiry"], sponsor=signed["header"]["sponsor"]["account"])
    public.verify(bytes.fromhex(signed["signatures"]["sender"]["0"]["0"]), digest)


def test_a_spend_changed_after_approval_is_not_signed(vault):
    module, client = vault
    device = _Device()
    _ready_wallet(client, device)
    request, spend_hash = _spend(module)
    assertion = device.assert_(bytes.fromhex(spend_hash))
    # when the amount is raised after the tap, with the old hash, and with a new hash the passkey never signed
    dearer = {**request, "amount_micro_ccd": "900000"}
    stale_hash = _sign(client, dearer, spend_hash, assertion).status_code
    new_hash = _sign(client, dearer, hashlib.sha256(module.canonical(dearer)).hexdigest(), assertion).status_code
    # then both are refused
    assert (stale_hash, new_hash) == (400, 403)


def test_a_spend_without_a_tap_or_from_a_stranger_device_is_refused(vault):
    module, client = vault
    device = _Device()
    _ready_wallet(client, device)
    request, spend_hash = _spend(module)
    stranger = _Device("cred-unknown")
    refusals = [
        _sign(client, request, spend_hash, None).status_code,
        _sign(client, request, spend_hash, stranger.assert_(bytes.fromhex(spend_hash))).status_code,
        _sign(client, request, spend_hash, device.assert_(bytes.fromhex(spend_hash), origin="https://evil.example")).status_code,
        # present but not verified: no fingerprint, face or PIN
        _sign(client, request, spend_hash, device.assert_(bytes.fromhex(spend_hash), flags=0x01)).status_code,
    ]
    assert refusals == [403, 403, 403, 403]


def test_the_vault_spend_limit_and_the_expiry_still_apply(vault):
    module, client = vault
    device = _Device()
    _ready_wallet(client, device, limit=10_000)
    over, over_hash = _spend(module)
    late, late_hash = _spend(module, minutes=-1)
    assert _sign(client, over, over_hash, device.assert_(bytes.fromhex(over_hash))).status_code == 403
    client.put("/rules/p1", json={"max_spend_micro_ccd": 1_000_000}, headers=api(client))
    assert _sign(client, late, late_hash, device.assert_(bytes.fromhex(late_hash))).status_code == 410


def test_a_small_spend_needs_no_tap_only_below_the_owner_limit(vault):
    module, client = vault
    device = _Device()
    _ready_wallet(client, device)
    client.post("/wallet/limits", json={"persona": "p1", "no_tap_micro_ccd": 20000}, headers=api(client))
    small, small_hash = _spend(module, amount="20000")
    bigger, bigger_hash = _spend(module, amount="20001")
    assert (_sign(client, small, small_hash, None).status_code, _sign(client, bigger, bigger_hash, None).status_code) == (200, 403)


def test_an_imported_key_signs_and_a_wrong_pair_is_refused(vault):
    module, client = vault
    key = Ed25519PrivateKey.generate()
    sign_key = key.private_bytes(_serialization.Encoding.Raw, _serialization.PrivateFormat.Raw, _serialization.NoEncryption()).hex()
    verify_key = key.public_key().public_bytes(_serialization.Encoding.Raw, _serialization.PublicFormat.Raw).hex()
    wrong = client.post("/wallet/import", json={"persona": "p1", "account": OWNER, "sign_key": sign_key, "verify_key": "00" * 32}, headers=api(client))
    right = client.post("/wallet/import", json={"persona": "p1", "account": OWNER, "sign_key": sign_key, "verify_key": verify_key}, headers=api(client))
    assert wrong.status_code == 400 and (right.json()["public_key"], right.json()["key_source"]) == (verify_key, "imported")
    assert sign_key not in json.dumps(client.get("/wallet/p1", headers=api(client)).json())


def test_a_wipe_takes_the_wallet(vault):
    module, client = vault
    device = _Device()
    _ready_wallet(client, device)
    client.post("/wipe", json={"persona": "p1", "reason": "stop"}, headers=api(client))
    request, spend_hash = _spend(module)
    assert _sign(client, request, spend_hash, device.assert_(bytes.fromhex(spend_hash))).status_code == 410
    assert client.get("/wallet/p1", headers=api(client)).json()["account"] is None


# ---------------------------------------------------------------- the CIS-8004 agentWallet proof

TESTNET_GENESIS = bytes.fromhex("4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796")


def _agent_wallet_message(module, *, tag=b"CIS-8004/v1/setAgentWallet", token=1259, owner=None, wallet=None, deadline_in_ms=10 * 60 * 1000, registry=(12802, 0), genesis=TESTNET_GENESIS):
    import struct
    import time

    deadline = int(time.time() * 1000) + deadline_in_ms
    return struct.pack(
        "<26sQ32s32sQQQQ32s",
        tag,
        token,
        module.address_bytes(owner or PAYEE),
        module.address_bytes(wallet or OWNER),
        4,
        deadline,
        registry[0],
        registry[1],
        genesis,
    )


def _agent_wallet_sign(client, message, token="1259", owner=None):
    body = {"persona": "p1", "token_id": token, "owner": owner or PAYEE, "message": message.hex()}
    return client.post("/wallet/agent-wallet-sign", json=body, headers=api(client))


def test_the_persona_account_signs_the_registry_message_that_names_it_and_nothing_else(vault):
    module, client = vault
    # given the persona's account is bound
    client.post("/wallet/bind", json={"persona": "p1", "account": OWNER}, headers=api(client))
    message = _agent_wallet_message(module)
    assert len(message) == 162
    # when the vault is asked for the proof
    answer = _agent_wallet_sign(client, message)
    # then it is a plain ed25519 signature over the 162 bytes by the account's key, with a signed record
    assert answer.status_code == 200, answer.text
    body = answer.json()
    Ed25519PublicKey.from_public_bytes(bytes.fromhex(body["public_key"])).verify(bytes.fromhex(body["signature"]), message)
    assert body["account"] == OWNER and body["token_id"] == "1259" and body["wallet_set_nonce"] == 4
    assert body["proof"]["hash"] == hashlib.sha256(module.canonical({k: body[k] for k in body if k not in ("signature", "public_key", "proof")})).hexdigest()


@pytest.mark.parametrize(
    ("change", "status"),
    [
        ({"tag": b"CIS-8004/v1/setAgentWalleT"}, 403),
        ({"registry": (12801, 0)}, 403),
        ({"genesis": bytes(32)}, 403),
        ({"token": 1260}, 403),
        ({"owner": SPONSOR}, 403),
        ({"wallet": SPONSOR}, 403),
        ({"deadline_in_ms": -1000}, 400),
        ({"deadline_in_ms": 2 * 60 * 60 * 1000}, 400),
    ],
)
def test_any_other_message_is_refused(vault, change, status):
    module, client = vault
    client.post("/wallet/bind", json={"persona": "p1", "account": OWNER}, headers=api(client))
    assert _agent_wallet_sign(client, _agent_wallet_message(module, **change)).status_code == status


def test_no_proof_without_an_account_a_key_or_the_right_length(vault):
    module, client = vault
    message = _agent_wallet_message(module)
    # given no account is bound yet
    assert _agent_wallet_sign(client, message).status_code == 409
    client.post("/wallet/bind", json={"persona": "p1", "account": OWNER}, headers=api(client))
    # a transaction hash is 32 bytes: never signed here
    assert _agent_wallet_sign(client, message[:32]).status_code == 422
    assert client.post("/wallet/agent-wallet-sign", json={"persona": "p1", "token_id": "1259", "owner": PAYEE, "message": message.hex()}).status_code == 401



# ---------------------------------------------------------------- EUDemo, a protocol-level token

# The EUDemo transfer @concordium/web-sdk 12 builds for these fields (persona OWNER pays PAYEE 0.5 EUDemo, memo
# "playdeck receipt c..c", nonce 4, expiry 1800000000, sponsor SPONSOR), and its signature with a key of 32 bytes of
# 0x22. services/gateway/test/vault-transfer.test.ts builds the same with the SDK and checks this JSON.
SDK_EUDEMO_OPERATIONS = (
    "81a1687472616e73666572a3646d656d6fd81858537851706c61796465636b207265636569707420"
    + "63" * 64
    + "66616d6f756e74c482251a0007a12069726563697069656e74d99d73a201d99d71a10119039703582039cd9ff9da6714c3a223425d60ecba6f6038185c0a78c648e0746ae6a95e5176"
)
SDK_EUDEMO_SIGNATURE = "7c163bf85b370f624c12e8eab9e82af598106db045aebd47f04339302fea4039713ab6282dc8c4d01ed0d227b97d271dc1b1c554883e167d098bb925eab18101"


def test_an_eudemo_transfer_is_built_and_signed_exactly_as_the_concordium_sdk_does_it(vault):
    module, _ = vault
    digest, unsigned = module.sponsored_token_transfer(
        sender=OWNER, to=PAYEE, token="EUDemo", amount=500_000, memo=module._cbor_text("playdeck receipt " + "c" * 64), nonce=4, expiry=1800000000, sponsor=SPONSOR
    )
    assert unsigned["payload"] == {"type": "tokenUpdate", "tokenId": "EUDemo", "operations": SDK_EUDEMO_OPERATIONS}
    assert unsigned["header"]["executionEnergyAmount"] == 400
    assert Ed25519PrivateKey.from_private_bytes(bytes([0x22]) * 32).sign(digest).hex() == SDK_EUDEMO_SIGNATURE
    with pytest.raises(ValueError):
        module.sponsored_token_transfer(sender=OWNER, to=PAYEE, token="EURR", amount=1, memo=b"", nonce=1, expiry=1, sponsor=SPONSOR)


def _ready_for_eudemo(client, device, *, no_tap=0, max_spend=1_000_000):
    _ready_wallet(client, device)
    limits = {"persona": "p1", "no_tap_micro_ccd": 0, "tokens": {"EUDemo": {"no_tap": no_tap, "max_spend": max_spend}}}
    assert client.post("/wallet/limits", json=limits, headers=api(client)).status_code == 200


def test_an_approved_eudemo_spend_is_signed_as_a_token_transfer_to_the_exact_payee(vault):
    module, client = vault
    device = _Device()
    _ready_for_eudemo(client, device)
    request, spend_hash = _spend(module, amount="500000", asset="EUDemo")
    answer = _sign(client, request, spend_hash, device.assert_(bytes.fromhex(spend_hash)))
    assert answer.status_code == 200, answer.text
    body = answer.json()
    signed = body["signed_transaction"]
    assert (body["asset"], body["amount"], signed["payload"]["type"], signed["payload"]["tokenId"]) == ("EUDemo", 500000, "tokenUpdate", "EUDemo")
    digest, unsigned = module.sponsored_token_transfer(
        sender=OWNER, to=PAYEE, token="EUDemo", amount=500_000, memo=module._cbor_text("playdeck receipt " + "c" * 64),
        nonce=3, expiry=signed["header"]["expiry"], sponsor=SPONSOR,
    )
    assert signed["payload"] == unsigned["payload"]
    module.keys.wallet_key("p1").public_key().verify(bytes.fromhex(signed["signatures"]["sender"]["0"]["0"]), digest)


def test_eudemo_has_its_own_no_tap_limit_and_ceiling(vault):
    module, client = vault
    device = _Device()
    # the CCD no-tap limit is generous, the EUDemo one is not
    _ready_for_eudemo(client, device, no_tap=100_000, max_spend=600_000)
    client.post("/wallet/limits", json={"persona": "p1", "no_tap_micro_ccd": 900_000, "tokens": {"EUDemo": {"no_tap": 100_000, "max_spend": 600_000}}}, headers=api(client))
    small, small_hash = _spend(module, amount="100000", asset="EUDemo")
    bigger, bigger_hash = _spend(module, amount="100001", asset="EUDemo")
    over, over_hash = _spend(module, amount="600001", asset="EUDemo")
    assert _sign(client, small, small_hash, None).status_code == 200
    assert _sign(client, bigger, bigger_hash, None).status_code == 403
    assert _sign(client, over, over_hash, device.assert_(bytes.fromhex(over_hash))).status_code == 403


def test_no_eudemo_is_paid_without_a_limit_for_it_and_no_other_token_at_all(vault):
    module, client = vault
    device = _Device()
    _ready_wallet(client, device)
    request, spend_hash = _spend(module, amount="1", asset="EUDemo")
    assert _sign(client, request, spend_hash, device.assert_(bytes.fromhex(spend_hash))).status_code == 403
    other, other_hash = _spend(module, amount="1", asset="EURR")
    assert _sign(client, other, other_hash, device.assert_(bytes.fromhex(other_hash))).status_code == 403
    assert client.post("/wallet/limits", json={"persona": "p1", "tokens": {"EURR": {"no_tap": 0, "max_spend": 5}}}, headers=api(client)).status_code == 400
