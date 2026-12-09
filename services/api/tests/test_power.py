"""
The one function that decides how much a persona's agent may do (agent/power.py). The database is a fake that answers
the queries registration.py and owner_proof.py make, so the real readers run and nothing leaves the machine.
"""

from __future__ import annotations

import re
import time
from concurrent.futures import wait
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Event

import pytest
from postgrest.exceptions import APIError

import config
from agent import power
from agent.concordium import registration, service

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER_USER = "9f1d2c3b-4a5e-4f60-8a7b-1c2d3e4f5a6b"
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

    def test_read_level_says_an_unreadable_registry_record_could_not_be_read(self, database):
        database.failing["persona_concordium"] = APIError({"code": "08006", "message": "connection failure"})
        with pytest.raises(power.LevelUnreadable, match="APIError"):
            power.read_level(USER, now=NOW)

    @pytest.mark.parametrize(
        ("entry", "proofs", "expected"),
        [(None, [], power.VISITOR), (_entry("revoked"), [_proof()], power.OFF), (_entry(), [], power.VERIFIED), (_entry(), [_proof()], power.FACTS)],
    )
    def test_read_level_answers_as_level_of_whenever_the_record_can_be_read(self, database, entry, proofs, expected):
        assert _level(database, entry, *proofs) == expected
        assert power.read_level(USER, now=NOW) == expected

    def test_read_level_says_unreadable_proofs_could_not_be_read_where_level_of_answers_verified(self, database):
        # given a live entry with a fresh adult proof, and a proofs read that fails (not a missing table)
        database.failing["owner_proofs"] = APIError({"code": "08006", "message": "connection failure"})
        # then the body is told the read failed, never a verified it would store and act on
        assert _level(database, _entry(), _proof()) == power.VERIFIED
        with pytest.raises(power.LevelUnreadable, match="APIError"):
            power.read_level(USER, now=NOW)

    def test_read_level_reads_a_missing_proofs_table_as_no_proof(self, database):
        database.failing["owner_proofs"] = APIError({"code": "PGRST205", "message": "Could not find the table 'public.owner_proofs'"})
        assert _level(database, _entry(), _proof()) == power.VERIFIED
        assert power.read_level(USER, now=NOW) == power.VERIFIED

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


