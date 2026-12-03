"""
The owner's door (agent/door.py, api/door.py): who may ask the persona for what. The database is a dict.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import door, receipts
from api import door as routes
from api import guards

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
BADGE = "JyP9YKdMU6vqcwZE7jxPm"
OTHER_BADGE = "JyP9Yd94NWugtwMiURXqT"
RECORD = "0cbe6b693bb885114e04df1e5120fc19441b404cb00675daa58f9f8f63ae4599"
NOW = datetime(2026, 11, 22, 10, 0, tzinfo=timezone.utc)
ADULT = {"level": "facts", "facts": ["adult"]}

PUBLIC = door.Caller(lane="public")
PEER = door.Caller(lane="peer")
BADGED = door.Caller(lane="verified", badge=BADGE, owner_account=OWNER)
PROVED = door.Caller(lane="verified", badge=BADGE, owner_account=OWNER, facts=("adult", "eu-nationality"), proved_on="2026-11-21T20:19:10.623Z", proof=RECORD)


class _Result:
    def __init__(self, data):
        self.data = data


class _Table:
    def __init__(self, database):
        self._database = database
        self._change = None

    def select(self, _columns):
        return self

    def eq(self, _column, _value):
        return self

    def limit(self, _count):
        return self

    def update(self, change):
        self._change = change
        return self

    def execute(self):
        if self._change is not None:
            self._database.profile = self._change["profile"]
        return _Result([] if self._database.profile is None else [{"profile": self._database.profile}])


class _Database:
    def __init__(self):
        self.profile: dict | None = {"rules": {"mail": "never"}}

    def table(self, name):
        assert name == "persona_agents"
        return _Table(self)


@pytest.fixture
def world(monkeypatch):
    database = _Database()
    monkeypatch.setattr(config, "get_supabase", lambda: database)
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "gate-key")
    written: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append(fields) or fields)
    return {"database": database, "written": written}


def _allows(rule, caller, named=(), age=90):
    return door.allows(rule, caller, named=list(named), max_proof_age_days=age, now=NOW)


@pytest.mark.parametrize(
    ("rule", "caller", "allowed"),
    [
        (None, PUBLIC, True),
        ({"level": "anyone", "facts": []}, PUBLIC, True),
        ({"level": "verified", "facts": []}, PUBLIC, False),
        ({"level": "verified", "facts": []}, PEER, False),
        ({"level": "verified", "facts": []}, BADGED, True),
        (ADULT, BADGED, False),
        (ADULT, PROVED, True),
        ({"level": "facts", "facts": ["adult", "eu-residence"]}, PROVED, False),
        ({"level": "named", "facts": []}, PEER, True),
        ({"level": "named", "facts": []}, BADGED, False),
        ({"level": "named", "facts": []}, PUBLIC, False),
    ],
)
def test_who_a_rule_lets_ask(rule, caller, allowed):
    assert _allows(rule, caller)[0] is allowed


def test_a_named_badge_or_owner_account_may_ask():
    named = {"level": "named", "facts": []}
    assert _allows(named, BADGED, named=[BADGE])[0] and _allows(named, BADGED, named=[OWNER])[0]
    assert not _allows(named, BADGED, named=[OTHER_BADGE])[0]


def test_a_refusal_says_what_is_missing_and_never_says_fresh():
    assert "Not proved: 18 or older" in _allows(ADULT, BADGED)[1]
    assert "verified owner on Concordium" in _allows(ADULT, PUBLIC)[1]
    old = door.Caller(lane="verified", badge=BADGE, owner_account=OWNER, facts=("adult",), proved_on="2026-06-01T00:00:00Z")
    allowed, why = _allows(ADULT, old)
    assert not allowed and "made on 2026-06-01" in why and "last 90 days" in why and "fresh" not in why
    assert _allows(ADULT, old, age=365)[0]
    undated = door.Caller(lane="verified", badge=BADGE, facts=("adult",))
    assert not _allows(ADULT, undated)[0]


def test_the_caller_is_read_from_the_gates_headers_and_unknown_facts_are_dropped():
    caller = door.caller_from_headers(
        {
            "X-Caller-Lane": "verified",
            "X-Verified-Agent-Badge": BADGE,
            "X-Verified-Agent-Owner": OWNER,
            "X-Verified-Owner-Facts": "adult,rich,eu-nationality",
            "X-Verified-Owner-Proved-On": "2026-11-21T20:19:10.623Z",
            "X-Verified-Owner-Proof": RECORD,
        }
    )
    assert caller == PROVED
    assert door.caller_from_headers({}) == door.Caller()


def test_an_unset_door_has_every_kind_and_no_rule(world):
    current = door.load(USER)
    assert set(current["kinds"]) == {
        "reach", "meetings", "calendar", "mail", "posts", "payments", "run_command", "send_as_agent", "use_browser"
    }
    assert all(rule is None for rule in current["kinds"].values())
    assert current["named"] == [] and current["max_proof_age_days"] == 90
    assert door.reach_rule(USER) == {"level": None}


def test_saving_changes_what_was_named_and_leaves_the_owners_other_rules_alone(world):
    before, after = door.save(USER, {"kinds": {"reach": {"level": "verified"}, "payments": ADULT}, "named": [BADGE, BADGE], "max_proof_age_days": 30})
    assert before["kinds"]["reach"] is None
    assert after["kinds"]["reach"] == {"level": "verified", "facts": []} and after["kinds"]["payments"] == ADULT and after["kinds"]["mail"] is None
    assert after["named"] == [BADGE] and after["max_proof_age_days"] == 30
    assert world["database"].profile["rules"] == {"mail": "never"}
    door.save(USER, {"kinds": {"payments": None}})
    assert door.load(USER)["kinds"]["payments"] is None and door.load(USER)["kinds"]["reach"]["level"] == "verified"


@pytest.mark.parametrize(
    "wanted",
    [
        {"kinds": {"dancing": {"level": "anyone"}}},
        {"kinds": {"reach": {"level": "friends"}}},
        {"kinds": {"reach": {"level": "facts", "facts": []}}},
        {"kinds": {"reach": {"level": "facts", "facts": ["rich"]}}},
        {"named": ["not a badge!"]},
        {"max_proof_age_days": 0},
        {"max_proof_age_days": True},
    ],
)
def test_what_is_not_a_choice_is_refused_and_nothing_is_written(world, wanted):
    with pytest.raises(ValueError):
        door.save(USER, wanted)
    assert "door" not in world["database"].profile


def test_the_gate_reads_the_reach_rule_with_the_named_list_only_when_it_applies(world):
    door.save(USER, {"kinds": {"reach": ADULT}, "named": [BADGE], "max_proof_age_days": 30})
    assert door.reach_rule(USER) == {"level": "facts", "facts": ["adult"], "named": [], "max_proof_age_days": 30}
    door.save(USER, {"kinds": {"reach": {"level": "named"}}})
    assert door.reach_rule(USER) == {"level": "named", "facts": [], "named": [BADGE], "max_proof_age_days": 30}


def test_an_ability_is_refused_to_a_caller_its_rule_does_not_let_ask(world):
    door.save(USER, {"kinds": {"payments": ADULT}})
    assert door.may_use(USER, "buy_from_agent_service", PROVED) == (True, "")
    allowed, why = door.may_use(USER, "buy_from_agent_service", BADGED)
    assert not allowed and "18 or older" in why
    assert door.may_use(USER, "propose_meeting", PUBLIC) == (True, "")
    assert door.may_use(USER, "a_tool_no_rule_covers", PUBLIC) == (True, "")


def test_a_door_that_cannot_be_read_takes_no_request(world):
    world["database"].profile = None
    allowed, why = door.may_use(USER, "send_gmail_email", PROVED)
    assert not allowed and "could not be read" in why


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(routes.router, prefix="/api/concordium")
    return TestClient(app)


async def _owner(_request) -> dict:
    return {"id": USER}


def test_only_the_gate_reads_the_reach_rule(world):
    door.save(USER, {"kinds": {"reach": {"level": "verified"}}})
    client = _client()
    assert client.get(f"/api/concordium/{USER}/door/reach").status_code == 404
    assert client.get(f"/api/concordium/{USER}/door/reach", headers={"X-Gate-Key": "wrong"}).status_code == 404
    answer = client.get(f"/api/concordium/{USER}/door/reach", headers={"X-Gate-Key": "gate-key"})
    assert answer.status_code == 200 and answer.json() == {"level": "verified", "facts": [], "named": [], "max_proof_age_days": 90}
    world["database"].profile = None
    assert client.get(f"/api/concordium/{USER}/door/reach", headers={"X-Gate-Key": "gate-key"}).json() == {"level": None}


def test_each_change_leaves_a_receipt_in_plain_words(world, monkeypatch):
    # The owner is signed in: the guard asks whose token this is and is told it is this user's.
    monkeypatch.setattr(guards, "get_current_user", _owner)
    client = _client()
    client.headers["Authorization"] = "Bearer owner-token"
    assert _client().put(f"/api/concordium/{USER}/door", json={}).status_code == 401
    answer = client.put(f"/api/concordium/{USER}/door", json={"kinds": {"reach": ADULT, "mail": {"level": "named"}}, "named": [BADGE]})
    assert answer.status_code == 200 and answer.json()["kinds"]["reach"] == ADULT and answer.json()["enforced_at_gate"] == ["reach"]
    assert [receipt["what"] for receipt in world["written"]] == [
        "Set who may ask: talking to your persona, agents whose owner proved: 18 or older",
        "Set who may ask: sending mail, only agents you named",
        "Changed the agents you named: 1 named",
    ]
    assert client.put(f"/api/concordium/{USER}/door", json={"kinds": {"reach": {"level": "friends"}}}).status_code == 422
