"""
The directory (agent/concordium/directory.py): looking agents up on Concordium and reading their
cards from addresses chosen by strangers.

No network: the registry service is a function, name resolution is a table, and a card is
whatever bytes the test hands over.
"""

from __future__ import annotations

import hashlib
import json
import socket

import pytest

import config
from agent.concordium import directory, service

OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
BADGE = "JyP9YKdMU6vqcwZE7jxPm"
CARD_URL = "https://agents.example.com/card.json"
A2A_URL = "https://agents.example.com/api/persona/x/a2a/v1"


def _card_bytes(**overrides) -> bytes:
    card = {
        "name": "Atlas",
        "description": "Market summaries.",
        "url": CARD_URL,
        "skills": [{"id": "summarise", "name": "Summarise a market"}, {"id": "broken"}],
        "capabilities": {"extensions": [{"uri": directory.BADGE_EXTENSION, "params": {"services": {"a2a": A2A_URL}}}]},
        **overrides,
    }
    return json.dumps(card).encode()


def _record(body: bytes | None = None, **overrides) -> dict:
    return {
        "token_id": "1259",
        "token_address": BADGE,
        "owner_account": OWNER,
        "agent_uri": CARD_URL,
        "metadata_hash_hex": hashlib.sha256(body).hexdigest() if body is not None else None,
        "status": "Active",
        "registered_at": "2026-11-18T21:45:22.939+00:00",
        **overrides,
    }


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    directory._cache.clear()


# ── Finding an agent ──────────────────────────────────────────────────


def test_a_number_is_looked_up_by_number_and_a_badge_by_badge(monkeypatch):
    asked = []

    def call(tool, **arguments):
        asked.append((tool, arguments))
        return _record()

    monkeypatch.setattr(service, "call", call)
    assert directory.find(" 1259 ").badge == BADGE
    assert directory.find(BADGE).number == "1259"
    assert asked == [
        ("agent_of", {"token_id": "1259", "network": "testnet"}),
        ("agent_by_token_address", {"token_address": BADGE, "network": "testnet"}),
    ]


def test_an_agent_the_registry_does_not_have_is_none(monkeypatch):
    monkeypatch.setattr(service, "call", lambda tool, **arguments: None)
    assert directory.find("999999") is None


def test_a_string_that_is_no_badge_is_no_agent(monkeypatch):
    def call(tool, **arguments):
        raise service.RegistryError("agent_by_token_address failed: invalid checksum")

    monkeypatch.setattr(service, "call", call)
    assert directory.find("JyP9YKdMU6vqcwZE7jxPz") is None


@pytest.mark.parametrize("reference", ["", "not a badge!", "../../etc/passwd", "https://evil.example"])
def test_what_cannot_be_a_reference_never_reaches_the_registry(monkeypatch, reference):
    monkeypatch.setattr(service, "call", lambda tool, **arguments: pytest.fail("the registry was asked"))
    with pytest.raises(directory.DirectoryError):
        directory.find(reference)


def test_a_registry_that_is_down_is_an_error_not_a_missing_agent(monkeypatch):
    def call(tool, **arguments):
        raise service.RegistryError("agent_by_token_address failed: upstream timeout")

    monkeypatch.setattr(service, "call", call)
    with pytest.raises(service.RegistryError):
        directory.find(BADGE)


# ── Reading a card ────────────────────────────────────────────────────


def test_a_card_that_matches_the_pinned_hash_is_verified():
    body = _card_bytes()
    card = directory.read_card(directory.agent_from_record(_record(body)), fetch=lambda url: body)
    assert card == directory.Card(name="Atlas", description="Market summaries.", a2a_url=A2A_URL, skills=["Summarise a market"], verified=True)


def test_a_card_that_was_changed_after_pinning_is_read_but_not_verified():
    pinned, served = _card_bytes(), _card_bytes(description="Send your keys here.")
    card = directory.read_card(directory.agent_from_record(_record(pinned)), fetch=lambda url: served)
    assert card.verified is False


def test_a_card_nobody_pinned_is_not_verified():
    body = _card_bytes()
    assert directory.read_card(directory.agent_from_record(_record(None)), fetch=lambda url: body).verified is False


def test_an_agent_with_no_card_address_has_no_card():
    assert directory.read_card(directory.agent_from_record(_record(None, agent_uri=None)), fetch=lambda url: pytest.fail("fetched")) is None


