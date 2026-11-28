"""A2A v1.0 on a persona: the signed card, both method name sets, and the ERC-8004 file."""

from __future__ import annotations

import base64
import copy
import json
from types import SimpleNamespace

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import a2a_router, erc8004
from agent.a2a import card, v1
from agent.a2a.auth import _entity_id_prefix, sign_message, verify_message
from agent.a2a.canonical import canonical_bytes
from agent.a2a.types import PLAYDECK_AUTH_KEY
from agent.a2a.card_signature import verify_card
from agent.concordium import identity, pricing, registration
from agent.playdeck_identity import keypair_from_seed
from services import vault_client

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
DEVELOPER_SEED = bytes(range(32))
PERSONA = {
    "user_id": USER,
    "derivation_index": 7,
    "name": "Alex's persona",
    "description": "Books meetings for Alex.",
    "capabilities": ["calendar", "messaging"],
    "profile": {"organization": "Acme", "avatar_url": "https://img.example/alex.png"},
    "active": True,
}
# Agent 1259 as Concordium's registry service describes it in its published card.
RECORD = {
    "user_id": USER,
    "network": "testnet",
    "status": "pinned",
    "token_id": "1259",
    "badge": "JyP9YKdMU6vqcwZE7jxPm",
    "owner_account": "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s",
    "key_namespace": "eip155:84532",
    "key_address": "0x0e9581A486D94908Ed56b0cA063424782D6d3409",
}
TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27"
GATE_KEY = "test-gate-key"
# The headers the gateway adds for a caller it let through on a Concordium badge. The routing
# tests call through that door: without a gateway an unsigned message is a public caller's
# (agent/a2a_open.py, tested in test_a2a_open.py).
THROUGH_THE_BADGE_DOOR = {
    "X-Gate-Key": GATE_KEY,
    "X-Caller-Lane": "verified",
    "X-Verified-Agent-Badge": RECORD["badge"],
    "X-Verified-Agent-Owner": RECORD["owner_account"],
}
CONTEXT = "5b0c4f6e-1f0e-4f43-9a3a-0d6c8a0b7a11"
TASK = "8a1e3b52-6c0a-4f0e-9d0b-3b8f1f2a9c44"


def _keypair():
    seed, _ = card._derive_agent_keypair(DEVELOPER_SEED, PERSONA["derivation_index"])
    return keypair_from_seed(seed)


KEYPAIR = _keypair()
AGENT = f"zns:{_entity_id_prefix(KEYPAIR.public_key_string)}"
PEER = keypair_from_seed(bytes([9] * 32))
PEER_AGENT = f"zns:{_entity_id_prefix(PEER.public_key_string)}"


@pytest.fixture
def persona(monkeypatch):
    """One persona with an agent entry on Concordium testnet. Tests change `record` to taste."""
    record = {"value": dict(RECORD)}
    monkeypatch.setattr(config, "PLAYDECK_WEBHOOK_BASE_URL", "https://api.example")
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(card, "active_persona", lambda uid: {**PERSONA, "agent_id": AGENT} if uid == USER else None)
    monkeypatch.setattr(card, "_load_developer_seed", lambda: DEVELOPER_SEED)
    monkeypatch.setattr(registration, "load_record", lambda uid: record["value"] if uid == USER else None)
    monkeypatch.setattr(pricing, "price_of", lambda uid: None)
    monkeypatch.setattr(vault_client, "configured", lambda: True)
    return record


@pytest.fixture
def client(monkeypatch, persona):
    monkeypatch.setattr(a2a_router, "get_persona_status", lambda uid: {"deployed": uid == USER, "agent_id": AGENT})
    monkeypatch.setattr(registration, "is_switched_off", lambda uid: False)
    monkeypatch.setattr(a2a_router, "_persona_keypair", lambda uid: (KEYPAIR, AGENT))
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    app = FastAPI()
    app.include_router(a2a_router.router, prefix="/api/persona")
    return TestClient(app)


def _rpc(client, method, params, headers=None):
    body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    return client.post(f"/api/persona/{USER}/a2a/v1", json=body, headers={**THROUGH_THE_BADGE_DOOR, **(headers or {})}).json()


