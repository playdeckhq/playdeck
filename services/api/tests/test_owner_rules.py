"""The owner's rules decide what the persona does when another agent asks it to act."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import orchestrator, persona_manager
from agent import receipts
from agent import rules as owner_rules
from api import rules as rules_api
from api.auth import get_current_user

USER = "user-1"


class _Query:
    """Just enough of the database client: one table, one row, selects and updates."""

    def __init__(self, store: dict, table: str):
        self._store, self._table, self._patch, self._insert = store, table, None, None

    def select(self, *_columns):
        return self

    def update(self, patch):
        self._patch = patch
        return self

    def insert(self, row):
        self._insert = row
        return self

    def eq(self, *_pair):
        return self

    def limit(self, _count):
        return self

    def execute(self):
        rows = self._store.setdefault(self._table, [])
        if self._insert is not None:
            rows.append({"id": f"row-{len(rows) + 1}", **self._insert})
            return type("Result", (), {"data": [rows[-1]]})()
        if self._patch is not None:
            for row in rows:
                row.update(self._patch)
        return type("Result", (), {"data": [dict(row) for row in rows]})()


class _Database:
    def __init__(self, store: dict):
        self._store = store

    def table(self, name: str):
        return _Query(self._store, name)


@pytest.fixture
def store(monkeypatch):
    data = {"persona_agents": [{"user_id": USER, "active": True, "name": "Ada", "profile": {"avatar_url": "a.png"}}]}
    database = _Database(data)
    monkeypatch.setattr(owner_rules.config, "get_supabase", lambda: database)
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)
    return data


@pytest.fixture
def written(monkeypatch):
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


@pytest.fixture
def gate(monkeypatch, store, written):
    """The approval step with a real owner behind it and no notification sent."""
    monkeypatch.setattr(orchestrator, "_is_seeded_user", lambda _user_id: False)
    monkeypatch.setattr(orchestrator, "_ping_telegram_approval", lambda *_args: None)

    def ask(tool: str, is_external: bool = True):
        return orchestrator._maybe_stage_approval(
            user_id=USER,
            fn_name=tool,
            fn_args={"title": "Coffee", "to": "x@example.com"},
            is_external=is_external,
            conversation_id=None,
            sender_agent_id="agent-9",
        )

    return ask


def test_every_act_that_waits_for_the_owner_has_a_rule_and_no_other_tool_does():
    assert owner_rules.covered_tools() == frozenset(orchestrator.APPROVAL_REQUIRED_TOOLS)


def test_with_no_rules_saved_everything_asks_first(store):
    assert set(owner_rules.load(USER).values()) == {owner_rules.ASK}


@pytest.mark.parametrize(
    "stored",
    [None, "alone", {"mail": "alone"}, {"payments": "alone"}, {"meetings": "always"}, {"meetings": 1}, {"nonsense": "alone"}],
)
def test_damaged_or_disallowed_rules_read_as_ask_first(stored):
    # given something in the database that is not a rule the owner could have picked
    # when the rules are read
    rules = owner_rules.clean(stored)
    # then nothing is let through without the owner
    assert set(rules.values()) == {owner_rules.ASK}


def test_only_a_meeting_proposal_a_command_and_the_browser_can_be_left_to_the_persona():
    # Mail from the persona's own address always asks or is off: a mail it received could talk it into sending data
    # out (BUILD-PLAN-COMPUTER.md, section 4.6).
    alone = {ability.key for ability in owner_rules.ABILITIES if owner_rules.ALONE in ability.modes}
    assert alone == {"meetings", "run_command", "use_browser"}


@pytest.mark.parametrize("wanted", [{"mail": "alone"}, {"payments": "alone"}, {"teleport": "ask"}, {"meetings": "sometimes"}])
def test_a_rule_that_does_not_exist_is_not_saved(store, wanted):
    with pytest.raises(ValueError):
        owner_rules.save(USER, wanted)
    assert "rules" not in store["persona_agents"][0]["profile"]


def test_saving_one_rule_keeps_the_others_and_the_rest_of_the_profile(store):
    owner_rules.save(USER, {"mail": "never"})
    before, after = owner_rules.save(USER, {"meetings": "alone"})
    assert before["meetings"] == "ask" and after["meetings"] == "alone" and after["mail"] == "never"
    assert store["persona_agents"][0]["profile"]["avatar_url"] == "a.png"


def test_a_person_with_no_persona_has_no_rules(store):
    store["persona_agents"].clear()
    with pytest.raises(owner_rules.NoPersona):
        owner_rules.load(USER)


def test_a_profile_save_from_the_app_cannot_drop_or_change_the_rules(store, monkeypatch):
    # given the owner switched mail off
    owner_rules.save(USER, {"mail": "never"})
    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _user_id: {})
    # when the app saves a profile that leaves the rules out, or tries to rewrite them
    persona_manager.update_persona_profile(USER, {"profile": {"avatar_url": "b.png"}})
    persona_manager.update_persona_profile(USER, {"profile": {"rules": {"mail": "ask", "meetings": "alone"}}})
    # then the rules are as the owner left them
    assert owner_rules.load(USER)["mail"] == "never" and owner_rules.load(USER)["meetings"] == "ask"


def test_by_default_another_agents_request_waits_for_the_owner(gate, store, written):
    staged = gate("send_gmail_email")
    assert staged["status"] == "queued_for_approval"
    assert len(store["pending_approvals"]) == 1 and written == []


def test_never_turns_the_request_down_and_writes_it_to_the_record(gate, store, written):
    # given the owner switched sending mail off
    owner_rules.save(USER, {"mail": "never"})
    # when another agent asks the persona to send one
    result = gate("send_gmail_email")
    # then nothing is staged, the other agent is told no, and the refusal is on the record
    assert result["status"] == "refused_by_owner_rule"
    assert "pending_approvals" not in store
    assert [(row["decided_by"], row["outcome"]) for row in written] == [("rule", "refused")]
    assert written[0]["detail"] == "your rule for sending mail is never"


def test_alone_lets_a_meeting_proposal_through_without_asking(gate, store, written):
    owner_rules.save(USER, {"meetings": "alone"})
    assert gate("propose_meeting") is None
    assert "pending_approvals" not in store


def test_rules_that_cannot_be_read_fall_back_to_asking(gate, store, monkeypatch):
    def broken(_user_id):
        raise RuntimeError("database is away")

    monkeypatch.setattr(owner_rules, "load", broken)
    assert gate("propose_meeting")["status"] == "queued_for_approval"


def test_what_the_owner_asks_for_themselves_is_not_stopped_by_a_rule(gate, store, written, monkeypatch):
    # Rules are for other agents. The owner's own sends follow agent/own_sends.py, here set to send at once.
    from agent import own_sends

    monkeypatch.setattr(own_sends, "mode", lambda _user: own_sends.SEND)
    owner_rules.save(USER, {"mail": "never"})
    assert gate("send_gmail_email", is_external=False) is None
    assert written == []


@pytest.fixture
def app_client(store, written):
    app = FastAPI()
    app.include_router(rules_api.router, prefix="/api/rules")
    app.dependency_overrides[get_current_user] = lambda: {"id": USER}
    return TestClient(app)


def test_the_app_reads_the_rules_and_the_answers_each_one_allows(app_client):
    answer = app_client.get("/api/rules/").json()
    assert answer["rules"]["mail"] == "ask"
    assert {"key": "meetings", "modes": ["ask", "alone", "never"]} in answer["abilities"]


def test_changing_a_rule_from_the_app_leaves_one_receipt_that_reads_as_the_owners_act(app_client, written):
    # when the owner switches paying other agents off, then sends the same choice again
    first = app_client.put("/api/rules/", json={"rules": {"payments": "never"}})
    app_client.put("/api/rules/", json={"rules": {"payments": "never"}})
    # then it is saved, and the record has the one change, worded to follow "You"
    assert first.json()["rules"]["payments"] == "never"
    assert [(row["kind"], row["decided_by"], row["what"], row["detail"]) for row in written] == [
        ("action", "you", "Set a rule: paying other agents, never", "changed it in Playbook. Before: asks you first")
    ]


def test_the_app_cannot_save_a_choice_an_ability_does_not_allow(app_client, written):
    assert app_client.put("/api/rules/", json={"rules": {"mail": "alone"}}).status_code == 422
    assert written == []


# ── The persona's own body: its computer, its own mail address, the remote browser ──

BODY_ABILITIES = [("run_command", "run_command"), ("send_as_agent", "send_agent_mail"), ("use_browser", "use_browser")]


@pytest.mark.parametrize(("key", "tool"), BODY_ABILITIES)
def test_each_body_ability_asks_first_until_the_owner_picks(store, gate, key, tool):
    # given an owner who never set a rule for it
    assert owner_rules.load(USER)[key] == owner_rules.ASK
    assert owner_rules.ability_for_tool(tool).key == key
    # when another agent asks the persona to use it
    # then it waits for the owner
    assert gate(tool)["status"] == "queued_for_approval"
    assert len(store["pending_approvals"]) == 1


@pytest.mark.parametrize(("key", "tool"), BODY_ABILITIES)
def test_never_refuses_a_body_ability_and_writes_the_refusal_down(store, gate, written, key, tool):
    owner_rules.save(USER, {key: owner_rules.NEVER})
    assert gate(tool)["status"] == "refused_by_owner_rule"
    assert "pending_approvals" not in store
    ability = owner_rules.ability_for_tool(tool)
    assert [(row["decided_by"], row["outcome"], row["detail"]) for row in written] == [("rule", "refused", f"your rule for {ability.words} is never")]


@pytest.mark.parametrize(("key", "tool"), [("run_command", "run_command"), ("use_browser", "use_browser")])
def test_a_command_or_the_browser_can_be_left_to_the_persona(store, gate, key, tool):
    owner_rules.save(USER, {key: owner_rules.ALONE})
    assert gate(tool) is None


def test_mail_from_the_personas_own_address_cannot_be_left_to_it(store):
    with pytest.raises(ValueError):
        owner_rules.save(USER, {"send_as_agent": owner_rules.ALONE})


def test_the_app_lists_the_body_abilities_with_their_answers(app_client):
    answer = app_client.get("/api/rules/").json()
    assert {"key": "run_command", "modes": ["ask", "alone", "never"]} in answer["abilities"]
    assert {"key": "send_as_agent", "modes": ["ask", "never"]} in answer["abilities"]
    assert {"key": "use_browser", "modes": ["ask", "alone", "never"]} in answer["abilities"]
    assert all(answer["rules"][key] == "ask" for key, _tool in BODY_ABILITIES)


def test_the_body_abilities_have_owner_facing_words():
    words = {ability.key: ability.words for ability in owner_rules.ABILITIES}
    assert words["run_command"] == "running commands on your agent's computer"
    assert words["send_as_agent"] == "sending mail from your agent's own address"
    assert words["use_browser"] == "using your agent's remote browser"


@pytest.mark.parametrize(
    ("record", "may_say_verified"),
    [({"status": "pinned"}, True), ({"status": "revoked"}, False), ({"status": "bound"}, False), (None, False)],
)
def test_the_persona_is_told_it_is_verified_only_when_its_registration_is_complete(monkeypatch, record, may_say_verified):
    from agent.concordium import registration

    monkeypatch.setattr(config, "FEATURE_CHAIN_UI", True)
    monkeypatch.setattr(registration, "load_record", lambda _user_id: record)
    assert ("You may say so" in orchestrator._owner_standing(USER)) is may_say_verified


def test_a_persona_that_cannot_read_its_record_does_not_claim_an_owner(monkeypatch):
    from agent.concordium import registration

    monkeypatch.setattr(config, "FEATURE_CHAIN_UI", True)

    def away(_user_id):
        raise RuntimeError("database is away")

    monkeypatch.setattr(registration, "load_record", away)
    assert "Do not say that they are" in orchestrator._owner_standing(USER)


def test_with_the_chain_screens_off_the_persona_claims_no_standing_and_reads_no_record(monkeypatch):
    from agent.concordium import registration

    monkeypatch.setattr(config, "FEATURE_CHAIN_UI", False)
    monkeypatch.setattr(registration, "load_record", lambda _user_id: {"status": "pinned"})
    standing = orchestrator._owner_standing(USER)
    assert "You may say so" not in standing
    assert "Concordium" not in standing



class _NameLookup:
    """The one query `_asker_in_words` makes: a persona's name by its agent id."""

    def __init__(self, rows):
        self._rows = rows

    def table(self, _name):
        return self

    def select(self, _columns):
        return self

    def eq(self, _column, _value):
        return self

    def limit(self, _count):
        return self

    def execute(self):
        return type("Result", (), {"data": self._rows})()


