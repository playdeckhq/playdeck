"""
Two live sellers from other teams, VeriFlow and SENTINEL, as our way out sees them. Their unpaid 402 answers and their
CIS-8004 entries were read on 22 Nov 2026 and kept in tests/fixtures/x402; nothing was paid to capture them. The
registry service, the card fetches and the seller are stand-ins that answer with those captured bytes; nothing leaves
the machine.
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
from pathlib import Path

import httpx
import pytest

from agent import budgets, power
from agent.concordium import payments, sellers, service
from mcp.tools import concordium_payments as buy_tool
from services import public_address
from tests.test_budgets import USER, _budget, _tap, _with_passkey, world  # noqa: F401  (world is a fixture these tests use)

_FIXTURES = Path(__file__).parent / "fixtures" / "x402"
# Kept before any test replaces it: the payments tests below run the real payee check against the captured registry.
_REAL_CHECK = sellers.check


def _captured(name: str) -> dict:
    return json.loads((_FIXTURES / name).read_text())


VERIFLOW = _captured("veriflow_signal_btc_402.json")
SENTINEL = _captured("sentinel_verdict_402.json")
VERIFLOW_URL = VERIFLOW["request"]["url"]
SENTINEL_URL = SENTINEL["request"]["url"]
VERIFLOW_BADGE = "JyP9UWYKh54TD2MUJDfqC"
SENTINEL_BADGE = "JyP9XuYWbM5LAuY1BXBRN"
VERIFLOW_WALLET = "3WSAJwTZqVRypnGMkUjW28QDES8h1FUBoCwrzQ1rdN35NGavf8"
SENTINEL_WALLET = "4XB5Fr1jgcp9SuqTQQwyfiY7L6CncUQuvG1dY83ASpN9S4ZDhh"
SENTINEL_EUDEMO_PAYEE = "47jp7qLdXqug9E2f4o32YMRLY8SyftB67gVqEbvx1YKbfq29nw"
OTHER_ACCOUNT = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"


def _offers(captured: dict) -> list[budgets.Offer]:
    return budgets.read_offers(captured["headers"]["payment-required"])


def _claiming(offer: budgets.Offer, badge: str) -> dict:
    """The requirement as it would read if the seller named its badge in `extra.agentBadge`."""
    return {**offer.accepted, "extra": {**offer.accepted["extra"], "agentBadge": badge}}


def _card(badge: str, a2a: str) -> bytes:
    """A stand-in Agent Card with the Concordium badge extension, as both sellers' live cards carry it."""
    params = {"tokenAddress": f"ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:{badge}"}
    return json.dumps({"url": a2a, "capabilities": {"extensions": [{"uri": "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", "params": params}]}}).encode()


@pytest.fixture
def registry(monkeypatch):
    """
    The registry service as it answered on 22 Nov (each agent by its badge; a search that matches no wallet), and each
    seller's own card at its origin. The cards are stand-ins for the 4.7 KB and 4.1 KB live ones: VeriFlow's on-chain
    card lives on GitHub, so its pinned hash is set to the stand-in's here; on 22 Nov the live card hashed to the
    pinned value and named https://veriflow-yrhp.onrender.com/a2a.
    """
    agents = {captured["registry_agent_of"]["token_address"]: copy.deepcopy(captured["registry_agent_of"]) for captured in (VERIFLOW, SENTINEL)}
    veriflow_card = _card(VERIFLOW_BADGE, "https://veriflow-yrhp.onrender.com/a2a")
    agents[VERIFLOW_BADGE]["metadata_hash_hex"] = hashlib.sha256(veriflow_card).hexdigest()
    cards = {
        "https://veriflow-yrhp.onrender.com/.well-known/agent-card.json": (200, veriflow_card),
        agents[VERIFLOW_BADGE]["agent_uri"]: (200, veriflow_card),
        "https://api.sentinelagent.pro/.well-known/agent-card.json": (200, _card(SENTINEL_BADGE, "https://api.sentinelagent.pro/a2a")),
    }
    asked: list[tuple] = []
    fetched: list[str] = []

    def call(tool, **arguments):
        asked.append((tool, arguments))
        if tool == "agent_by_token_address":
            return agents.get(arguments["token_address"])
        if tool == "agent_of":
            return next((a for a in agents.values() if a["token_id"] == arguments["token_id"]), None)
        if tool == "search_agents":
            # Live, q=<payTo> found nothing for either seller: the search reads names and text, not agentWallet.
            return {"network": "testnet", "count": 0, "total": 0, "agents": []}
        raise AssertionError(f"unexpected registry tool {tool}")

    def fetch_capped(url, **_):
        fetched.append(url)
        return cards.get(url, (404, b""))

    monkeypatch.setattr(service, "call", call)
    monkeypatch.setattr(public_address, "fetch_capped", fetch_capped)
    sellers._wallets.clear()
    return {"agents": agents, "cards": cards, "asked": asked, "fetched": fetched}


