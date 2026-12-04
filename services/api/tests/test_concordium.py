"""
Tests for the Concordium layer (agent/concordium): the persona's key, the registry service
client and the three registration steps.

No network and no database: the registry service and Supabase are replaced by small fakes
that keep just enough state to walk a persona from nothing to a pinned card.
"""

from __future__ import annotations

import hashlib
import json

import httpx
import pytest
from eth_account import Account
from eth_account.messages import encode_defunct

import config
from agent.concordium import dev_signer, keys, registration, service
# Taken before any fixture runs: conftest.py swaps the module's function for one that finds no badge.
from agent.concordium.request_proof import RequestProof, for_persona as real_for_persona

SEED = bytes(range(32))
NAMESPACE = "eip155:84532"
# A real testnet account (the demo owner) and the bytes Concordium's own tool shows for it.
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
OWNER_BYTES = "5e8719cbfec3d09b2591db5c0dd34406bed70f7c0dcb679835c7259c7f7b2151"
OTHER_OWNER = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"
USER = "11111111-1111-1111-1111-111111111111"
GENESIS = bytes.fromhex("4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796")


# ── The persona's key ─────────────────────────────────────────────────


def test_derive_is_repeatable_and_differs_per_persona():
    first = keys.derive(SEED, 0, NAMESPACE)
    assert first == keys.derive(SEED, 0, NAMESPACE)
    assert first.address != keys.derive(SEED, 1, NAMESPACE).address
    # Uncompressed public key: the 04 marker, then 32 bytes each for X and Y.
    assert first.public_key_hex.startswith("04") and len(first.public_key_hex) == 130


def test_derive_refuses_a_seed_of_the_wrong_length():
    with pytest.raises(ValueError):
        keys.derive(b"short", 0, NAMESPACE)
    with pytest.raises(ValueError):
        keys.derive(SEED, -1, NAMESPACE)


def test_the_private_key_stays_out_of_the_text_form():
    key = keys.derive(SEED, 0, NAMESPACE)
    assert key._private_key.hex() not in repr(key)


def test_sign_personal_is_an_ethereum_message_signature_by_the_key():
    key = keys.derive(SEED, 0, NAMESPACE)
    message = b"CIS-8/v1/canonical" + b"\x01" * 40
    signature = bytes.fromhex(key.sign_personal(message))
    assert len(signature) == 65
    assert Account.recover_message(encode_defunct(primitive=message), signature=signature) == key.address


# ── Account addresses ─────────────────────────────────────────────────


def test_account_bytes_decodes_a_real_address():
    assert registration.account_bytes(OWNER).hex() == OWNER_BYTES


@pytest.mark.parametrize(
    "address",
    [
        "",
        "not an address",
        OWNER[:-1],
        # One character changed: the checksum no longer matches.
        OWNER[:-1] + ("t" if OWNER[-1] != "t" else "u"),
        "0x2D48F1F3b0F15B9d029F7AF4d9a152D35344B1C6",
    ],
)
def test_account_bytes_refuses_anything_else(address):
    with pytest.raises(registration.RegistrationError):
        registration.account_bytes(address)


# ── The statement the key signs ───────────────────────────────────────


def _statement(owner: str, key: keys.PersonaKey, prefix: bytes = b"CIS-8/v1/canonical") -> bytes:
    return prefix + registration.account_bytes(owner) + GENESIS + key.namespace.encode() + bytes.fromhex(key.public_key_hex)


def test_a_statement_for_this_key_and_owner_is_accepted():
    key = keys.derive(SEED, 0, NAMESPACE)
    registration._expect_binding_statement(_statement(OWNER, key), OWNER, key)


def test_a_statement_for_another_owner_key_or_purpose_is_refused():
    key = keys.derive(SEED, 0, NAMESPACE)
    other_key = keys.derive(SEED, 1, NAMESPACE)
    for statement in (
        _statement(OTHER_OWNER, key),
        _statement(OWNER, other_key),
        _statement(OWNER, key, prefix=b"example.com wants you to sign in"),
    ):
        with pytest.raises(service.RegistryError):
            registration._expect_binding_statement(statement, OWNER, key)


# ── Replies of the registry service ───────────────────────────────────


def _envelope(payload, is_error: bool = False) -> str:
    return json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": json.dumps(payload)}], "isError": is_error}})


