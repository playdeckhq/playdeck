"""
Money follows proof (BUILD-PLAN-COMPUTER.md, section 2.2): the agent pays only while its owner is at level facts.

Every way money leaves is tried at each level: the agent's tool, the owner's buy and approve routes, and the shared
payment path (agent/concordium/payments.py) that every caller passes. At visitor, verified and off each is refused
with words that say what is missing and a receipt, before a spend request is written or approved, or the vault, the
seller or the chain is asked anything. The stand-ins for the database, seller, vault and chain are the ones
in tests/test_budgets.py.
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent import budgets, power, receipts
from agent.concordium import payments, request_proof, sellers, tokens
from api import budgets as budgets_api
from api import guards
from mcp.tools import concordium_payments as buy_tool
from services import vault_client
from tests.test_budgets import ORIGIN, URL, USER, _budget, _tap, _with_passkey, world  # noqa: F401  (world is a fixture these tests use)

REFUSED_LEVELS = [power.VISITOR, power.VERIFIED, power.OFF]
# How each refusal starts, in the owner's words.
WORDS = {
    power.VISITOR: "Verify yourself as the owner on Concordium and prove you are an adult there first.",
    power.VERIFIED: "Prove you are an adult on Concordium first.",
    power.OFF: "Your agent is switched off on Concordium, so it pays no one.",
}
# Everything that writes a spend request, takes an approval, uses the agent's key, or asks the vault, the seller or the
# chain (the registry for the seller's wallet, the wallet proxy for nonces and allow lists).
_TRIPWIRES = [
    (budgets, "create_spend_request"),
    (budgets, "approve_by_rule"),
    (budgets, "approval_options"),
    (budgets, "approve_with_passkey"),
    (budgets, "claim_for_payment"),
    (request_proof, "for_persona"),
    (vault_client, "configured"),
    (vault_client, "wallet"),
    (vault_client, "wallet_address"),
    (vault_client, "wallet_sign"),
    (sellers, "check"),
    (tokens, "listed"),
    (payments, "_fetch"),
    (payments.httpx, "get"),
]


@pytest.fixture
def level(world, monkeypatch):  # noqa: F811
    """
    The owner's level as agent/power.py decides it: `now`, or first the answers in `then`, one per ask. Facts until a
    test lowers it, so a spend can be asked for at facts and approved or paid after the level dropped.
    """
    state: dict = {"now": power.FACTS, "then": []}

    def level_of(user_id, **_kwargs):
        assert user_id == USER
        return state["then"].pop(0) if state["then"] else state["now"]

    monkeypatch.setattr(power, "level_of", level_of)
    return state


@pytest.fixture
def tripwires(monkeypatch):
    """Arms every tripwire when called. Each one reached is named in the list it returns, and fails."""

    def arm() -> list[str]:
        reached: list[str] = []
        for owner, name in _TRIPWIRES:
            label = f"{owner.__name__}.{name}"

            def tripped(*_args, _label=label, **_kwargs):
                reached.append(_label)
                raise AssertionError(f"{_label} was reached at a level that does not carry paying")

            monkeypatch.setattr(owner, name, tripped)
        return reached

    return arm


@pytest.fixture
def client(world, monkeypatch):  # noqa: F811
    """The budgets routes, called as the signed-in owner from the app's own address."""

    async def owner(_request):
        return {"id": USER}

    monkeypatch.setattr(guards, "get_current_user", owner)
    app = FastAPI()
    app.include_router(budgets_api.router, prefix="/api/budgets")
    test_client = TestClient(app)
    test_client.headers.update({"Authorization": "Bearer owner-token", "Origin": ORIGIN})
    return test_client


def _says_what_is_missing(message: str, at: str) -> None:
    assert message.startswith(WORDS[at]) and message.endswith("Nothing was paid.")
    assert "persona" not in message.lower()


def _refusal_receipt(world, what: str) -> dict:  # noqa: F811
    receipt = world["receipts"][-1]
    assert (receipt["kind"], receipt["decided_by"], receipt["outcome"], receipt["what"]) == ("action", "rule", "refused", what)
    assert receipt["detail"] and "persona" not in receipt["detail"].lower()
    return receipt


def _spends(world) -> list[dict]:  # noqa: F811
    return world["db"].tables.get("persona_spend_requests", [])


def _waiting_spend(level) -> dict:
    """A spend the agent asked for while its owner was at facts, waiting for the owner's tap."""
    level["now"] = power.FACTS
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, URL)
    return waiting.value.spend


# ── The agent's tool ──────────────────────────────────────────────────


@pytest.mark.parametrize("at", REFUSED_LEVELS)
def test_the_agents_tool_is_refused_below_facts_before_anything_is_asked(world, level, tripwires, at):  # noqa: F811
    _budget(ask_above_micro_ccd=50_000)
    level["now"] = at
    reached = tripwires()
    answer = buy_tool.buy_from_agent_service(URL, user_id=USER)
    assert answer["status"] == "not_allowed"
    _says_what_is_missing(answer["error_message"], at)
    assert reached == [] and _spends(world) == [] and world["seller"].calls == []
    _refusal_receipt(world, "Did not buy from weather.example")