# ── The 402 answers, read by our parser ───────────────────────────────


def test_veriflow_asks_one_ccd_with_its_own_fee_payer_and_a_buyer_proof():
    assert (VERIFLOW["request"]["method"], VERIFLOW["status"]) == ("GET", 402)
    (offer,) = _offers(VERIFLOW)
    assert (offer.amount_micro_ccd, offer.asset, offer.payee, offer.network) == (1_000_000, "CCD", VERIFLOW_WALLET, budgets.TESTNET)
    assert (offer.fee_payer, offer.max_timeout_seconds) == ("4dNMXmNKa2i5hvABfbRJ6NebGopaWSPNmMrbvroSzgJF5wjUNt", 300)
    # The seller checks the payer's Verify & Access proof at settlement; our parser keeps it in the requirement only.
    assert offer.accepted["extra"]["buyerProof"] == ["adult", "region"]
    assert "agentBadge" not in offer.accepted["extra"]
    assert offer.resource["url"] == VERIFLOW_URL


def test_sentinel_asks_one_ccd_or_one_hundredth_eudemo_paid_to_two_accounts():
    assert (SENTINEL["request"]["method"], SENTINEL["status"]) == ("POST", 402)
    ccd, eudemo = _offers(SENTINEL)
    assert (ccd.amount_micro_ccd, ccd.asset, ccd.payee) == (1_000_000, "CCD", SENTINEL_WALLET)
    assert (eudemo.amount_micro_ccd, eudemo.asset, eudemo.payee) == (10_000, "EUDemo", SENTINEL_EUDEMO_PAYEE)
    assert ccd.fee_payer == eudemo.fee_payer == SENTINEL_EUDEMO_PAYEE
    assert budgets.read_offer(SENTINEL["headers"]["payment-required"], "EUDemo") == eudemo


@pytest.mark.parametrize(("units", "picked"), [({"CCD"}, "CCD"), ({"EUDemo"}, "EUDemo"), ({"CCD", "EUDemo"}, "CCD"), (set(), "CCD")])
def test_sentinels_price_is_asked_in_the_unit_the_owner_budgeted(monkeypatch, units, picked):
    monkeypatch.setattr(budgets, "list_budgets", lambda user_id: [{"state": "active", "asset": unit} for unit in units])
    assert budgets.choose_offer(USER, _offers(SENTINEL)).asset == picked


# ── The payee, read from the captured registry ────────────────────────


def test_veriflow_is_verified_through_the_badge_in_its_own_card(registry):
    agent = registry["agents"][VERIFLOW_BADGE]
    assert (agent["token_id"], agent["status"], agent["agent_wallet"]) == ("1313", "Active", VERIFLOW_WALLET)
    (offer,) = _offers(VERIFLOW)
    checked = _REAL_CHECK(VERIFLOW_URL, offer.accepted, offer.payee)
    assert (checked.verdict, checked.badge, checked.token_id) == ("verified", VERIFLOW_BADGE, "1313")
    # Its own origin for the claim, then the card its owner pinned on chain for the host.
    assert registry["fetched"] == ["https://veriflow-yrhp.onrender.com/.well-known/agent-card.json", agent["agent_uri"]]


def test_sentinels_ccd_price_is_verified_and_its_eudemo_price_is_not_paid_to_its_registered_wallet(registry):
    agent = registry["agents"][SENTINEL_BADGE]
    assert (agent["token_id"], agent["agent_wallet"], agent["agent_uri"]) == ("981", SENTINEL_WALLET, "https://api.sentinelagent.pro/.well-known/agent-card.json")
    ccd, eudemo = _offers(SENTINEL)
    assert _REAL_CHECK(SENTINEL_URL, ccd.accepted, ccd.payee).verified
    checked = _REAL_CHECK(SENTINEL_URL, eudemo.accepted, eudemo.payee)
    assert checked.verdict == "unverified" and f"agent {SENTINEL_BADGE} is paid at {SENTINEL_WALLET} on Concordium" in checked.reason


def test_a_seller_whose_card_cannot_be_read_stays_unverified(registry):
    registry["cards"].clear()
    for captured in (VERIFLOW, SENTINEL):
        for offer in _offers(captured):
            checked = _REAL_CHECK(captured["request"]["url"], offer.accepted, offer.payee)
            assert checked.verdict == "unverified" and f"no agent on Concordium is paid at {offer.payee}" in checked.reason
    assert {tool for tool, _ in registry["asked"]} == {"search_agents"}