def test_result_of_reads_plain_and_event_stream_replies():
    assert service._result_of("tool", _envelope({"owner": OWNER})) == {"owner": OWNER}
    assert service._result_of("tool", "event: message\ndata: " + _envelope({"n": 1}) + "\n\n") == {"n": 1}
    # "Not found" is a JSON null, not an error.
    assert service._result_of("tool", _envelope(None)) is None


@pytest.mark.parametrize(
    "raw",
    [
        "<html>bad gateway</html>",
        json.dumps({"jsonrpc": "2.0", "id": 1, "error": {"message": "no such tool"}}),
        json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"content": []}}),
    ],
)
def test_result_of_raises_on_a_bad_reply(raw):
    with pytest.raises(service.RegistryError):
        service._result_of("tool", raw)


def test_result_of_raises_when_the_tool_reports_an_error():
    with pytest.raises(service.RegistryError):
        service._result_of("tool", _envelope("sender is not the owner", is_error=True))


def test_check_badge_refuses_text_that_is_not_base58():
    with pytest.raises(service.RegistryError):
        service.check_badge("../../etc/passwd")


# ── The three steps, against a fake chain and a fake database ─────────


class _Result:
    def __init__(self, data):
        self.data = data


class _Table:
    """One table of the fake database: rows keyed by user_id, with the few calls the code makes."""

    def __init__(self, rows: dict):
        self._rows = rows
        self._filters: dict = {}

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self._filters[column] = value
        return self

    def upsert(self, row, on_conflict):
        assert on_conflict == "user_id"
        self._rows[row["user_id"]] = {**self._rows.get(row["user_id"], {"status": "none"}), **row}
        self._filters = {"user_id": row["user_id"]}
        return self

    def execute(self):
        rows = [row for row in self._rows.values() if all(row.get(k) == v for k, v in self._filters.items())]
        return _Result(rows)


class _Database:
    def __init__(self):
        self.tables = {
            "persona_agents": {
                USER: {"user_id": USER, "active": True, "derivation_index": 0, "agent_handle": "Alex", "webhook_url": "https://api.example/api/persona/" + USER},
            },
            "persona_concordium": {},
        }

    def table(self, name):
        return _Table(self.tables[name])


class _Chain:
    """Stands in for the registry service. `apply` plays the part of the owner signing a built call."""

    def __init__(self, key: keys.PersonaKey):
        self.key = key
        self.owner = None
        self.agent = None
        self.cards_built = 0

    def call(self, tool, **arguments):
        if tool == "owner_of_key":
            return None if self.owner is None else {"owner": self.owner, "status": "Active"}
        if tool == "agent_by_external_reference":
            return self.agent
        if tool == "build_cis8_canonical_bytes":
            return {"bytes_hex": _statement(arguments["concordium_account"], self.key).hex()}
        if tool == "build_cis8_register":
            signature = bytes.fromhex(arguments["proof"]["signature_hex"])
            statement = _statement(arguments["sender"], self.key)
            assert Account.recover_message(encode_defunct(primitive=statement), signature=signature) == self.key.address
            return {"receive_name": "cis8.registerExternalKey", "sender": arguments["sender"]}
        if tool == "build_register":
            return {"receive_name": "cis8004.register", "sender": arguments["sender"]}
        if tool == "build_agent_card":
            self.cards_built += 1
            text = json.dumps({"name": arguments["name"], "url": arguments["agent_uri"], "n": self.cards_built})
            return {"agent_card_json": text, "metadata_hash_hex": hashlib.sha256(text.encode()).hexdigest()}
        if tool == "build_set_agent_uri":
            return {"receive_name": "cis8004.setAgentURI", **arguments}
        if tool == "build_revoke":
            return {"receive_name": "cis8004.revoke", **arguments}
        raise AssertionError(f"unexpected tool {tool}")

    def apply(self, transaction: dict) -> None:
        name = transaction["receive_name"]
        if name == "cis8.registerExternalKey":
            self.owner = transaction["sender"]
        elif name == "cis8004.register":
            self.agent = {"token_id": "77", "token_address": "BadgeOfAgent77", "agent_uri": None, "metadata_hash_hex": None, "status": "Active"}
        elif name == "cis8004.setAgentURI":
            self.agent = {**self.agent, "agent_uri": transaction["agent_uri"], "metadata_hash_hex": transaction["metadata_hash_hex"]}
        elif name == "cis8004.revoke":
            self.agent = {**self.agent, "status": "Revoked"}


