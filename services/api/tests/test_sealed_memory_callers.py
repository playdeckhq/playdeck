"""The brief, nudges, proactive loop, twin tools, intros and Playbook read sealed memory, and go on without it."""

import asyncio
import importlib

import config
from unittest.mock import MagicMock

import pytest

from agent import sealed_memory

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"


def _fact(fact: str, predicate: str = "", value: str = "", source: str = "chat", score: float | None = 0.8) -> dict:
    return {
        "id": fact, "fact": fact, "sha256": "", "created_at": None, "updated_at": None,
        "score": score, "source": source, "predicate": predicate, "value": value,
    }


@pytest.fixture
def memory(monkeypatch):
    """Sealed memory that is set up and answers every recall with `memory.facts`; the calls land in `memory.calls`."""
    state = MagicMock()
    state.facts = []
    state.calls = []

    def recall(user_id, query, limit=10, threshold=0.1):
        state.calls.append((user_id, query, limit, threshold))
        return state.facts[:limit]

    monkeypatch.setattr(sealed_memory, "available", lambda: True)
    monkeypatch.setattr(sealed_memory, "recall", recall)
    monkeypatch.setattr(sealed_memory, "everything", lambda user_id, limit=200: state.facts[:limit])
    return state


def _quiet_brief(monkeypatch, daily_brief, events):
    async def today(*_args):
        return events

    async def nothing(*_args):
        return []

    monkeypatch.setattr(daily_brief, "_fetch_today_events", today)
    monkeypatch.setattr(daily_brief, "_get_pending_actions", nothing)
    monkeypatch.setattr(daily_brief, "_get_todos", nothing)


# ── Morning brief ────────────────────────────────────────────────────


def test_the_brief_shows_recalled_facts(monkeypatch, memory):
    daily_brief = importlib.import_module("agent.daily_brief")
    _quiet_brief(monkeypatch, daily_brief, [{"title": "Call with Clara", "start": "3:00 PM", "participants": ["Clara"]}])
    memory.facts = [_fact("Clara is the cofounder of Lumen"), _fact("Building Playdeck", "is_building", "Playdeck")]

    brief = asyncio.run(daily_brief.generate_morning_brief(USER, "UTC"))

    assert "  - *Clara*: Clara is the cofounder of Lumen" in brief
    assert "### What I remember\n- Clara is the cofounder of Lumen\n- Building Playdeck" in brief
    person_call = next(call for call in memory.calls if call[1] == "Clara")
    assert person_call == (USER, "Clara", 1, daily_brief.PERSON_THRESHOLD)


def test_the_brief_goes_out_without_memory_when_recall_fails(monkeypatch, memory):
    daily_brief = importlib.import_module("agent.daily_brief")
    _quiet_brief(monkeypatch, daily_brief, [{"title": "Call with Clara", "start": "3:00 PM", "participants": ["Clara"]}])

    def broken(*_args):
        raise ConnectionError("model endpoint down")

    monkeypatch.setattr(sealed_memory, "recall", broken)

    brief = asyncio.run(daily_brief.generate_morning_brief(USER, "UTC"))

    assert "Call with Clara" in brief
    assert "What I remember" not in brief


def test_the_brief_does_not_ask_memory_that_is_not_set_up(monkeypatch):
    daily_brief = importlib.import_module("agent.daily_brief")
    _quiet_brief(monkeypatch, daily_brief, [])
    monkeypatch.setattr(sealed_memory, "available", lambda: False)
    monkeypatch.setattr(sealed_memory, "recall", lambda *_args: pytest.fail("sealed memory was asked"))

    assert asyncio.run(daily_brief.generate_morning_brief(USER, "UTC")) is None


# ── Midday nudges ────────────────────────────────────────────────────


def test_two_locations_are_a_conflict_and_many_skills_are_not(monkeypatch, memory):
    nudge_engine = importlib.import_module("agent.nudge_engine")
    memory.facts = [
        _fact("Based in Berlin", "is_located_in", "Berlin", "linkedin"),
        _fact("Based in Lisbon", "is_located_in", "Lisbon", "linkedin"),
        _fact("Based in lisbon", "is_located_in", "lisbon", "linkedin"),
        _fact("Skilled in Rust", "has_skill", "Rust", "github"),
        _fact("Skilled in Go", "has_skill", "Go", "github"),
        _fact("Vegetarian"),
    ]

    nudges = asyncio.run(nudge_engine._check_memory_contradictions(USER))

    assert len(nudges) == 1
    assert nudges[0]["title"] == "Conflicting info: location"
    assert "- Based in Berlin\n- Based in Lisbon\n" in nudges[0]["body"]


