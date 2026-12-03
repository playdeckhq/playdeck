"""
Paying for a persona (agent/concordium/payments.py) and the tool the persona's model calls.

No network, no chain and no key: the paying script is a function that answers as the real one
does, and the receipts go into a list.
"""

from __future__ import annotations

import pytest

import config
from agent import power, receipts
from agent.concordium import payments, request_proof
from mcp.tools import concordium_payments as tool
from services import public_address

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
SELLER = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"
URL = "https://atlas.example.com/paid/summary"
TX = "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d"


class _Proof:
    """Stands in for the persona's request signer. Each call gives a different signature, as the real one does."""

    def __init__(self):
        self.made = 0

    def headers(self, method, url, headers, body):
        self.made += 1
        return {"Agent-Badge": "BadgeOfAgent77", "Signature": f"signature-{self.made}"}


@pytest.fixture
def world(monkeypatch, tmp_path):
    export = tmp_path / "owner.export"
    export.write_text("{}")
    monkeypatch.setattr(config, "CONCORDIUM_DEV_OWNER_EXPORT", str(export))
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(config, "CONCORDIUM_MAX_PAYMENT_MICRO_CCD", "50000")
    # Paying needs an owner at level facts; tests/test_money_follows_proof.py is about the other levels.
    monkeypatch.setattr(power, "level_of", lambda user_id, **_kwargs: power.FACTS)
    # These tests are about the local wallet-export path. tests/test_budgets.py covers the persona's own wallet.
    monkeypatch.setattr(payments, "wallet_available", lambda user_id: False)
    # Every seller name resolves to one public address, so the address check passes without a real lookup.
    monkeypatch.setattr(public_address.socket, "getaddrinfo", lambda host, port, **kw: [(2, 1, 6, "", ("93.184.215.14", port))])
    proof = _Proof()
    monkeypatch.setattr(request_proof, "for_persona", lambda user_id: proof)
    written: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append({"user_id": user_id, **fields}))
    return {"proof": proof, "receipts": written, "export": str(export)}


def _paid(amount="20000"):
    return {"ok": True, "status": 200, "body": '{"summary":"text"}', "price": {"amount": amount, "asset": "CCD", "payTo": SELLER}, "paid": {"transaction": TX, "payer": "3fNm"}}


@pytest.mark.parametrize(("micro", "ccd"), [(20000, "0.02"), (1_000_000, "1"), (1_500_000, "1.5"), (1, "0.000001"), (0, "0")])
def test_an_amount_is_written_in_ccd_without_rounding(micro, ccd):
    assert payments.format_ccd(micro) == ccd


def test_a_purchase_hands_the_script_the_limit_and_one_signature_per_request(world):
    asked = {}

    def run(request):
        asked.update(request)
        return _paid()

    payments.buy(USER, URL, run=run)
    assert asked["url"] == URL and asked["max_micro_ccd"] == "50000" and asked["export"] == world["export"]
    # Asking for the price and asking again with the payment each need a signature of their own.
    assert [proof["Signature"] for proof in asked["proofs"]] == ["signature-1", "signature-2"]


def test_a_payment_leaves_one_receipt_that_says_what_to_whom_and_under_which_rule(world):
    bought = payments.buy(USER, URL, run=lambda request: _paid())
    assert bought["paid"] == {"transaction": TX, "amount": "0.02 CCD", "pay_to": SELLER}
    assert world["receipts"] == [
        {
            "user_id": USER,
            "kind": "action",
            "decided_by": "rule",
            "outcome": "done",
            "what": "Paid 0.02 CCD to 3PCgZj…wN2BsL for atlas.example.com",
            "detail": "payments up to 0.05 CCD",
            "source": f"payment:{TX}",
        }
    ]


def test_a_service_that_asks_for_nothing_costs_nothing_and_leaves_no_receipt(world):
    free = {"ok": True, "status": 200, "body": "hello", "price": None, "paid": None}
    assert payments.buy(USER, URL, run=lambda request: free)["paid"] is None
    assert world["receipts"] == []


def test_a_price_above_the_limit_is_not_paid_and_the_refusal_is_a_receipt(world):
    too_dear = {"ok": False, "error": "All payment requirements were rejected by spendControls", "price": {"amount": "900000", "asset": "CCD", "payTo": SELLER}}
    with pytest.raises(payments.PaymentError) as raised:
        payments.buy(USER, URL, run=lambda request: too_dear)
    assert "0.9 CCD" in str(raised.value) and "Nothing was paid" in str(raised.value)
    (receipt,) = world["receipts"]
    assert (receipt["outcome"], receipt["what"], receipt["detail"]) == ("refused", "Did not pay 0.9 CCD to 3PCgZj…wN2BsL for atlas.example.com", "payments up to 0.05 CCD")


def test_a_price_in_another_asset_is_not_paid(world):
    other = {"ok": False, "error": "rejected by spendControls", "price": {"amount": "10000", "asset": "USDR", "payTo": SELLER}}
    with pytest.raises(payments.PaymentError):
        payments.buy(USER, URL, run=lambda request: other)
    assert world["receipts"][0]["what"].startswith("Did not pay in USDR")


def test_a_failure_that_is_not_about_the_price_leaves_no_receipt(world):
    refused_at_the_gate = {"ok": False, "error": "the seller answered 401", "price": None}
    with pytest.raises(payments.PaymentError):
        payments.buy(USER, URL, run=lambda request: refused_at_the_gate)
    assert world["receipts"] == []


def test_a_persona_with_no_verified_owner_cannot_pay(world, monkeypatch):
    monkeypatch.setattr(request_proof, "for_persona", lambda user_id: None)
    with pytest.raises(payments.PaymentError) as raised:
        payments.buy(USER, URL, run=lambda request: pytest.fail("the paying script was run"))
    assert "verified owner" in str(raised.value)


def test_with_no_paying_account_nothing_is_attempted(world, monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_DEV_OWNER_EXPORT", "")
    with pytest.raises(payments.PaymentError):
        payments.buy(USER, URL, run=lambda request: pytest.fail("the paying script was run"))


def test_only_testnet_is_paid_on(world, monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "mainnet")
    assert payments.available() is False


def test_the_tool_reports_a_purchase_and_a_refusal_in_plain_words(world, monkeypatch):
    monkeypatch.setattr(payments, "buy", lambda user_id, url, body=None: {"status": 200, "body": "text", "price": None, "paid": {"transaction": TX, "amount": "0.02 CCD", "pay_to": SELLER}})
    assert tool.buy_from_agent_service(URL, user_id=USER) == {"status": "success", "http_status": 200, "reply_text": "text", "paid": {"transaction": TX, "amount": "0.02 CCD", "pay_to": SELLER}}

    def refuse(user_id, url, body=None):
        raise payments.PaymentError("atlas.example.com asks 0.9 CCD, and your limit is 0.05 CCD a payment. Nothing was paid.")

    monkeypatch.setattr(payments, "buy", refuse)
    answer = tool.buy_from_agent_service(URL, user_id=USER)
    assert answer["status"] == "not_bought" and "Nothing was paid" in answer["error_message"]
    assert tool.buy_from_agent_service(URL)["status"] == "error"


def test_a_purchase_another_agent_asks_for_waits_for_the_owner():
    from agent import orchestrator

    assert "buy_from_agent_service" in orchestrator.APPROVAL_REQUIRED_TOOLS
    summary = orchestrator._summarize_for_approval("buy_from_agent_service", {"url": URL}, "zns:someone")
    assert URL in summary and "within your limit" in summary