@pytest.fixture
def world(monkeypatch):
    key = keys.derive(SEED, 0, NAMESPACE)
    database, chain = _Database(), _Chain(key)
    monkeypatch.setattr(config, "get_supabase", lambda: database)
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(config, "CONCORDIUM_KEY_NAMESPACE", NAMESPACE)
    monkeypatch.setattr(config, "CONCORDIUM_CARD_BASE_URL", "https://api.example")
    monkeypatch.setattr(registration, "load_developer_seed", lambda _path: SEED)
    monkeypatch.setattr(service, "call", chain.call)
    return database, chain, key


def test_the_steps_come_in_order_and_end_with_a_pinned_card(world):
    database, chain, key = world
    seen = []
    for _ in range(4):
        result = registration.advance(USER, OWNER)
        seen.append(result["step"])
        if result["step"] is None:
            break
        chain.apply(result["transaction"])

    assert seen == ["bind_key", "register", "pin_card", None]
    state = result["state"]
    assert state["status"] == "pinned"
    assert state["owner_account"] == OWNER and state["token_id"] == "77" and state["badge"] == "BadgeOfAgent77"
    assert state["key"] == {"namespace": NAMESPACE, "address": key.address}
    assert [step["done"] for step in state["steps"]] == [True, True, True]

    record = database.tables["persona_concordium"][USER]
    assert record["card_url"] == f"https://api.example/api/concordium/{USER}/agent-card.json"
    # The stored card is the one whose hash is on chain.
    assert hashlib.sha256(record["card_json"].encode()).hexdigest() == chain.agent["metadata_hash_hex"] == record["card_hash"]


def test_the_card_is_stored_before_its_hash_is_pinned_and_is_not_rewritten(world):
    database, chain, _key = world
    for _ in range(2):
        chain.apply(registration.advance(USER, OWNER)["transaction"])

    first = registration.advance(USER, OWNER)
    assert first["step"] == "pin_card"
    stored = database.tables["persona_concordium"][USER]["card_json"]
    assert hashlib.sha256(stored.encode()).hexdigest() == first["transaction"]["metadata_hash_hex"]

    # Asking again before signing gives the same call for the same card.
    second = registration.advance(USER, OWNER)
    assert second["transaction"]["metadata_hash_hex"] == first["transaction"]["metadata_hash_hex"]
    assert chain.cards_built == 1


# ── A card and the address it was written for ─────────────────────────

OLD_BASE = "https://www.old.example"
OLD_CARD_URL = f"{OLD_BASE}/api/concordium/{USER}/agent-card.json"
TODAY_CARD_URL = f"https://api.example/api/concordium/{USER}/agent-card.json"


def test_a_card_pinned_at_the_address_it_was_written_for_stays_pinned_when_the_api_moves(world, monkeypatch):
    database, chain, _key = world
    # given a card written for, and pinned at, the address the API had at the time
    monkeypatch.setattr(config, "CONCORDIUM_CARD_BASE_URL", OLD_BASE)
    for _ in range(3):
        chain.apply(registration.advance(USER, OWNER)["transaction"])
    assert registration.refresh(USER)["status"] == "pinned"

    # when the API's public address changes
    monkeypatch.setattr(config, "CONCORDIUM_CARD_BASE_URL", "https://api.example")

    # then the record still reads pinned, and the owner is asked for nothing more
    assert registration.refresh(USER)["status"] == "pinned"
    result = registration.advance(USER, OWNER)
    assert (result["step"], result["transaction"]) == (None, None)
    assert result["state"]["status"] == "pinned"
    record = database.tables["persona_concordium"][USER]
    assert record["card_url"] == chain.agent["agent_uri"] == OLD_CARD_URL
    assert chain.cards_built == 1