def test_no_conflict_check_without_sealed_memory(monkeypatch):
    nudge_engine = importlib.import_module("agent.nudge_engine")
    monkeypatch.setattr(sealed_memory, "available", lambda: False)
    monkeypatch.setattr(sealed_memory, "everything", lambda *_args: pytest.fail("sealed memory was asked"))

    assert asyncio.run(nudge_engine._check_memory_contradictions(USER)) == []


def test_a_memory_read_that_fails_is_no_nudge(monkeypatch, memory):
    nudge_engine = importlib.import_module("agent.nudge_engine")

    def broken(*_args):
        raise ConnectionError("database down")

    monkeypatch.setattr(sealed_memory, "everything", broken)

    assert asyncio.run(nudge_engine._check_memory_contradictions(USER)) == []


# ── Proactive loop ───────────────────────────────────────────────────


@pytest.mark.parametrize("ready", [True, False])
def test_the_proactive_loop_runs_only_with_sealed_memory(monkeypatch, ready):
    proactive_loop = importlib.import_module("agent.proactive_loop")
    monkeypatch.setattr(sealed_memory, "available", lambda: ready)
    monkeypatch.setattr(config, "PROACTIVE_LOOP_ENABLED", True)
    ran: list[bool] = []

    async def one_pass(self):
        ran.append(True)

    monkeypatch.setattr(proactive_loop.ProactiveAgent, "_run_loop", one_pass)

    async def start_and_settle():
        agent = proactive_loop.ProactiveAgent()
        await agent.start()
        if agent._task is not None:
            await agent._task
        return agent

    agent = asyncio.run(start_and_settle())

    assert (agent._task is not None) is ready
    assert ran == ([True] if ready else [])


# ── Twin tools ───────────────────────────────────────────────────────


def test_answer_like_me_answers_from_recalled_facts(monkeypatch, memory):
    digital_twin = importlib.import_module("agent.digital_twin")
    memory.facts = [_fact("Prefers meetings before noon")]
    prompts: list[str] = []

    async def no_style(_user_id):
        return {"confidence": 0.0}

    async def synthesize(_user_id, prompt, _conversation_id=None):
        prompts.append(prompt)
        return "Mornings."

    monkeypatch.setattr(digital_twin, "_load_style_profile", no_style)
    monkeypatch.setattr(digital_twin, "_run_synthesis_prompt", synthesize)

    assert asyncio.run(digital_twin.answer_like_me(USER, "When do I like meetings?")) == "Mornings."
    assert "- Prefers meetings before noon" in prompts[0]


def test_answer_like_me_says_so_without_sealed_memory(monkeypatch):
    digital_twin = importlib.import_module("agent.digital_twin")
    monkeypatch.setattr(sealed_memory, "available", lambda: False)

    answer = asyncio.run(digital_twin.answer_like_me(USER, "When do I like meetings?"))

    assert "not set up" in answer
    assert "MEMORY" not in answer


def test_the_public_profile_shows_only_what_apps_taught(monkeypatch, memory):
    digital_twin = importlib.import_module("agent.digital_twin")
    memory.facts = [
        _fact("Has a peanut allergy"),
        _fact("Interested in zero-knowledge proofs", "is_learning", "zero-knowledge proofs", "twitter"),
        _fact("Skilled in Rust", "has_skill", "Rust", "github"),
    ]

    async def no_style(_user_id):
        return {"confidence": 0.0}

    monkeypatch.setattr(digital_twin, "_load_style_profile", no_style)
    monkeypatch.setattr("agent.persona_manager.get_persona_status", lambda _user_id: {"name": "Ada", "profile": {}})

    profile = asyncio.run(digital_twin.generate_public_profile(USER))

    assert profile["top_facts"] == ["Interested in zero-knowledge proofs", "Skilled in Rust"]
    assert profile["interests"] == ["zero-knowledge proofs"]