class TestCurrentLevel:
    """The level the agents' body acts on: the registry record is read again from the chain once it is two minutes old."""

    @pytest.fixture
    def chain(self, monkeypatch, database):
        """
        registration.refresh, standing in for the chain: it writes what the chain says now, or fails. It answers at
        once until a test clears "answers"; then it waits for the test to set it again, or two seconds at most.
        """
        state = {"refreshed": [], "says": None, "fails": None, "answers": Event()}
        state["answers"].set()

        def refresh(user_id):
            state["refreshed"].append(user_id)
            state["answers"].wait(timeout=2)
            if state["fails"] is not None:
                raise state["fails"]
            if state["says"] is not None:
                for row in database.tables["persona_concordium"]:
                    if row["user_id"] == user_id:
                        row.update(status=state["says"], updated_at=NOW.isoformat())
            return {}

        monkeypatch.setattr(registration, "refresh", refresh)
        yield state
        # No read may outlive its test: a later test about the same user would find it under way and wait on it.
        state["answers"].set()
        self._settle()
        with power._reads_in_flight_lock:
            power._reads_in_flight.clear()

    @staticmethod
    def _settle() -> None:
        with power._reads_in_flight_lock:
            reads = list(power._reads_in_flight.values())
        wait(reads, timeout=5)

    @pytest.fixture
    def quick_body(self, monkeypatch):
        """The wait for the chain, cut so a test of a chain slower than that takes a moment."""
        monkeypatch.setattr(power, "_WAIT_FOR_CHAIN_SECONDS", 0.05)

    @staticmethod
    def _stored(database: _Database, entry: dict | None, *proofs: dict) -> None:
        database.tables["persona_concordium"] = [] if entry is None else [entry]
        database.tables["owner_proofs"] = list(proofs)

    @staticmethod
    def _read(seconds_ago: float) -> str:
        return (NOW - timedelta(seconds=seconds_ago)).isoformat()

    @pytest.mark.parametrize("seconds_ago", [0, 60, 120])
    def test_a_record_read_in_the_last_two_minutes_is_not_read_again(self, database, chain, seconds_ago):
        self._stored(database, _entry(updated_at=self._read(seconds_ago)), _proof())
        assert power.current_level(USER, now=NOW) == power.FACTS
        assert chain["refreshed"] == []

    def test_an_older_record_is_read_again_and_a_revoke_from_outside_the_app_is_seen(self, database, chain):
        # given the owner revoked from their own wallet, and the record was last read before that
        self._stored(database, _entry(updated_at=self._read(121)), _proof())
        chain["says"] = "revoked"
        # when the body asks for the level
        level = power.current_level(USER, now=NOW)
        # then the chain was read again first, and the agent is off
        assert chain["refreshed"] == [USER] and level == power.OFF

    @pytest.mark.parametrize("updated_at", [None, "", "not a time", "2026-12-03T08:59:00", (NOW + timedelta(hours=1)).isoformat()])
    def test_a_record_whose_age_cannot_be_told_or_is_ahead_of_now_is_read_again(self, database, chain, updated_at):
        self._stored(database, _entry(updated_at=updated_at))
        power.current_level(USER, now=NOW)
        assert chain["refreshed"] == [USER]

    def test_with_no_record_there_is_no_chain_to_read(self, database, chain):
        self._stored(database, None)
        assert power.current_level(USER, now=NOW) == power.VISITOR and chain["refreshed"] == []

    def test_a_chain_that_cannot_be_read_holds_back_facts(self, database, chain, caplog):
        # given an old record that leads to level 2, and a registry service that is down
        self._stored(database, _entry(updated_at=self._read(600)), _proof())
        chain["fails"] = service.RegistryError("the registry service is down")
        # when the body asks for the level
        level = power.current_level(USER, now=NOW)
        # then the powers of level 2 wait, and the log names the user by the start of their id only
        assert level == power.VERIFIED
        assert USER[:8] in caplog.text and USER not in caplog.text

    @pytest.mark.parametrize(("status", "proofs", "expected"), [("revoked", [_proof()], power.OFF), ("pinned", [], power.VERIFIED)])
    def test_a_chain_that_cannot_be_read_never_raises_a_level(self, database, chain, status, proofs, expected):
        self._stored(database, _entry(status, updated_at=self._read(600)), *proofs)
        chain["fails"] = RuntimeError("no agent")
        assert power.current_level(USER, now=NOW) == expected

    def test_an_unreadable_record_is_a_visitor_and_reads_no_chain(self, database, chain):
        self._stored(database, _entry(updated_at=self._read(600)), _proof())
        database.failing["persona_concordium"] = APIError({"code": "08006", "message": "connection failure"})
        assert power.current_level(USER, now=NOW) == power.VISITOR and chain["refreshed"] == []

    def test_for_the_body_an_unreadable_record_raises_and_reads_no_chain(self, database, chain):
        self._stored(database, _entry(updated_at=self._read(600)), _proof())
        database.failing["persona_concordium"] = APIError({"code": "08006", "message": "connection failure"})
        with pytest.raises(power.LevelUnreadable):
            power.read_current_level(USER, now=NOW)
        assert chain["refreshed"] == []

    def test_for_the_body_unreadable_proofs_raise_where_current_level_answers_verified(self, database, chain):
        # given a fresh record of a live entry with an adult proof, so no chain read is needed
        self._stored(database, _entry(updated_at=self._read(30)), _proof())
        database.failing["owner_proofs"] = APIError({"code": "57014", "message": "canceling statement due to statement timeout"})
        # then every other caller gets the fail-closed verified, and the body is told the read failed
        assert power.current_level(USER, now=NOW) == power.VERIFIED
        with pytest.raises(power.LevelUnreadable):
            power.read_current_level(USER, now=NOW)
        assert chain["refreshed"] == []

    def test_for_the_body_a_chain_that_cannot_be_read_still_holds_back_facts(self, database, chain):
        self._stored(database, _entry(updated_at=self._read(600)), _proof())
        chain["fails"] = service.RegistryError("the registry service is down")
        assert power.read_current_level(USER, now=NOW) == power.VERIFIED and chain["refreshed"] == [USER]

    def test_a_chain_slower_than_the_body_waits_is_not_waited_for(self, database, chain, quick_body):
        # given a record that leads to level 2, read ten minutes ago, and a chain that now says revoked but is slow
        self._stored(database, _entry(updated_at=self._read(600)), _proof())
        chain["says"] = "revoked"
        chain["answers"].clear()
        # when the body asks for the level
        started = time.monotonic()
        level = power.current_level(USER, now=NOW)
        # then the answer comes before the body gives up, and holds back the powers of level 2
        assert time.monotonic() - started < 1 and level == power.VERIFIED
        # and the read carries on, so once the chain answers the next ask sees the revoke without reading it again
        chain["answers"].set()
        self._settle()
        assert power.current_level(USER, now=NOW) == power.OFF and chain["refreshed"] == [USER]

    def test_asks_while_the_chain_is_read_share_that_one_read(self, database, chain, quick_body):
        # given a stale record and a chain that has not answered yet
        self._stored(database, _entry(updated_at=self._read(600)), _proof())
        chain["answers"].clear()
        # when the body asks again and again before it answers
        levels = [power.current_level(USER, now=NOW) for _ in range(4)]
        # then the chain is read once, and every answer holds back the powers of level 2 meanwhile
        assert levels == [power.VERIFIED] * 4 and chain["refreshed"] == [USER]

    def test_each_user_gets_their_own_read(self, database, chain, quick_body):
        # given two users with stale records, and the first user's read of the chain under way
        self._stored(database, _entry(updated_at=self._read(600)), _proof())
        database.tables["persona_concordium"].append(_entry(user_id=OTHER_USER, updated_at=self._read(600)))
        database.tables["owner_proofs"].append(_proof(user_id=OTHER_USER))
        chain["answers"].clear()
        power.current_level(USER, now=NOW)
        # when the second user's agent asks, after that user revoked from their wallet
        chain["says"] = "revoked"
        chain["answers"].set()
        level = power.current_level(OTHER_USER, now=NOW)
        # then their own entry was read and the revoke seen, rather than the first user's read standing in for it
        assert OTHER_USER in chain["refreshed"] and level == power.OFF