def test_a_card_written_for_an_old_address_and_never_pinned_is_written_again_for_todays(world, monkeypatch):
    database, chain, _key = world
    # given a card written for the old address whose pin the owner never signed
    monkeypatch.setattr(config, "CONCORDIUM_CARD_BASE_URL", OLD_BASE)
    for _ in range(2):
        chain.apply(registration.advance(USER, OWNER)["transaction"])
    unsigned = registration.advance(USER, OWNER)
    assert unsigned["step"] == "pin_card" and unsigned["transaction"]["agent_uri"] == OLD_CARD_URL

    # when the API's public address changes and the owner comes back
    monkeypatch.setattr(config, "CONCORDIUM_CARD_BASE_URL", "https://api.example")
    result = registration.advance(USER, OWNER)

    # then a new card is written for today's address, and pinning it completes the registration
    assert result["step"] == "pin_card" and result["transaction"]["agent_uri"] == TODAY_CARD_URL
    assert chain.cards_built == 2
    record = database.tables["persona_concordium"][USER]
    assert record["card_url"] == TODAY_CARD_URL
    assert hashlib.sha256(record["card_json"].encode()).hexdigest() == result["transaction"]["metadata_hash_hex"]
    chain.apply(result["transaction"])
    assert registration.advance(USER, OWNER)["step"] is None
    assert registration.refresh(USER)["status"] == "pinned"


def test_a_record_that_stored_no_card_address_is_measured_against_todays(world, monkeypatch):
    database, chain, _key = world
    # given a pinned card whose record holds the hash but no address
    for _ in range(3):
        chain.apply(registration.advance(USER, OWNER)["transaction"])
    database.tables["persona_concordium"][USER]["card_url"] = None
    # then it is pinned while the chain names today's address, and only then
    assert registration.refresh(USER)["status"] == "pinned"
    monkeypatch.setattr(config, "CONCORDIUM_CARD_BASE_URL", "https://moved.example")
    assert registration.refresh(USER)["status"] == "registered"


@pytest.mark.parametrize(
    ("record", "on_chain", "status"),
    [
        # The chain pins the card the record holds, at the address it was written for.
        ({"card_url": OLD_CARD_URL, "card_hash": "aa"}, (OLD_CARD_URL, "aa"), "pinned"),
        # Another card at that address.
        ({"card_url": OLD_CARD_URL, "card_hash": "aa"}, (OLD_CARD_URL, "bb"), "registered"),
        # The same hash at an address the record's card was not written for, today's included.
        ({"card_url": OLD_CARD_URL, "card_hash": "aa"}, ("https://elsewhere.example/card.json", "aa"), "registered"),
        ({"card_url": OLD_CARD_URL, "card_hash": "aa"}, (TODAY_CARD_URL, "aa"), "registered"),
        # Nothing pinned yet.
        ({"card_url": OLD_CARD_URL, "card_hash": "aa"}, (None, None), "registered"),
        # A record that holds no card cannot be the pinned one.
        ({"card_url": TODAY_CARD_URL, "card_hash": None}, (TODAY_CARD_URL, None), "registered"),
        (None, (TODAY_CARD_URL, "aa"), "registered"),
    ],
)
def test_pinned_means_the_chain_pins_the_card_the_record_holds(record, on_chain, status):
    agent_uri, card_hash = on_chain
    chain = registration.ChainState(owner=OWNER, token_id="77", badge="BadgeOfAgent77", agent_uri=agent_uri, card_hash=card_hash)
    assert registration._status_of(chain, record, TODAY_CARD_URL) == status


def test_a_key_bound_to_one_account_is_not_offered_to_another(world):
    _database, chain, _key = world
    chain.apply(registration.advance(USER, OWNER)["transaction"])
    with pytest.raises(registration.RegistrationError):
        registration.advance(USER, OTHER_OWNER)


def test_a_revoked_agent_gets_no_further_step(world):
    _database, chain, _key = world
    for _ in range(2):
        chain.apply(registration.advance(USER, OWNER)["transaction"])
    chain.agent = {**chain.agent, "status": "Revoked"}
    with pytest.raises(registration.RegistrationError):
        registration.advance(USER, OWNER)
    assert registration.refresh(USER)["status"] == "revoked"


def test_nothing_is_built_without_a_persona_or_for_a_bad_address(world):
    database, _chain, _key = world
    with pytest.raises(registration.RegistrationError):
        registration.advance(USER, "not an address")
    database.tables["persona_agents"].clear()
    with pytest.raises(registration.RegistrationError):
        registration.advance(USER, OWNER)


def test_only_testnet_is_enabled(world, monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "mainnet")
    with pytest.raises(registration.RegistrationError):
        registration.advance(USER, OWNER)
    with pytest.raises(registration.RegistrationError):
        registration.refresh(USER)


def test_status_shows_the_key_before_anything_was_read_from_the_chain(world):
    _database, _chain, key = world
    state = registration.status(USER)
    assert state["status"] == "none"
    assert state["key"] == {"namespace": NAMESPACE, "address": key.address}
    assert [step["done"] for step in state["steps"]] == [False, False, False]


