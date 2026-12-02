"""
The one function that decides how much a persona's agent may do (agent/power.py). The database is a fake that answers
the queries registration.py and owner_proof.py make, so the real readers run and nothing leaves the machine.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from postgrest.exceptions import APIError

import config
from agent import power

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
STRANGER = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
BADGE = "JyP9YKdMU6vqcwZE7jxPm"
OTHER_BADGE = "JyP9YKdMU6vqcwZE7jxQa"
NOW = datetime(2026, 12, 3, 9, 0, tzinfo=timezone.utc)


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    """One table of the fake database, with the calls the two readers make."""

    def __init__(self, rows: list[dict], failure: Exception | None):
        self._rows = rows
        self._failure = failure
        self._filters: dict = {}
        self._contains: dict[str, list] = {}
        self._order: tuple[str, bool, bool] | None = None
        self._limit: int | None = None

    def select(self, _columns):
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
        return _Result(rows if self._limit is None else rows[: self._limit])


class _Database:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {"persona_concordium": [], "owner_proofs": []}
        self.failing: dict[str, Exception] = {}

    def table(self, name):
        return _Query(self.tables[name], self.failing.get(name))


@pytest.fixture
def database(monkeypatch) -> _Database:
    fake = _Database()
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    return fake


def _entry(status: str = "pinned", **overrides) -> dict:
    """The API's record of the persona's registry entry, as registration.py writes it."""
    return {
        "user_id": USER,
        "network": "testnet",
        "key_namespace": "eip155",
        "key_address": "0x3fa1c6b5d2e4a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
        "owner_account": OWNER,
        "token_id": "1259",
        "badge": BADGE,
        "status": status,
        **overrides,
    }


def _proof(days_old: float = 3, **overrides) -> dict:
    """A proof the gate checked, as owner_proof.finish keeps it."""
    return {
        "user_id": USER,
        "network": "testnet",
        "badge": BADGE,
        "owner_account": OWNER,
        "proves": ["adult"],
        "status": "proved",
        "proved_at": (NOW - timedelta(days=days_old)).isoformat(),
        **overrides,
    }


def _level(database: _Database, entry: dict | None = None, *proofs: dict) -> str:
    database.tables["persona_concordium"] = [] if entry is None else [entry]
    database.tables["owner_proofs"] = list(proofs)
    return power.level_of(USER, now=NOW)


class TestWithoutAnActiveEntry:
    def test_no_registration_is_a_visitor(self, database):
        assert _level(database) == power.VISITOR

    def test_a_bound_key_with_no_agent_entry_is_a_visitor(self, database):
        assert _level(database, _entry("key_bound", token_id=None, badge=None)) == power.VISITOR

    def test_an_entry_on_another_network_is_a_visitor(self, database):
        assert _level(database, _entry(network="mainnet"), _proof(network="mainnet")) == power.VISITOR

    def test_a_revoked_entry_is_off_even_with_a_fresh_proof(self, database):
        assert _level(database, _entry("revoked"), _proof()) == power.OFF


class TestVerified:
    @pytest.mark.parametrize("status", ["registered", "pinned"])
    def test_an_active_entry_owned_by_its_bound_account_is_verified(self, database, status):
        assert _level(database, _entry(status)) == power.VERIFIED

    def test_a_proof_not_yet_finished_does_not_count(self, database):
        assert _level(database, _entry(), _proof(status="pending")) == power.VERIFIED

    def test_a_proof_that_does_not_prove_adult_does_not_count(self, database):
        assert _level(database, _entry(), _proof(proves=["eu-residence", "eu-nationality"])) == power.VERIFIED


class TestFacts:
    def test_a_fresh_proof_for_this_badge_by_its_owner_reaches_facts(self, database):
        assert _level(database, _entry(), _proof(days_old=3)) == power.FACTS

    def test_a_proof_exactly_90_days_old_still_counts(self, database):
        assert _level(database, _entry(), _proof(days_old=90)) == power.FACTS

    def test_a_proof_91_days_old_drops_to_verified(self, database):
        assert _level(database, _entry(), _proof(days_old=91)) == power.VERIFIED

    def test_a_proof_for_another_badge_drops_to_verified(self, database):
        assert _level(database, _entry(), _proof(badge=OTHER_BADGE)) == power.VERIFIED

    def test_a_proof_from_a_different_owner_account_drops_to_verified(self, database):
        assert _level(database, _entry(), _proof(owner_account=STRANGER)) == power.VERIFIED

    def test_the_owner_account_changing_after_the_proof_drops_to_verified(self, database):
        assert _level(database, _entry(owner_account=STRANGER), _proof()) == power.VERIFIED

    def test_a_new_proof_renews_a_stale_one(self, database):
        assert _level(database, _entry(), _proof(days_old=200), _proof(days_old=1)) == power.FACTS

    def test_a_later_eu_only_proof_does_not_hide_a_fresh_adult_proof(self, database):
        adult = _proof(days_old=10)
        eu_only = _proof(days_old=1, proves=["eu-residence", "eu-nationality"])
        assert _level(database, _entry(), adult, eu_only) == power.FACTS

    def test_a_later_eu_only_proof_does_not_renew_a_stale_adult_proof(self, database):
        assert _level(database, _entry(), _proof(days_old=91), _proof(days_old=1, proves=["eu-residence"])) == power.VERIFIED

    def test_later_proofs_for_another_badge_or_account_do_not_hide_a_fresh_one(self, database):
        later = [_proof(days_old=1, badge=OTHER_BADGE), _proof(days_old=1, owner_account=STRANGER), _proof(days_old=1, network="mainnet")]
        assert _level(database, _entry(), _proof(days_old=10), *later) == power.FACTS

    def test_a_proof_with_no_date_does_not_hide_a_dated_one(self, database):
        assert _level(database, _entry(), _proof(proved_at=None), _proof(days_old=3)) == power.FACTS

    @pytest.mark.parametrize("proved_at", [None, "", "not a time", "2026-12-01T09:00:00"])
    def test_a_proof_whose_age_cannot_be_told_does_not_count(self, database, proved_at):
        assert _level(database, _entry(), _proof(proved_at=proved_at)) == power.VERIFIED


class TestFailsClosed:
    def test_an_unreadable_registry_record_is_a_visitor_not_off(self, database):
        database.failing["persona_concordium"] = APIError({"code": "08006", "message": "connection failure"})
        assert _level(database, _entry("revoked"), _proof()) == power.VISITOR

    def test_unreadable_proofs_leave_the_agent_verified(self, database):
        database.failing["owner_proofs"] = APIError({"code": "08006", "message": "connection failure"})
        assert _level(database, _entry(), _proof()) == power.VERIFIED

    def test_a_missing_proofs_table_leaves_the_agent_verified(self, database):
        database.failing["owner_proofs"] = APIError({"code": "PGRST205", "message": "Could not find the table 'public.owner_proofs'"})
        assert _level(database, _entry(), _proof()) == power.VERIFIED


class TestAgentIdHook:
    def test_nobody_has_an_agent_id_bind_yet(self):
        assert power._has_agent_id_bind(USER) is False

    def test_a_bind_alone_gives_verified_and_never_facts(self, database, monkeypatch):
        monkeypatch.setattr(power, "_has_agent_id_bind", lambda _user_id: True)
        assert _level(database, None, _proof()) == power.VERIFIED

    def test_a_revoke_on_concordium_still_switches_off_an_agent_with_a_bind(self, database, monkeypatch):
        monkeypatch.setattr(power, "_has_agent_id_bind", lambda _user_id: True)
        assert _level(database, _entry("revoked")) == power.OFF


def test_the_clock_defaults_to_now(database):
    database.tables["persona_concordium"] = [_entry()]
    database.tables["owner_proofs"] = [_proof(proved_at=datetime.now(timezone.utc).isoformat())]
    assert power.level_of(USER) == power.FACTS
