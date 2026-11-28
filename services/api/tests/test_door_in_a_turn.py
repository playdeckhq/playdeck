"""The owner's door rule is applied where an outside caller's request reaches a tool (orchestrator)."""

import pytest

from agent import door, orchestrator

USER = "11111111-1111-1111-1111-111111111111"
VERIFIED = door.Caller(lane="verified", badge="badge-1", owner_account="3owner")


@pytest.fixture
def written(monkeypatch):
    receipts: list[dict] = []
    monkeypatch.setattr(orchestrator.owner_receipts, "record", lambda user_id, **fields: receipts.append(fields))
    return receipts


@pytest.fixture(autouse=True)
def no_caller():
    token = door.current_caller.set(None)
    yield
    door.current_caller.reset(token)


def test_a_caller_the_door_turns_away_is_refused_before_anything_is_staged(monkeypatch, written):
    monkeypatch.setattr(door, "may_use", lambda user_id, tool, caller: (False, "The owner takes this only from agents they named."))
    door.current_caller.set(VERIFIED)

    answer = orchestrator._maybe_stage_approval(USER, "list_calendar_events", {}, True, "c1", "agent-9")

    assert answer is not None and answer["status"] == "refused_by_owner_rule"
    assert "only from agents they named" in answer["instruction"]
    assert [(line["outcome"], line["decided_by"]) for line in written] == [("refused", "rule")]
    assert "only from agents they named" in written[0]["detail"]


def test_a_caller_the_door_lets_in_goes_on_to_the_usual_gate(monkeypatch, written):
    monkeypatch.setattr(door, "may_use", lambda user_id, tool, caller: (True, ""))
    door.current_caller.set(VERIFIED)

    # A tool that needs no approval: with the door open, nothing is staged and nothing is refused.
    assert orchestrator._maybe_stage_approval(USER, "list_calendar_events", {}, True, "c1", "agent-9") is None
    assert written == []


def test_a_turn_no_gate_vouched_for_is_not_judged_by_the_door(monkeypatch, written):
    def never(user_id, tool, caller):
        raise AssertionError("the door was asked about a turn with no caller")

    monkeypatch.setattr(door, "may_use", never)

    assert orchestrator._maybe_stage_approval(USER, "list_calendar_events", {}, True, "c1", "agent-9") is None


def test_the_owners_own_turn_never_meets_the_door(monkeypatch, written):
    def never(user_id, tool, caller):
        raise AssertionError("the door was asked about the owner's own turn")

    monkeypatch.setattr(door, "may_use", never)
    monkeypatch.setattr(orchestrator, "_is_seeded_user", lambda user_id: True)
    door.current_caller.set(VERIFIED)

    assert orchestrator._maybe_stage_approval(USER, "list_calendar_events", {}, False, "c1", None) is None
