"""Bringing an agent that is not the persona to Concordium: keys, the statement, the three calls, the list, the off switch."""

import asyncio
import hashlib
import json

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import HTTPException
from postgrest.exceptions import APIError

import config
from agent import receipts
from agent.concordium import outside_agents, registration, service
from api import bring as bring_api
from api.guards import Caller
from services import public_address

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
STRANGER = "9e1d2b44-0c6a-4f5e-8f00-3b6a1c2d7e90"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
OTHER = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"
SPONSOR = "2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr"
TX = "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d"
CARD_BASE = "https://www.playdeck.co"

# packages/agent/src/canonical.ts for OWNER, an ed25519 key of 32 bytes of 0x11 under the Solana devnet label:
# the bytes Playdeck's statement must equal, so the browser path and `linkgate` ask a key to sign the same thing.
TS_STATEMENT = (
    "4349532d382f76312f63616e6f6e6963616c5e8719cbfec3d09b2591db5c0dd34406bed70f7c0dcb679835c7259c7f7b215101320000"
    "0000000000000000000000004221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f79627000000736f6c616e61"
    "3a457457545241425a61597136694d6665594b6f7552753136365655327871613127000000736f6c616e613a457457545241425a6159"
    "7136694d6665594b6f75527531363656553278716131070000006564323535313920000000" + "11" * 32 + "0e000000736f6c616e612d65643235353139"
)


class _Table:
    def __init__(self, database, name):
        self.database, self.name, self.filters, self.limit_to = database, name, {}, None
        self.inserting = self.changing = None

    def select(self, *_):
        return self

    def eq(self, column, value):
        self.filters[column] = value
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, count):
        self.limit_to = count
        return self

    def insert(self, row):
        self.inserting = row
        return self

    def update(self, change):
        self.changing = change
        return self

    def upsert(self, *_args, **_kwargs):
        raise AssertionError("a brought agent's row is never upserted")

    def execute(self):
        rows = self.database.tables.setdefault(self.name, [])
        if self.name == "outside_agents" and self.database.missing:
            raise APIError({"code": "PGRST205", "message": "Could not find the table 'public.outside_agents' in the schema cache"})
        if self.inserting is not None:
            if self.database.before_insert:
                hook, self.database.before_insert = self.database.before_insert, None
                hook()
            if any((r["network"], r["token_id"]) == (self.inserting["network"], self.inserting["token_id"]) for r in rows):
                raise APIError({"code": "23505", "message": "duplicate key value violates unique constraint"})
            rows.append({"created_at": f"2026-11-22T10:0{len(rows)}:00+00:00", **self.inserting})
            return type("Result", (), {"data": [self.inserting]})()
        matching = [r for r in rows if all(r.get(k) == v for k, v in self.filters.items())]
        if self.changing is not None:
            for row in matching:
                row.update(self.changing)
        return type("Result", (), {"data": matching[: self.limit_to] if self.limit_to else matching})()


class _Database:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {"outside_agents": [], "wallet_accounts": []}
        self.missing = False
        self.before_insert = None

    @property
    def rows(self) -> list[dict]:
        return self.tables["outside_agents"]

    def table(self, name):
        assert name in ("outside_agents", "wallet_accounts")
        return _Table(self, name)


