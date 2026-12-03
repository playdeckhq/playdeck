"""
Tests for the Agent ID lane on BNB Chain (agent/agentid_bind.py, api/agentid.py).

No network and no database: the JSON-RPC endpoint is a small fake ledger that answers the four reads the lane makes,
and each user's agent key is derived from a fixed seed. The signature is checked against a digest built here the way
PlaydeckLedger.bind builds it in Solidity, not with the library the module signs with.
"""

from __future__ import annotations

import pathlib
import types
from typing import Any

import eth_abi
import httpx
import pytest
from eth_keys import keys as eth_keys
from eth_utils import keccak, to_checksum_address
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import agentid_bind
from agent.concordium import keys, registration
from api import agentid as agentid_api
from api.auth import get_current_user

SEED = bytes(range(32))
USER = "11111111-1111-1111-1111-111111111111"
OTHER_USER = "22222222-2222-2222-2222-222222222222"
KEY = keys.derive(SEED, 0, "eip155:84532")
OTHER_KEY = keys.derive(SEED, 1, "eip155:84532")
LEDGER = "0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f"
STAND_IN = "0x2e234DAe75C793f67A35089C9d99245E1C58470b"
HOLDER = "0xdD2FD4581271e230360230F9337D5c0430Bf44C0"
NOW = 1_800_000_000
# secp256k1 order divided by two (EIP-2). The ledger refuses a signature whose s is above it.
HALF_CURVE_ORDER = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0
# The constant PlaydeckLedger hard-codes for keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)").
LEDGER_DOMAIN_TYPEHASH = bytes.fromhex("8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f")
BIND_TYPE = "Bind(address owner,address key,uint256 nonce,uint256 deadline)"
CONTRACT_SOURCE = pathlib.Path(__file__).resolve().parents[3] / "contracts" / "src" / "PlaydeckLedger.sol"


def _selector(signature: str) -> str:
    return keccak(text=signature)[:4].hex()


class FakeLedger:
    """A JSON-RPC endpoint with PlaydeckLedger at LEDGER behind it. Counts the calls it answers."""

    def __init__(self, *, chain_id: int = 97, credential: str = STAND_IN):
        self.chain_id = chain_id
        self.credential = credential
        self.owners: dict[str, str] = {}
        self.nonces: dict[str, int] = {}
        # Whether the owner of a key still holds the credential, as isVerified reads it live.
        self.holds_credential = True
        self.failure: Exception | None = None
        self.calls: list[str] = []

    def post(self, url: str, *, json: dict[str, Any], timeout: float) -> httpx.Response:
        assert timeout == agentid_bind.READ_TIMEOUT_SECONDS
        self.calls.append(json["method"])
        if self.failure is not None:
            raise self.failure
        request = httpx.Request("POST", url)
        if json["method"] == "eth_chainId":
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": hex(self.chain_id)}, request=request)
        call, _block = json["params"]
        assert call["to"] == LEDGER
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": "0x" + self._answer(call["data"]).hex()}, request=request)

    def _answer(self, data: str) -> bytes:
        selector, argument = data[2:10], bytes.fromhex(data[10:])
        if selector == _selector("CREDENTIAL()"):
            return eth_abi.encode(["address"], [self.credential])
        key = to_checksum_address(eth_abi.decode(["address"], argument)[0])
        owner = self.owners.get(key, "0x" + "00" * 20)
        if selector == _selector("ownerOf(address)"):
            return eth_abi.encode(["address"], [owner])
        if selector == _selector("nonces(address)"):
            return eth_abi.encode(["uint256"], [self.nonces.get(key, 0)])
        if selector == _selector("isVerified(address)"):
            verified = key in self.owners and self.holds_credential
            return eth_abi.encode(["bool", "address"], [verified, owner])
        raise AssertionError(f"unexpected call {selector}")


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    def time(self) -> float:
        return float(NOW)


@pytest.fixture
def ledger(monkeypatch) -> FakeLedger:
    fake = FakeLedger()
    monkeypatch.setattr(agentid_bind.httpx, "post", fake.post)
    return fake


@pytest.fixture
def clock(monkeypatch) -> Clock:
    fake = Clock()
    monkeypatch.setattr(agentid_bind, "time", types.SimpleNamespace(monotonic=fake.monotonic, time=fake.time))
    return fake