# ── The local test signer ─────────────────────────────────────────────


def test_the_dev_signer_is_off_unless_a_test_key_is_configured(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_DEV_OWNER_EXPORT", "")
    assert dev_signer.available() is False
    with pytest.raises(dev_signer.DevSignerError):
        dev_signer.send({"receive_name": "cis8.registerExternalKey"})


def test_the_dev_signer_is_off_on_any_network_but_testnet(monkeypatch, tmp_path):
    export = tmp_path / "owner.export"
    export.write_text(json.dumps({"environment": "testnet", "value": {"address": OWNER}}))
    monkeypatch.setattr(config, "CONCORDIUM_DEV_OWNER_EXPORT", str(export))
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "mainnet")
    assert dev_signer.available() is False


def test_dev_register_signs_every_missing_step(world, monkeypatch, tmp_path):
    _database, chain, _key = world
    export = tmp_path / "owner.export"
    export.write_text(json.dumps({"environment": "testnet", "value": {"address": OWNER}}))
    monkeypatch.setattr(config, "CONCORDIUM_DEV_OWNER_EXPORT", str(export))

    def fake_send(transaction):
        chain.apply(transaction)
        return "hash-of-" + transaction["receive_name"]

    monkeypatch.setattr(dev_signer, "send", fake_send)
    result = dev_signer.register(USER)
    assert result["status"] == "pinned"
    assert [entry["step"] for entry in result["transactions"]] == ["bind_key", "register", "pin_card"]
    # Run again: everything is on chain, so nothing is sent.
    assert dev_signer.register(USER)["transactions"] == []


# ── The owner's off switch ────────────────────────────────────────────


def _registered(chain) -> None:
    for _ in range(3):
        chain.apply(registration.advance(USER, OWNER)["transaction"])


def test_the_owner_can_switch_a_persona_off_and_then_it_is_off(world):
    _database, chain, _key = world
    _registered(chain)
    assert registration.is_switched_off(USER) is False

    result = registration.switch_off(USER, OWNER)

    assert result["transaction"] == {"receive_name": "cis8004.revoke", "token_id": "77", "reason": "Switched off by its owner", "sender": OWNER}
    # Building the call changes nothing. Only the owner's signature does.
    assert registration.refresh(USER)["status"] == "pinned"
    chain.apply(result["transaction"])
    assert registration.refresh(USER)["status"] == "revoked"
    assert registration.is_switched_off(USER) is True


def test_only_the_owning_account_can_switch_it_off(world):
    _database, chain, _key = world
    _registered(chain)
    with pytest.raises(registration.RegistrationError, match="Only the account that owns"):
        registration.switch_off(USER, OTHER_OWNER)


def test_there_is_nothing_to_switch_off_before_registration_or_twice(world):
    _database, chain, _key = world
    with pytest.raises(registration.RegistrationError, match="no agent on Concordium"):
        registration.switch_off(USER, OWNER)
    _registered(chain)
    chain.apply(registration.switch_off(USER, OWNER)["transaction"])
    with pytest.raises(registration.RegistrationError, match="already switched off"):
        registration.switch_off(USER, OWNER)


def test_the_test_key_switches_off_in_one_go(world, monkeypatch, tmp_path):
    _database, chain, _key = world
    _registered(chain)
    export = tmp_path / "owner.export"
    export.write_text(json.dumps({"environment": "testnet", "value": {"address": OWNER}}))
    monkeypatch.setattr(config, "CONCORDIUM_DEV_OWNER_EXPORT", str(export))

    def fake_send(transaction):
        chain.apply(transaction)
        return "hash-of-" + transaction["receive_name"]

    monkeypatch.setattr(dev_signer, "send", fake_send)
    state = dev_signer.switch_off(USER)
    assert state["status"] == "revoked"
    assert state["transactions"] == [{"step": "switch_off", "hash": "hash-of-cis8004.revoke"}]