class _Registry:
    """Concordium's registry service as these tests need it: a key binding, agents by key and by number."""

    def __init__(self):
        self.bindings: dict[str, str] = {}
        self.agents: dict[str, dict] = {}
        self.calls: list[tuple[str, dict]] = []
        self.statement_override: str | None = None

    def call(self, tool, **arguments):
        self.calls.append((tool, arguments))
        if tool == "owner_of_key":
            owner = self.bindings.get(arguments["external_key"]["public_key_hex"])
            return {"owner": owner, "status": "Active"} if owner else {}
        if tool == "agent_by_external_reference":
            hex_key = arguments["external_reference"]["key"]["public_key_hex"]
            return next((a for a in self.agents.values() if a["key"] == hex_key), {})
        if tool == "agent_of":
            return self.agents.get(arguments["token_id"], {})
        if tool == "build_cis8_canonical_bytes":
            key = outside_agents.OutsideKey(
                namespace=arguments["external_namespace"],
                key_type=arguments["external_key_type"],
                public_key_hex=arguments["external_public_key_hex"],
                proof_scheme=arguments["proof_scheme"],
                address="",
            )
            return {"bytes_hex": self.statement_override or outside_agents.statement(key, arguments["concordium_account"]).hex()}
        if tool == "build_agent_card":
            text = json.dumps({"name": arguments["name"], "url": arguments["agent_uri"], "agentId": arguments["token_id"]}, separators=(",", ":"))
            return {"agent_card_json": text, "metadata_hash_hex": hashlib.sha256(text.encode()).hexdigest()}
        if tool.startswith("build_"):
            return {"contract_address": {"index": 12802, "subindex": 0}, "receive_name": tool, "parameter_json": arguments, "parameter_hex": "00", "suggested_energy": 5000}
        raise AssertionError(f"unexpected tool {tool}")

    def register(self, key: outside_agents.OutsideKey, owner=OWNER, token_id="2001", status="Active"):
        self.bindings[key.public_key_hex] = owner
        self.agents[token_id] = {
            "token_id": int(token_id),
            "token_address": f"Badge{token_id}xyzABC",
            "owner_account": owner,
            "status": status,
            "agent_uri": None,
            "metadata_hash_hex": None,
            "key": key.public_key_hex,
        }


@pytest.fixture
def world(monkeypatch):
    registry, database = _Registry(), _Database()
    monkeypatch.setattr(service, "call", registry.call)
    monkeypatch.setattr(config, "get_supabase", lambda: database)
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(config, "CONCORDIUM_CARD_BASE_URL", CARD_BASE)
    monkeypatch.setattr(registration, "load_record", lambda user_id: {"token_id": "1259"})
    # USER signed in with OWNER's wallet; STRANGER signed in with OTHER's.
    database.tables["wallet_accounts"] += [
        {"network": "testnet", "account": OWNER, "user_id": USER},
        {"network": "testnet", "account": OTHER, "user_id": STRANGER},
    ]
    written: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append(fields) or {"hash": "a" * 64})
    served: dict[str, bytes] = {}

    def fetch_capped(url, *, max_bytes, timeout):
        return (200, served[url]) if url in served else (404, b"")

    monkeypatch.setattr(public_address, "fetch_capped", fetch_capped)
    monkeypatch.setattr(public_address, "checked_url", lambda url: url)
    return {"registry": registry, "database": database, "receipts": written, "served": served}


def _ed25519():
    private = Ed25519PrivateKey.generate()
    public = private.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return private, outside_agents.ed25519_key(public.hex())


def _evm_key():
    account = Account.create()
    reveal = Account.sign_message(encode_defunct(text=outside_agents.reveal_message(account.address)), private_key=account.key)
    return account, outside_agents.evm_key(account.address, "eip155:84532", reveal.signature.hex())


# ── Keys and the statement ────────────────────────────────────────────


def test_the_statement_is_the_one_linkgate_builds():
    key = outside_agents.OutsideKey(namespace=outside_agents.SOLANA_DEVNET, key_type="ed25519", public_key_hex="11" * 32, proof_scheme="solana-ed25519", address="")
    assert outside_agents.statement(key, OWNER).hex() == TS_STATEMENT


def test_an_ethereum_key_is_read_from_the_wallets_signature_and_must_be_the_address_given():
    account, key = _evm_key()
    assert (key.address, key.key_type, key.proof_scheme, key.namespace) == (account.address, "secp256k1-uncompressed", "ethereum-personal-sign", "eip155:84532")
    assert key.public_key_hex.startswith("04") and len(key.public_key_hex) == 130
    other = Account.create()
    reveal = Account.sign_message(encode_defunct(text=outside_agents.reveal_message(account.address)), private_key=other.key)
    with pytest.raises(outside_agents.BringError, match="another key"):
        outside_agents.evm_key(account.address, "eip155:84532", reveal.signature.hex())
    with pytest.raises(outside_agents.BringError):
        outside_agents.evm_key(account.address, "solana:abc", reveal.signature.hex())


