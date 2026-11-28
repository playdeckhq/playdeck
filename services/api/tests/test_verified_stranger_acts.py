"""
On the verified open lane nothing acts on a stranger's word: an owner's rule "alone" is read as "ask me first".
On an accepted connection, where the message was signed, "alone" still means alone.
"""

from __future__ import annotations

import pytest

from agent import door, orchestrator
from agent import rules as owner_rules
from tests.test_owner_rules import USER, gate, store, written  # noqa: F401  (fixtures)

STRANGER = door.Caller(lane="verified", badge="JyP9YKdMU6vqcwZE7jxPm", owner_account="3owner")
ON_CONNECTION = door.Caller(lane="verified", badge="JyP9YKdMU6vqcwZE7jxPm", owner_account="3owner", on_connection=True)


@pytest.fixture(autouse=True)
def caller():
    token = door.current_caller.set(None)
    yield door.current_caller.set
    door.current_caller.reset(token)


def test_alone_stages_an_approval_for_a_verified_stranger(gate, store, caller):
    owner_rules.save(USER, {"meetings": "alone"})
    caller(STRANGER)

    answer = gate("propose_meeting")

    assert answer["status"] == "queued_for_approval"
    assert [row["tool_name"] for row in store["pending_approvals"]] == ["propose_meeting"]


def test_alone_still_runs_alone_on_an_accepted_connection(gate, store, caller):
    owner_rules.save(USER, {"meetings": "alone"})
    caller(ON_CONNECTION)

    assert gate("propose_meeting") is None
    assert "pending_approvals" not in store


def test_a_seeded_test_persona_does_not_let_a_stranger_act_alone(gate, store, caller, monkeypatch):
    monkeypatch.setattr(orchestrator, "_is_seeded_user", lambda _user_id: True)
    caller(STRANGER)
    assert gate("propose_meeting")["status"] == "queued_for_approval"


def test_never_is_still_never_for_a_stranger(gate, store, written, caller):
    owner_rules.save(USER, {"mail": "never"})
    caller(STRANGER)
    assert gate("send_gmail_email")["status"] == "refused_by_owner_rule"
    assert "pending_approvals" not in store


def test_when_staging_fails_a_strangers_request_is_not_run(gate, store, caller, monkeypatch):
    def broken(*_args):
        raise RuntimeError("database is away")

    monkeypatch.setattr(orchestrator, "_summarize_for_approval", broken)
    caller(STRANGER)

    answer = gate("propose_meeting")

    assert answer is not None and answer["status"] == "error"
    assert "nothing was done" in answer["error_message"]


def test_a_tool_that_needs_no_approval_is_not_staged_for_a_stranger(gate, store, caller):
    caller(STRANGER)
    assert gate("list_calendar_events") is None
    assert "pending_approvals" not in store


def test_a_badge_caller_off_a_connection_is_a_stranger_even_without_a_lane(gate, store, caller):
    owner_rules.save(USER, {"meetings": "alone"})
    caller(door.Caller(badge="JyP9YKdMU6vqcwZE7jxPm", owner_account="3owner"))
    assert gate("propose_meeting")["status"] == "queued_for_approval"


def test_the_owner_reads_which_badge_and_owner_asked(gate, store, caller):
    caller(STRANGER)
    summary = orchestrator._summarize_for_approval("propose_meeting", {"title": "Coffee", "start_time": "10:00"}, f"badge:{STRANGER.badge}")
    assert summary == f"Propose “Coffee” (10:00) with the agent with badge {STRANGER.badge}, owner 3owner"
    mail = orchestrator._summarize_for_approval("send_gmail_email", {"to": "x@example.com", "subject": "Hi"}, f"badge:{STRANGER.badge}")
    assert mail.endswith(f"The agent with badge {STRANGER.badge}, owner 3owner asked for this.")


def test_a_stranger_is_not_shown_the_owners_other_connections(caller):
    from agent import agent_peers

    withheld = {"list_my_connections", "check_connection_status"}
    caller(STRANGER)
    assert not withheld & orchestrator._allowed_external_tools(agent_peers.PEER_PERMISSIONS)
    for other in (None, ON_CONNECTION):
        caller(other)
        assert withheld <= orchestrator._allowed_external_tools(agent_peers.PEER_PERMISSIONS)