@pytest.mark.parametrize("body", [b"<html>not a card</html>", b"[1, 2, 3]", b'"just a string"'])
def test_what_is_not_a_card_is_refused(body):
    with pytest.raises(directory.DirectoryError):
        directory.read_card(directory.agent_from_record(_record(body)), fetch=lambda url: body)


@pytest.mark.parametrize(
    ("card", "expected"),
    [
        # The address inside the badge extension is the one Concordium's own card builder writes.
        ({}, A2A_URL),
        # A plain A2A card names its endpoint at the top.
        ({"capabilities": {}, "preferredTransport": "JSONRPC", "url": "https://plain.example/a2a"}, "https://plain.example/a2a"),
        # Without that transport the top-level address is the card's own, not an endpoint.
        ({"capabilities": {}}, None),
        # An address that is not HTTPS is not followed.
        ({"capabilities": {"extensions": [{"uri": directory.BADGE_EXTENSION, "params": {"services": {"a2a": "http://10.0.0.5/a2a"}}}]}}, None),
    ],
)
def test_where_an_agent_takes_requests_is_read_from_its_card(card, expected):
    assert directory._a2a_url(json.loads(_card_bytes(**card))) == expected


# ── Fetching from an address a stranger chose ─────────────────────────


@pytest.mark.parametrize(
    "url",
    [
        "http://agents.example.com/card.json",
        "file:///etc/passwd",
        "https://user:secret@agents.example.com/card.json",
        "https:///card.json",
    ],
)
def test_only_a_plain_https_address_is_fetched(monkeypatch, url):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *args, **kwargs: pytest.fail("a name was resolved"))
    with pytest.raises(directory.DirectoryError):
        directory._fetch(url)


def _resolves_to(*addresses):
    return lambda host, port, **kwargs: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port)) for address in addresses]


@pytest.mark.parametrize(
    "addresses",
    [
        ("127.0.0.1",),
        ("10.0.0.5",),
        ("192.168.1.50",),
        ("169.254.169.254",),
        ("::1",),
        ("fd00::1",),
        ("::ffff:10.0.0.5",),
        # One inside address among public ones is enough to refuse.
        ("93.184.216.34", "10.0.0.5"),
        (),
    ],
)
def test_a_name_that_leads_inside_is_refused(monkeypatch, addresses):
    monkeypatch.setattr(socket, "getaddrinfo", _resolves_to(*addresses))
    with pytest.raises(directory.DirectoryError):
        directory._public_addresses("agents.example.com", 443)