def test_the_deep_dive_groups_facts_and_flags_only_real_conflicts(monkeypatch, memory):
    twin = importlib.import_module("mcp.tools.twin")
    memory.facts = [
        _fact("Skilled in Rust", "has_skill", "Rust", "github"),
        _fact("Skilled in Go", "has_skill", "Go", "github"),
        _fact("CTO at Acme", "is_affiliated_with", "CTO at Acme", "linkedin"),
        _fact("Founder at Lumen", "is_affiliated_with", "Founder at Lumen", "linkedin"),
        _fact("Wants to ship before Christmas"),
    ]

    text = asyncio.run(twin.what_do_i_really_know_about(USER, "work"))

    assert "### ⚡ Skills\n- Rust\n- Go\n" in text
    assert f"### {twin.TOLD_ME_LABEL}\n- Wants to ship before Christmas\n" in text
    assert '- **current role**: "CTO at Acme" vs "Founder at Lumen"' in text
    assert "Skills**" not in text
    assert "*Total facts on this topic: 5*" in text
    assert memory.calls == [(USER, "work", 30, 0.3)]


def test_twin_tools_say_so_without_sealed_memory(monkeypatch):
    twin = importlib.import_module("mcp.tools.twin")
    monkeypatch.setattr(sealed_memory, "available", lambda: False)

    for reply in (
        asyncio.run(twin.answer_like_me(USER, "What am I working on?")),
        asyncio.run(twin.delegate_to_my_persona(USER, "Draft an update")),
        asyncio.run(twin.what_do_i_really_know_about(USER, "work")),
    ):
        assert "not set up" in reply
        assert "MEMORY" not in reply


# ── Network intros ───────────────────────────────────────────────────


def test_a_remembered_mention_raises_trust_by_its_closeness(monkeypatch, memory):
    network_intros = importlib.import_module("agent.network_intros")
    memory.facts = [_fact("Met Clara at ETHDenver", score=0.8)]

    async def none(*_args):
        return "none"

    async def no_shared(*_args):
        return []

    monkeypatch.setattr(network_intros, "_check_connection", none)
    monkeypatch.setattr(network_intros, "_find_shared_connections", no_shared)

    score = asyncio.run(network_intros._score_candidate(USER, "agent-clara", "zk", 3, "Clara", "zk researcher"))

    assert score["trust_bonus"] == 0.12
    assert memory.calls == [(USER, "Clara zk researcher", 1, network_intros.MENTION_THRESHOLD)]


def test_no_trust_bonus_when_recall_fails(monkeypatch, memory):
    network_intros = importlib.import_module("agent.network_intros")

    def broken(*_args):
        raise ConnectionError("model endpoint down")

    async def none(*_args):
        return "none"

    async def no_shared(*_args):
        return []

    monkeypatch.setattr(sealed_memory, "recall", broken)
    monkeypatch.setattr(network_intros, "_check_connection", none)
    monkeypatch.setattr(network_intros, "_find_shared_connections", no_shared)

    score = asyncio.run(network_intros._score_candidate(USER, "agent-clara", "zk", 3, "Clara", "zk researcher"))

    assert score["trust_bonus"] == 0.0
    assert score["relevance"] == 1.0


# ── Playbook ─────────────────────────────────────────────────────────


def test_saving_the_playbook_writes_nothing_to_sealed_memory(monkeypatch, memory):
    persona_manager = importlib.import_module("agent.persona_manager")
    database = MagicMock()
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)
    monkeypatch.setattr(persona_manager, "get_persona_status", lambda _user_id: {"deployed": True})
    for name in ("learn", "learn_summary", "remember", "remember_chat"):
        monkeypatch.setattr(sealed_memory, name, lambda *_args, **_kwargs: pytest.fail("sealed memory was written"))

    result = persona_manager.save_brief_content(USER, "Building Playdeck for the Concordium hackathon. " * 3)

    assert result["success"] is True
    database.table.assert_called_once_with("persona_agents")


def test_the_proactive_loop_stays_off_until_switched_on(monkeypatch):
    proactive_loop = importlib.import_module("agent.proactive_loop")
    monkeypatch.setattr(sealed_memory, "available", lambda: True)
    monkeypatch.setattr(config, "PROACTIVE_LOOP_ENABLED", False)
    agent = proactive_loop.ProactiveAgent()
    asyncio.run(agent.start())
    assert agent._task is None
