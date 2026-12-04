"""
What the agent is told about itself, so that what it says is true to the account it works for: only the apps that
are connected, no ranking of its work, pages the app really has, and nothing of its own (a page, a mail address, a
computer) that the API cannot know it has.

Nothing here reaches a model or a database: the prompt is built from stand-ins and read as text.
"""

from __future__ import annotations

from pathlib import Path

import pytest

import config
from agent import agentid_bind, body_client, orchestrator
from agent.concordium import registration

USER = "00000000-0000-0000-0000-000000000001"
API_ROOT = Path(__file__).resolve().parent.parent

CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/calendar.freebusy"
GMAIL = "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.compose"
DRIVE = "https://www.googleapis.com/auth/drive.file"
SIGN_IN = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile"

# Places earlier wording sent people to. The app has none of them: apps are connected on the Vault page, meetings
# are on Calendar, and what agents said to each other is under Conversations (apps/app, dashboard/nav.ts).
PLACES_THE_APP_DOES_NOT_HAVE = (
    "Apps page",
    "Agent Activity",
    "Meetings tab",
    "Todos tab",
    "Accounts page",
    "Settings → Accounts",
    "Settings → Connected Accounts",
    "dashboard settings",
    "via the dashboard",
    "connecting in Settings",
    "account in settings",
)


# ── Connected apps ────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("scopes", "told"),
    [
        (f"{SIGN_IN} {CALENDAR}", "google (Calendar connected; Gmail and Drive not connected)"),
        (f"{SIGN_IN} {GMAIL} {DRIVE}", "google (Gmail and Drive connected; Calendar not connected)"),
        (f"{SIGN_IN} {CALENDAR} {GMAIL} {DRIVE}", "google (Calendar, Gmail and Drive connected)"),
        (SIGN_IN, "google (signed in only; Calendar, Gmail and Drive not connected)"),
        (None, "google (signed in only; Calendar, Gmail and Drive not connected)"),
    ],
)
def test_a_google_connection_is_told_by_the_apps_it_covers(scopes, told):
    # given one Google connection with these granted scopes, when the connected apps are put into words
    names = orchestrator._provider_names([{"provider": "google", "scopes": scopes}, {"provider": "notion", "scopes": ""}])
    # then the model reads which of Google's three apps are connected, as the Vault page shows them
    assert names == [told, "notion"]


def test_linkedin_posting_is_allowed_on_the_vault_page():
    (name,) = orchestrator._provider_names([{"provider": "linkedin", "scopes": "openid profile"}])
    assert "press Allow posting on the Vault page" in name


def test_a_reply_to_another_agents_late_answer_is_told_the_same_connected_apps(monkeypatch):
    import asyncio

    from agent import a2a_router
    from services import token_store

    # given an owner with only their calendar connected, and another agent's answer arriving after the turn ended
    told: list[list[str]] = []
    monkeypatch.setattr(token_store, "list_connected_providers", lambda _user_id: [{"provider": "google", "scopes": f"{SIGN_IN} {CALENDAR}"}])
    monkeypatch.setattr(token_store, "is_linkedin_scraped", lambda _user_id: False)
    monkeypatch.setattr(orchestrator, "_build_system_prompt", lambda _user_id, connected, **_kwargs: told.append(connected) or "prompt")
    monkeypatch.setattr(orchestrator, "_get_provider", lambda: type("Model", (), {"chat_with_tools": lambda _self, _messages, _tools: ("Here it is.", [])})())
    monkeypatch.setattr(orchestrator, "_persist_chat_message", lambda *_args, **_kwargs: None)
    monkeypatch.setitem(orchestrator._conversations, "conversation-1", [{"role": "user", "content": "Ask them."}])

    # when the agent writes its reply about that answer
    asyncio.run(a2a_router._autonomous_chat_reply(USER, "conversation-1", "agent-2", "The answer."))

    # then its prompt names Google's apps as an ordinary turn does
    assert told == [["google (Calendar connected; Gmail and Drive not connected)"]]


# ── The prompt ────────────────────────────────────────────────────────


@pytest.fixture
def account(monkeypatch):
    """One owner's account as the prompt builder reads it. Tests change the record and the settings."""
    import agent.persona_manager as persona_manager

    state: dict = {"record": None}
    persona = {"deployed": True, "agent_id": "agent-1", "name": "Dana Park", "description": "Runs pilots.", "capabilities": [], "profile": {}}
    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _user_id: persona)
    monkeypatch.setattr(orchestrator, "_get_user_email", lambda _user_id: None)
    monkeypatch.setattr(registration, "load_record", lambda _user_id: state["record"])
    monkeypatch.setattr(config, "FEATURE_CHAIN_UI", True)
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "https://body.example")
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "key")
    monkeypatch.setattr(config, "AGENTID_LEDGER_ADDRESS", "")
    assert body_client.configured() and not agentid_bind.lane_on()
    return state


def _prompt(connected: list[str], **kwargs) -> str:
    return " ".join(orchestrator._build_system_prompt(USER, connected, time_zone="UTC", **kwargs).split())


def test_the_agent_ranks_none_of_its_work_as_its_main_job(account):
    prompt = _prompt([])
    assert "PRIMARY" not in prompt and "SECONDARY" not in prompt
    assert "never call one of them your main job" in prompt


