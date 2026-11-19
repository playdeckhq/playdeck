"""The price of a call to a persona, and the receipt for being paid."""

import asyncio

import pytest
from fastapi import HTTPException
from starlette.requests import Request

import config
from agent import receipts
from agent.concordium import pricing, registration
from api import concordium as concordium_api
from api.guards import Caller

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
BADGE = "JyP9YJXsY5RunpKRBn7WL"
TRANSACTION = "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d"
GATE_KEY = "the-gate-key-for-these-tests"


class _Table:
    """The one row of persona_concordium these tests need."""

    def __init__(self, row: dict | None):
        self.row, self._changes = row, None

    def update(self, changes):
        self._changes = changes
        return self

    def eq(self, column, value):
        return self

    def execute(self):
        if self._changes is not None and self.row is not None:
            self.row.update(self._changes)
        self._changes = None
        return type("Result", (), {"data": [] if self.row is None else [self.row]})()


@pytest.fixture
def persona(monkeypatch):
    """A persona with a verified owner and no price. Tests change the row to change the case."""
    row = {"user_id": USER, "badge": BADGE, "owner_account": OWNER, "status": "pinned", "price_micro_ccd": None}
    table = _Table(row)
    monkeypatch.setattr(registration, "load_record", lambda user_id: table.row)
    monkeypatch.setattr(config, "get_supabase", lambda: type("Database", (), {"table": lambda self, name: table})())
    return table


def test_calls_are_free_until_the_owner_sets_a_price(persona):
    assert pricing.price_of(USER) is None
    assert pricing.set_price(USER, 20_000) == pricing.Price(micro_ccd=20_000, pay_to=OWNER)
    assert pricing.price_of(USER) == pricing.Price(micro_ccd=20_000, pay_to=OWNER)
    assert pricing.set_price(USER, None) is None
    assert pricing.price_of(USER) is None


@pytest.mark.parametrize("amount", [0, -1, pricing.MAX_PRICE_MICRO_CCD + 1])
def test_a_price_out_of_range_is_refused(persona, amount):
    with pytest.raises(pricing.PriceError):
        pricing.set_price(USER, amount)
    assert persona.row["price_micro_ccd"] is None


@pytest.mark.parametrize("change", [{"badge": None}, {"owner_account": None}, {"status": "revoked"}])
def test_a_persona_with_nobody_to_pay_cannot_have_a_price(persona, change):
    persona.row.update(change)
    with pytest.raises(pricing.PriceError):
        pricing.set_price(USER, 20_000)


def test_a_price_is_no_longer_asked_once_the_persona_is_revoked(persona):
    pricing.set_price(USER, 20_000)
    persona.row["status"] = "revoked"
    assert pricing.price_of(USER) is None


def test_a_persona_with_no_record_has_no_price_and_nothing_to_clear(persona):
    persona.row = None
    assert pricing.price_of(USER) is None
    assert pricing.set_price(USER, None) is None


def test_the_app_is_told_the_price_as_digits(persona):
    persona.row.update({"network": "testnet", "key_namespace": "eip155:84532", "key_address": "0xabc", "price_micro_ccd": 20_000})
    assert registration.describe(USER, persona.row)["price_micro_ccd"] == "20000"
    persona.row["price_micro_ccd"] = None
    assert registration.describe(USER, persona.row)["price_micro_ccd"] is None


# ── The routes ────────────────────────────────────────────────────────


def _request(gate_key: str | None) -> Request:
    headers = [] if gate_key is None else [(b"x-gate-key", gate_key.encode())]
    return Request({"type": "http", "method": "POST", "path": "/", "headers": headers})


def _set(micro_ccd: str | None) -> dict:
    return asyncio.run(concordium_api.concordium_set_price(USER, concordium_api.PriceRequest(micro_ccd=micro_ccd), caller=Caller(user_id=USER)))


def test_the_owner_sets_and_clears_the_price_and_anyone_can_read_it(persona):
    assert _set("20000") == {"micro_ccd": "20000", "pay_to": OWNER}
    assert asyncio.run(concordium_api.concordium_price(USER)) == {"micro_ccd": "20000", "pay_to": OWNER}
    assert _set(None) == {"micro_ccd": None, "pay_to": None}


@pytest.mark.parametrize("text", ["0.02", "-5", "2e4", "", " 20000", "٢٠٠٠٠", "9" * 19])
def test_an_amount_that_is_not_plain_digits_is_refused(persona, text):
    with pytest.raises(HTTPException) as raised:
        _set(text)
    assert raised.value.status_code == 400
    assert persona.row["price_micro_ccd"] is None


def test_a_price_nobody_could_be_paid_is_a_conflict(persona):
    persona.row["badge"] = None
    with pytest.raises(HTTPException) as raised:
        _set("20000")
    assert raised.value.status_code == 409


def _paid(gate_key: str | None, **changes) -> dict:
    body = concordium_api.PaidRequest(**{"badge": BADGE, "micro_ccd": "20000", "transaction": TRANSACTION, **changes})
    return asyncio.run(concordium_api.concordium_paid(USER, body, _request(gate_key)))


@pytest.fixture
def ledger(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    written: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append({"user_id": user_id, **fields}) or {"hash": "a" * 64})
    return written


def test_a_paid_call_becomes_a_receipt_that_names_the_transfer(ledger):
    assert _paid(GATE_KEY) == {"recorded": True}
    assert ledger == [{
        "user_id": USER,
        "kind": "action",
        "decided_by": "rule",
        "outcome": "done",
        "what": "Was paid 0.02 CCD by agent JyP9…n7WL for a call",
        "detail": "your price for a call",
        "source": f"payment:{TRANSACTION}",
    }]


@pytest.mark.parametrize("gate_key", [None, "", "not-the-key"])
def test_only_the_gateway_can_say_a_call_was_paid(ledger, gate_key):
    with pytest.raises(HTTPException) as raised:
        _paid(gate_key)
    assert raised.value.status_code == 404
    assert ledger == []


def test_without_a_gate_nobody_can_report_a_payment(ledger, monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    with pytest.raises(HTTPException) as raised:
        _paid("")
    assert raised.value.status_code == 404
    assert ledger == []


@pytest.mark.parametrize(
    "changes",
    [{"badge": "not a badge"}, {"transaction": "abc"}, {"transaction": TRANSACTION.upper()}, {"micro_ccd": "0"}, {"micro_ccd": str(pricing.MAX_PRICE_MICRO_CCD + 1)}],
)
def test_a_report_that_could_not_be_a_settled_payment_is_refused(ledger, changes):
    with pytest.raises(HTTPException) as raised:
        _paid(GATE_KEY, **changes)
    assert raised.value.status_code == 409
    assert ledger == []


def test_a_receipt_that_could_not_be_written_asks_the_gateway_to_report_again(ledger, monkeypatch):
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: None)
    with pytest.raises(HTTPException) as raised:
        _paid(GATE_KEY)
    assert raised.value.status_code == 503