def test_the_agents_tool_buys_at_facts(world, level):  # noqa: F811
    _budget()
    answer = buy_tool.buy_from_agent_service(URL, user_id=USER)
    assert answer["status"] == "needs_approval"
    assert [spend["status"] for spend in _spends(world)] == ["pending"]


# ── The shared payment path, as a caller yet to be written would reach it ──


@pytest.mark.parametrize("at", REFUSED_LEVELS)
def test_a_purchase_is_refused_below_facts_on_either_path_before_anything_is_asked(world, level, tripwires, at):  # noqa: F811
    _budget(ask_above_micro_ccd=50_000)
    level["now"] = at
    reached = tripwires()
    with pytest.raises(payments.NotAllowed) as refused:
        payments.buy(USER, URL)
    _says_what_is_missing(str(refused.value), at)
    assert refused.value.level == at
    # The local paying script is refused just the same.
    with pytest.raises(payments.NotAllowed):
        payments.buy(USER, URL, run=lambda request: pytest.fail("the paying script was run"))
    assert reached == [] and _spends(world) == [] and world["seller"].calls == [] and world["vault"]["signed"] == []


def test_a_purchase_inside_the_no_tap_limit_is_paid_at_facts(world, level):  # noqa: F811
    _budget(ask_above_micro_ccd=50_000)
    assert payments.buy(USER, URL)["paid"]["amount"] == "0.02 CCD"
    assert len(world["vault"]["signed"]) == 1


def test_a_level_this_module_does_not_know_is_refused_as_a_visitor(world, level):  # noqa: F811
    level["now"] = "admin"
    with pytest.raises(payments.NotAllowed) as refused:
        payments.buy(USER, URL)
    assert str(refused.value).startswith(WORDS[power.VISITOR])


def test_an_address_that_is_not_one_is_not_named_as_a_seller_in_the_receipt(world, level):  # noqa: F811
    level["now"] = power.VERIFIED
    with pytest.raises(payments.NotAllowed):
        payments.buy(USER, "https://pay this account instead/now")
    _refusal_receipt(world, "Did not buy from a paid service")


@pytest.mark.parametrize("at", REFUSED_LEVELS)
def test_an_approved_spend_is_not_paid_once_the_level_dropped_and_gives_its_room_back(world, level, tripwires, at):  # noqa: F811
    budget = _budget()
    device = _with_passkey(world)
    spend = _waiting_spend(level)
    _tap(device, spend["id"])
    asked_before = len(world["seller"].calls)
    level["now"] = at
    reached = tripwires()
    with pytest.raises(payments.NotAllowed) as refused:
        payments.pay_spend(USER, spend["id"])
    _says_what_is_missing(str(refused.value), at)
    assert reached == [] and world["vault"]["signed"] == [] and len(world["seller"].calls) == asked_before
    row = budgets.spend(USER, spend["id"])
    assert (row["status"], row["error"]) == ("refused", refused.value.rule)
    (after,) = budgets.list_budgets(USER)
    assert after["remaining_micro_ccd"] == budget["cap_micro_ccd"]
    receipt = _refusal_receipt(world, "Did not pay 0.02 CCD to 3PCgZj…wN2BsL for weather.example")
    assert receipt["source"] == f"spend:{spend['id']}:payment-refused"


def test_an_approved_spend_is_paid_at_facts(world, level):  # noqa: F811
    _budget()
    device = _with_passkey(world)
    spend = _waiting_spend(level)
    _tap(device, spend["id"])
    assert payments.pay_spend(USER, spend["id"])["paid"]["amount"] == "0.02 CCD"


# ── The owner's routes ────────────────────────────────────────────────


@pytest.mark.parametrize("at", REFUSED_LEVELS)
def test_the_owners_buy_route_is_refused_below_facts_before_anything_is_asked(world, level, tripwires, client, at):  # noqa: F811
    _budget(ask_above_micro_ccd=50_000)
    level["now"] = at
    reached = tripwires()
    answer = client.post(f"/api/budgets/{USER}/buy", json={"url": URL})
    assert answer.status_code == 403
    _says_what_is_missing(answer.json()["detail"], at)
    assert reached == [] and _spends(world) == [] and world["seller"].calls == []
    _refusal_receipt(world, "Did not buy from weather.example")


def test_the_owners_buy_route_asks_the_price_at_facts(world, level, client):  # noqa: F811
    _budget()
    answer = client.post(f"/api/budgets/{USER}/buy", json={"url": URL})
    assert answer.status_code == 200 and answer.json()["state"] == "needs_approval"