def test_an_ed25519_key_is_taken_as_a_solana_address_or_hex_under_a_solana_label():
    _, key = _ed25519()
    assert outside_agents.ed25519_key(key.address) == key
    assert key.namespace == outside_agents.SOLANA_DEVNET
    with pytest.raises(outside_agents.BringError):
        outside_agents.ed25519_key(key.address, "eip155:1")
    with pytest.raises(outside_agents.BringError):
        outside_agents.ed25519_key("0OIl")


# ── The three calls ───────────────────────────────────────────────────


def test_an_ed25519_key_binds_only_with_its_own_signature_of_the_statement(world):
    private, key = _ed25519()
    started = outside_agents.start(USER, key, OWNER)
    assert started["bound_to"] is None and started["statement_hex"] == outside_agents.statement(key, OWNER).hex()
    signature = private.sign(bytes.fromhex(started["statement_hex"])).hex()
    for_someone_else = private.sign(outside_agents.statement(key, OTHER)).hex()
    with pytest.raises(outside_agents.BringError, match="not the agent key's signature"):
        outside_agents.build_bind(USER, key, OWNER, for_someone_else)
    built = outside_agents.build_bind(USER, key, OWNER, signature)
    assert built["done"] is False and built["transaction"]["receive_name"] == "build_cis8_register"
    assert built["transaction"]["parameter_json"]["proof"] == {"scheme": "solana-ed25519", "signature_hex": signature}
    assert built["transaction"]["parameter_json"]["sender"] == OWNER


def test_an_ethereum_key_binds_with_a_personal_sign_signature(world):
    account, key = _evm_key()
    statement = bytes.fromhex(outside_agents.start(USER, key, OWNER)["statement_hex"])
    signature = Account.sign_message(encode_defunct(primitive=statement), private_key=account.key).signature.hex()
    assert outside_agents.build_bind(USER, key, OWNER, signature)["transaction"]["parameter_json"]["proof"]["scheme"] == "ethereum-personal-sign"
    forged = Account.sign_message(encode_defunct(primitive=statement), private_key=Account.create().key).signature.hex()
    with pytest.raises(outside_agents.BringError):
        outside_agents.build_bind(USER, key, OWNER, forged)


def test_a_key_bound_elsewhere_or_a_statement_the_service_disagrees_on_stops_everything(world):
    _, key = _ed25519()
    world["registry"].statement_override = "00" * 40
    with pytest.raises(service.RegistryError, match="disagree"):
        outside_agents.start(USER, key, OWNER)
    world["registry"].statement_override = None
    world["registry"].bindings[key.public_key_hex] = OTHER
    with pytest.raises(outside_agents.BringError, match="already bound to another"):
        outside_agents.start(USER, key, OWNER)
    assert not [tool for tool, _ in world["registry"].calls if tool == "build_cis8_register"]


def test_a_key_already_bound_to_this_owner_needs_no_second_binding(world):
    _, key = _ed25519()
    world["registry"].bindings[key.public_key_hex] = OWNER
    assert outside_agents.build_bind(USER, key, OWNER, "ab" * 64) == {"done": True, "transaction": None}


def test_the_agent_is_registered_once_after_the_binding(world):
    _, key = _ed25519()
    with pytest.raises(outside_agents.BringError, match="Bind the key"):
        outside_agents.build_register(USER, key, OWNER)
    world["registry"].bindings[key.public_key_hex] = OWNER
    built = outside_agents.build_register(USER, key, OWNER)
    assert built["transaction"]["receive_name"] == "build_register"
    assert built["transaction"]["parameter_json"]["external_reference"]["key"]["public_key_hex"] == key.public_key_hex
    world["registry"].register(key)
    again = outside_agents.build_register(USER, key, OWNER)
    assert (again["done"], again["agent"]["token_id"], again["agent"]["badge"]) == (True, "2001", "Badge2001xyzABC")