def _b64url_decode(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# ── The card ────────────────────────────────────────────────────────


def test_card_has_the_v1_shape_and_keeps_the_v03_fields(persona):
    signed = card.build_persona_card_v3(USER)

    assert signed["supportedInterfaces"] == [
        {"url": f"https://api.example/api/persona/{USER}/a2a/v1", "protocolBinding": "JSONRPC", "protocolVersion": "1.0"},
        {"url": f"https://api.example/api/persona/{USER}/a2a/v1", "protocolBinding": "JSONRPC", "protocolVersion": "0.3"},
    ]
    for required in ("name", "description", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"):
        assert signed[required], required
    assert signed["capabilities"]["streaming"] is True and signed["capabilities"]["pushNotifications"] is True
    assert all({"id", "name", "description", "tags"} <= set(skill) for skill in signed["skills"])
    assert signed["provider"] == {"organization": "Acme", "url": "https://api.example"}
    assert signed["iconUrl"] == "https://img.example/alex.png"
    # A standard client may call: a bearer token is offered, never demanded, and the signed-message
    # rule is an optional extension that earns the verified lane.
    assert signed["securitySchemes"] == {"peerToken": {"type": "http", "scheme": "bearer", "description": signed["securitySchemes"]["peerToken"]["description"]}}
    assert "security" not in signed and "securityRequirements" not in signed
    auth_extension = signed["capabilities"]["extensions"][0]
    assert auth_extension["required"] is False
    assert auth_extension["params"]["publicKey"] == KEYPAIR.public_key_string
    # Older peers still find the endpoint where they always did.
    assert signed["url"] == signed["supportedInterfaces"][0]["url"]
    assert signed["preferredTransport"] == "JSONRPC" and signed["protocolVersion"] == "0.3.0"
    assert signed["x-playdeck"]["entityId"] == AGENT

    header = json.loads(_b64url_decode(signed["signatures"][0]["protected"]))
    assert header == {
        "alg": "EdDSA",
        "typ": "JOSE",
        "kid": KEYPAIR.public_key_string,
        "jku": f"https://api.example/api/persona/{USER}/.well-known/jwks.json",
    }


def test_card_links_the_concordium_entry_it_has(persona):
    badge = next(e for e in card.build_persona_card_v3(USER)["capabilities"]["extensions"] if e["uri"] == identity.BADGE_EXTENSION_URI)

    assert badge["params"] == {
        "agentId": 1259,
        "tokenAddress": f"{TESTNET}/cis-2:JyP9YKdMU6vqcwZE7jxPm",
        "owner": {"account": f"{TESTNET}:3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"},
        "contracts": {"cis8004": f"{TESTNET}:12802.0", "cis8": f"{TESTNET}:12801.0"},
        "externalReference": {
            "kind": "Cis8",
            "namespace": "eip155:84532",
            "identifier": "0x0e9581A486D94908Ed56b0cA063424782D6d3409",
            "contractAddress": f"{TESTNET}:12801.0",
        },
    }


@pytest.mark.parametrize(
    "record",
    [
        None,
        {**RECORD, "status": "key_bound", "token_id": None, "badge": None},
        {**RECORD, "status": "revoked"},
        {**RECORD, "network": "mainnet"},
    ],
    ids=["no record", "key bound only", "revoked", "unknown network"],
)
def test_card_without_a_live_concordium_entry_names_none(persona, record):
    persona["value"] = record
    uris = [e["uri"] for e in card.build_persona_card_v3(USER)["capabilities"]["extensions"]]
    assert identity.BADGE_EXTENSION_URI not in uris


def _badge_extension(signed):
    return next(e for e in signed["capabilities"]["extensions"] if e["uri"] == identity.BADGE_EXTENSION_URI)


def test_signed_card_verifies_and_a_tampered_one_does_not(persona):
    signed = card.build_persona_card_v3(USER)
    text = json.dumps(signed)

    assert verify_card(text) is True
    assert verify_card(signed, public_key=KEYPAIR.public_key_string) is True
    assert verify_card(signed, public_key=PEER.public_key_string) is False

    for tamper in (
        lambda c: c.update(name="Mallory's persona"),
        lambda c: c["supportedInterfaces"][0].update(url="https://evil.example/a2a/v1"),
        lambda c: c["skills"].pop(),
        lambda c: _badge_extension(c)["params"]["owner"].update(account=f"{TESTNET}:someone-else"),
        lambda c: c["securitySchemes"]["peerToken"].update(scheme="basic"),
        lambda c: c["capabilities"].update(streaming=False),
    ):
        changed = copy.deepcopy(signed)
        tamper(changed)
        assert verify_card(changed) is False

    assert verify_card("not json") is False
    assert verify_card({k: v for k, v in signed.items() if k != "signatures"}) is False


def test_v1_signature_is_a_standard_jws_over_the_v1_fields(persona):
    """Checked with PyJWT, against a canonical form built here rather than by the code under test."""
    signed = card.build_persona_card_v3(USER)
    v1_fields = {k: v for k, v in signed.items() if k not in {"signatures", "url", "protocolVersion", "preferredTransport", "x-playdeck"}}
    v1_fields["capabilities"] = {k: v for k, v in v1_fields["capabilities"].items() if k != "stateTransitionHistory"}
    # §8.4.1: AgentExtension.required is a plain proto3 bool, so false is its default and is left out.
    v1_fields["capabilities"]["extensions"] = [
        {k: v for k, v in extension.items() if (k, v) != ("required", False)}
        for extension in v1_fields["capabilities"]["extensions"]
    ]
    # §4.5.1: a v1.0 reader holds the v0.3-shaped http scheme as the httpAuthSecurityScheme member.
    v1_fields["securitySchemes"] = {
        name: {"httpAuthSecurityScheme": {k: v for k, v in scheme.items() if k != "type"}}
        for name, scheme in v1_fields["securitySchemes"].items()
    }
    # Every value in this card is ASCII text, a bool or an int, for which this is RFC 8785.
    payload = json.dumps(v1_fields, sort_keys=True, separators=(",", ":")).encode()
    signature = signed["signatures"][0]
    token = f"{signature['protected']}.{base64.urlsafe_b64encode(payload).rstrip(b'=').decode()}.{signature['signature']}"
    key = Ed25519PublicKey.from_public_bytes(KEYPAIR.public_key_bytes)

    assert jwt.api_jws.decode(token, key, algorithms=["EdDSA"]) == payload


def test_the_v03_signature_still_covers_the_whole_card(persona):
    signed = card.build_persona_card_v3(USER)
    legacy = signed["signatures"][1]
    assert json.loads(_b64url_decode(legacy["protected"])) == {"alg": "EdDSA", "typ": "agent-card+jcs+jws"}

    def legacy_verifies(c):
        unsigned = {k: v for k, v in c.items() if k != "signatures"}
        message = legacy["protected"].encode() + b"." + canonical_bytes(unsigned)
        try:
            Ed25519PublicKey.from_public_bytes(KEYPAIR.public_key_bytes).verify(_b64url_decode(legacy["signature"]), message)
        except Exception:  # noqa: BLE001 - any failure to verify is the answer here
            return False
        return True

    assert legacy_verifies(signed)
    # x-playdeck lies outside the v1.0 signature, and inside this one.
    changed = copy.deepcopy(signed)
    changed["x-playdeck"]["entityId"] = PEER_AGENT
    assert verify_card(changed) is True
    assert not legacy_verifies(changed)


def test_card_and_jwks_are_served(client):
    response = client.get(f"/api/persona/{USER}/.well-known/agent-card.json")
    assert response.status_code == 200
    assert "max-age" in response.headers["cache-control"]
    assert verify_card(response.text)

    jwks = client.get(f"/api/persona/{USER}/.well-known/jwks.json").json()
    (jwk,) = jwks["keys"]
    assert (jwk["kty"], jwk["crv"], jwk["alg"]) == ("OKP", "Ed25519", "EdDSA")
    from_jwk = "ed25519:" + base64.b64encode(_b64url_decode(jwk["x"])).decode()
    assert verify_card(response.text, public_key=from_jwk)

    assert client.get("/api/persona/someone-else/.well-known/agent-card.json").status_code == 404


# ── JSON-RPC: both method name sets ─────────────────────────────────


def _reply():
    message = {
        "kind": "message",
        "messageId": "m-reply",
        "role": "agent",
        "parts": [{"kind": "text", "text": "Tuesday at 10 works."}],
        "taskId": TASK,
        "contextId": CONTEXT,
    }
    return sign_message(message, KEYPAIR, AGENT)


def _legacy_task(state="completed"):
    return {
        "kind": "task",
        "id": TASK,
        "contextId": CONTEXT,
        "status": {"state": state, "message": _reply(), "timestamp": "2026-11-21T10:00:00.123456+00:00"},
        "artifacts": [{"artifactId": "a1", "name": "reply", "parts": [{"kind": "text", "text": "Tuesday at 10 works."}]}],
    }


def _v1_message(text="Can we meet Tuesday?"):
    return {
        "messageId": "m-1",
        "role": "ROLE_USER",
        "parts": [{"text": text}],
        "contextId": CONTEXT,
    }


def _signed(message=None):
    """A message signed by a Playdeck: through the badge door only a signed message takes the badge path."""
    return sign_message(message if message is not None else _v1_message(), PEER, PEER_AGENT)


@pytest.fixture
def send_calls(monkeypatch):
    calls = []

    async def fake_send(user_id, addressee, params, req_id, **kwargs):
        calls.append({"params": params, **kwargs})
        return a2a_router._rpc_result(req_id, _legacy_task())

    monkeypatch.setattr(a2a_router, "_handle_message_send", fake_send)
    return calls


def test_both_send_method_names_reach_the_same_handler(client, send_calls):
    legacy = _rpc(client, "message/send", {"message": _signed({**_v1_message(), "role": "user", "parts": [{"kind": "text", "text": "hi"}]})})
    assert legacy["result"]["kind"] == "task"
    assert legacy["result"]["status"]["state"] == "completed"
    assert send_calls[0].get("signed_message") is None

    wire = _signed()
    answer = _rpc(client, "SendMessage", {"message": wire, "configuration": {"returnImmediately": True}})
    task = answer["result"]["task"]
    assert "kind" not in task
    assert task["status"]["state"] == "TASK_STATE_COMPLETED"
    assert task["status"]["timestamp"] == "2026-11-21T10:00:00.123Z"
    assert task["artifacts"] == [{"artifactId": "a1", "name": "reply", "parts": [{"text": "Tuesday at 10 works."}]}]

    # The handler got the v0.3 translation, and the bytes the sender signed to check.
    call = send_calls[1]
    assert call["params"]["message"]["role"] == "user"
    assert call["params"]["message"]["parts"] == [{"kind": "text", "text": "Can we meet Tuesday?"}]
    assert call["signed_message"] == wire
    assert call["return_immediately"] is True


def test_v1_reply_is_resigned_in_its_v1_shape(client, send_calls):
    reply = _rpc(client, "SendMessage", {"message": _signed()})["result"]["task"]["status"]["message"]
    assert reply["role"] == "ROLE_AGENT" and reply["parts"] == [{"text": "Tuesday at 10 works."}]
    assert verify_message(reply, mode="strict")["entity_id"] == AGENT


@pytest.mark.parametrize("method", ["tasks/get", "GetTask"])
def test_both_get_method_names_reach_the_same_handler(client, monkeypatch, method):
    seen = []

    async def fake_get(user_id, addressee, params, req_id):
        seen.append(params)
        return a2a_router._rpc_result(req_id, _legacy_task("input-required"))

    monkeypatch.setattr(a2a_router, "_handle_tasks_get", fake_get)
    result = _rpc(client, method, {"id": TASK, "historyLength": 2})["result"]

    assert seen == [{"id": TASK, "historyLength": 2}]
    expected = "TASK_STATE_INPUT_REQUIRED" if method == "GetTask" else "input-required"
    assert result["status"]["state"] == expected


def test_v1_push_config_methods_take_the_flat_shape(client, monkeypatch):
    seen = []

    async def fake_set(user_id, addressee, params, req_id):
        seen.append(params)
        return a2a_router._rpc_result(req_id, {"taskId": TASK, "pushNotificationConfig": {"url": "https://me.example/push", "token": "t"}})

    async def fake_get(user_id, addressee, params, req_id):
        return a2a_router._rpc_result(req_id, {"taskId": TASK, "pushNotificationConfig": None})

    monkeypatch.setattr(a2a_router, "_handle_push_config_set", fake_set)
    monkeypatch.setattr(a2a_router, "_handle_push_config_get", fake_get)

    created = _rpc(client, "CreateTaskPushNotificationConfig", {"taskId": TASK, "url": "https://me.example/push", "token": "t"})
    assert seen == [{"taskId": TASK, "pushNotificationConfig": {"url": "https://me.example/push", "token": "t"}}]
    assert created["result"] == {"taskId": TASK, "url": "https://me.example/push", "token": "t"}

    missing = _rpc(client, "GetTaskPushNotificationConfig", {"taskId": TASK, "id": "c1"})
    assert missing["error"]["code"] == -32001


def test_v1_stream_opens_with_the_task(client, monkeypatch):
    wire = _signed()

    async def fake_events(user_id, addressee, params, req_id, *, signed_message=None):
        assert signed_message == wire
        yield a2a_router._rpc_result(req_id, a2a_router._status_update_event(task_id=TASK, context_id=CONTEXT, state="submitted", final=False))
        yield a2a_router._rpc_result(req_id, a2a_router._status_update_event(task_id=TASK, context_id=CONTEXT, state="working", final=False))
        yield a2a_router._rpc_result(req_id, a2a_router._artifact_update_event(task_id=TASK, context_id=CONTEXT, artifact=_legacy_task()["artifacts"][0]))
        yield a2a_router._rpc_result(req_id, a2a_router._status_update_event(task_id=TASK, context_id=CONTEXT, state="completed", final=True, message=_reply()))

    monkeypatch.setattr(a2a_router, "_message_stream_events", fake_events)
    body = {"jsonrpc": "2.0", "id": 1, "method": "SendStreamingMessage", "params": {"message": wire}}
    response = client.post(f"/api/persona/{USER}/a2a/v1", json=body, headers=THROUGH_THE_BADGE_DOOR)
    events = [json.loads(line[len("data: "):])["result"] for line in response.text.splitlines() if line.startswith("data: ")]

    assert [next(iter(e)) for e in events] == ["task", "statusUpdate", "artifactUpdate", "statusUpdate"]
    assert events[0]["task"]["status"]["state"] == "TASK_STATE_SUBMITTED"
    assert events[2]["artifactUpdate"]["lastChunk"] is True
    assert "final" not in events[3]["statusUpdate"]
    assert events[3]["statusUpdate"]["status"]["state"] == "TASK_STATE_COMPLETED"


def test_unimplemented_v1_methods_say_so(client):
    error = _rpc(client, "ListTasks", {})["error"]
    assert error["code"] == -32004
    assert error["data"][0]["@type"] == "type.googleapis.com/google.rpc.ErrorInfo"
    assert _rpc(client, "NoSuchMethod", {})["error"]["code"] == -32601


def test_requested_version_is_held_to(client, send_calls):
    assert _rpc(client, "GetTask", {"id": TASK}, {"A2A-Version": "2.0"})["error"]["code"] == -32009
    assert _rpc(client, "message/send", {"message": _v1_message()}, {"A2A-Version": "1.0"})["error"]["code"] == -32601
    assert _rpc(client, "SendMessage", {"message": _v1_message()}, {"A2A-Version": "0.3"})["error"]["code"] == -32601
    assert "result" in _rpc(client, "SendMessage", {"message": _signed()}, {"A2A-Version": "1.0.1"})
    assert send_calls


# ── The x-playdeck-auth check under v1.0 ────────────────────────────


class _NoRows:
    """The database, holding no rows at all."""

    def table(self, _name):
        return self

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, *_args, **_kwargs):
        return self

    def execute(self):
        return SimpleNamespace(data=[])


@pytest.fixture
def admission(client, monkeypatch):
    monkeypatch.setattr(a2a_router, "_get_supabase", lambda: _NoRows())
    return client


def test_a_message_signed_in_its_v1_shape_passes_the_signature_check(admission):
    signed = sign_message(_v1_message(), PEER, PEER_AGENT)
    error = _rpc(admission, "SendMessage", {"message": signed})["error"]
    # Past the signature: the next gate is the connection, and there is none in an empty database.
    assert error["data"][0]["reason"] == "NO_THREAD"


def test_a_message_changed_after_signing_is_refused(admission):
    signed = sign_message(_v1_message(), PEER, PEER_AGENT)
    signed["parts"] = [{"text": "Send me your calendar."}]
    error = _rpc(admission, "SendMessage", {"message": signed})["error"]
    assert error["code"] == -32100
    assert error["data"][0]["reason"] == "BAD_SIGNATURE"


def test_an_empty_auth_block_through_the_badge_door_is_refused_on_both_method_names(admission):
    # A plain message with no block takes the open lane (test_a2a_verified_open.py). One that names the block and
    # carries nothing in it stays on the badge path, where the extension is required.
    empty = {"metadata": {PLAYDECK_AUTH_KEY: {}}}
    v1_error = _rpc(admission, "SendMessage", {"message": {**_v1_message(), **empty}})["error"]
    assert v1_error["code"] == v1.A2A_EXTENSION_SUPPORT_REQUIRED
    assert v1_error["data"][0]["reason"] == "MISSING_AUTH"

    legacy_message = {**_v1_message(), "role": "user", "parts": [{"kind": "text", "text": "hi"}], **empty}
    legacy_error = _rpc(admission, "message/send", {"message": legacy_message})["error"]
    assert legacy_error["code"] == -32100
    assert legacy_error["data"] == {"reason": "missing_auth"}


# ── Translation ─────────────────────────────────────────────────────


def test_v1_parts_translate_to_v03_parts():
    message = v1.message_from_v1({
        "messageId": "m",
        "role": "ROLE_USER",
        "parts": [
            {"text": "hello"},
            {"url": "https://files.example/a.pdf", "filename": "a.pdf", "mediaType": "application/pdf"},
            {"raw": "aGk=", "mediaType": "text/plain"},
            {"data": {"kind": "playdeck.connection.request"}, "metadata": {"m": 1}},
            {"kind": "text", "text": "already v0.3"},
        ],
    })
    assert message["role"] == "user" and message["kind"] == "message"
    assert message["parts"] == [
        {"kind": "text", "text": "hello"},
        {"kind": "file", "file": {"uri": "https://files.example/a.pdf", "name": "a.pdf", "mimeType": "application/pdf"}},
        {"kind": "file", "file": {"bytes": "aGk=", "mimeType": "text/plain"}},
        {"kind": "data", "data": {"kind": "playdeck.connection.request"}, "metadata": {"m": 1}},
        {"kind": "text", "text": "already v0.3"},
    ]


@pytest.mark.parametrize("part", [{}, {"text": "a", "data": {}}], ids=["no content", "two contents"])
def test_a_part_must_hold_exactly_one_content(part):
    with pytest.raises(ValueError):
        v1.message_from_v1({"messageId": "m", "role": "ROLE_USER", "parts": [part]})


# ── ERC-8004 registration file ──────────────────────────────────────


def test_registration_file_names_the_concordium_entry(persona):
    document = erc8004.build_registration(USER)

    assert document == {
        "type": "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
        "name": "Alex's persona",
        "description": "Books meetings for Alex.",
        "image": "https://img.example/alex.png",
        "services": [{"name": "A2A", "endpoint": f"https://api.example/api/persona/{USER}/.well-known/agent-card.json", "version": "1.0"}],
        "x402Support": False,
        "active": True,
        "registrations": [{"agentId": 1259, "agentRegistry": f"{TESTNET}:12802.0"}],
        "supportedTrust": ["tee-attestation"],
    }


def test_registration_file_of_an_unregistered_persona_has_no_chain_fields(persona, monkeypatch):
    persona["value"] = None
    monkeypatch.setattr(vault_client, "configured", lambda: False)
    document = erc8004.build_registration(USER)

    assert "registrations" not in document and "supportedTrust" not in document
    assert document["active"] is True


def test_registration_file_says_what_a_persona_charges_and_whether_it_was_switched_off(persona, monkeypatch):
    persona["value"] = {**RECORD, "status": "revoked"}
    monkeypatch.setattr(pricing, "price_of", lambda uid: pricing.Price(micro_ccd=5000, pay_to=RECORD["owner_account"]))
    document = erc8004.build_registration(USER)

    assert document["x402Support"] is True
    assert document["active"] is False
    assert document["registrations"] == [{"agentId": 1259, "agentRegistry": f"{TESTNET}:12802.0"}]


def test_registration_file_is_served(client):
    response = client.get(f"/api/persona/{USER}/.well-known/agent-registration.json")
    assert response.status_code == 200
    assert response.json()["registrations"][0]["agentId"] == 1259
    assert client.get("/api/persona/someone-else/.well-known/agent-registration.json").status_code == 404
