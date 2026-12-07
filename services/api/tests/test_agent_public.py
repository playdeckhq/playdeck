"""
The facts an agent's public page shows (api/agent_public.py): only the body may ask, only what is public goes out,
each part fails on its own, and the outside is read once per agent at a time, within a cap and a time limit. The chain,
the database, the registry and the vault are stand-ins, so nothing leaves the machine.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import threading
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import config
from agent import budgets
from agent.concordium import pricing, registration, sellers, service
from agent.concordium.pricing import Price
from agent.concordium.registration import ChainState
from api import agent_public, public_verify
from services import vault_client

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER_USER = "9f1d2c3b-4a5e-4f60-8a7b-1c2d3e4f5a6b"
SERVICE_KEY = "supabase-service-key-for-tests"
OTHER_SERVICE_KEY = "another-service-calls-the-api-with-this"
BODY_KEY_IN_API = "agents-body-calls-the-api-with-this"
REGISTRY = "https://registry.example.test"
BADGE = "JyP9YKdMU6vqcwZE7jxPm"
OTHER_BADGE = "Kx7QW2mZp4RtYb9NcVd3s"
RECEIPT_HASH = "a" * 64
ANCHOR_TX = "b" * 64
# The record's head the anchoring transaction holds. The receipt above is covered by it through the hash chain.
HEAD_HASH = "f" * 64
OLD_PROOF_TX = "c" * 64
NEW_PROOF_TX = "d" * 64
PIN_TX = "e" * 64
# Words only the owner may read, and values that are never public. None may reach the answer.
PRIVATE_WORDS = "Sent the pilot terms to Acme"
PRIVATE_EMAIL = "dana@example.com"
PRIVATE_TOKEN = "ya29.a-google-access-token"
# How long a test waits for a stand-in to be let go before it gives up, so a failing test never hangs the run.
_GIVE_UP_SECONDS = 5.0

_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def _account(fill: int) -> str:
    """A well-formed Concordium account address (base58check, version 1) made from one repeated byte."""
    payload = bytes([1]) + bytes([fill]) * 32
    raw = payload + hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    number, text = int.from_bytes(raw, "big"), ""
    while number:
        number, digit = divmod(number, 58)
        text = _BASE58[digit] + text
    return text


OWNER = _account(7)
OTHER_OWNER = _account(8)
AGENT_ACCOUNT = _account(9)
SECOND_OWNER_ACCOUNT = _account(10)


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_public.internal_router, prefix="/internal/agents")
    return app


def _ask(user_id: str | None = USER, key: str | None = BODY_KEY_IN_API):
    headers = {"Authorization": f"Bearer {key}"} if key is not None else {}
    params = {"user_id": user_id} if user_id is not None else {}
    return TestClient(_app()).get("/internal/agents/public", params=params, headers=headers)


def _result(check: str, status: str, evidence: str, details: dict | None = None) -> dict:
    return public_verify._result(check, status, evidence, details=details)


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    """The owner_proofs table, answering the calls agent_public makes, with the columns it asks for and no others."""

    def __init__(self, rows: list[dict], failure: Exception | None):
        self._rows = rows
        self._failure = failure
        self._columns: list[str] = []
        self._filters: dict = {}
        self._contains: dict[str, list] = {}
        self._order: tuple[str, bool, bool] | None = None
        self._limit: int | None = None

    def select(self, columns):
        self._columns = [column.strip() for column in columns.split(",")]
        return self

    def eq(self, column, value):
        self._filters[column] = value
        return self

    def contains(self, column, values):
        self._contains[column] = list(values)
        return self

    def order(self, column, desc=False, nullsfirst=None):
        # Postgres' own default when none is asked for: nulls first in a descending order, last in an ascending one.
        self._order = (column, desc, desc if nullsfirst is None else nullsfirst)
        return self

    def limit(self, count):
        self._limit = count
        return self

    def _matches(self, row: dict) -> bool:
        equal = all(row.get(key) == value for key, value in self._filters.items())
        return equal and all(all(value in (row.get(column) or []) for value in values) for column, values in self._contains.items())

    def execute(self):
        if self._failure is not None:
            raise self._failure
        rows = [row for row in self._rows if self._matches(row)]
        if self._order is not None:
            column, descending, nulls_first = self._order
            dated = sorted((row for row in rows if row.get(column) is not None), key=lambda row: row[column], reverse=descending)
            undated = [row for row in rows if row.get(column) is None]
            rows = undated + dated if nulls_first else dated + undated
        rows = rows if self._limit is None else rows[: self._limit]
        return _Result([{column: row.get(column) for column in self._columns} for row in rows])


class _World:
    """What the route reads: the owner and receipts checks, the registry record, the proofs, the wallet, the price and the vault."""

    def __init__(self):
        self.record: dict | None = {
            "badge": BADGE,
            "token_id": "1259",
            "owner_account": OWNER,
            "status": "pinned",
            # Never public, and never read by the route: they are here to prove they stay behind.
            "email": PRIVATE_EMAIL,
            "access_token": PRIVATE_TOKEN,
        }
        self.owner = _result(
            "owner",
            public_verify.PASS,
            "Agent 1259 is active.",
            {"badge": BADGE, "agent_id": "1259", "owner_account": OWNER, "key_bound_to": OWNER, "badge_valid": True},
        )
        self.receipts = _result(
            "receipts",
            public_verify.PASS,
            "Newest anchored receipt is covered.",
            {
                "hash": RECEIPT_HASH,
                "at": "2026-11-21T09:00:00+00:00",
                "kind": "action",
                "transaction": ANCHOR_TX,
                "anchored_head": HEAD_HASH,
                "anchored_count": 41,
                "what": PRIVATE_WORDS,
            },
        )
        self.proofs: list[dict] = [_proof(["adult"], NEW_PROOF_TX, "2026-11-20T10:00:00+00:00", pin=PIN_TX)]
        self.wallet: str | None = AGENT_ACCOUNT
        self.agent_account: str | None = AGENT_ACCOUNT
        self.price: Price | None = None
        self.budgets: list[dict] = []
        self.budget_queries: list[_Query] = []
        self.verify_runs = 0
        self.vault_runs = 0
        self.failing: set[str] = set()
        # Set to hold the owner check until the test lets it go, as a slow registry service would.
        self.owner_released: threading.Event | None = None

    def checks(self) -> tuple:
        def vault(_user_id):
            # The vault check carries what the route must never copy: it is not one of the page's facts.
            return _result("vault", public_verify.PASS, PRIVATE_WORDS, {"memory": PRIVATE_WORDS})

        def owner(_user_id):
            self.verify_runs += 1
            if self.owner_released is not None:
                self.owner_released.wait(_GIVE_UP_SECONDS)
            return self.owner

        return (("vault", vault), ("owner", owner), ("receipts", lambda _user_id: self.receipts))

    def table(self, name):
        if name == "persona_budgets":
            failure = APIError({"message": "the database is down", "code": "57P01"}) if "spending" in self.failing else None
            query = _Query(self.budgets, failure)
            self.budget_queries.append(query)
            return query
        assert name == "owner_proofs"
        failure = APIError({"message": "the database is down", "code": "57P01"}) if "facts" in self.failing else None
        return _Query(self.proofs, failure)

    def load_record(self, _user_id):
        if "record" in self.failing:
            raise RuntimeError("the database is down")
        return self.record

    def registered_wallet(self, token_id):
        assert token_id == "1259"
        if "wallet" in self.failing:
            raise service.RegistryError("the registry service did not answer")
        return self.wallet

    def price_of(self, _user_id):
        if "price" in self.failing:
            raise service.RegistryError("the registry service did not answer")
        return self.price

    def asks_price(self, _user_id):
        # Read from this API's own record, so the registry being down does not stop it.
        return self.price is not None

    def wallet_address(self, _user_id):
        self.vault_runs += 1
        if "vault" in self.failing:
            raise vault_client.VaultUnavailable("the vault did not answer")
        return self.agent_account


def _proof(
    proves: list[str],
    record_tx: str,
    proved_at: str | None,
    *,
    badge: str = BADGE,
    owner: str = OWNER,
    status: str = "proved",
    network: str = "testnet",
    pin: str | None = None,
    created_at: str | None = None,
) -> dict:
    """A row of the owner_proofs table, as owner_proof.finish keeps it."""
    return {
        "id": record_tx[:8],
        "user_id": USER,
        "network": network,
        "badge": badge,
        "owner_account": owner,
        "facts": proves,
        "proves": proves,
        "status": status,
        "request_tx": "f" * 64,
        "record_tx": record_tx,
        "pin_tx": pin,
        "proved_at": proved_at,
        "created_at": created_at or proved_at or "2026-11-01T00:00:00+00:00",
    }


def _budget(no_tap: object, *, asset: str | None = "CCD", status: str = "active", ends_at: object = "2099-01-01T00:00:00+00:00") -> dict:
    """A row of the persona_budgets table, as agent/budgets.create_budget writes it. Only its unit and limit are public."""
    return {
        "id": "0b1d4c2e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
        "user_id": USER,
        "name": PRIVATE_WORDS,
        "task_id": None,
        "cap_micro_ccd": 7_654_321,
        "asset": asset,
        "payees": ["acme.example", OTHER_OWNER],
        "verified_only": True,
        "ask_above_micro_ccd": no_tap,
        "ends_at": ends_at,
        "status": status,
        "hash": "9" * 64,
    }


@pytest.fixture
def world(monkeypatch) -> _World:
    state = _World()
    monkeypatch.setattr(config, "SUPABASE_SERVICE_KEY", SERVICE_KEY)
    monkeypatch.setattr(config, "INTERNAL_SERVICE_KEYS", [OTHER_SERVICE_KEY])
    monkeypatch.setattr(config, "AGENTS_BODY_API_KEYS", [BODY_KEY_IN_API])
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(config, "CONCORDIUM_REGISTRY_SERVICE", REGISTRY)
    monkeypatch.setattr(config, "get_supabase", lambda: state)
    monkeypatch.setattr(public_verify, "_cache", {})
    monkeypatch.setattr(public_verify, "_CHECKS", state.checks())
    monkeypatch.setattr(registration, "load_record", state.load_record)
    monkeypatch.setattr(sellers, "registered_wallet", state.registered_wallet)
    monkeypatch.setattr(pricing, "price_of", state.price_of)
    monkeypatch.setattr(pricing, "asks_price", state.asks_price)
    monkeypatch.setattr(vault_client, "wallet_address", state.wallet_address)
    # This module's own state starts empty for every test.
    monkeypatch.setattr(agent_public, "_kept", {})
    monkeypatch.setattr(agent_public, "_reads_in_flight", {})
    monkeypatch.setattr(agent_public, "_fresh_reads", {})
    yield state
    # A test that failed while a stand-in was held lets it go, so no thread of the pool is left waiting.
    if state.owner_released is not None:
        state.owner_released.set()


def _keys(value) -> set[str]:
    """Every key anywhere in a JSON value."""
    if isinstance(value, dict):
        return set(value) | {key for item in value.values() for key in _keys(item)}
    if isinstance(value, list):
        return {key for item in value for key in _keys(item)}
    return set()


# ── Who may ask ───────────────────────────────────────────────────────


@pytest.mark.parametrize("key", [None, "", "wrong-key", SERVICE_KEY, OTHER_SERVICE_KEY, "eyJhbGciOiJIUzI1NiJ9.a-users-token.sig"])
def test_only_the_bodys_own_key_is_taken(world, key):
    # The keys that let a service act for any user are refused too: the page's facts are for the body alone.
    answer = _ask(key=key)
    assert answer.status_code == 401
    assert world.verify_runs == 0


@pytest.mark.parametrize("user_id", [None, "", "not-a-user", "../" + USER, USER + "0"])
def test_a_malformed_user_id_is_a_bad_request(world, user_id):
    answer = _ask(user_id=user_id)
    assert answer.status_code == 400
    assert world.verify_runs == 0


# ── What it answers ───────────────────────────────────────────────────


def test_a_verified_agent_gets_every_public_fact_never_cached_on_the_way(world):
    answer = _ask(user_id=USER.upper())
    assert answer.status_code == 200
    assert answer.headers["Cache-Control"] == "no-store"
    body = answer.json()
    assert body["user_id"] == USER and body["network"] == "testnet" and body["registered"] is True
    assert body["badge"] == {
        "address": BADGE,
        "agent_id": "1259",
        "status": "active",
        "check_url": f"{REGISTRY}/v1/check-badge/{BADGE}?network=testnet",
    }
    assert body["owner"] == {"account": OWNER, "url": f"https://ccdexplorer.io/testnet/account/{OWNER}", "verified": True}
    assert body["facts"] == [
        {
            "fact": "adult",
            "proved_at": "2026-11-20T10:00:00Z",
            "anchor": {"transaction": NEW_PROOF_TX, "url": f"https://ccdexplorer.io/testnet/transaction/{NEW_PROOF_TX}"},
            "pin": {"transaction": PIN_TX, "url": f"https://ccdexplorer.io/testnet/transaction/{PIN_TX}"},
        }
    ]
    assert body["wallet"]["account"] == AGENT_ACCOUNT and body["wallet"]["whose"] == "agent"
    assert body["wallet"]["checked_at"].endswith("Z")
    assert body["last_anchor"] == {
        "hash": RECEIPT_HASH,
        "at": "2026-11-21T09:00:00Z",
        "transaction": ANCHOR_TX,
        "url": f"https://ccdexplorer.io/testnet/transaction/{ANCHOR_TX}",
        "head": HEAD_HASH,
        "count": 41,
        "verdict": "matches",
    }
    assert body["price"] is None and body["unread"] == []
    assert body["checked_at"].endswith("Z")


def test_nothing_private_reaches_the_answer(world):
    text = _ask().text
    for private in (PRIVATE_WORDS, PRIVATE_EMAIL, PRIVATE_TOKEN):
        assert private not in text
    keys = _keys(json.loads(text))
    for forbidden in ("what", "detail", "memory", "email", "access_token", "token", "evidence", "kind", "request_tx", "request_transaction"):
        assert forbidden not in keys


def test_a_user_with_nothing_on_concordium_is_shown_as_not_registered(world):
    world.record = None
    world.owner = _result("owner", public_verify.UNAVAILABLE, "This agent is not registered on Concordium yet.")
    answer = _ask()
    assert answer.status_code == 200
    body = answer.json()
    assert body["registered"] is False
    assert (body["badge"], body["owner"], body["facts"], body["wallet"], body["price"], body["unread"]) == (None, None, [], None, None, [])


def test_a_revoked_badge_shows_revoked_and_nothing_to_pay(world):
    world.record["status"] = "revoked"
    world.owner = _result("owner", public_verify.FAIL, public_verify.REVOKED_EVIDENCE, {**world.owner["details"], "badge_valid": False})
    world.price = Price(micro_ccd=1_000_000, pay_to=AGENT_ACCOUNT, badge=BADGE)
    body = _ask().json()
    assert body["badge"]["status"] == "revoked"
    assert body["owner"] == {"account": OWNER, "url": f"https://ccdexplorer.io/testnet/account/{OWNER}", "verified": False}
    assert body["wallet"] is None and body["price"] is None
    assert body["unread"] == []


def test_a_revoke_the_record_has_not_seen_yet_is_read_from_public_verifys_own_check(world, monkeypatch):
    # public_verify tells a revoke apart only by its words, so its real owner check runs here against a revoked
    # entry: if it ever says it in other words, this fails instead of the page showing a revoked agent as merely
    # "not valid".
    monkeypatch.setattr(public_verify, "_CHECKS", (("owner", public_verify._check_owner), ("receipts", lambda _user_id: world.receipts)))
    monkeypatch.setattr(service, "check_badge", lambda badge: {"badge_valid": False, "token_id": "1259", "on_chain": {"owner_account": OWNER}, "issues": ["revoked"]})
    monkeypatch.setattr(registration, "key_of", lambda user_id: object())
    monkeypatch.setattr(registration, "read_chain", lambda key: ChainState(owner=OWNER, token_id="1259", badge=BADGE, revoked=True))
    body = _ask().json()
    assert world.record["status"] == "pinned"
    assert body["badge"]["status"] == "revoked"


def test_a_badge_concordium_does_not_find_valid_is_not_valid(world):
    world.owner = _result("owner", public_verify.FAIL, "Concordium's check did not pass: expired.", {**world.owner["details"], "badge_valid": False})
    body = _ask().json()
    assert body["badge"]["status"] == "not_valid" and body["owner"]["verified"] is False


def test_a_valid_badge_whose_key_is_bound_to_someone_else_is_not_called_invalid(world, monkeypatch):
    # The owner moved the badge to a new account; Concordium's badge check passes, but the Key Registry binding still
    # names the old owner. public_verify's real owner check fails that, and the page must not blame Concordium's check.
    monkeypatch.setattr(public_verify, "_CHECKS", (("owner", public_verify._check_owner), ("receipts", lambda _user_id: world.receipts)))
    monkeypatch.setattr(service, "check_badge", lambda badge: {"badge_valid": True, "token_id": "1259", "on_chain": {"owner_account": SECOND_OWNER_ACCOUNT}, "issues": []})
    monkeypatch.setattr(registration, "key_of", lambda user_id: object())
    monkeypatch.setattr(registration, "read_chain", lambda key: ChainState(owner=OWNER, token_id="1259", badge=BADGE, revoked=False))
    body = _ask().json()
    assert body["badge"]["status"] == "key_not_bound"
    assert body["owner"]["account"] == SECOND_OWNER_ACCOUNT and body["owner"]["verified"] is False


def test_facts_are_only_those_proved_on_this_network_for_this_badge_by_its_owner(world):
    world.proofs = [
        _proof(["eu-residence"], "1" * 64, "2026-11-25T00:00:00+00:00", badge=OTHER_BADGE),
        _proof(["eu-nationality"], "2" * 64, "2026-11-24T00:00:00+00:00", owner=OTHER_OWNER),
        _proof(["eu-nationality"], "3" * 64, None, status="pending", created_at="2026-11-23T00:00:00+00:00"),
        _proof(["eu-nationality"], "5" * 64, "2026-11-26T00:00:00+00:00", network="mainnet"),
        _proof(["adult", "made-up-fact"], NEW_PROOF_TX, "2026-11-21T00:00:00+00:00"),
        _proof(["adult", "eu-residence"], OLD_PROOF_TX, "2026-11-01T00:00:00+00:00"),
        _proof(["eu-nationality"], "4" * 64, None),
    ]
    facts = _ask().json()["facts"]
    assert [(fact["fact"], fact["anchor"]["transaction"]) for fact in facts] == [("adult", NEW_PROOF_TX), ("eu-residence", OLD_PROOF_TX)]
    assert all(fact["pin"] is None for fact in facts)


def test_a_proved_fact_is_still_shown_behind_many_newer_unfinished_proofs(world):
    # Each proof the owner starts and never finishes leaves a pending row. A capped list of the newest rows would lose
    # the proved one behind them, while agent/power.py, which filters in the database, still counts it.
    world.proofs = [
        _proof(["adult"], f"{index:064x}", None, status="pending", created_at=f"2026-11-{10 + index % 18:02d}T{index % 24:02d}:00:00+00:00")
        for index in range(60)
    ] + [_proof(["adult"], OLD_PROOF_TX, "2026-11-01T00:00:00+00:00", created_at="2026-11-01T00:00:00+00:00")]
    facts = _ask().json()["facts"]
    assert [(fact["fact"], fact["anchor"]["transaction"]) for fact in facts] == [("adult", OLD_PROOF_TX)]


def test_the_price_is_shown_only_when_a_call_really_costs_something(world):
    assert _ask().json()["price"] is None
    world.price = Price(micro_ccd=1_500_000, pay_to=AGENT_ACCOUNT, badge=BADGE, eudemo=250_000)
    agent_public._kept.clear()
    price = _ask().json()["price"]
    assert price["amounts"] == [{"unit": "CCD", "amount": "1500000"}, {"unit": "EUDemo", "amount": "250000"}]
    assert price["pay_to"] == {"account": AGENT_ACCOUNT, "url": f"https://ccdexplorer.io/testnet/account/{AGENT_ACCOUNT}"}
    assert price["checked_at"].endswith("Z")


# ── Whose wallet it is ────────────────────────────────────────────────


def test_a_wallet_still_at_the_owners_account_is_the_owners(world):
    world.wallet = OWNER
    assert _ask().json()["wallet"]["whose"] == "owner"


# ── The spending limit ────────────────────────────────────────────────


def test_without_a_live_budget_no_spending_limit_is_shown(world):
    assert _ask().json()["spending"] == []
    world.budgets = [_budget(50_000, status="paused"), _budget(60_000, status="revoked"), _budget(70_000, ends_at="2020-01-01T00:00:00+00:00")]
    body = _ask().json()
    assert body["spending"] == [] and body["unread"] == []


def test_the_spending_limit_is_the_most_one_payment_may_be_without_the_owners_passkey_in_each_unit(world):
    world.budgets = [
        _budget(20_000),
        _budget(50_000),
        # Rows written before EUDemo carry no unit, and are CCD (budgets.unit_of_row).
        _budget(30_000, asset=None),
        _budget(0, asset="EUDemo"),
        _budget(900_000, status="paused"),
        _budget(800_000, ends_at="2020-01-01T00:00:00+00:00"),
    ]
    assert _ask().json()["spending"] == [{"unit": "CCD", "per_payment": "50000"}, {"unit": "EUDemo", "per_payment": "0"}]


def test_nothing_of_a_budget_but_its_unit_and_limit_goes_out(world):
    world.budgets = [_budget(50_000)]
    text = _ask().text
    body = json.loads(text)
    assert body["spending"] == [{"unit": "CCD", "per_payment": "50000"}]
    for private in (PRIVATE_WORDS, "acme.example", OTHER_OWNER, "7654321", "9" * 64, "2099"):
        assert private not in text
    # Only what the limit needs is read at all: never what was spent, whom it pays or what it is for.
    assert [query._columns for query in world.budget_queries] == [["asset", "ask_above_micro_ccd", "status", "ends_at"]]


@pytest.mark.parametrize(
    "broken",
    [_budget("lots"), _budget(True), _budget(-1), _budget(budgets.MAX_CAP_MICRO_CCD + 1), _budget(1.5), _budget(10, ends_at="soon"), _budget(10, ends_at=None)],
)
def test_a_live_budget_that_cannot_be_read_makes_the_limit_unread_never_lower(world, broken):
    # given a readable budget with a small limit, and one beside it whose limit or end cannot be read
    world.budgets = [_budget(10), broken]
    # when the page asks
    body = _ask().json()
    # then no limit is shown, since the one it cannot read may be higher, and the page says it could not be read
    assert body["spending"] == [] and body["unread"] == ["spending"]


def test_a_revoked_or_unregistered_agent_shows_no_spending_limit(world):
    world.budgets = [_budget(50_000)]
    world.record["status"] = "revoked"
    assert _ask().json()["spending"] == []
    # A new read of the chain, as a minute later.
    agent_public._kept.clear()
    world.record = None
    world.owner = _result("owner", public_verify.UNAVAILABLE, "This agent is not registered on Concordium yet.")
    assert _ask().json()["spending"] == []


def test_before_the_budgets_table_exists_nobody_has_a_spending_limit(world, monkeypatch):
    def missing(name):
        if name == "persona_budgets":
            return _Query([], APIError({"message": "Could not find the table 'public.persona_budgets'", "code": "PGRST205"}))
        return _Query(world.proofs, None)

    monkeypatch.setattr(world, "table", missing)
    body = _ask().json()
    assert body["spending"] == [] and body["unread"] == []


def test_another_account_the_owner_named_is_not_called_the_agents_own(world):
    # CIS-8004 lets the owner name any account that signs for it. Only the account the agent's vault holds is its own.
    world.wallet = SECOND_OWNER_ACCOUNT
    assert _ask().json()["wallet"]["whose"] == "other"


def test_when_the_vault_cannot_say_a_moved_wallet_is_only_not_the_owners(world):
    world.failing = {"vault"}
    body = _ask().json()
    assert body["wallet"]["account"] == AGENT_ACCOUNT and body["wallet"]["whose"] == "other"
    # The vault being stopped is no part of the page that could not be read: the wallet is still shown.
    assert body["unread"] == []


def test_without_the_owners_account_whose_it_is_is_not_guessed(world):
    world.failing = {"vault"}
    world.owner = _result("owner", public_verify.UNAVAILABLE, "Concordium's registry service did not answer.", {"badge": BADGE})
    world.record["owner_account"] = None
    body = _ask().json()
    assert body["wallet"]["whose"] is None


# ── The newest receipt ────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("found", "verdict"),
    [
        ({"on_chain": False, "in_record": True, "own_chain": True}, "not_on_chain"),
        ({"on_chain": True, "in_record": False, "own_chain": True}, "record_differs"),
        # The receipt is carried by its anchor; only an earlier link of the owner's chain is broken.
        ({"on_chain": True, "in_record": True, "own_chain": False}, "chain_broken"),
        ({"on_chain": None, "in_record": None, "own_chain": None}, "not_matched"),
    ],
)
def test_a_receipt_that_fails_says_which_part_failed(world, found, verdict):
    world.receipts = _result("receipts", public_verify.FAIL, "failed", {"hash": RECEIPT_HASH, "at": None, "transaction": ANCHOR_TX, **found})
    assert _ask().json()["last_anchor"]["verdict"] == verdict


def test_values_without_the_right_shape_are_left_out(world):
    world.owner = _result("owner", public_verify.PASS, "ok", {**world.owner["details"], "owner_account": OWNER[:-1] + "X", "agent_id": "12; DROP"})
    world.receipts = _result("receipts", public_verify.PASS, "ok", {"hash": RECEIPT_HASH, "at": "yesterday", "transaction": ANCHOR_TX.upper()})
    world.wallet = "<script>alert(1)</script>"
    world.agent_account = "<script>alert(1)</script>"
    world.record["owner_account"] = "not-an-account"
    body = _ask().json()
    assert body["owner"] is None and body["last_anchor"] is None and body["wallet"] is None
    assert body["badge"]["agent_id"] == "1259"
    # Without an owner account no proof can be matched to the entry, so the facts say they could not be read.
    assert body["facts"] == [] and "facts" in body["unread"]


# ── Each part on its own ──────────────────────────────────────────────


@pytest.mark.parametrize("part", ["wallet", "price", "facts", "spending"])
def test_a_part_that_cannot_be_read_is_named_and_the_others_still_answer(world, part):
    world.price = Price(micro_ccd=1_000_000, pay_to=AGENT_ACCOUNT, badge=BADGE)
    world.budgets = [_budget(50_000)]
    world.failing = {part}
    answer = _ask()
    assert answer.status_code == 200
    body = answer.json()
    assert body["unread"] == [part]
    assert body["badge"]["status"] == "active" and body["last_anchor"] is not None
    assert body[part] in (None, [])


def _no_outside_reads(monkeypatch) -> None:
    """Every read of the outside is refused, as when the cap is reached."""
    monkeypatch.setattr(agent_public, "_MAX_READS_IN_FLIGHT", 0)


def test_checks_that_cannot_be_made_are_named_and_the_database_parts_still_answer(world, monkeypatch):
    _no_outside_reads(monkeypatch)
    world.price = Price(micro_ccd=1_000_000, pay_to=AGENT_ACCOUNT, badge=BADGE)
    answer = _ask()
    assert answer.status_code == 200
    body = answer.json()
    assert body["unread"] == ["checks", "owner", "wallet", "price"]
    # The record still says there is a badge; only what the chain says of it is unknown.
    assert body["badge"]["status"] == "unread" and body["owner"] is None and body["last_anchor"] is None
    assert body["checked_at"] is None
    # The proofs are in this API's own database, matched to the owner account the record keeps.
    assert [fact["fact"] for fact in body["facts"]] == ["adult"]
    assert world.verify_runs == 0


def test_a_free_agent_is_not_shown_as_a_price_that_could_not_be_read(world, monkeypatch):
    _no_outside_reads(monkeypatch)
    body = _ask().json()
    assert "price" not in body["unread"] and body["price"] is None


def test_when_neither_the_record_nor_the_chain_answers_registration_is_not_guessed(world, monkeypatch):
    _no_outside_reads(monkeypatch)
    world.failing = {"record"}
    body = _ask().json()
    assert body["registered"] is False and "badge" in body["unread"]


def test_when_the_record_is_down_an_owner_check_without_a_badge_does_not_mean_not_registered(world):
    # public_verify's owner check reads the same record; when it cannot, it answers "could not be checked".
    world.failing = {"record"}
    world.owner = _result("owner", public_verify.UNAVAILABLE, "This could not be checked right now.")
    body = _ask().json()
    assert body["registered"] is False and "badge" in body["unread"]


@pytest.mark.parametrize("chain_answers", [False, True])
def test_when_registration_cannot_be_read_the_spending_limit_is_unread_never_absent(world, monkeypatch, chain_answers):
    # given a registered agent with a live budget, whose record cannot be read just now, nor told by the owner check
    world.budgets = [_budget(50_000)]
    world.failing = {"record"}
    if chain_answers:
        world.owner = _result("owner", public_verify.UNAVAILABLE, "This could not be checked right now.")
    else:
        _no_outside_reads(monkeypatch)
    # when the page asks
    body = _ask().json()
    # then the page says the limit could not be read, rather than showing an agent with no budget
    assert "badge" in body["unread"] and "spending" in body["unread"]
    assert body["spending"] == []
    # and no budget is read: a limit shown for an agent that may be revoked is a promise it does not keep
    assert world.budget_queries == []


@pytest.mark.parametrize("chain_answers", [False, True])
def test_when_registration_cannot_be_read_the_price_is_unread_never_free(world, monkeypatch, chain_answers):
    # given a registered agent that asks a price for a call, whose record cannot be read just now, nor told by the
    # owner check
    world.price = Price(micro_ccd=1_000_000, pay_to=AGENT_ACCOUNT, badge=BADGE)
    world.failing = {"record"}
    if chain_answers:
        world.owner = _result("owner", public_verify.UNAVAILABLE, "This could not be checked right now.")
    else:
        _no_outside_reads(monkeypatch)
    # when the page asks
    body = _ask().json()
    # then the page says the price could not be read, rather than showing a paid agent as free
    assert "badge" in body["unread"] and "price" in body["unread"]
    assert body["price"] is None


# ── Reading the outside: once per agent, within a cap and a time limit ──


def test_the_outside_is_read_once_a_minute_per_agent(world):
    _ask()
    _ask()
    assert (world.verify_runs, world.vault_runs) == (1, 1)
    # A minute later it is read again.
    stamp, outside = agent_public._kept[USER]
    agent_public._kept[USER] = (stamp - agent_public._OUTSIDE_KEPT_SECONDS - 1, outside)
    _ask()
    assert world.verify_runs == 2


def test_the_page_never_fills_the_verify_pages_cache(world):
    # That page answers only for an active persona and shows five checks; this read makes two of them.
    _ask()
    assert public_verify._cached(USER) is None


def test_views_that_arrive_at_once_share_one_read(world):
    world.owner_released = threading.Event()

    async def views() -> list[dict]:
        waiting = [asyncio.ensure_future(agent_public.public_facts(USER)) for _ in range(20)]
        # Let every view start waiting on the read before the registry service answers.
        await asyncio.sleep(0.05)
        world.owner_released.set()
        return await asyncio.gather(*waiting)

    answers = asyncio.run(views())
    assert world.verify_runs == 1 and world.vault_runs == 1
    assert all(answer["unread"] == [] and answer["badge"]["status"] == "active" for answer in answers)


def test_a_slow_read_does_not_hold_the_page_and_finishes_for_the_next_view(world, monkeypatch):
    monkeypatch.setattr(agent_public, "_WAIT_FOR_OUTSIDE_SECONDS", 0.05)
    world.owner_released = threading.Event()

    async def two_views() -> tuple[dict, dict]:
        started = time.monotonic()
        first = await agent_public.public_facts(USER)
        assert time.monotonic() - started < 1
        read = agent_public._reads_in_flight[USER]
        world.owner_released.set()
        await asyncio.wait_for(read, _GIVE_UP_SECONDS)
        return first, await agent_public.public_facts(USER)

    first, second = asyncio.run(two_views())
    # The first view did not wait for the registry service: it shows what this API's own database holds.
    assert first["unread"] == ["checks", "owner", "wallet"]
    assert [fact["fact"] for fact in first["facts"]] == ["adult"]
    # The read it started finished and was kept, so the next view is whole without reading again.
    assert second["unread"] == [] and second["owner"]["verified"] is True
    assert world.verify_runs == 1


def test_no_more_reads_than_the_cap_run_at_once(world, monkeypatch):
    monkeypatch.setattr(agent_public, "_MAX_READS_IN_FLIGHT", 1)
    monkeypatch.setattr(agent_public, "_WAIT_FOR_OUTSIDE_SECONDS", 0.05)
    world.owner_released = threading.Event()

    async def two_agents() -> dict:
        await agent_public.public_facts(USER)
        held = agent_public._reads_in_flight[USER]
        other = await agent_public.public_facts(OTHER_USER)
        world.owner_released.set()
        await asyncio.wait_for(held, _GIVE_UP_SECONDS)
        return other

    other = asyncio.run(two_agents())
    assert "checks" in other["unread"]
    assert world.verify_runs == 1


def test_no_more_fresh_reads_a_minute_than_the_budget(world, monkeypatch):
    monkeypatch.setattr(agent_public, "_MAX_FRESH_READS_PER_MINUTE", 1)
    assert _ask(user_id=USER).json()["unread"] == []
    assert "checks" in _ask(user_id=OTHER_USER).json()["unread"]
    assert world.verify_runs == 1


def test_a_read_that_fails_is_named_unread_not_a_500(world, monkeypatch):
    # The Verify page's table no longer has the owner check: the read fails, is logged, and the answer still comes.
    monkeypatch.setattr(public_verify, "_CHECKS", (("receipts", lambda _user_id: world.receipts),))
    answer = _ask()
    assert answer.status_code == 200
    assert "checks" in answer.json()["unread"]
    assert agent_public._reads_in_flight == {}


_BODY_LEVEL_SOURCE = Path(__file__).resolve().parents[3] / "services" / "agents" / "src" / "level-source.ts"


def test_the_wait_for_the_outside_leaves_the_api_time_to_wake_inside_the_bodys_wait():
    # Matches the body's constant as it is written, "export const DEFAULT_TIMEOUT_MS = 15_000;", capturing the digits
    # and the underscores that group them. The page reads the API with the same wait (services/agents/src/page-facts.ts).
    found = re.search(r"const DEFAULT_TIMEOUT_MS = ([0-9_]+);", _BODY_LEVEL_SOURCE.read_text(encoding="utf-8"))
    assert found is not None, "services/agents/src/level-source.ts no longer names DEFAULT_TIMEOUT_MS"
    body_wait_seconds = int(found.group(1).replace("_", "")) / 1000
    # The hosted API took more than 5 s to answer from asleep (services/agents-s0/RESULTS.md, last section). Whatever
    # the body allows beyond the wait for the outside is what waking, the database reads and the trip have between them.
    assert body_wait_seconds - agent_public._WAIT_FOR_OUTSIDE_SECONDS > 5