@pytest.fixture(autouse=True)
def lane_on(monkeypatch):
    monkeypatch.setattr(config, "AGENTID_LEDGER_ADDRESS", LEDGER)
    monkeypatch.setattr(config, "AGENTID_CHAIN_ID", "97")
    monkeypatch.setattr(config, "AGENTID_RPC_URL", "https://rpc.test.invalid")
    agentid_bind.clear_caches()
    yield
    agentid_bind.clear_caches()


@pytest.fixture
def agents(monkeypatch) -> list[str]:
    """Two users with an agent each. Records whose key was asked for."""
    asked: list[str] = []
    by_user = {USER: KEY, OTHER_USER: OTHER_KEY}

    def key_of(user_id: str) -> keys.PersonaKey:
        asked.append(user_id)
        if user_id not in by_user:
            raise registration.RegistrationError("Create your persona first.")
        return by_user[user_id]

    monkeypatch.setattr(registration, "key_of", key_of)
    return asked


def _ledger_digest(owner: str, key: str, nonce: int, deadline: int, chain_id: int = 97) -> bytes:
    """The digest PlaydeckLedger.bind recovers the signer from, built as its Solidity builds it."""
    statement = keccak(eth_abi.encode(["bytes32", "address", "address", "uint256", "uint256"], [keccak(text=BIND_TYPE), owner, key, nonce, deadline]))
    domain = keccak(
        eth_abi.encode(
            ["bytes32", "bytes32", "bytes32", "uint256", "address"],
            [LEDGER_DOMAIN_TYPEHASH, keccak(text="PlaydeckLedger"), keccak(text="1"), chain_id, LEDGER],
        )
    )
    return keccak(b"\x19\x01" + domain + statement)


def _signer(digest: bytes, signature: bytes) -> str:
    assert len(signature) == 65
    r, s, v = int.from_bytes(signature[:32], "big"), int.from_bytes(signature[32:64], "big"), signature[64]
    assert v in (27, 28)
    assert s <= HALF_CURVE_ORDER
    return eth_keys.Signature(vrs=(v - 27, r, s)).recover_public_key_from_msg_hash(digest).to_checksum_address()


# ── The statement the key signs ─────────────────────────────────────


def test_the_hashing_matches_the_contract_constants():
    assert keccak(text="EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)") == LEDGER_DOMAIN_TYPEHASH
    if not CONTRACT_SOURCE.exists():
        pytest.skip("the contract source is not next to this checkout")
    source = CONTRACT_SOURCE.read_text()
    assert f'keccak256("{BIND_TYPE}")' in source
    assert 'keccak256("PlaydeckLedger"), keccak256("1")' in source
    assert "function bind(address key, uint256 deadline, bytes calldata signature)" in source


def test_bind_request_signs_the_bind_statement_for_the_holder(ledger, clock, agents):
    ledger.nonces[KEY.address] = 3
    made = agentid_bind.bind_request(USER, HOLDER)

    assert made.typed_data["primaryType"] == "Bind"
    assert made.typed_data["domain"] == {"name": "PlaydeckLedger", "version": "1", "chainId": 97, "verifyingContract": LEDGER}
    assert made.typed_data["message"] == {"owner": HOLDER, "key": KEY.address, "nonce": 3, "deadline": NOW + 30 * 60}
    assert (made.contract, made.chain_id, made.key, made.deadline) == (LEDGER, 97, KEY.address, NOW + 1800)


def test_the_signature_recovers_to_the_agents_key_under_the_ledgers_digest(ledger, clock, agents):
    ledger.nonces[KEY.address] = 2
    made = agentid_bind.bind_request(USER, HOLDER)

    digest = _ledger_digest(HOLDER, KEY.address, 2, NOW + 1800)
    assert _signer(digest, bytes.fromhex(made.signature[2:])) == KEY.address
    # Made for another holder, or another turn of the key, the same signature proves nothing.
    assert _signer(_ledger_digest(OTHER_KEY.address, KEY.address, 2, NOW + 1800), bytes.fromhex(made.signature[2:])) != KEY.address
    assert _signer(_ledger_digest(HOLDER, KEY.address, 3, NOW + 1800), bytes.fromhex(made.signature[2:])) != KEY.address


