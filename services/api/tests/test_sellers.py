"""
Who a seller is on Concordium (agent/concordium/sellers.py). The registry service and the card fetch are functions
that answer as the real ones do; nothing leaves the machine.
"""

from __future__ import annotations

import hashlib
import json

import httpx
import pytest

from agent.concordium import sellers, service
from services import public_address

SELLER_WALLET = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"
IMPOSTOR = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
BADGE = "JyP9YKdMU6vqcwZE7jxPm"
URL = "https://weather.example/today"


def _agent(**overrides) -> dict:
    agent = {
        "token_id": 1259,
        "token_address": BADGE,
        "owner_account": SELLER_WALLET,
        "status": "Active",
        "agent_uri": "https://weather.example/.well-known/agent-card.json",
        "metadata_hash_hex": "00" * 32,
        "agent_wallet": SELLER_WALLET,
    }
    return {**agent, **overrides}


def _accepted(badge: str | None = BADGE) -> dict:
    extra = {"feePayer": "2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr"}
    if badge is not None:
        extra["agentBadge"] = badge
    return {"scheme": "exact", "amount": "20000", "asset": "CCD", "payTo": SELLER_WALLET, "extra": extra}


@pytest.fixture
def registry(monkeypatch):
    answers: dict = {"agent_by_token_address": _agent(), "search_agents": {"agents": []}, "agent_of": _agent()}
    asked: list[tuple] = []

    def call(tool, **arguments):
        asked.append((tool, arguments))
        answer = answers[tool]
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(service, "call", call)
    # A seller's own card answers 404 unless a test serves one; any other fetch is a mistake.
    monkeypatch.setattr(
        public_address,
        "fetch_capped",
        lambda url, **_: (404, b"") if url.endswith("/.well-known/agent-card.json") else pytest.fail(f"no card should be fetched: {url}"),
    )
    sellers._wallets.clear()
    return {"answers": answers, "asked": asked}


def test_a_seller_paid_at_its_registered_wallet_is_verified(registry):
    checked = sellers.check(URL, _accepted(), SELLER_WALLET)
    assert (checked.verdict, checked.badge, checked.token_id) == ("verified", BADGE, "1259")
    assert registry["asked"] == [("agent_by_token_address", {"token_address": BADGE})]
    assert checked.terms() == {"verdict": "verified", "badge": BADGE, "token_id": "1259", "source": "CIS-8004 agentWallet"}


def test_a_price_that_names_another_account_than_the_registered_wallet_is_refused(registry):
    checked = sellers.check(URL, _accepted(), IMPOSTOR)
    assert checked.refused and f"paid at {SELLER_WALLET} on Concordium" in checked.reason


@pytest.mark.parametrize("status", ["Revoked", "Suspended"])
def test_an_agent_that_is_not_active_is_refused(registry, status):
    registry["answers"]["agent_by_token_address"] = _agent(status=status)
    checked = sellers.check(URL, _accepted(), SELLER_WALLET)
    assert checked.refused and status.lower() in checked.reason


def test_a_badge_that_is_not_in_the_registry_is_refused(registry):
    registry["answers"]["agent_by_token_address"] = None
    assert sellers.check(URL, _accepted(), SELLER_WALLET).refused


def test_without_a_badge_the_wallet_is_looked_up_and_read_again_from_the_contract(registry):
    registry["answers"]["search_agents"] = {"agents": [_agent(), _agent(token_id=9, agent_wallet=IMPOSTOR)]}
    checked = sellers.check(URL, _accepted(badge=None), SELLER_WALLET)
    assert checked.verified
    assert [tool for tool, _ in registry["asked"]] == ["search_agents", "agent_of"]
    assert registry["asked"][1][1] == {"token_id": "1259"}


def test_a_seller_no_agent_is_paid_at_stays_unverified(registry):
    checked = sellers.check(URL, _accepted(badge=None), SELLER_WALLET)
    assert checked.verdict == "unverified" and "no agent on Concordium is paid at" in checked.reason


def test_a_registry_that_does_not_answer_leaves_the_seller_unverified_not_verified(registry):
    registry["answers"]["agent_by_token_address"] = service.RegistryError("unreachable")
    assert sellers.check(URL, _accepted(), SELLER_WALLET).verdict == "unverified"


def test_a_copied_badge_on_another_host_is_unverified_unless_the_anchored_card_names_that_host(registry, monkeypatch):
    card = json.dumps({"name": "Weather", "services": {"a2a": "https://api.weather.example/a2a/v1"}}).encode()
    registry["answers"]["agent_by_token_address"] = _agent(agent_uri="https://cards.weather.example/card.json", metadata_hash_hex=hashlib.sha256(card).hexdigest())
    monkeypatch.setattr(public_address, "fetch_capped", lambda url, **_: (200, card))
    assert sellers.check("https://api.weather.example/today", _accepted(), SELLER_WALLET).verified
    copied = sellers.check("https://impostor.example/today", _accepted(), SELLER_WALLET)
    assert copied.verdict == "unverified" and "does not name impostor.example" in copied.reason
    # A card whose bytes are not the ones anchored on chain names nothing.
    monkeypatch.setattr(public_address, "fetch_capped", lambda url, **_: (200, card + b" "))
    assert not sellers.check("https://api.weather.example/today", _accepted(), SELLER_WALLET).verified


# ── A 402 that names no badge: the claim in the seller's own card ────


def _own_card(badge: str = BADGE) -> bytes:
    extension = {"uri": "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", "params": {"tokenAddress": f"ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:{badge}"}}
    return json.dumps({"name": "Weather", "capabilities": {"extensions": [extension]}}).encode()


