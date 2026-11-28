"""The price of a call to a persona, and the receipt for being paid."""

import asyncio

import pytest
from fastapi import HTTPException
from starlette.requests import Request

import config
from agent import receipts
from agent.concordium import pricing, registration, sellers, service, tokens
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
    row = {"user_id": USER, "badge": BADGE, "token_id": "1259", "owner_account": OWNER, "status": "pinned", "price_micro_ccd": None}
    table = _Table(row)
    monkeypatch.setattr(registration, "load_record", lambda user_id: table.row)
    # The chain's agentWallet for token 1259. It starts as the owner, as the registry sets it at register.
    chain = {"1259": OWNER}
    monkeypatch.setattr(sellers, "registered_wallet", lambda token_id: chain[token_id])
    table.chain = chain
    monkeypatch.setattr(config, "get_supabase", lambda: type("Database", (), {"table": lambda self, name: table})())
    return table


def test_calls_are_free_until_the_owner_sets_a_price(persona):
    assert pricing.price_of(USER) is None
    assert pricing.set_price(USER, 20_000) == pricing.Price(micro_ccd=20_000, pay_to=OWNER, badge=BADGE)
    assert pricing.price_of(USER) == pricing.Price(micro_ccd=20_000, pay_to=OWNER, badge=BADGE)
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
    priced = {"micro_ccd": "20000", "eudemo": None, "prices": [{"asset": "CCD", "amount": "20000"}], "pay_to": OWNER, "badge": BADGE}
    assert _set("20000") == priced
    assert asyncio.run(concordium_api.concordium_price(USER)) == priced
    assert _set(None) == {"micro_ccd": None, "eudemo": None, "prices": [], "pay_to": None, "badge": None}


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


VAULT_ACCOUNT = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"


def test_the_price_names_the_wallet_on_chain_not_the_owner_in_the_database(persona):
    pricing.set_price(USER, 20_000)
    persona.chain["1259"] = VAULT_ACCOUNT
    assert pricing.price_of(USER) == pricing.Price(micro_ccd=20_000, pay_to=VAULT_ACCOUNT, badge=BADGE)
    # No wallet on chain any more (revoked or transferred): nobody is asked to pay.
    persona.chain["1259"] = None
    assert pricing.price_of(USER) is None
    assert pricing.asks_price(USER) is True


def test_a_registry_that_cannot_say_whom_to_pay_stops_the_price(persona, monkeypatch):
    persona.row["price_micro_ccd"] = 20_000

    def down(token_id):
        raise service.RegistryError("agent_of: the registry service is unreachable")

    monkeypatch.setattr(sellers, "registered_wallet", down)
    with pytest.raises(service.RegistryError):
        pricing.price_of(USER)



# ── EUDemo, a test euro token ─────────────────────────────────────────


@pytest.fixture
def allow_list(monkeypatch):
    """The accounts on the EUDemo allow list, as the wallet proxy would answer for each."""
    listed = {OWNER}
    monkeypatch.setattr(tokens, "listed", lambda account, unit: account in listed)
    return listed


def _set_both(**fields) -> dict:
    return asyncio.run(concordium_api.concordium_set_price(USER, concordium_api.PriceRequest(**fields), caller=Caller(user_id=USER)))


def test_a_call_can_be_priced_in_eudemo_next_to_ccd_and_each_unit_changes_alone(persona, allow_list):
    persona.row["price_eudemo"] = None
    both = _set_both(micro_ccd="20000", eudemo="500000")
    assert both["prices"] == [{"asset": "CCD", "amount": "20000"}, {"asset": "EUDemo", "amount": "500000"}]
    # Leaving EUDemo out of the request leaves it as it is; null stops taking it.
    assert _set_both(micro_ccd="30000")["eudemo"] == "500000"
    only = _set_both(micro_ccd=None)
    assert (only["micro_ccd"], only["prices"]) == (None, [{"asset": "EUDemo", "amount": "500000"}])
    assert pricing.asks_price(USER) is True
    assert _set_both(eudemo=None)["prices"] == []


def test_an_eudemo_price_nobody_could_receive_is_refused_in_words(persona, allow_list):
    persona.row["price_eudemo"] = None
    allow_list.clear()
    with pytest.raises(pricing.PriceError, match="is not on the EUDemo allow list yet"):
        pricing.set_price(USER, pricing.UNCHANGED, 500_000)
    assert persona.row["price_eudemo"] is None


def test_an_eudemo_price_before_the_database_update_says_so(persona, allow_list, monkeypatch):
    class _Old(_Table):
        def execute(self):
            if self._changes and "price_eudemo" in self._changes:
                raise RuntimeError("Could not find the 'price_eudemo' column of 'persona_concordium' in the schema cache")
            return super().execute()

    old = _Old(persona.row)
    monkeypatch.setattr(config, "get_supabase", lambda: type("Database", (), {"table": lambda self, name: old})())
    with pytest.raises(pricing.PriceError, match="0021_eudemo"):
        pricing.set_price(USER, pricing.UNCHANGED, 500_000)
    assert pricing.set_price(USER, 20_000).micro_ccd == 20_000


def test_a_paid_call_in_eudemo_names_the_unit_and_an_unknown_unit_is_refused(ledger):
    assert _paid(GATE_KEY, micro_ccd=None, amount="500000", asset="EUDemo") == {"recorded": True}
    assert ledger[0]["what"] == "Was paid 0.5 EUDemo by agent JyP9…n7WL for a call"
    with pytest.raises(HTTPException) as raised:
        _paid(GATE_KEY, micro_ccd=None, amount="500000", asset="EURR")
    assert raised.value.status_code == 409