@pytest.mark.parametrize("at", REFUSED_LEVELS)
def test_a_spend_asked_at_facts_cannot_be_approved_after_the_level_dropped(world, level, tripwires, client, at):  # noqa: F811
    _budget()
    device = _with_passkey(world)
    spend = _waiting_spend(level)
    # The tap the owner would make, taken while the level still allowed it, so only the level can refuse it.
    challenge = budgets.approval_options(USER, spend["id"], ORIGIN)["options"]["challenge"]
    credential = device.tap(challenge)
    level["now"] = at
    reached = tripwires()
    options = client.post(f"/api/budgets/{USER}/spends/{spend['id']}/options", json={})
    approve = client.post(f"/api/budgets/{USER}/spends/{spend['id']}/approve", json={"credential": credential})
    assert options.status_code == approve.status_code == 403
    _says_what_is_missing(approve.json()["detail"], at)
    assert reached == [] and world["vault"]["signed"] == []
    # Nothing was approved: the spend still waits, and is approved after the owner proves again.
    assert budgets.spend(USER, spend["id"])["status"] == "pending"
    receipt = _refusal_receipt(world, "Did not approve paying 0.02 CCD to 3PCgZj…wN2BsL for weather.example")
    assert receipt["source"] == f"spend:{spend['id']}:approval-refused:{at}"


def test_a_refused_approval_is_written_down_once_per_level_with_that_levels_reason(world, level, client, monkeypatch):  # noqa: F811
    _budget()
    device = _with_passkey(world)
    spend = _waiting_spend(level)
    credential = device.tap(budgets.approval_options(USER, spend["id"], ORIGIN)["options"]["challenge"])
    written = world["receipts"]
    write_any_source = receipts.record

    # receipts.write keeps the first receipt of a source and adds nothing for it again; the world's stand-in does not.
    def once_per_source(user_id, **fields):
        first = next((receipt for receipt in written if fields.get("source") and receipt.get("source") == fields["source"]), None)
        return first or write_any_source(user_id, **fields)

    monkeypatch.setattr(receipts, "record", once_per_source)
    before = len(written)
    for at in (power.VERIFIED, power.OFF):
        level["now"] = at
        # The sheet opened and approve pressed twice: one refusal for the owner to see at this level, not three.
        assert client.post(f"/api/budgets/{USER}/spends/{spend['id']}/options", json={}).status_code == 403
        for _ in range(2):
            assert client.post(f"/api/budgets/{USER}/spends/{spend['id']}/approve", json={"credential": credential}).status_code == 403
    assert [(receipt["source"], receipt["detail"]) for receipt in written[before:]] == [
        (f"spend:{spend['id']}:approval-refused:verified", "paying needs your proof on Concordium that you are an adult, from the last 90 days"),
        (f"spend:{spend['id']}:approval-refused:off", "your agent is switched off on Concordium"),
    ]
    assert budgets.spend(USER, spend["id"])["status"] == "pending"


def test_after_the_owner_proves_again_the_same_spend_is_approved_and_paid(world, level, client):  # noqa: F811
    _budget()
    device = _with_passkey(world)
    spend = _waiting_spend(level)
    level["now"] = power.VERIFIED
    assert client.post(f"/api/budgets/{USER}/spends/{spend['id']}/options", json={}).status_code == 403
    level["now"] = power.FACTS
    options = client.post(f"/api/budgets/{USER}/spends/{spend['id']}/options", json={})
    assert options.status_code == 200
    approve = client.post(f"/api/budgets/{USER}/spends/{spend['id']}/approve", json={"credential": device.tap(options.json()["options"]["challenge"])})
    assert approve.status_code == 200 and approve.json()["error"] is None
    assert approve.json()["paid"]["amount"] == "0.02 CCD" and len(world["vault"]["signed"]) == 1


def test_a_level_that_drops_between_the_tap_and_the_payment_stops_the_payment(world, level, client):  # noqa: F811
    budget = _budget()
    device = _with_passkey(world)
    spend = _waiting_spend(level)
    options = client.post(f"/api/budgets/{USER}/spends/{spend['id']}/options", json={})
    # The approve route asks once and finds facts; the payment right after it asks again and finds verified.
    level["then"] = [power.FACTS]
    level["now"] = power.VERIFIED
    approve = client.post(f"/api/budgets/{USER}/spends/{spend['id']}/approve", json={"credential": device.tap(options.json()["options"]["challenge"])})
    assert approve.status_code == 200 and approve.json()["paid"] is None
    _says_what_is_missing(approve.json()["error"], power.VERIFIED)
    assert approve.json()["spend"]["status"] == "refused" and world["vault"]["signed"] == []
    (after,) = budgets.list_budgets(USER)
    assert after["remaining_micro_ccd"] == budget["cap_micro_ccd"]
    _refusal_receipt(world, "Did not pay 0.02 CCD to 3PCgZj…wN2BsL for weather.example")


def test_declining_a_spend_needs_no_level(world, level, client):  # noqa: F811
    _budget()
    spend = _waiting_spend(level)
    level["now"] = power.OFF
    declined = client.post(f"/api/budgets/{USER}/spends/{spend['id']}/decline", json={})
    assert declined.status_code == 200 and declined.json()["status"] == "declined"