def test_the_calldata_is_bind_with_the_key_the_deadline_and_the_signature(ledger, clock, agents):
    made = agentid_bind.bind_request(USER, HOLDER)

    calldata = bytes.fromhex(made.calldata[2:])
    assert calldata[:4].hex() == _selector("bind(address,uint256,bytes)")
    key, deadline, signature = eth_abi.decode(["address", "uint256", "bytes"], calldata[4:])
    assert (to_checksum_address(key), deadline, "0x" + signature.hex()) == (KEY.address, NOW + 1800, made.signature)
    # The calldata names no holder: the ledger takes the sender as the owner.
    assert HOLDER[2:].lower() not in made.calldata.lower()


def test_the_answer_and_the_sentence(ledger, clock, agents):
    made = agentid_bind.bind_request(USER, HOLDER)

    answer = made.answer()
    assert set(answer) == {"contract", "chain_id", "calldata", "deadline", "sentence"}
    sentence = answer["sentence"]
    assert "\n" not in sentence
    assert LEDGER in sentence and made.calldata in sentence and "value 0" in sentence
    assert "test network" in sentence and "stand-in" in sentence
    assert "agent" in sentence and "persona" not in sentence.lower()
    for promised in ("reward", "point", "earn"):
        assert promised not in sentence.lower()
    assert HOLDER.lower() not in sentence.lower()
    assert HOLDER.lower() not in repr(made).lower()


def test_on_bnb_chain_the_sentence_names_agent_id(ledger, clock, agents, monkeypatch):
    monkeypatch.setattr(config, "AGENTID_CHAIN_ID", "56")
    ledger.chain_id, ledger.credential = 56, agentid_bind.AGENT_ID_CONTRACT

    sentence = agentid_bind.bind_request(USER, HOLDER).sentence
    assert "BNB Chain (chain id 56)" in sentence and "my Agent ID" in sentence and "stand-in" not in sentence


def test_a_lower_case_holder_is_taken_and_checksummed(ledger, clock, agents):
    made = agentid_bind.bind_request(USER, "  " + HOLDER.lower() + " ")
    assert made.typed_data["message"]["owner"] == HOLDER


@pytest.mark.parametrize(
    "given",
    [
        "",
        "not an address",
        HOLDER[:-1],
        HOLDER + "0",
        "0X" + HOLDER[2:],
        HOLDER[:-4] + "zzzz",
        # One letter's case flipped: a wrong EIP-55 checksum.
        HOLDER[:2] + HOLDER[2].swapcase() + HOLDER[3:],
        "0x" + "00" * 20,
        KEY.address,
        KEY.address.lower(),
    ],
)
def test_a_bad_holder_address_is_refused_before_anything_is_signed(ledger, clock, agents, given):
    with pytest.raises(agentid_bind.BadHolderAddress):
        agentid_bind.bind_request(USER, given)
    assert ledger.calls == []


def test_the_lane_off_signs_nothing_and_reads_nothing(ledger, clock, agents, monkeypatch):
    monkeypatch.setattr(config, "AGENTID_LEDGER_ADDRESS", "")
    with pytest.raises(agentid_bind.LaneOff) as raised:
        agentid_bind.bind_request(USER, HOLDER)
    assert raised.value.status == 503
    assert ledger.calls == [] and agents == []


@pytest.mark.parametrize(("setting", "value"), [("AGENTID_LEDGER_ADDRESS", "0x1234"), ("AGENTID_CHAIN_ID", "1"), ("AGENTID_CHAIN_ID", "mainnet"), ("AGENTID_RPC_URL", "bsc")])
def test_a_wrong_setting_keeps_the_lane_off(ledger, agents, monkeypatch, setting, value):
    monkeypatch.setattr(config, setting, value)
    assert agentid_bind.lane_on() is False
    with pytest.raises(agentid_bind.LaneOff):
        agentid_bind.bind_request(USER, HOLDER)
    assert agentid_bind.is_bound(USER) is False
    assert ledger.calls == []


def test_a_user_without_an_agent_is_told_to_make_one(ledger, clock, agents):
    with pytest.raises(agentid_bind.NoAgent) as raised:
        agentid_bind.bind_request("33333333-3333-3333-3333-333333333333", HOLDER)
    assert raised.value.status == 404
    assert "persona" not in str(raised.value).lower()