def test_playdeck_serves_the_card_and_pins_its_exact_bytes(world):
    _, key = _ed25519()
    world["registry"].register(key)
    built = outside_agents.build_pin(USER, key, OWNER, name="Research bot", description="Finds papers.")
    url = f"{CARD_BASE}/api/bring/cards/2001/agent-card.json"
    assert built["transaction"]["parameter_json"] == {"token_id": "2001", "agent_uri": url, "metadata_hash_hex": built["card_hash"], "sender": OWNER}
    served = asyncio.run(bring_api.bring_card("2001"))
    assert served.body.decode() == built["card_text"] and hashlib.sha256(served.body).hexdigest() == built["card_hash"]
    # Once pinned, the card is not built again: new bytes would no longer match the hash on chain.
    world["registry"].agents["2001"].update(agent_uri=url, metadata_hash_hex=built["card_hash"])
    calls = len(world["registry"].calls)
    assert outside_agents.build_pin(USER, key, OWNER, name="Renamed", description="Other.")["done"] is True
    assert not [tool for tool, _ in world["registry"].calls[calls:] if tool == "build_agent_card"]


def test_an_own_card_address_is_pinned_only_once_it_serves_the_card(world):
    _, key = _ed25519()
    world["registry"].register(key)
    url = "https://bot.example/agent-card.json"
    waiting = outside_agents.build_pin(USER, key, OWNER, name="Research bot", description="Finds papers.", card_url=url)
    assert (waiting["served"], waiting["transaction"], waiting["hosted"]) == (False, None, False)
    world["served"][url] = waiting["card_text"].encode()
    pinned = outside_agents.build_pin(USER, key, OWNER, name="Research bot", description="Finds papers.", card_url=url)
    assert pinned["transaction"]["parameter_json"]["agent_uri"] == url and pinned["card_hash"] == waiting["card_hash"]
    assert world["database"].rows[0]["card_text"] is None


def test_before_the_database_update_a_hosted_card_says_so_and_an_own_address_still_works(world):
    _, key = _ed25519()
    world["registry"].register(key)
    world["database"].missing = True
    with pytest.raises(outside_agents.BringError, match="0023_outside_agents") as raised:
        outside_agents.build_pin(USER, key, OWNER, name="Research bot", description="Finds papers.")
    assert raised.value.status == 503
    url = "https://bot.example/agent-card.json"
    first = outside_agents.build_pin(USER, key, OWNER, name="Research bot", description="Finds papers.", card_url=url)
    world["served"][url] = first["card_text"].encode()
    assert outside_agents.build_pin(USER, key, OWNER, name="Research bot", description="Finds papers.", card_url=url)["transaction"] is not None
    assert outside_agents.brought(USER) == []


def test_a_card_for_someone_elses_or_a_switched_off_agent_is_not_pinned(world):
    _, key = _ed25519()
    world["registry"].register(key, owner=OTHER)
    world["registry"].bindings[key.public_key_hex] = OWNER
    with pytest.raises(outside_agents.BringError, match="belongs to another owner"):
        outside_agents.build_pin(USER, key, OWNER, name="Bot", description="Text.")
    world["registry"].agents["2001"].update(owner_account=OWNER, status="Revoked")
    with pytest.raises(outside_agents.BringError, match="switched off"):
        outside_agents.build_pin(USER, key, OWNER, name="Bot", description="Text.")


# ── The list and the off switch ───────────────────────────────────────