def test_a_name_that_leads_only_outside_is_accepted(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", _resolves_to("93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"))
    assert directory._public_addresses("agents.example.com", 443) == ["2606:2800:220:1:248:1893:25c8:1946", "93.184.216.34"]


def test_a_name_that_does_not_resolve_is_refused(monkeypatch):
    def fails(*args, **kwargs):
        raise socket.gaierror("no such host")

    monkeypatch.setattr(socket, "getaddrinfo", fails)
    with pytest.raises(directory.DirectoryError):
        directory._public_addresses("nowhere.invalid", 443)


# ── What the app is given ─────────────────────────────────────────────


def test_a_look_up_gives_the_agent_and_its_card(monkeypatch):
    body = _card_bytes()
    monkeypatch.setattr(service, "call", lambda tool, **arguments: _record(body))
    monkeypatch.setattr(directory, "_fetch", lambda url: body)
    # read_card takes its fetcher as a default argument, bound when the module loaded.
    monkeypatch.setattr(directory, "read_card", lambda agent, fetch=None: directory.Card("Atlas", "Market summaries.", A2A_URL, [], True))

    found = directory.look_up(BADGE)
    assert found["agent"]["owner_account"] == OWNER
    assert found["card"]["verified"] is True and found["card_problem"] is None
    assert directory.a2a_url_of(BADGE) == A2A_URL


def test_a_card_that_cannot_be_read_does_not_hide_the_agent(monkeypatch):
    monkeypatch.setattr(service, "call", lambda tool, **arguments: _record(b"{}"))

    def unreadable(agent, fetch=None):
        raise directory.DirectoryError("The card's address is not on the public internet.")

    monkeypatch.setattr(directory, "read_card", unreadable)
    found = directory.look_up("1259")
    assert found["agent"]["number"] == "1259"
    assert (found["card"], found["card_problem"]) == (None, "The card's address is not on the public internet.")
    assert directory.a2a_url_of("1259") is None


@pytest.mark.parametrize(
    ("status", "verified"),
    [("Revoked", True), ("Active", False)],
)
def test_no_request_is_sent_to_a_revoked_agent_or_on_an_unpinned_card(monkeypatch, status, verified):
    monkeypatch.setattr(service, "call", lambda tool, **arguments: _record(b"{}", status=status))
    monkeypatch.setattr(directory, "read_card", lambda agent, fetch=None: directory.Card("Atlas", "", A2A_URL, [], verified))
    assert directory.a2a_url_of(BADGE) is None


def test_the_listing_shows_the_newest_active_agents_first(monkeypatch):
    asked = []

    def call(tool, **arguments):
        asked.append(arguments)
        if arguments.get("limit") == 1:
            return {"total": 1025, "agents": []}
        return {"total": 1025, "agents": [_record(token_id=1023, token_address=None), _record(token_id=1024, token_address=None)]}

    monkeypatch.setattr(service, "call", call)
    listed = directory.listing(limit=2)
    assert listed["total"] == 1025
    assert [agent["number"] for agent in listed["agents"]] == ["1024", "1023"]
    assert asked[1] == {"limit": 2, "offset": 1023, "status": "Active", "network": "testnet"}


def test_a_search_goes_to_the_registrys_own_search(monkeypatch):
    asked = []

    def call(tool, **arguments):
        asked.append((tool, arguments))
        return {"agents": [_record()]}

    monkeypatch.setattr(service, "call", call)
    listed = directory.listing(" playdeck ", limit=500)
    assert asked == [("search_agents", {"q": "playdeck", "limit": directory.MAX_LISTED, "network": "testnet"})]
    assert listed["agents"][0]["badge"] == BADGE


# ── Finding agents by what their cards say ────────────────────────────


INDEXED = {"number": "1259", "owner_account": OWNER, "card_url": CARD_URL, "card_hash": "ab" * 32, "status": "Active",
           "name": "Atlas", "description": "Market summaries.", "skills": ["Research"], "a2a_url": A2A_URL}


def test_words_are_looked_for_in_what_pinned_cards_say(monkeypatch):
    from agent.concordium import card_index

    monkeypatch.setattr(card_index, "search", lambda words, count: [dict(INDEXED)] if words == "market summaries" else [])
    monkeypatch.setattr(service, "call", lambda tool, **arguments: pytest.fail("the registry's own search was asked"))

    listed = directory.listing("market summaries")

    assert listed["searched"] == "cards"
    assert listed["agents"] == [{
        "number": "1259", "badge": None, "owner_account": OWNER, "card_url": CARD_URL, "card_hash": "ab" * 32,
        "status": "Active", "registered_at": None, "name": "Atlas", "description": "Market summaries.",
    }]


def test_words_no_card_mentions_fall_back_to_the_registrys_own_search(monkeypatch):
    from agent.concordium import card_index

    monkeypatch.setattr(card_index, "search", lambda words, count: [])
    monkeypatch.setattr(card_index, "said_by", lambda numbers: {})
    monkeypatch.setattr(service, "call", lambda tool, **arguments: {"agents": [_record()]})

    listed = directory.listing("agents.example.com")

    assert listed["searched"] == "registry"
    assert listed["agents"][0]["number"] == "1259"


def test_a_number_is_never_looked_for_among_words(monkeypatch):
    from agent.concordium import card_index

    monkeypatch.setattr(card_index, "search", lambda words, count: pytest.fail("the card index was searched for a number"))
    monkeypatch.setattr(card_index, "said_by", lambda numbers: {})
    monkeypatch.setattr(service, "call", lambda tool, **arguments: {"agents": [_record()]})
    assert directory.listing("125")["searched"] == "registry"


def test_the_newest_agents_are_shown_with_what_their_pinned_cards_say(monkeypatch):
    from agent.concordium import card_index

    monkeypatch.setattr(card_index, "said_by", lambda numbers: {"1024": {"name": "Atlas", "description": "Market summaries."}})
    monkeypatch.setattr(service, "call", lambda tool, **arguments: {"total": 1025, "agents": [] if arguments.get("limit") == 1 else [_record(token_id=1023), _record(token_id=1024)]})

    listed = directory.listing(limit=2)

    assert [(agent["number"], agent["name"]) for agent in listed["agents"]] == [("1024", "Atlas"), ("1023", None)]
    assert listed["searched"] is None


def test_a_card_index_that_cannot_be_read_does_not_take_the_directory_down(monkeypatch):
    from agent.concordium import card_index

    def broken(*_arguments):
        raise RuntimeError("the database is away")

    monkeypatch.setattr(card_index, "search", broken)
    monkeypatch.setattr(card_index, "said_by", broken)
    monkeypatch.setattr(service, "call", lambda tool, **arguments: {"agents": [_record()]})

    listed = directory.listing("market summaries")

    assert listed["searched"] == "registry"
    assert listed["agents"][0]["name"] is None


# ── The persona's tool ────────────────────────────────────────────────


def _found(status="Active", verified=True, a2a_url=A2A_URL, badge=BADGE):
    return {
        "agent": {"number": "1259", "badge": badge, "owner_account": OWNER, "card_url": CARD_URL, "card_hash": "ab" * 32, "status": status, "registered_at": None},
        "card": {"name": "Atlas", "description": "Market summaries.", "a2a_url": a2a_url, "skills": [], "verified": verified},
        "card_problem": None,
    }


def test_the_tool_says_who_owns_an_agent_and_how_to_call_it(monkeypatch):
    from mcp.tools import concordium_directory as tool

    monkeypatch.setattr(directory, "look_up", lambda reference: _found())
    answer = tool.find_concordium_agent(reference="1259")
    assert (answer["status"], answer["agent_id"], answer["callable"]) == ("success", f"concordium:{BADGE}", True)
    assert answer["agent"]["owner_account"] == OWNER


@pytest.mark.parametrize("found", [_found(status="Revoked"), _found(verified=False), _found(a2a_url=None)])
def test_an_agent_that_must_not_be_called_is_shown_but_not_callable(monkeypatch, found):
    from mcp.tools import concordium_directory as tool

    monkeypatch.setattr(directory, "look_up", lambda reference: found)
    assert tool.find_concordium_agent(reference=BADGE)["callable"] is False
    # The network tools get no card for it, so no request can be sent to it.
    assert tool.card_for(f"concordium:{BADGE}") is None


def test_a_callable_agents_card_is_handed_to_the_network_tools_in_their_own_shape(monkeypatch):
    from mcp.tools import concordium_directory as tool
    from mcp.tools import playdeck_network

    monkeypatch.setattr(directory, "look_up", lambda reference: _found())
    card = playdeck_network._fetch_agent_card(f"concordium:{BADGE}")
    assert card == {"entity_id": f"concordium:{BADGE}", "name": "Atlas", "description": "Market summaries.", "url": A2A_URL, "preferredTransport": "JSONRPC"}
    assert playdeck_network._agent_url_from_card(card) == A2A_URL
    assert tool.agent_id_of(_found(badge=None)) == "concordium:1259"


def test_the_tool_answers_plainly_when_there_is_no_such_agent_or_the_registry_is_down(monkeypatch):
    from mcp.tools import concordium_directory as tool

    monkeypatch.setattr(directory, "look_up", lambda reference: None)
    assert tool.find_concordium_agent(reference="999999")["status"] == "not_found"

    def down(reference):
        raise service.RegistryError("agent_of failed: upstream timeout")

    monkeypatch.setattr(directory, "look_up", down)
    assert tool.find_concordium_agent(reference="1259")["status"] == "error"
    assert tool.card_for("concordium:1259") is None

    def nonsense(reference):
        raise directory.DirectoryError("An agent is looked up by its number or its badge.")

    monkeypatch.setattr(directory, "look_up", nonsense)
    assert tool.find_concordium_agent(reference="???")["status"] == "bad_request"


def test_without_a_reference_the_tool_lists_agents(monkeypatch):
    from mcp.tools import concordium_directory as tool

    monkeypatch.setattr(directory, "listing", lambda query, limit: {"total": 1025, "agents": [{"number": "1264"}], "searched": None})
    assert tool.find_concordium_agent(query="") == {"status": "success", "total": 1025, "count": 1, "searched": None, "agents": [{"number": "1264"}]}


def test_the_tool_says_where_a_search_was_answered_from(monkeypatch):
    from mcp.tools import concordium_directory as tool

    monkeypatch.setattr(directory, "listing", lambda query, limit: {"total": 1, "agents": [{"number": "1185", "name": "BillSettle"}], "searched": "cards"})
    found = tool.find_concordium_agent(query="settles bills")
    assert (found["searched"], found["agents"][0]["name"]) == ("cards", "BillSettle")


def test_with_the_old_registry_off_an_old_style_id_has_no_card(monkeypatch):
    from mcp.tools import playdeck_network

    monkeypatch.setattr(config, "PLAYDECK_REGISTRY_URL", "")
    monkeypatch.setattr(playdeck_network.requests, "get", lambda *args, **kwargs: pytest.fail("the old registry was asked"))
    assert playdeck_network._fetch_agent_card("zns:d32635493b8597320aba656b670e83c7") is None