def test_a_key_that_already_has_an_owner_is_not_signed_again(ledger, clock, agents):
    ledger.owners[KEY.address] = HOLDER
    with pytest.raises(agentid_bind.AlreadyBound) as raised:
        agentid_bind.bind_request(USER, HOLDER)
    assert raised.value.status == 409
    assert HOLDER[2:].lower() not in str(raised.value).lower()


@pytest.mark.parametrize(
    ("chain_id", "setting", "credential"),
    [
        (56, "97", STAND_IN),  # the endpoint is on another chain than the lane
        (97, "97", "0x" + "00" * 20),  # a ledger that asks for no credential vouches for nobody
        (56, "56", STAND_IN),  # on BNB Chain only the Agent ID contract will do
    ],
)
def test_an_endpoint_or_ledger_that_cannot_be_trusted_is_refused(ledger, clock, agents, monkeypatch, chain_id, setting, credential):
    monkeypatch.setattr(config, "AGENTID_CHAIN_ID", setting)
    ledger.chain_id, ledger.credential = chain_id, credential
    with pytest.raises(agentid_bind.LedgerUnreadable):
        agentid_bind.bind_request(USER, HOLDER)
    ledger.owners[KEY.address] = HOLDER
    assert agentid_bind.is_bound(USER) is False


def test_an_unreachable_endpoint_signs_nothing(ledger, clock, agents):
    ledger.failure = httpx.ConnectError("no route")
    with pytest.raises(agentid_bind.LedgerUnreadable) as raised:
        agentid_bind.bind_request(USER, HOLDER)
    assert raised.value.status == 502


def test_the_endpoint_is_checked_once_then_remembered(ledger, clock, agents):
    agentid_bind.bind_request(USER, HOLDER)
    agentid_bind.bind_request(USER, HOLDER)
    assert ledger.calls.count("eth_chainId") == 1


# ── Is the agent bound ──────────────────────────────────────────────


def test_is_bound_is_true_while_a_holder_stands_behind_the_key(ledger, clock, agents):
    ledger.owners[KEY.address] = HOLDER
    assert agentid_bind.is_bound(USER) is True
    assert agentid_bind.is_bound(OTHER_USER) is False


def test_is_bound_is_false_when_the_owner_no_longer_holds_the_credential(ledger, clock, agents):
    ledger.owners[KEY.address] = HOLDER
    ledger.holds_credential = False
    assert agentid_bind.is_bound(USER) is False


@pytest.mark.parametrize(
    "failure",
    [httpx.ConnectError("no route"), httpx.ReadTimeout("slow"), ValueError("not json")],
)
def test_is_bound_fails_closed(ledger, clock, agents, failure):
    ledger.owners[KEY.address] = HOLDER
    ledger.failure = failure
    assert agentid_bind.is_bound(USER) is False


def test_is_bound_fails_closed_on_an_answer_it_cannot_read(clock, agents, monkeypatch):
    def garbage(url: str, *, json: dict[str, Any], timeout: float) -> httpx.Response:
        result = hex(97) if json["method"] == "eth_chainId" else "0x"
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": result}, request=httpx.Request("POST", url))

    monkeypatch.setattr(agentid_bind.httpx, "post", garbage)
    assert agentid_bind.is_bound(USER) is False


def test_is_bound_fails_closed_on_a_server_error(clock, agents, monkeypatch):
    def broken(url: str, *, json: dict[str, Any], timeout: float) -> httpx.Response:
        return httpx.Response(503, text="down", request=httpx.Request("POST", url))

    monkeypatch.setattr(agentid_bind.httpx, "post", broken)
    assert agentid_bind.is_bound(USER) is False


def test_is_bound_for_a_user_without_an_agent_is_false(ledger, clock, agents):
    assert agentid_bind.is_bound("33333333-3333-3333-3333-333333333333") is False


def test_is_bound_with_the_lane_off_reads_nothing(ledger, clock, agents, monkeypatch):
    monkeypatch.setattr(config, "AGENTID_LEDGER_ADDRESS", "")
    assert agentid_bind.is_bound(USER) is False
    assert ledger.calls == [] and agents == []