def test_switching_off_is_written_down_once_however_often_the_chain_is_read(world, monkeypatch):
    from agent import receipts
    from api import concordium as concordium_api

    _database, chain, _key = world
    _registered(chain)
    written = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append(fields))

    # Still on: reading the chain writes nothing.
    concordium_api._note_switched_off(USER, registration.refresh(USER))
    assert written == []

    chain.apply(registration.switch_off(USER, OWNER)["transaction"])
    concordium_api._note_switched_off(USER, registration.refresh(USER))
    concordium_api._note_switched_off(USER, registration.refresh(USER))

    assert [entry["what"] for entry in written] == ["Switched your persona off on Concordium"] * 2
    # The ledger keeps one receipt for one cause, and both writes name the same cause.
    assert {entry["source"] for entry in written} == {"switched-off:77"}


# ── A revoke reaches the agents' body ─────────────────────────────────


class _Body:
    """The agents' body, standing in for httpx: USER's agent is "ada". Keeps every request it was sent."""

    def __init__(self):
        self.sent: list[tuple[str, str, dict | None]] = []
        self.down = False

    def request(self, method, url, **kwargs):
        self.sent.append((method, url.removeprefix("https://agents.example"), kwargs.get("json")))
        if self.down:
            raise httpx.ConnectError("refused")
        if url.endswith(f"/internal/agents/by-user/{USER}"):
            return httpx.Response(200, json={"name": "ada"})
        return httpx.Response(200, json={"ok": True})


@pytest.fixture
def body(monkeypatch) -> _Body:
    from agent import body_client

    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "https://agents.example")
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "api-calls-the-body-with-this")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    return fake


def _level_pushes(body: _Body) -> list[tuple[str, dict | None]]:
    return [(path, payload) for method, path, payload in body.sent if path.endswith("/level")]


def test_the_first_refresh_that_sees_a_revoke_tells_the_body_to_switch_the_agent_off_once(world, body):
    # given a registered persona with an agent in the body
    _database, chain, _key = world
    _registered(chain)
    # while it is on, reading the chain tells the body nothing
    registration.refresh(USER)
    assert body.sent == []
    # when the owner revokes it, and the chain is read again and again
    chain.apply(registration.switch_off(USER, OWNER)["transaction"])
    registration.refresh(USER)
    registration.refresh(USER)
    # then the body was told once, for that owner's agent
    assert _level_pushes(body) == [("/internal/agents/ada/level", {"level": "off"})]


def test_a_body_that_is_down_does_not_stop_the_refresh_recording_the_revoke(world, body, caplog):
    _database, chain, _key = world
    _registered(chain)
    body.down = True
    chain.apply(registration.switch_off(USER, OWNER)["transaction"])

    assert registration.refresh(USER)["status"] == "revoked"
    assert registration.is_switched_off(USER) is True
    # The failure is logged, with the user named by the start of their id only.
    assert "could not be told" in caplog.text and USER[:8] in caplog.text and USER not in caplog.text


def test_with_no_body_configured_a_revoke_is_recorded_and_nothing_is_sent(world, body, monkeypatch):
    _database, chain, _key = world
    _registered(chain)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "")
    chain.apply(registration.switch_off(USER, OWNER)["transaction"])

    assert registration.refresh(USER)["status"] == "revoked"
    assert body.sent == []


# ── The gate in front of the agent endpoints ──────────────────────────


class _Request:
    def __init__(self, headers: dict):
        self.headers = headers


_VERIFIED = {
    "X-Gate-Key": "the-key",
    "X-Verified-Agent-Badge": "BadgeOfAgent77",
    "X-Verified-Agent-Number": "77",
    "X-Verified-Agent-Owner": OWNER,
    "X-Verified-Agent-Key": "eip155:84532:0xabc",
}


def test_without_a_gate_key_the_agent_endpoints_are_open(monkeypatch):
    from agent.concordium import gate

    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    assert gate.caller(_Request({})) is None


def test_with_a_gate_key_a_request_that_skipped_the_gate_is_refused(monkeypatch):
    from fastapi import HTTPException

    from agent.concordium import gate

    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "the-key")
    for headers in ({}, {"X-Gate-Key": "guessed"}, {**_VERIFIED, "X-Gate-Key": "the-key "}):
        with pytest.raises(HTTPException) as refused:
            gate.caller(_Request(headers))
        assert refused.value.status_code == 401


def test_the_gate_names_the_caller_it_verified(monkeypatch):
    from agent.concordium import gate

    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "the-key")
    agent = gate.caller(_Request(_VERIFIED))
    assert agent == gate.VerifiedAgent(badge="BadgeOfAgent77", number="77", owner_account=OWNER, key="eip155:84532:0xabc")