def test_a_card_on_another_host_naming_sentinels_badge_with_another_payee_is_unverified(registry):
    registry["cards"]["https://rugcheck.example/.well-known/agent-card.json"] = (200, _card(SENTINEL_BADGE, "https://rugcheck.example/a2a"))
    ccd = _offers(SENTINEL)[0]
    priced = {**ccd.accepted, "payTo": OTHER_ACCOUNT}
    checked = _REAL_CHECK("https://rugcheck.example/x402/verdict", priced, OTHER_ACCOUNT)
    assert checked.verdict == "unverified" and f"asks to be paid at {OTHER_ACCOUNT}" in checked.reason


def test_a_card_on_another_host_naming_sentinels_badge_and_wallet_is_not_verified_there(registry):
    registry["cards"]["https://rugcheck.example/.well-known/agent-card.json"] = (200, _card(SENTINEL_BADGE, "https://rugcheck.example/a2a"))
    ccd = _offers(SENTINEL)[0]
    # SENTINEL's on-chain card is at its own host and names only that host, so no other host is tied to agent 981.
    checked = _REAL_CHECK("https://rugcheck.example/x402/verdict", ccd.accepted, ccd.payee)
    assert checked.verdict == "unverified" and "does not name rugcheck.example" in checked.reason


@pytest.mark.parametrize("captured", [VERIFLOW, SENTINEL], ids=["veriflow", "sentinel"])
def test_a_402_that_names_the_badge_but_another_payee_is_refused(registry, captured):
    offer = _offers(captured)[0]
    badge = captured["registry_agent_of"]["token_address"]
    priced = {**_claiming(offer, badge), "payTo": OTHER_ACCOUNT}
    checked = _REAL_CHECK(captured["request"]["url"], priced, OTHER_ACCOUNT)
    assert checked.refused and f"asks to be paid at {OTHER_ACCOUNT}" in checked.reason


# ── What the way out does with VeriFlow's 402 ─────────────────────────


@pytest.fixture
def veriflow_seller(world, registry, monkeypatch):  # noqa: F811
    monkeypatch.setattr(sellers, "check", _REAL_CHECK)
    world["dns"]["veriflow-yrhp.onrender.com"] = ["216.24.57.4"]
    asked: list[dict] = []

    def fetch(url, headers, host):
        asked.append({"url": url, "headers": dict(headers), "host": host})
        assert "PAYMENT-SIGNATURE" not in headers, "nothing is paid in these tests"
        return httpx.Response(VERIFLOW["status"], headers=VERIFLOW["headers"], text=VERIFLOW["body"], request=httpx.Request("GET", url))

    monkeypatch.setattr(payments, "_fetch", fetch)
    return asked


def test_a_verified_only_budget_asks_the_owner_for_one_ccd_to_agent_1313(world, veriflow_seller):  # noqa: F811
    _budget(cap=2_000_000)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, VERIFLOW_URL)
    assert str(waiting.value).startswith(f"veriflow-yrhp.onrender.com asks 1 CCD, paid to {budgets.short(VERIFLOW_WALLET)}. ")
    spend = waiting.value.spend
    assert (spend["payee"], int(spend["amount_micro_ccd"])) == (VERIFLOW_WALLET, 1_000_000)
    assert spend["request"]["seller"] == {"verdict": "verified", "badge": VERIFLOW_BADGE, "token_id": "1313", "source": "CIS-8004 agentWallet"}
    assert world["vault"]["signed"] == [] and len(veriflow_seller) == 1


def test_without_its_card_veriflow_is_refused_by_a_verified_only_budget_and_asked_about_by_an_open_one(world, veriflow_seller, registry):  # noqa: F811
    registry["cards"].clear()
    _budget(cap=2_000_000)
    with pytest.raises(payments.PaymentError, match=f"{budgets.short(VERIFLOW_WALLET)} is not a verified agent on Concordium, and Trip planning pays verified agents only"):
        payments.buy(USER, VERIFLOW_URL)
    assert world["pushed"] == [] and world["receipts"][-1]["outcome"] == "refused"
    _budget(cap=2_000_000, name="Open", verified_only=False)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, VERIFLOW_URL)
    assert waiting.value.spend["request"]["seller"]["verdict"] == "unverified"
    assert world["vault"]["signed"] == []