def test_a_binding_is_remembered_for_thirty_seconds_and_a_release_bites_after(ledger, clock, agents):
    ledger.owners[KEY.address] = HOLDER
    assert agentid_bind.is_bound(USER) is True
    reads = ledger.calls.count("eth_call")

    del ledger.owners[KEY.address]
    clock.now += agentid_bind.BOUND_TTL_SECONDS - 1
    assert agentid_bind.is_bound(USER) is True
    assert ledger.calls.count("eth_call") == reads

    clock.now += 2
    assert agentid_bind.is_bound(USER) is False
    assert agentid_bind.BOUND_TTL_SECONDS <= 60


def test_not_bound_and_failures_are_remembered_for_five_seconds(ledger, clock, agents):
    ledger.failure = httpx.ConnectError("no route")
    assert agentid_bind.is_bound(USER) is False
    tried = len(ledger.calls)
    assert agentid_bind.is_bound(USER) is False
    assert len(ledger.calls) == tried

    ledger.failure = None
    ledger.owners[KEY.address] = HOLDER
    clock.now += agentid_bind.UNBOUND_TTL_SECONDS + 1
    assert agentid_bind.is_bound(USER) is True


# ── Routes ──────────────────────────────────────────────────────────


def _client(user_id: str | None) -> TestClient:
    app = FastAPI()
    app.include_router(agentid_api.router, prefix="/api/agentid")
    if user_id is not None:
        app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


def test_the_routes_need_a_signed_in_owner():
    client = _client(None)
    assert client.post("/api/agentid/bind-request", json={"holder_address": HOLDER}).status_code == 401
    assert client.get("/api/agentid/status").status_code == 401
    # Naming a user is not being one.
    naming = client.post("/api/agentid/bind-request", json={"holder_address": HOLDER}, headers={"X-Playdeck-User": USER})
    assert naming.status_code == 401


def test_bind_request_route_answers_for_the_callers_own_agent_only(ledger, clock, agents):
    response = _client(USER).post("/api/agentid/bind-request", json={"holder_address": HOLDER, "user_id": OTHER_USER})

    assert response.status_code == 200
    answer = response.json()
    assert set(answer) == {"contract", "chain_id", "calldata", "deadline", "sentence"}
    (key, deadline, signature) = eth_abi.decode(["address", "uint256", "bytes"], bytes.fromhex(answer["calldata"][10:]))
    assert to_checksum_address(key) == KEY.address
    assert _signer(_ledger_digest(HOLDER, KEY.address, 0, deadline), signature) == KEY.address
    assert agents == [USER]
    assert OTHER_KEY.address.lower() not in response.text.lower()


def test_bind_request_route_with_the_lane_off_is_503(ledger, agents, monkeypatch):
    monkeypatch.setattr(config, "AGENTID_LEDGER_ADDRESS", "")
    response = _client(USER).post("/api/agentid/bind-request", json={"holder_address": HOLDER})
    assert response.status_code == 503
    assert response.json()["detail"] == "Agent ID is not switched on on this server yet."


def test_bind_request_route_refuses_a_bad_address_in_words(ledger, clock, agents):
    response = _client(USER).post("/api/agentid/bind-request", json={"holder_address": "0x1234"})
    assert response.status_code == 422
    assert isinstance(response.json()["detail"], str)
    assert ledger.calls == []


def test_a_long_paste_is_refused_without_repeating_it(ledger, clock, agents):
    # A 422 from pydantic would copy the whole input into the answer, holder address included.
    pasted = f"My Agent ID wallet: {HOLDER} (from the app)"
    response = _client(USER).post("/api/agentid/bind-request", json={"holder_address": pasted})
    assert response.status_code == 422
    assert isinstance(response.json()["detail"], str)
    assert HOLDER.lower()[2:] not in response.text.lower()


def test_status_route(ledger, clock, agents, monkeypatch):
    ledger.owners[KEY.address] = HOLDER
    assert _client(USER).get("/api/agentid/status").json() == {"lane_on": True, "bound": True, "chain_id": 97}
    assert _client(OTHER_USER).get("/api/agentid/status").json() == {"lane_on": True, "bound": False, "chain_id": 97}

    monkeypatch.setattr(config, "AGENTID_LEDGER_ADDRESS", "")
    assert _client(USER).get("/api/agentid/status").json() == {"lane_on": False, "bound": False, "chain_id": None}


def test_the_status_never_names_the_holder(ledger, clock, agents):
    ledger.owners[KEY.address] = HOLDER
    assert HOLDER[2:].lower() not in _client(USER).get("/api/agentid/status").text.lower()