def test_the_right_key_without_a_caller_is_an_error_not_a_pass(monkeypatch):
    from fastapi import HTTPException

    from agent.concordium import gate

    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "the-key")
    with pytest.raises(HTTPException) as refused:
        gate.caller(_Request({"X-Gate-Key": "the-key"}))
    assert refused.value.status_code == 502


# ── Which personas sign their outgoing requests ───────────────────────


def test_a_persona_without_a_badge_signs_nothing(world):
    assert real_for_persona(USER) is None


def test_a_verified_persona_signs_with_its_own_key_and_badge(world):
    _database, chain, key = world
    for _ in range(3):
        chain.apply(registration.advance(USER, OWNER)["transaction"])
    registration.refresh(USER)

    proof = real_for_persona(USER)
    assert proof == RequestProof(key=key, badge="BadgeOfAgent77")
    signed = proof.headers("POST", "https://agents.example.com/api/persona/x/a2a/v1", {}, b"{}")
    assert signed["Agent-Badge"] == "BadgeOfAgent77"
    assert f"eip155:84532:{key.address.lower()}" in signed["Signature-Input"]


def test_a_revoked_persona_signs_nothing(world):
    _database, chain, _key = world
    for _ in range(3):
        chain.apply(registration.advance(USER, OWNER)["transaction"])
    chain.agent = {**chain.agent, "status": "Revoked"}
    registration.refresh(USER)
    assert real_for_persona(USER) is None


# ── Asking the gate for its record of a persona ───────────────────────


class _GateAnswer:
    def __init__(self, status_code: int, body):
        self.status_code = status_code
        self._body = body

    def json(self):
        return self._body


@pytest.fixture
def gateway(monkeypatch):
    from agent.concordium import gate

    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "http://gate.internal:8010/")
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "the-key")
    return gate


def test_with_no_gateway_there_is_no_record_and_nothing_vouches(monkeypatch):
    from agent.concordium import gate

    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "")
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "the-key")
    assert gate.record_of(USER) is None
    assert gate.witness(USER, "ab" * 32) is False


def test_the_record_is_asked_for_with_the_gate_key(gateway, monkeypatch):
    asked = {}

    def fake_get(url, headers, timeout):
        asked.update(url=url, headers=headers)
        return _GateAnswer(200, {"calls": [{"allowed": True, "ownerAccount": OWNER}], "witnessed": [{"digest": "ab" * 32, "anchoredIn": "tx-1"}, {"digest": "cd" * 32, "anchoredIn": None}]})

    monkeypatch.setattr(gateway.httpx, "get", fake_get)

    record = gateway.record_of(USER)
    assert record.calls == [{"allowed": True, "ownerAccount": OWNER}]
    assert record.witnessed == {"ab" * 32: "tx-1", "cd" * 32: None}
    assert asked["url"] == f"http://gate.internal:8010/internal/calls/{USER}"
    assert asked["headers"] == {"X-Gate-Key": "the-key"}


@pytest.mark.parametrize("answer", [_GateAnswer(401, {}), _GateAnswer(200, {"calls": "none"}), _GateAnswer(200, {"calls": [], "witnessed": "none"})])
def test_an_answer_the_api_cannot_read_is_an_error_not_an_empty_record(gateway, monkeypatch, answer):
    monkeypatch.setattr(gateway.httpx, "get", lambda *_args, **_kwargs: answer)
    with pytest.raises(gateway.GateUnavailable):
        gateway.record_of(USER)


def test_a_receipt_is_vouched_for_by_its_owner_and_hash(gateway, monkeypatch):
    sent = {}

    def fake_post(url, headers, json, timeout):
        sent.update(url=url, headers=headers, json=json)
        return _GateAnswer(200, {"hash": "ef" * 32})

    monkeypatch.setattr(gateway.httpx, "post", fake_post)
    assert gateway.witness(USER, "ab" * 32) is True
    assert sent == {
        "url": "http://gate.internal:8010/internal/witness",
        "headers": {"X-Gate-Key": "the-key"},
        "json": {"subject": USER, "digest": "ab" * 32},
    }


def test_a_gateway_that_refuses_to_vouch_is_an_error(gateway, monkeypatch):
    monkeypatch.setattr(gateway.httpx, "post", lambda *_args, **_kwargs: _GateAnswer(400, {"error": "bad_witness"}))
    with pytest.raises(gateway.GateUnavailable):
        gateway.witness(USER, "not a hash")