def test_the_list_reads_each_state_from_the_chain_and_never_shows_the_persona(world):
    _, key = _ed25519()
    world["registry"].register(key)
    outside_agents.build_pin(USER, key, OWNER, name="Research bot", description="Finds papers.")
    world["database"].rows.append({**world["database"].rows[0], "token_id": "1259", "badge": "Own"})
    listed = outside_agents.brought(USER)
    assert [(a["token_id"], a["status"], a["hosted"]) for a in listed] == [("2001", "Active", True)]
    world["registry"].agents["2001"]["status"] = "Revoked"
    assert outside_agents.brought(USER)[0]["status"] == "Revoked"


def test_the_off_switch_is_for_brought_agents_of_this_owner_only(world):
    _, key = _ed25519()
    world["registry"].register(key)
    with pytest.raises(outside_agents.BringError, match="That is your persona"):
        outside_agents.build_switch_off(USER, "1259", OWNER)
    world["registry"].agents["2001"]["owner_account"] = OTHER
    with pytest.raises(outside_agents.BringError, match="belongs to another owner"):
        outside_agents.build_switch_off(USER, "2001", OWNER)
    world["registry"].agents["2001"]["owner_account"] = OWNER
    built = outside_agents.build_switch_off(USER, "2001", OWNER)
    assert built["transaction"]["parameter_json"] == {"token_id": "2001", "reason": "Switched off by its owner", "sender": OWNER}
    world["registry"].agents["2001"]["status"] = "Revoked"
    assert outside_agents.build_switch_off(USER, "2001", OWNER)["done"] is True


def test_each_sent_step_is_a_receipt_naming_the_fee_payer(world):
    outside_agents.record_sent(USER, step="register", transaction=TX, owner=OWNER, sponsor=SPONSOR, name="Research bot")
    (receipt,) = world["receipts"]
    assert receipt["what"] == "Registered your agent Research bot in Concordium's Agent Registry"
    assert f"Playdeck paid the fee as sponsor {SPONSOR}" in receipt["detail"] and receipt["source"] == f"bring:register:{TX}"
    with pytest.raises(outside_agents.BringError):
        outside_agents.record_sent(USER, step="transfer", transaction=TX, owner=OWNER, sponsor=None, name="Bot")


# ── Routes ────────────────────────────────────────────────────────────


def test_the_routes_answer_in_words_and_build_the_key_from_what_the_page_sends(world):
    private, key = _ed25519()
    caller = Caller(user_id=USER)
    started = asyncio.run(bring_api.bring_start(USER, bring_api.StartBody(kind="nochain", owner_account=OWNER, public_key=key.address), caller=caller))
    signature = private.sign(bytes.fromhex(started["statement_hex"])).hex()
    body = bring_api.BindBody(key=bring_api.KeyBody(**{k: started["key"][k] for k in ("namespace", "key_type", "public_key_hex")}), owner_account=OWNER, signature=signature)
    assert asyncio.run(bring_api.bring_bind(USER, body, caller=caller))["transaction"]["receive_name"] == "build_cis8_register"
    with pytest.raises(HTTPException) as raised:
        asyncio.run(bring_api.bring_start(USER, bring_api.StartBody(kind="evm", owner_account=OWNER, address="0x12"), caller=caller))
    assert raised.value.status_code == 400
    with pytest.raises(HTTPException) as missing:
        asyncio.run(bring_api.bring_card("2001"))
    assert missing.value.status_code == 404


def test_an_ethereum_key_pasted_from_the_command_binds_with_its_signature(world):
    account, key = _evm_key()
    caller = Caller(user_id=USER)
    body = bring_api.StartBody(kind="evm", owner_account=OWNER, chain="eip155:84532", public_key=key.public_key_hex)
    started = asyncio.run(bring_api.bring_start(USER, body, caller=caller))
    assert started["key"]["address"] == account.address
    statement = bytes.fromhex(started["statement_hex"])
    signature = Account.sign_message(encode_defunct(primitive=statement), private_key=account.key).signature.hex()
    bind = bring_api.BindBody(key=bring_api.KeyBody(**{k: started["key"][k] for k in ("namespace", "key_type", "public_key_hex")}), owner_account=OWNER, signature=signature)
    assert asyncio.run(bring_api.bring_bind(USER, bind, caller=caller))["transaction"] is not None