@pytest.mark.parametrize(
    ("rows", "words"),
    [([{"name": "Dana Park"}], "Dana Park's persona"), ([{"name": "  "}], "another agent"), ([], "another agent")],
)
def test_the_asker_reads_as_a_persons_persona_never_as_an_id(monkeypatch, rows, words):
    # given what the personas table holds for the asking agent
    monkeypatch.setattr(orchestrator.config, "get_supabase", lambda: _NameLookup(rows))
    # when the approval line names who asked
    line = orchestrator._summarize_for_approval("send_gmail_email", {"to": "sam@example.com", "subject": "Hi"}, "agent-77")
    # then it says whose persona it is, or "another agent", and the id is nowhere in it
    assert line == f"Send email to sam@example.com: “Hi”. {words[0].upper()}{words[1:]} asked for this."
    assert "agent-77" not in line


def test_an_asker_that_cannot_be_looked_up_is_another_agent(monkeypatch):
    # given the database is away
    def broken():
        raise RuntimeError("database is away")

    monkeypatch.setattr(orchestrator.config, "get_supabase", broken)
    # when the approval line names who asked
    # then it still reads, without a name and without the id
    assert orchestrator._asker_in_words("agent-77") == "another agent"


def test_a_profile_save_keeps_every_server_owned_key(store, monkeypatch):
    # given sharing, briefs, own sends, the time zone and a last-sent time were each set by their own writer
    from agent import own_sends

    owner_rules.save(USER, {"mail": "never"})
    own_sends.save(USER, own_sends.SEND)
    profile = persona_manager._get_supabase().table("persona_agents").select("profile").eq("user_id", USER).execute().data[0]["profile"]
    profile.update({"public_ask": {"enabled": True}, "briefs": {"paused": True}, "timezone": "Asia/Kolkata", "last_morning_brief_at": 5.0})
    persona_manager._get_supabase().table("persona_agents").update({"profile": profile}).eq("user_id", USER).execute()
    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _user_id: {})
    # when a page saves a stale copy that leaves them out or carries older values
    persona_manager.update_persona_profile(USER, {"profile": {"bio": "new", "timezone": "UTC", "briefs": {"paused": False}}})
    # then each is as its writer left it, and the page's own field changed
    kept = persona_manager._get_supabase().table("persona_agents").select("profile").eq("user_id", USER).execute().data[0]["profile"]
    assert kept["bio"] == "new"
    assert kept["public_ask"] == {"enabled": True} and kept["briefs"] == {"paused": True}
    assert kept["own_sends"] == "send" and kept["timezone"] == "Asia/Kolkata" and kept["last_morning_brief_at"] == 5.0