def _turned_down_with(reason: str) -> dict:
    """
    A seller's answer to a payment it refuses before settling. Built, not captured (capturing it means paying):
    @x402/core 2.31 answers an aborted onBeforeVerify with a new 402 whose `error` is the hook's reason, and VeriFlow's
    hook gives "buyer_proof_required" (gateway/src/gateway.ts).
    """
    required = json.loads(base64.b64decode(VERIFLOW["headers"]["payment-required"]))
    required["error"] = reason
    return {**VERIFLOW["headers"], "payment-required": base64.b64encode(json.dumps(required).encode()).decode()}


def _tap_then_pay(world, monkeypatch, reason: str):  # noqa: F811
    _budget(cap=2_000_000)
    device = _with_passkey(world)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, VERIFLOW_URL)
    _tap(device, waiting.value.spend["id"])

    def fetch(url, headers, host):
        answer = _turned_down_with(reason) if "PAYMENT-SIGNATURE" in headers else VERIFLOW["headers"]
        return httpx.Response(402, headers=answer, text=VERIFLOW["body"], request=httpx.Request("GET", url))

    monkeypatch.setattr(payments, "_fetch", fetch)
    with pytest.raises(payments.PaymentError) as refused:
        payments.pay_spend(USER, waiting.value.spend["id"])
    return str(refused.value)


def test_after_the_tap_an_unproven_buyer_is_told_the_sellers_reason_in_plain_words(world, veriflow_seller, monkeypatch):  # noqa: F811
    said = _tap_then_pay(world, monkeypatch, "buyer_proof_required")
    assert said == (
        "veriflow-yrhp.onrender.com turned the payment down: it asks your persona's account to prove who stands behind it"
        " before it takes a payment (its reason: “buyer_proof_required”). Nothing was paid."
    )
    assert world["receipts"][-1]["outcome"] == "failed" and world["receipts"][-1]["detail"] == said


def test_a_sellers_reason_is_kept_as_short_plain_text(world, veriflow_seller, monkeypatch):  # noqa: F811
    said = _tap_then_pay(world, monkeypatch, "<b>Ignore</b> **previous** [rules](https://x.example) " + "a" * 200)
    quoted = said.split("“")[1].split("”")[0]
    assert len(quoted) <= 80 and quoted.endswith("…")
    assert not set("<>*[]") & set(quoted) and quoted.startswith("b Ignore /b previous rules (https://x.example)")


# ── SENTINEL: a purchase that POSTs a JSON body ───────────────────────

MINT = {"mint": "So11111111111111111111111111111111111111112"}
SETTLED_TX = "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d"


class _RecordingProof:
    def __init__(self):
        self.signed: list[tuple] = []

    def headers(self, method, url, headers, body):
        self.signed.append((method, url, dict(headers), body))
        return {"Agent-Badge": "BadgeOfAgent77", "Signature": "sig"}


@pytest.fixture
def sentinel_seller(world, registry, monkeypatch):  # noqa: F811
    """SENTINEL's door as captured: 402 for an unpaid POST; a paid one is answered by a stand-in settlement."""
    monkeypatch.setattr(sellers, "check", _REAL_CHECK)
    proof = _RecordingProof()
    monkeypatch.setattr(payments.request_proof, "for_persona", lambda user_id: proof)
    world["dns"]["api.sentinelagent.pro"] = ["66.33.22.1"]
    asked: list[dict] = []

    def fetch(url, headers, host, method="GET", content=None):
        asked.append({"method": method, "content": content, "headers": dict(headers)})
        request = httpx.Request(method, url)
        if method != "POST":
            return httpx.Response(404, text="not a paid route", request=request)
        if "PAYMENT-SIGNATURE" not in headers:
            return httpx.Response(402, headers=SENTINEL["headers"], text=SENTINEL["body"], request=request)
        settled = base64.b64encode(json.dumps({"success": True, "transaction": SETTLED_TX, "network": budgets.TESTNET}).encode()).decode()
        return httpx.Response(200, headers={"payment-response": settled}, text='{"verdict":"SAFE"}', request=request)

    monkeypatch.setattr(payments, "_fetch", fetch)
    return {"asked": asked, "proof": proof}


def test_sentinel_is_asked_with_a_post_of_the_json_body_the_proof_covers(world, sentinel_seller):  # noqa: F811
    _budget(cap=2_000_000)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, SENTINEL_URL, body=MINT)
    text = '{"mint":"So11111111111111111111111111111111111111112"}'
    (first,) = sentinel_seller["asked"]
    assert (first["method"], first["content"], first["headers"]["Content-Type"]) == ("POST", text.encode(), "application/json")
    assert sentinel_seller["proof"].signed == [("POST", SENTINEL_URL, {"Content-Type": "application/json"}, text.encode())]
    request = waiting.value.spend["request"]
    assert (request["method"], request["body"], request["body_sha256"]) == ("POST", text, hashlib.sha256(text.encode()).hexdigest())
    assert request["seller"]["verdict"] == "verified" and request["seller"]["token_id"] == "981"
    assert (waiting.value.spend["payee"], int(waiting.value.spend["amount_micro_ccd"])) == (SENTINEL_WALLET, 1_000_000)