def test_the_agent_offers_only_connected_apps_and_names_the_vault_page_for_the_rest(account):
    # given an owner who connected only their calendar
    connected = orchestrator._provider_names([{"provider": "google", "scopes": f"{SIGN_IN} {CALENDAR}"}])
    prompt = _prompt(connected)
    # then the model reads which apps those are, that the tool list is no guide, and where the others are connected
    assert "these accounts connected: google (Calendar connected; Gmail and Drive not connected)" in prompt
    assert "The tool list further down does not" in prompt
    assert 'The "google" entry above says which of the three are connected. Offer only those.' in prompt
    assert "name the apps that are not connected and say they can be connected on the Vault page" in prompt


@pytest.mark.parametrize("mode", [{}, {"is_external": True, "sender_agent_id": "agent-2"}])
def test_the_prompt_names_no_place_the_app_does_not_have(account, mode):
    prompt = _prompt(orchestrator._provider_names([{"provider": "linkedin", "scopes": "openid profile"}]), **mode)
    assert [place for place in PLACES_THE_APP_DOES_NOT_HAVE if place in prompt] == []


def test_no_tool_text_names_a_place_the_app_does_not_have():
    # Tool results and hints are read back to people by the model, so they are held to the same names.
    sources = [API_ROOT / "agent" / "orchestrator.py", API_ROOT / "mcp" / "server.py", *sorted((API_ROOT / "mcp" / "tools").rglob("*.py"))]
    found = [
        f"{source.relative_to(API_ROOT)}: {place}"
        for source in sources
        for place in PLACES_THE_APP_DOES_NOT_HAVE
        if place in source.read_text(encoding="utf-8")
    ]
    assert found == []


# ── A page, a mail address and a computer of its own ──────────────────


@pytest.mark.parametrize("record", [None, {"status": "key_bound"}])
def test_before_proof_the_agent_is_told_it_has_no_page_mail_or_computer_and_what_proof_opens(account, record):
    # given an owner who has not proved ownership on Concordium
    account["record"] = record
    standing = orchestrator._owner_standing(USER)
    # then the model reads what the proof opens and where it is done, and that it has none of the three until then
    assert "Settings, Verified owner" in standing
    assert "is what lets you have a page, a mail address and a computer of your own" in standing
    assert "what makes other people's agents accept you" in standing
    assert "Until that proof is complete you have none of those three" in standing
    assert "never offer them, whichever tools are listed further down" in standing
    assert "No verified owner stands behind you yet" in standing


@pytest.mark.parametrize("record", [{"status": "pinned"}, {"status": "registered"}])
def test_with_proof_the_agent_is_not_told_it_has_what_only_the_body_knows(account, record):
    # given an owner whose entry is on chain, who may or may not have set an agent up
    account["record"] = record
    standing = orchestrator._owner_standing(USER)
    # then the model reads what the proof opens, and that it cannot tell whether the three are set up
    assert "is what lets you have a page, a mail address and a computer of your own" in standing
    assert "you cannot tell from here" in standing and "the Your agent page" in standing
    assert "Say you have one only after a tool in this conversation has shown it" in standing
    assert "you have none of those three" not in standing


def test_while_another_proof_lane_is_on_nobody_is_told_they_have_none(account, monkeypatch):
    # given the Agent ID lane, which lifts an owner to verified without an entry on Concordium
    monkeypatch.setattr(agentid_bind, "lane_on", lambda: True)
    standing = orchestrator._owner_standing(USER)
    assert "you cannot tell from here" in standing
    assert "you have none of those three" not in standing


@pytest.mark.parametrize("record", [None, {"status": "pinned"}, {"status": "revoked"}])
def test_where_no_agent_can_have_them_the_agent_offers_none(account, monkeypatch, record):
    # given a deployment with no agents' body, or an agent switched off for good
    account["record"] = record
    if record is None or record["status"] == "pinned":
        monkeypatch.setattr(config, "AGENTS_BODY_URL", "")
    standing = orchestrator._owner_standing(USER)
    # then the model is told to offer nothing of its own, and nothing about what a proof would open here
    assert "Do not say you have a page, a mail address or a computer of your own, and do not offer one" in standing
    assert "is what lets you have" not in standing


def test_with_the_chain_screens_off_or_the_record_unreadable_the_agent_offers_none(account, monkeypatch):
    def away(_user_id):
        raise RuntimeError("database is away")

    monkeypatch.setattr(registration, "load_record", away)
    unreadable = orchestrator._owner_standing(USER)
    monkeypatch.setattr(config, "FEATURE_CHAIN_UI", False)
    chain_off = orchestrator._owner_standing(USER)
    for standing in (unreadable, chain_off):
        assert "Do not say you have a page, a mail address or a computer of your own, and do not offer one" in standing
    assert "Concordium" not in chain_off


def test_the_owner_standing_is_in_the_prompt_the_agent_answers_its_owner_with(account):
    prompt = _prompt([])
    assert "Until that proof is complete you have none of those three" in prompt
    assert '"Whether a verified owner stands behind you" above says what you may say about those' in prompt
