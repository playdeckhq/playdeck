"""
The owner's choice to also take agents an Agent ID holder stands behind (agent/door.py, api/door.py,
agent/concordium/gate.py). The gate reads Agent ID from BNB Chain; here only its headers are read.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

import config
from agent import door
from agent.concordium import gate
from api import guards
from tests.test_door import ADULT, BADGED, NOW, PUBLIC, USER, _client, _owner, world  # noqa: F401  (world is a fixture these tests use)

HOLDER = "0x1111111111111111111111111111111111111111"
GATE_KEY = "gate-key"
VERIFIED = {"level": "verified", "facts": []}
NAMED = {"level": "named", "facts": []}
BEHIND = door.Caller(lane="agent-id", agent_id_owner=HOLDER)


def _allows(rule, caller, *, agent_id, named=()):
    return door.allows(rule, caller, named=list(named), max_proof_age_days=90, agent_id=agent_id, now=NOW)


def _request(headers):
    return SimpleNamespace(headers=headers)


@pytest.mark.parametrize("rule", [VERIFIED, ADULT])
def test_the_switch_is_off_unless_the_owner_turned_it_on(rule):
    allowed, why = door.allows(rule, BEHIND, named=[], max_proof_age_days=90, now=NOW)
    assert not allowed and "verified owner on Concordium" in why
    assert not _allows(rule, BEHIND, agent_id=False)[0]


@pytest.mark.parametrize("rule", [VERIFIED, ADULT])
def test_switched_on_it_lets_an_agent_id_caller_in_where_a_verified_owner_is_asked_for(rule):
    assert _allows(rule, BEHIND, agent_id=True) == (True, "")


def test_it_never_opens_the_named_level():
    assert not _allows(NAMED, BEHIND, agent_id=True)[0]
    assert not _allows(NAMED, BEHIND, agent_id=True, named=[HOLDER])[0]


def test_it_opens_for_nobody_else():
    # The lane without an owner, an owner without the lane, and a public caller all stay out.
    assert not _allows(VERIFIED, door.Caller(lane="agent-id"), agent_id=True)[0]
    assert not _allows(VERIFIED, door.Caller(lane="public", agent_id_owner=HOLDER), agent_id=True)[0]
    assert not _allows(VERIFIED, PUBLIC, agent_id=True)[0]
    # A badge caller is judged as before, switch on or off.
    assert _allows(VERIFIED, BADGED, agent_id=True)[0] and not _allows(ADULT, BADGED, agent_id=True)[0]


def test_the_caller_is_read_from_the_gates_headers():
    assert door.caller_from_headers({"X-Caller-Lane": "agent-id", "X-Agent-Id-Owner": HOLDER}) == BEHIND


def test_the_choice_is_stored_only_as_true_or_false(world):  # noqa: F811
    assert door.load(USER)["agent_id"] is False
    world["database"].profile = {"door": {"agent_id": "yes"}}
    assert door.load(USER)["agent_id"] is False
    with pytest.raises(ValueError):
        door.save(USER, {"agent_id": "yes"})
    _, after = door.save(USER, {"agent_id": True})
    assert after["agent_id"] is True and door.load(USER)["agent_id"] is True
    # Another change leaves it where it was.
    assert door.save(USER, {"max_proof_age_days": 30})[1]["agent_id"] is True


def test_an_ability_follows_the_switch(world):  # noqa: F811
    door.save(USER, {"kinds": {"payments": ADULT}})
    assert not door.may_use(USER, "buy_from_agent_service", BEHIND)[0]
    door.save(USER, {"agent_id": True})
    assert door.may_use(USER, "buy_from_agent_service", BEHIND) == (True, "")


def test_the_gate_is_told_only_when_the_switch_is_on(world):  # noqa: F811
    door.save(USER, {"kinds": {"reach": {"level": "verified"}}})
    assert door.reach_rule(USER) == {"level": "verified", "facts": [], "named": [], "max_proof_age_days": 90}
    door.save(USER, {"agent_id": True})
    assert door.reach_rule(USER) == {"level": "verified", "facts": [], "named": [], "max_proof_age_days": 90, "agent_id": True}


def test_the_change_leaves_a_receipt_that_does_not_borrow_concordiums_name(world, monkeypatch):  # noqa: F811
    monkeypatch.setattr(guards, "get_current_user", _owner)
    client = _client()
    client.headers["Authorization"] = "Bearer owner-token"
    answer = client.put(f"/api/concordium/{USER}/door", json={"agent_id": True})
    assert answer.status_code == 200 and answer.json()["agent_id"] is True
    assert client.put(f"/api/concordium/{USER}/door", json={"agent_id": True}).status_code == 200
    assert client.put(f"/api/concordium/{USER}/door", json={"agent_id": False}).json()["agent_id"] is False
    assert [receipt["what"] for receipt in world["written"]] == [
        "Let in agents an Agent ID holder stands behind",
        "Stopped letting in agents an Agent ID holder stands behind",
    ]
    for receipt in world["written"]:
        assert "BNB Chain" in receipt["detail"] and "no verified owner on Concordium" in receipt["detail"]
        assert "checks callers against Concordium" not in receipt["detail"]
    assert client.put(f"/api/concordium/{USER}/door", json={"agent_id": "maybe"}).status_code == 422


def test_an_agent_id_caller_is_served_as_a_public_caller(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    inbound = gate.inbound(_request({"X-Gate-Key": GATE_KEY, "X-Caller-Lane": "agent-id", "X-Agent-Id-Owner": HOLDER}))
    assert inbound == gate.Inbound(lane="public")
    assert inbound.agent is None and inbound.peer_id is None


def test_the_lane_is_only_believed_from_the_gateway(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    for headers in (
        {"X-Caller-Lane": "agent-id", "X-Agent-Id-Owner": HOLDER},
        {"X-Gate-Key": "guessed", "X-Caller-Lane": "agent-id", "X-Agent-Id-Owner": HOLDER},
    ):
        with pytest.raises(Exception) as refused:
            gate.inbound(_request(headers))
        assert refused.value.status_code == 401
    # The owner header alone names no lane, so the badge rule applies and there is no badge.
    with pytest.raises(Exception) as no_lane:
        gate.inbound(_request({"X-Agent-Id-Owner": HOLDER}))
    assert no_lane.value.status_code in (401, 502)


def test_with_no_gateway_nobody_vouches_for_the_lane(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    assert gate.inbound(_request({"X-Caller-Lane": "agent-id", "X-Agent-Id-Owner": HOLDER})) is None