@pytest.fixture
def own_card(monkeypatch):
    """The seller's origin serves `answer` at its Agent Card address; every fetch is written down."""
    served: dict = {"answer": (200, _own_card()), "fetched": []}

    def fetch_capped(url, *, max_bytes, timeout):
        served["fetched"].append((url, max_bytes, timeout))
        if not url.endswith("/.well-known/agent-card.json"):
            pytest.fail(f"no other card should be fetched: {url}")
        if isinstance(served["answer"], Exception):
            raise served["answer"]
        return served["answer"]

    monkeypatch.setattr(public_address, "fetch_capped", fetch_capped)
    return served


def test_without_a_badge_in_the_402_the_badge_in_the_sellers_own_card_is_checked_on_chain(registry, own_card):
    checked = sellers.check("https://weather.example:8443/today?city=oslo", _accepted(badge=None), SELLER_WALLET)
    assert (checked.verdict, checked.badge, checked.token_id) == ("verified", BADGE, "1259")
    # Only the paid address's own origin is asked, capped and with a short timeout, and the claim is read from the chain.
    assert own_card["fetched"] == [("https://weather.example:8443/.well-known/agent-card.json", sellers._MAX_CARD_BYTES, sellers._CARD_TIMEOUT_SECONDS)]
    assert registry["asked"] == [("agent_by_token_address", {"token_address": BADGE})]


def test_a_card_that_names_an_agent_paid_at_another_account_leaves_the_seller_unverified(registry, own_card):
    checked = sellers.check(URL, _accepted(badge=None), IMPOSTOR)
    assert checked.verdict == "unverified" and f"agent {BADGE} is paid at {SELLER_WALLET} on Concordium" in checked.reason


@pytest.mark.parametrize("entry", [None, _agent(status="Revoked")], ids=["not-registered", "revoked"])
def test_a_card_claim_the_registry_does_not_back_leaves_the_seller_unverified(registry, own_card, entry):
    registry["answers"]["agent_by_token_address"] = entry
    assert sellers.check(URL, _accepted(badge=None), SELLER_WALLET).verdict == "unverified"


@pytest.mark.parametrize(
    "answer",
    [
        (404, b""),
        (302, b""),
        (200, b"<html>not a card</html>"),
        (200, _own_card()[:40]),
        (200, json.dumps({"capabilities": {"extensions": [{"params": {"tokenAddress": "ccd:x/cis-2:not a badge!"}}]}}).encode()),
        (200, json.dumps({"capabilities": "none"}).encode()),
        (200, b"\xff\xfe"),
        public_address.BlockedAddress("private address"),
        httpx.ConnectTimeout("slow"),
    ],
    ids=["missing", "redirect", "not-json", "cut-at-the-cap", "bad-badge", "odd-shape", "not-utf8", "blocked", "timeout"],
)
def test_a_card_that_cannot_be_read_leaves_the_seller_unverified_and_never_blocks_the_check(registry, own_card, answer):
    own_card["answer"] = answer
    checked = sellers.check(URL, _accepted(badge=None), SELLER_WALLET)
    assert checked.verdict == "unverified"
    assert [tool for tool, _ in registry["asked"]] == ["search_agents"]


def test_a_badge_in_the_402_is_checked_without_reading_the_card(registry, own_card):
    assert sellers.check(URL, _accepted(), SELLER_WALLET).verified
    assert own_card["fetched"] == []


def test_the_wallet_a_persona_is_paid_at_is_read_from_chain_and_kept_briefly(registry):
    clock = [100.0]
    assert sellers.registered_wallet("1259", now=lambda: clock[0]) == SELLER_WALLET
    registry["answers"]["agent_of"] = _agent(status="Revoked", agent_wallet=None)
    assert sellers.registered_wallet("1259", now=lambda: clock[0]) == SELLER_WALLET
    clock[0] += 31
    assert sellers.registered_wallet("1259", now=lambda: clock[0]) is None
    with pytest.raises(service.RegistryError):
        registry["answers"]["agent_of"] = service.RegistryError("down")
        sellers.forget_wallet("1259")
        sellers.registered_wallet("1259", now=lambda: clock[0])


# ── A Playdeck Market listing's seller (check_listed) ─────────────────


def test_a_market_seller_paid_at_its_registered_wallet_is_verified_without_the_card_rule(registry):
    checked = sellers.check_listed("1259", _accepted(), SELLER_WALLET)
    assert (checked.verdict, checked.badge, checked.token_id) == ("verified", BADGE, "1259")
    # The market door is the gate's host: no card is read, and the agent is read by the number the API named.
    assert registry["asked"] == [("agent_of", {"token_id": "1259"})]


@pytest.mark.parametrize(
    ("agent", "accepted", "pay_to"),
    [
        (_agent(), _accepted(), IMPOSTOR),
        (_agent(status="Revoked"), _accepted(), SELLER_WALLET),
        (_agent(), _accepted(badge="JyP9YKdMU6vqcwZE7jxQa"), SELLER_WALLET),
        (_agent(token_id=7), _accepted(), SELLER_WALLET),
        (None, _accepted(), SELLER_WALLET),
    ],
)
def test_a_market_seller_whose_registry_entry_does_not_hold_is_refused(registry, agent, accepted, pay_to):
    registry["answers"]["agent_of"] = agent
    assert sellers.check_listed("1259", accepted, pay_to).refused


def test_a_market_seller_the_registry_cannot_answer_for_is_unverified(registry):
    registry["answers"]["agent_of"] = service.RegistryError("down")
    checked = sellers.check_listed("1259", _accepted(), SELLER_WALLET)
    assert checked.verdict == "unverified"