# ── The wait for the chain, inside the body's wait for the answer ─────

_BODY_LEVEL_SOURCE = Path(__file__).resolve().parents[3] / "services" / "agents" / "src" / "level-source.ts"


def _body_timeout_seconds() -> float:
    # Matches the body's constant as it is written, "export const DEFAULT_TIMEOUT_MS = 15_000;", capturing the digits
    # and the underscores that group them.
    found = re.search(r"const DEFAULT_TIMEOUT_MS = ([0-9_]+);", _BODY_LEVEL_SOURCE.read_text(encoding="utf-8"))
    assert found is not None, "services/agents/src/level-source.ts no longer names DEFAULT_TIMEOUT_MS"
    return int(found.group(1).replace("_", "")) / 1000


def test_the_chain_gets_six_seconds_so_a_read_of_two_registry_calls_can_finish():
    assert power._WAIT_FOR_CHAIN_SECONDS == 6.0


def test_the_wait_for_the_chain_leaves_the_api_time_to_wake_inside_the_bodys_wait():
    # The hosted API took more than 5 s to answer from asleep (services/agents-s0/RESULTS.md, last section). Whatever
    # the body allows beyond the chain read is what waking, the database reads and the trip have between them.
    assert _body_timeout_seconds() - power._WAIT_FOR_CHAIN_SECONDS > 5


class TestOwnerProved:
    """power.owner_proved: one fact the owner holds a fresh proof of, under the same rules as the adult proof."""

    def _proved(self, database: _Database, fact: str, entry: dict | None, *proofs: dict) -> bool:
        database.tables["persona_concordium"] = [] if entry is None else [entry]
        database.tables["owner_proofs"] = list(proofs)
        return power.owner_proved(USER, fact, now=NOW)

    def test_a_fresh_eu_residence_proof_holds(self, database):
        assert self._proved(database, "eu-residence", _entry(), _proof(proves=["eu-residence"]))

    def test_an_adult_proof_is_not_an_eu_one(self, database):
        assert not self._proved(database, "eu-residence", _entry(), _proof())

    @pytest.mark.parametrize(
        ("entry", "proof"),
        [
            (None, _proof(proves=["eu-residence"])),
            (_entry("revoked"), _proof(proves=["eu-residence"])),
            (_entry(), _proof(days_old=91, proves=["eu-residence"])),
            (_entry(), _proof(proves=["eu-residence"], badge=OTHER_BADGE)),
            (_entry(), _proof(proves=["eu-residence"], owner_account=STRANGER)),
        ],
    )
    def test_a_proof_that_does_not_match_or_is_stale_does_not_hold(self, database, entry, proof):
        assert not self._proved(database, "eu-residence", entry, proof)

    def test_a_read_that_fails_does_not_hold(self, database):
        database.tables["persona_concordium"] = [_entry()]
        database.failing["owner_proofs"] = RuntimeError("down")
        assert not power.owner_proved(USER, "eu-residence", now=NOW)

    def test_a_fact_no_owner_proves_is_a_mistake(self, database):
        with pytest.raises(ValueError):
            power.owner_proved(USER, "lives-on-mars", now=NOW)