# ── Whose agent it is ─────────────────────────────────────────────────


def _strangers_row(world, key, **fields):
    row = {
        "user_id": STRANGER, "network": "testnet", "token_id": "2001", "badge": "Badge2001xyzABC", "key_namespace": key.namespace,
        "key_type": key.key_type, "public_key_hex": key.public_key_hex, "address": key.address, "name": "Theirs",
        "card_url": f"{CARD_BASE}/api/bring/cards/2001/agent-card.json", "card_hash": "c" * 64, "card_text": "{}", **fields,
    }
    world["database"].rows.append(row)
    return dict(row)


@pytest.mark.parametrize("card_url", [None, "https://bot.example/agent-card.json"])
def test_a_row_another_account_holds_is_refused_and_left_as_it_was(world, card_url):
    _, key = _ed25519()
    world["registry"].register(key)
    before = _strangers_row(world, key)
    if card_url:
        world["served"][card_url] = b"anything"
    with pytest.raises(outside_agents.BringError, match="another Playdeck account") as raised:
        outside_agents.build_pin(USER, key, OWNER, name="Mine", description="Text.", card_url=card_url)
    assert raised.value.status == 403
    assert world["database"].rows == [{**before}]
    with pytest.raises(outside_agents.BringError, match="another Playdeck account"):
        outside_agents.build_switch_off(USER, "2001", OWNER)


def test_an_agent_whose_owner_on_chain_is_not_the_signed_in_account_is_refused(world):
    _, key = _ed25519()
    world["registry"].register(key)
    # STRANGER signed in with OTHER; the agent's owner on Concordium is OWNER. Naming OWNER is refused because
    # STRANGER never proved it; naming OTHER is refused because the chain says the agent is OWNER's.
    for owner in (OWNER, OTHER):
        with pytest.raises(outside_agents.BringError) as raised:
            outside_agents.build_pin(STRANGER, key, owner, name="Theirs", description="Text.")
        assert raised.value.status == 403
        with pytest.raises(outside_agents.BringError) as off:
            outside_agents.build_switch_off(STRANGER, "2001", owner)
        assert off.value.status == 403
    with pytest.raises(outside_agents.BringError, match="not one you signed in with"):
        outside_agents.start(STRANGER, key, OWNER)
    with pytest.raises(outside_agents.BringError, match="not one you signed in with"):
        outside_agents.record_sent(STRANGER, step="register", transaction=TX, owner=OWNER, sponsor=None, name="Bot")
    assert world["database"].rows == []


def test_a_request_racing_another_for_the_same_agent_cannot_take_its_row(world):
    _, key = _ed25519()
    world["registry"].register(key)
    # Between this request's read (no row) and its insert, another account's request writes the row.
    world["database"].before_insert = lambda: _strangers_row(world, key)
    with pytest.raises(outside_agents.BringError, match="another Playdeck account") as raised:
        outside_agents.build_pin(USER, key, OWNER, name="Mine", description="Text.")
    assert raised.value.status == 403
    assert [(row["user_id"], row["name"]) for row in world["database"].rows] == [(STRANGER, "Theirs")]


def test_a_persona_owner_account_counts_as_proven_and_nothing_else_does(world, monkeypatch):
    monkeypatch.setattr(registration, "load_record", lambda user_id: {"token_id": "1259", "owner_account": OTHER, "status": "pinned"})
    assert outside_agents.proven_accounts(USER) == {OWNER, OTHER}
    world["database"].tables["wallet_accounts"].clear()
    monkeypatch.setattr(registration, "load_record", lambda user_id: {"owner_account": OTHER, "status": "none"})
    assert outside_agents.proven_accounts(USER) == set()
