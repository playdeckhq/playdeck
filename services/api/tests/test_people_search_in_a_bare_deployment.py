"""People search in a deployment that stands alone: no registry, no card directory, no contact database.

That is how the hosted app runs (infra/cloudflare/api/wrangler.jsonc). A source that is not there is not a
failure, and the person asking should never hear of it.
"""

import asyncio

import pytest

from agent import network_intros, orchestrator
from mcp import server
from mcp.tools import people_discovery as discovery
from mcp.tools import playdeck_network as network
from mcp.tools import playdeck_services as services

CLARA = {"name": "Clara", "agent_id": "clara", "description": "Rust engineer in Lisbon", "avatar_url": None}
ASKER = {"name": "Sam", "agent_id": "me", "description": "Rust engineer", "avatar_url": None}
CONTACT_DATABASE_TOOLS = {
    "search_people_database", "search_companies_database", "list_people_at_company", "get_email_for_person",
    "get_phone_for_person", "identify_person_by_email", "list_people_filter_values", "get_suggested_people",
}


def _no_call(*args, **kwargs):
    raise AssertionError(f"nothing stands at the other end, so nothing may be called: {args!r}")


@pytest.fixture
def bare(monkeypatch):
    for name in ("PLAYDECK_REGISTRY_URL", "PLAYDECK_DEPLOYER_URL", "CARDS_API_BASE_URL",
                 "QUICKENRICH_BASE_URL", "QUICKENRICH_API_KEY"):
        monkeypatch.setattr(network.config, name, "")
    monkeypatch.setattr(network, "_get_avatar_map", lambda: {})
    monkeypatch.setattr(network, "_caller_agent_id", lambda user_id: "me" if user_id else "")
    monkeypatch.setattr(network.requests, "post", _no_call)
    monkeypatch.setattr(network.requests, "get", _no_call)
    # The deployer's list is kept for a minute; another test may have filled it.
    network._DEPLOYER_CACHE.clear()


def test_without_a_registry_the_members_here_are_the_network(bare, monkeypatch):
    monkeypatch.setattr(network, "_local_persona_fallback", lambda query, top_k, avatars: [dict(CLARA), dict(ASKER)])

    found = network.search_playdeck_personas("rust engineer", user_id="u")

    assert found["status"] == "success"
    assert [row["agent_id"] for row in found["results"]] == ["clara"]


def test_nobody_matching_is_an_empty_answer_not_a_failure(bare, monkeypatch):
    monkeypatch.setattr(network, "_local_persona_fallback", lambda query, top_k, avatars: [])

    found = network.search_playdeck_personas("rust engineer", user_id="u")

    assert (found["status"], found["count"], found["results"]) == ("success", 0, [])


def test_the_wider_search_reads_the_members_here_too(bare, monkeypatch):
    monkeypatch.setattr(network, "_local_persona_fallback", lambda query, top_k, avatars: [dict(CLARA)])

    for kind in ("any", "agent", "persona"):
        found = network.search_playdeck_network("rust engineer", kind=kind, user_id="u")
        assert found["status"] == "success", kind
        assert [(row["entity_id"], row["kind"]) for row in found["results"]] == [("clara", "persona")], kind

    services = network.search_playdeck_network("translation", kind="service", user_id="u")
    assert (services["status"], services["count"]) == ("success", 0)


def test_the_people_page_search_asks_no_registry(bare, monkeypatch):
    assert network._discover_registry("rust", 5, {}) == []
    assert network._call_registry_search("rust", "persona", 5) == ([], None)
    assert network._deployer_running_entities() == []


def test_the_service_search_lists_nothing_and_fails_nothing(bare, monkeypatch):
    monkeypatch.setattr(services.requests, "post", _no_call)

    found = services.search_playdeck_services("currency converter")

    assert (found["status"], found["count"], found["results"]) == ("success", 0, [])


def test_discovery_skips_the_sources_that_are_not_here(bare, monkeypatch):
    monkeypatch.setattr(discovery, "search_playdeck_personas", lambda *a, **k: {"status": "success", "results": []})
    monkeypatch.setattr(discovery.requests, "get", _no_call)
    monkeypatch.setattr(discovery, "search_people_database", _no_call)

    found = discovery.discover_people("u", "rust engineer", {"titles": ["Rust engineer"]})

    assert found["playdeck_network"]["status"] == "success"
    for source in ("playdeck_cards", "external_prospects"):
        assert found[source]["status"] == "skipped", source
        assert "say nothing" in found[source]["reason"], source


def test_the_model_is_told_which_sources_to_stay_silent_about(bare, monkeypatch):
    hint = orchestrator._absent_people_sources_hint()
    assert "Playdeck Cards" in hint and "contact database" in hint
    assert "Never name" in hint

    monkeypatch.setattr(network.config, "CARDS_API_BASE_URL", "https://cards-api.example")
    monkeypatch.setattr(network.config, "QUICKENRICH_BASE_URL", "https://contacts.example")
    monkeypatch.setattr(network.config, "QUICKENRICH_API_KEY", "test-key")
    assert orchestrator._absent_people_sources_hint() == ""


def test_contact_database_tools_are_offered_only_where_there_is_one(bare, monkeypatch):
    offered = set(server.create_mcp_server().list_tools())
    assert "discover_people" in offered
    assert not (CONTACT_DATABASE_TOOLS & offered)

    monkeypatch.setattr(network.config, "QUICKENRICH_BASE_URL", "https://contacts.example")
    monkeypatch.setattr(network.config, "QUICKENRICH_API_KEY", "test-key")
    assert CONTACT_DATABASE_TOOLS <= set(server.create_mcp_server().list_tools())


def test_an_introduction_never_offers_the_asker_themself(monkeypatch):
    asked = {}

    def members(query, top_k=5, user_id="", **rest):
        asked["user_id"] = user_id
        return {"status": "success", "results": [dict(CLARA)]}

    monkeypatch.setattr(network, "search_playdeck_personas", members)

    rows = asyncio.run(network_intros._search_network_personas("rust", top_k=5, user_id="u"))

    # The search leaves the asker out only when it is told who asks, and everything after it reads entity_id.
    assert asked["user_id"] == "u"
    assert [row["entity_id"] for row in rows] == ["clara"]