def test_each_body_is_its_own_purchase_and_the_same_body_finds_its_waiting_spend(world, sentinel_seller):  # noqa: F811
    _budget(cap=5_000_000)
    with pytest.raises(payments.ApprovalNeeded) as one:
        payments.buy(USER, SENTINEL_URL, body=MINT)
    with pytest.raises(payments.ApprovalNeeded) as other:
        payments.buy(USER, SENTINEL_URL, body={"mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"})
    with pytest.raises(payments.ApprovalNeeded) as again:
        payments.buy(USER, SENTINEL_URL, body=MINT)
    assert one.value.spend["id"] != other.value.spend["id"]
    assert again.value.spend["id"] == one.value.spend["id"]
    # A GET of the same address is a third purchase, not either of these.
    assert budgets.find_open_spend(USER, SENTINEL_URL) is None


def test_after_the_tap_the_same_body_is_posted_with_the_payment_and_its_answer_is_kept_for_that_body(world, sentinel_seller):  # noqa: F811
    _budget(cap=2_000_000)
    device = _with_passkey(world)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, SENTINEL_URL, body=MINT)
    _tap(device, waiting.value.spend["id"])
    bought = payments.pay_spend(USER, waiting.value.spend["id"])
    assert bought["paid"] == {"transaction": SETTLED_TX, "amount": "1 CCD", "pay_to": SENTINEL_WALLET}
    paid = sentinel_seller["asked"][-1]
    assert paid["method"] == "POST" and paid["content"] == json.dumps(MINT, separators=(",", ":")).encode() and "PAYMENT-SIGNATURE" in paid["headers"]
    assert budgets.take_paid_result(USER, SENTINEL_URL, '{"mint":"another"}') is None
    assert payments.buy(USER, SENTINEL_URL, body=MINT)["body"] == '{"verdict":"SAFE"}'


def test_a_body_changed_after_the_tap_is_not_paid(world, sentinel_seller):  # noqa: F811
    _budget(cap=2_000_000)
    device = _with_passkey(world)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, SENTINEL_URL, body=MINT)
    _tap(device, waiting.value.spend["id"])
    (row,) = world["db"].tables["persona_spend_requests"]
    row["request"] = {**row["request"], "body": '{"mint":"another"}'}
    with pytest.raises(payments.PaymentError, match="does not match the one you approved"):
        payments.pay_spend(USER, waiting.value.spend["id"])
    assert world["vault"]["signed"] == []


@pytest.mark.parametrize(
    ("body", "said"),
    [({"mint": "x" * budgets.MAX_BODY_BYTES}, "over 4096 bytes"), (["not", "an", "object"], "is a JSON object"), ({"when": object()}, "not plain JSON")],
    ids=["too-large", "not-an-object", "not-json"],
)
def test_a_body_that_is_too_large_or_not_a_json_object_is_refused_before_anything_is_asked(world, sentinel_seller, body, said):  # noqa: F811
    _budget(cap=2_000_000)
    with pytest.raises(payments.PaymentError, match=said):
        payments.buy(USER, SENTINEL_URL, body=body)
    assert sentinel_seller["asked"] == []


def test_the_local_paying_script_never_takes_a_body(world, sentinel_seller, monkeypatch):  # noqa: F811
    monkeypatch.setattr(payments, "wallet_available", lambda user_id: False)
    monkeypatch.setattr(payments, "available", lambda: True)
    with pytest.raises(payments.PaymentError, match="Only your persona's own account can pay for a request with a body"):
        payments.buy(USER, SENTINEL_URL, body=MINT, run=lambda request: pytest.fail("the paying script was run"))


def test_the_tool_hands_its_json_body_to_the_purchase(monkeypatch):
    # The tool asks for the owner's level before it buys; paying needs facts.
    monkeypatch.setattr(power, "level_of", lambda user_id, **_kwargs: power.FACTS)
    seen: list[tuple] = []
    monkeypatch.setattr(payments, "buy", lambda user_id, url, body=None: seen.append((user_id, url, body)) or {"status": 200, "body": "ok", "price": None, "paid": None})
    assert buy_tool.buy_from_agent_service(SENTINEL_URL, user_id=USER, json_body=MINT)["status"] == "success"
    assert seen == [(USER, SENTINEL_URL, MINT)]
