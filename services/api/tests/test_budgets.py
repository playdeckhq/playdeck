"""
Spending inside limits (agent/budgets.py, the wallet path of agent/concordium/payments.py, api/budgets.py).

No network, no chain and no vault: Supabase is a dict of lists, the seller and the wallet proxy are a function
that answers like them, the vault is two functions, and the owner's device is a software authenticator whose
passkey answers are checked by the real WebAuthn library.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import itertools
import json
from datetime import datetime, timedelta, timezone

import cbor2
import httpx
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import budgets, power, receipts
from agent.concordium import payments, request_proof, sellers, tokens
from api import budgets as budgets_api
from mcp.tools import concordium_payments as buy_tool
from services import public_address, telegram_notify, vault_client

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
SELLER = "3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL"
PERSONA_ACCOUNT = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
SPONSOR = "2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr"
URL = "https://weather.example/today"
TX = "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d"
# A public address (in 93.184.215.0/24) the seller's name resolves to in these tests.
SELLER_IP = "93.184.215.14"
ORIGIN = "https://app.playdeck.co"
RP_ID = "app.playdeck.co"


# ── Stand-ins ─────────────────────────────────────────────────────────


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_Db", name: str):
        self.db, self.name = db, name
        self.filters: list = []
        self.write = None
        self.ordering: tuple[str, bool] | None = None
        self.count: int | None = None

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self.filters.append(lambda row: row.get(column) == value)
        return self

    def in_(self, column, values):
        self.filters.append(lambda row: row.get(column) in values)
        return self

    def is_(self, column, value):
        assert value == "null"
        self.filters.append(lambda row: row.get(column) is None)
        return self

    def order(self, column, desc=False):
        self.ordering = (column, desc)
        return self

    def limit(self, count):
        self.count = count
        return self

    def insert(self, row):
        self.write = ("insert", row)
        return self

    def update(self, values):
        self.write = ("update", values)
        return self

    def execute(self):
        if self.db.missing:
            error = Exception("relation does not exist")
            error.code = "42P01"
            raise error
        rows = self.db.tables.setdefault(self.name, [])
        if self.write and self.write[0] == "insert":
            row = {"created_at": f"2026-11-21T00:00:{next(self.db.clock):02d}+00:00", **self.write[1]}
            row.setdefault("id", f"{self.name}-{len(rows) + 1}")
            rows.append(row)
            return _Result([dict(row)])
        matched = [row for row in rows if all(test(row) for test in self.filters)]
        if self.write:
            for row in matched:
                row.update(self.write[1])
            return _Result([dict(row) for row in matched])
        if self.ordering:
            column, desc = self.ordering
            matched.sort(key=lambda row: row.get(column) or "", reverse=desc)
        if self.count is not None:
            matched = matched[: self.count]
        return _Result([dict(row) for row in matched])


class _Db:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.missing = False
        self.clock = itertools.count()

    def table(self, name):
        return _Query(self, name)


class _Proof:
    def headers(self, method, url, headers, body):
        return {"Agent-Badge": "BadgeOfAgent77", "Signature": "sig"}


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class _Authenticator:
    """The owner's phone: a P-256 passkey that registers and signs the way a platform authenticator does."""

    def __init__(self, rp_id: str = RP_ID, origin: str = ORIGIN):
        self.rp_id, self.origin = rp_id, origin
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.credential_id = b"credential-0001"
        self.counter = 0

    def register(self, options: dict) -> dict:
        numbers = self.key.public_key().public_numbers()
        cose = cbor2.dumps({1: 2, 3: -7, -1: 1, -2: numbers.x.to_bytes(32, "big"), -3: numbers.y.to_bytes(32, "big")})
        attested = bytes(16) + len(self.credential_id).to_bytes(2, "big") + self.credential_id + cose
        # Flags: user present, user verified, attested credential data included.
        auth = hashlib.sha256(self.rp_id.encode()).digest() + bytes([0x45]) + (0).to_bytes(4, "big") + attested
        client = json.dumps({"type": "webauthn.create", "challenge": options["challenge"], "origin": self.origin}).encode()
        return {
            "id": _b64url(self.credential_id),
            "rawId": _b64url(self.credential_id),
            "type": "public-key",
            "response": {"clientDataJSON": _b64url(client), "attestationObject": _b64url(cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth})), "transports": ["internal"]},
            "clientExtensionResults": {},
        }

    def tap(self, challenge_b64url: str, *, origin: str | None = None) -> dict:
        self.counter += 1
        auth = hashlib.sha256(self.rp_id.encode()).digest() + bytes([0x05]) + self.counter.to_bytes(4, "big")
        client = json.dumps({"type": "webauthn.get", "challenge": challenge_b64url, "origin": origin or self.origin}).encode()
        signature = self.key.sign(auth + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return {
            "id": _b64url(self.credential_id),
            "rawId": _b64url(self.credential_id),
            "type": "public-key",
            "response": {"clientDataJSON": _b64url(client), "authenticatorData": _b64url(auth), "signature": _b64url(signature)},
            "clientExtensionResults": {},
        }


def _required(amount: str = "20000", pay_to: str = SELLER, *, prices: list[tuple[str, str]] | None = None) -> str:
    accepts = [
        {
            "scheme": "exact",
            "network": budgets.TESTNET,
            "amount": price,
            "asset": asset,
            "payTo": pay_to,
            "maxTimeoutSeconds": 60,
            "extra": {"feePayer": SPONSOR},
        }
        for asset, price in (prices or [("CCD", amount)])
    ]
    offer = {"x402Version": 2, "resource": {"url": URL}, "accepts": accepts}
    return base64.b64encode(json.dumps(offer).encode()).decode()


class _Seller:
    """
    The paid service, reached through payments._fetch: 402 with a price, then 200 with a settlement for a paid
    request. Also the wallet proxy, reached through httpx.get.
    """

    def __init__(self):
        self.amount = "20000"
        # Every price the seller names, as (asset, amount); None: one price in CCD of `amount`.
        self.prices: list[tuple[str, str]] | None = None
        self.calls: list[dict] = []
        self.settles = True
        self.redirect: str | None = None

    def get(self, url, headers=None, timeout=None):
        assert url.startswith(payments.WALLET_PROXY), f"only the wallet proxy is asked with httpx.get, not {url}"
        return httpx.Response(200, json={"nonce": 4, "allFinal": True}, request=httpx.Request("GET", url))

    def fetch(self, url, headers, host):
        self.calls.append({"url": url, "headers": dict(headers), "host": host})
        request = httpx.Request("GET", url)
        if self.redirect:
            return httpx.Response(302, headers={"location": self.redirect}, request=request)
        if "PAYMENT-SIGNATURE" not in headers:
            return httpx.Response(402, headers={"payment-required": _required(self.amount, prices=self.prices)}, request=request)
        settled = {"success": self.settles, "transaction": TX if self.settles else "", "network": budgets.TESTNET, "payer": PERSONA_ACCOUNT}
        if not self.settles:
            settled["errorReason"] = "spend_not_approved"
        header = base64.b64encode(json.dumps(settled).encode()).decode()
        return httpx.Response(200 if self.settles else 402, text='{"forecast":"sun"}', headers={"payment-response": header}, request=request)


@pytest.fixture
def world(monkeypatch):
    db = _Db()
    monkeypatch.setattr(config, "get_supabase", lambda: db)
    monkeypatch.setattr(config, "FRONTEND_URL", ORIGIN)
    monkeypatch.setattr(config, "FRONTEND_EXTRA_ORIGINS", [])
    written: list[dict] = []

    def record(user_id, **fields):
        receipt = {"user_id": user_id, "hash": hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest(), **fields}
        written.append(receipt)
        return receipt

    monkeypatch.setattr(receipts, "record", record)
    # Paying needs an owner at level facts; tests/test_money_follows_proof.py is about the other levels.
    monkeypatch.setattr(power, "level_of", lambda user_id, **_kwargs: power.FACTS)
    monkeypatch.setattr(request_proof, "for_persona", lambda user_id: _Proof())
    # Concordium's word on each payee: SELLER is the registered wallet of an Active agent, anyone else is unknown.
    verdicts: dict[str, sellers.SellerCheck] = {SELLER: sellers.SellerCheck("verified", "registered wallet", "BadgeOfSeller1", "77")}
    monkeypatch.setattr(sellers, "check", lambda url, accepted, pay_to: verdicts.get(pay_to, sellers.SellerCheck("unverified", f"no agent on Concordium is paid at {pay_to}")))
    vault: dict = {"signed": [], "limits": [], "token_limits": [], "passkeys": []}
    monkeypatch.setattr(vault_client, "configured", lambda: True)
    monkeypatch.setattr(vault_client, "wallet_address", lambda user_id: PERSONA_ACCOUNT)
    monkeypatch.setattr(vault_client, "wallet_limits", lambda user_id, limit, tokens=None: (vault["limits"].append(limit), vault["token_limits"].append(tokens)))
    monkeypatch.setattr(vault_client, "wallet_add_passkey", lambda *args: vault["passkeys"].append(args))

    def wallet_sign(persona, **fields):
        vault["signed"].append({"persona": persona, **fields})
        memo = ("playdeck receipt " + fields["receipt_hash"]).encode()
        return {"signed_transaction": {"version": 1, "header": {"sender": PERSONA_ACCOUNT}, "payload": {"type": "transferWithMemo", "memo": memo.hex(), "toAddress": fields["request"]["payee"], "amount": fields["request"]["amount_micro_ccd"]}, "signatures": {"sender": {"0": {"0": "ab" * 64}}}}}

    monkeypatch.setattr(vault_client, "wallet_sign", wallet_sign)
    seller = _Seller()
    monkeypatch.setattr(payments.httpx, "get", seller.get)
    monkeypatch.setattr(payments, "_fetch", seller.fetch)
    dns: dict[str, list[str]] = {"weather.example": [SELLER_IP]}
    looked_up: list[str] = []

    def getaddrinfo(host, port, **_kwargs):
        looked_up.append(host)
        if host not in dns:
            raise public_address.socket.gaierror(f"{host} is not known")
        return [(2, 1, 6, "", (address, port)) for address in dns[host]]

    monkeypatch.setattr(public_address.socket, "getaddrinfo", getaddrinfo)
    pushed: list[tuple] = []
    monkeypatch.setattr(telegram_notify, "push_spend", lambda *args: pushed.append(args))
    return {"db": db, "receipts": written, "vault": vault, "seller": seller, "dns": dns, "looked_up": looked_up, "pushed": pushed, "verdicts": verdicts}


def _budget(cap=100_000, **overrides):
    terms = {"name": "Trip planning", "cap_micro_ccd": cap, "ends_at": datetime.now(timezone.utc) + timedelta(days=7), "payees": []}
    return budgets.create_budget(USER, **{**terms, **overrides})


def _offer(amount=20000, pay_to=SELLER):
    return budgets.read_offer(_required(str(amount), pay_to))


def _with_passkey(world) -> _Authenticator:
    device = _Authenticator()
    options = budgets.registration_options(USER, ORIGIN, "owner@example.com")
    budgets.finish_registration(USER, ORIGIN, device.register(options), "Phone")
    return device


def _tap(device: _Authenticator, spend_id: str) -> dict:
    options = budgets.approval_options(USER, spend_id, ORIGIN)["options"]
    return budgets.approve_with_passkey(USER, spend_id, ORIGIN, device.tap(options["challenge"]))


# ── Budgets ───────────────────────────────────────────────────────────


def test_a_budget_is_the_owners_act_with_a_receipt_and_starts_full(world):
    made = _budget(payees=["Weather.Example", SELLER])
    assert (made["remaining_micro_ccd"], made["state"], made["payees"]) == (100_000, "active", sorted([SELLER, "weather.example"]))
    (receipt,) = world["receipts"]
    assert (receipt["decided_by"], receipt["what"]) == ("you", "Gave your agent a budget of 0.1 CCD for Trip planning")
    assert "a tap for every spend" in receipt["detail"]
    # The vault is told the no-tap limit: zero, so every spend waits for a tap.
    assert world["vault"]["limits"] == [0]


@pytest.mark.parametrize(
    "overrides",
    [
        {"cap": 0},
        {"cap": budgets.MAX_CAP_MICRO_CCD + 1},
        {"ends_at": datetime.now(timezone.utc) - timedelta(minutes=1)},
        {"ends_at": datetime.now(timezone.utc) + timedelta(days=400)},
        {"ask_above_micro_ccd": 200_000},
        {"payees": ["not a host"]},
        {"name": "   "},
    ],
)
def test_a_budget_that_makes_no_sense_is_refused(world, overrides):
    cap = overrides.pop("cap", 100_000)
    with pytest.raises(budgets.BudgetError):
        _budget(cap=cap, **overrides)


def test_reads_answer_empty_and_writes_say_so_before_the_migration(world):
    world["db"].missing = True
    assert budgets.list_budgets(USER) == [] and budgets.list_spends(USER) == []
    with pytest.raises(budgets.BudgetError) as raised:
        _budget()
    assert raised.value.status == 503


# ── Spend requests ────────────────────────────────────────────────────


def test_the_sellers_price_is_read_exactly_from_its_402(world):
    offer = _offer(20000)
    assert (offer.amount_micro_ccd, offer.payee, offer.asset, offer.fee_payer, offer.network) == (20000, SELLER, "CCD", SPONSOR, budgets.TESTNET)
    assert budgets.read_offer(None) is None and budgets.read_offer("not base64 json") is None


def test_with_no_budget_nothing_is_asked_and_the_refusal_is_a_receipt(world):
    with pytest.raises(budgets.BudgetError) as raised:
        budgets.create_spend_request(USER, URL, _offer())
    assert "no active budget" in str(raised.value)
    (row,) = world["db"].tables["persona_spend_requests"]
    assert row["status"] == "refused"
    assert world["receipts"][-1]["outcome"] == "refused"


def test_a_spend_request_carries_the_exact_price_and_hashes_its_own_terms(world):
    budget = _budget()
    made = budgets.create_spend_request(USER, URL, _offer(20000))
    request = made["request"]
    assert (made["status"], made["amount_micro_ccd"], made["payee"], made["budget"]["id"]) == ("pending", 20000, SELLER, budget["id"])
    assert (request["amount_micro_ccd"], request["host"], request["task"], request["network"]) == ("20000", "weather.example", "Trip planning", budgets.TESTNET)
    assert made["hash"] == hashlib.sha256(json.dumps(request, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def test_a_spend_beyond_what_is_left_or_to_another_seller_or_an_unverified_one_is_refused(world):
    _budget(cap=30_000, payees=["weather.example"])
    budgets.create_spend_request(USER, URL, _offer(20000))
    world["db"].tables["persona_spend_requests"][0]["status"] = "approved"
    # 20,000 of 30,000 is set aside by the approval, so 20,000 more does not fit
    with pytest.raises(budgets.BudgetError, match="only 0.01 of 0.03 CCD is left"):
        budgets.create_spend_request(USER, URL, _offer(20000))
    with pytest.raises(budgets.BudgetError, match="none of your budgets lets your agent pay news.example"):
        budgets.create_spend_request(USER, "https://news.example/x", _offer(1000))
    stranger = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
    with pytest.raises(budgets.BudgetError, match="not a verified agent"):
        budgets.create_spend_request(USER, URL, _offer(1000, pay_to=stranger))


def test_revoking_a_budget_releases_what_was_not_drawn_and_refuses_its_open_draws(world):
    budget = _budget(cap=100_000)
    drawn = budgets.create_spend_request(USER, URL, _offer(20000))
    world["db"].tables["persona_spend_requests"][0]["status"] = "paid"
    waiting = budgets.create_spend_request(USER, URL, _offer(5000))
    budgets.set_budget_status(USER, budget["id"], "revoked")
    assert budgets.spend(USER, waiting["id"])["status"] == "refused"
    assert budgets.spend(USER, drawn["id"])["status"] == "paid"
    receipt = world["receipts"][-1]
    assert receipt["what"] == "Revoked the budget Trip planning"
    assert "0.02 CCD was drawn, the other 0.08 CCD is released" in receipt["detail"]
    with pytest.raises(budgets.BudgetError, match="revoked"):
        budgets.set_budget_status(USER, budget["id"], "active")


def test_the_same_check_runs_again_right_before_a_draw_is_paid(world, monkeypatch):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    _tap(device, spend["id"])
    # The seller's agent was switched off on Concordium between the tap and the payment.
    world["verdicts"][SELLER] = sellers.SellerCheck("refused", "agent BadgeOfSeller1 is revoked on Concordium", "BadgeOfSeller1", "77")
    with pytest.raises(payments.PaymentError, match="Concordium shows agent BadgeOfSeller1 is revoked"):
        payments.pay_spend(USER, spend["id"])
    assert world["vault"]["signed"] == []
    assert budgets.spend(USER, spend["id"])["status"] == "failed"


def test_the_allow_check_names_the_rule_that_refused(world):
    _budget(cap=10_000, payees=["weather.example"])
    (made,) = budgets.list_budgets(USER)
    assert budgets.allows(made, host="weather.example", payee=SELLER, amount=10_000, verified=True) == (True, "", "")
    assert budgets.allows(made, host="news.example", payee=SELLER, amount=1, verified=True)[1] == "destination"
    assert budgets.allows(made, host="weather.example", payee=SELLER, amount=10_001, verified=True)[1] == "room"
    assert budgets.allows({**made, "state": "paused"}, host="weather.example", payee=SELLER, amount=1, verified=True)[1] == "state"
    assert budgets.allows(made, host="weather.example", payee=SELLER, amount=1, verified=False)[1] == "verified"


def test_a_paused_or_ended_budget_pays_nothing(world):
    budget = _budget()
    budgets.set_budget_status(USER, budget["id"], "paused")
    with pytest.raises(budgets.BudgetError):
        budgets.create_spend_request(USER, URL, _offer())
    budgets.set_budget_status(USER, budget["id"], "revoked")
    with pytest.raises(budgets.BudgetError, match="revoked"):
        budgets.set_budget_status(USER, budget["id"], "active")


# ── Passkeys and approval ─────────────────────────────────────────────


def test_a_passkey_is_added_checked_and_handed_to_the_vault(world):
    _with_passkey(world)
    (saved,) = budgets.list_passkeys(USER)
    assert (saved["label"], saved["rp_id"], saved["in_vault"]) == ("Phone", RP_ID, True)
    persona, credential_id, der, rp_id, origins = world["vault"]["passkeys"][0]
    assert (persona, credential_id, rp_id, origins) == (USER, _b64url(b"credential-0001"), RP_ID, [ORIGIN])
    assert world["receipts"][-1]["what"] == "Added a passkey for approving spends: Phone"


def test_a_passkey_from_another_site_is_not_added(world):
    with pytest.raises(budgets.BudgetError) as raised:
        budgets.registration_options(USER, "https://evil.example", "owner")
    assert raised.value.status == 403


def test_the_tap_approves_exactly_one_spend_and_its_receipt_hash_is_kept(world):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    approved = _tap(device, spend["id"])
    row = budgets.spend(USER, spend["id"])
    assert (row["status"], row["passkey_id"]) == ("approved", _b64url(b"credential-0001"))
    assert row["receipt_hash"] == approved["receipt_hash"] == world["receipts"][-1]["hash"]
    assert world["receipts"][-1]["what"] == "Approved paying 0.02 CCD to 3PCgZj…wN2BsL for weather.example"
    # The same tap cannot approve it twice.
    with pytest.raises(budgets.BudgetError):
        _tap(device, spend["id"])


def test_a_tap_on_other_bytes_does_not_approve(world):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    other = _b64url(hashlib.sha256(b"a different spend").digest())
    with pytest.raises(budgets.BudgetError) as raised:
        budgets.approve_with_passkey(USER, spend["id"], ORIGIN, device.tap(other))
    assert raised.value.status == 403 and budgets.spend(USER, spend["id"])["status"] == "pending"


def test_an_expired_spend_cannot_be_approved(world):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    world["db"].tables["persona_spend_requests"][0]["expires_at"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    with pytest.raises(budgets.BudgetError):
        _tap(device, spend["id"])
    assert budgets.spend(USER, spend["id"])["status"] == "expired"


def test_a_declined_spend_is_a_receipt_and_stays_unpaid(world):
    _budget()
    spend = budgets.create_spend_request(USER, URL, _offer())
    budgets.decline(USER, spend["id"])
    assert budgets.spend(USER, spend["id"])["status"] == "declined"
    assert world["receipts"][-1]["outcome"] == "declined"


# ── Paying from the persona's account ─────────────────────────────────


def test_the_persona_asks_first_and_pays_only_after_the_tap(world):
    _budget()
    device = _with_passkey(world)
    # when the persona wants the answer, it learns the price and waits
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, URL)
    assert "asks 0.02 CCD" in str(waiting.value) and world["vault"]["signed"] == []
    # asking again does not write a second request
    with pytest.raises(payments.ApprovalNeeded) as again:
        payments.buy(USER, URL)
    assert again.value.spend["id"] == waiting.value.spend["id"]
    # the owner hears once, with the link that opens this spend's approval in the app
    link = f"{ORIGIN}/dashboard/wallet?spend={waiting.value.spend['id']}"
    assert waiting.value.link == again.value.link == link
    assert world["pushed"] == [(USER, str(waiting.value), link)]
    # the owner taps, and the spend is paid
    spend_id = waiting.value.spend["id"]
    approved = _tap(device, spend_id)
    bought = payments.pay_spend(USER, spend_id)
    assert bought["paid"] == {"transaction": TX, "amount": "0.02 CCD", "pay_to": SELLER}
    (signed,) = world["vault"]["signed"]
    assert (signed["spend_id"], signed["receipt_hash"], signed["sponsor"], signed["nonce"]) == (spend_id, approved["receipt_hash"], SPONSOR, 4)
    assert signed["assertion"]["credential_id"] == _b64url(b"credential-0001")
    # the payment went with the vault's transfer, the approved requirement and the persona's request proof
    paid_call = world["seller"].calls[-1]
    payment = json.loads(base64.b64decode(paid_call["headers"]["PAYMENT-SIGNATURE"]))
    assert payment["accepted"]["amount"] == "20000" and payment["payload"]["signedTransaction"]["payload"]["toAddress"] == SELLER
    assert paid_call["headers"]["Agent-Badge"] == "BadgeOfAgent77"
    row = budgets.spend(USER, spend_id)
    assert (row["status"], row["tx_hash"], row["payer"]) == ("paid", TX, PERSONA_ACCOUNT)
    assert world["receipts"][-1]["source"] == f"payment:{TX}" and world["receipts"][-1]["decided_by"] == "you"
    # the persona gets the bought answer once; the next ask is a new purchase
    assert payments.buy(USER, URL)["body"] == '{"forecast":"sun"}'
    with pytest.raises(payments.ApprovalNeeded):
        payments.buy(USER, URL)


def test_an_approved_spend_pays_once(world):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    _tap(device, spend["id"])
    payments.pay_spend(USER, spend["id"])
    with pytest.raises(payments.PaymentError, match="already paid"):
        payments.pay_spend(USER, spend["id"])
    assert len(world["vault"]["signed"]) == 1


def test_a_seller_that_raises_its_price_after_the_tap_is_not_paid(world):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    _tap(device, spend["id"])
    world["seller"].amount = "30000"
    with pytest.raises(payments.PaymentError, match="changed its price"):
        payments.pay_spend(USER, spend["id"])
    assert world["vault"]["signed"] == [] and budgets.spend(USER, spend["id"])["status"] == "failed"
    assert world["receipts"][-1]["outcome"] == "failed"


def test_a_spend_whose_budget_was_paused_after_the_tap_is_not_paid(world):
    budget = _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    _tap(device, spend["id"])
    budgets.set_budget_status(USER, budget["id"], "paused")
    with pytest.raises(payments.PaymentError, match="paused, revoked or ended"):
        payments.pay_spend(USER, spend["id"])
    assert world["vault"]["signed"] == []


def test_a_settlement_the_facilitator_refused_is_a_failure_with_a_receipt(world):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    _tap(device, spend["id"])
    world["seller"].settles = False
    with pytest.raises(payments.PaymentError, match="spend_not_approved"):
        payments.pay_spend(USER, spend["id"])
    assert budgets.spend(USER, spend["id"])["status"] == "failed"


def test_inside_the_no_tap_limit_the_persona_pays_by_the_rule(world):
    _budget(ask_above_micro_ccd=20_000)
    assert world["vault"]["limits"] == [20_000]
    bought = payments.buy(USER, URL)
    assert bought["paid"]["transaction"] == TX
    (signed,) = world["vault"]["signed"]
    assert signed["assertion"] is None
    decided = [r["decided_by"] for r in world["receipts"] if r["what"].startswith(("Approved", "Paid"))]
    assert decided == ["rule", "rule"]
    assert world["pushed"] == []


def test_a_market_purchase_checks_the_payee_against_the_listed_sellers_wallet(world, monkeypatch):
    _budget(ask_above_micro_ccd=20_000)
    asked: list[tuple] = []
    judged: list[sellers.SellerCheck] = []

    def check_listed(token_id, accepted, pay_to):
        asked.append((token_id, pay_to))
        return sellers.SellerCheck("verified", "the listing's seller, active on Concordium", "BadgeOfSeller1", token_id)

    monkeypatch.setattr(sellers, "check_listed", check_listed)
    making = budgets.create_spend_request

    def create_spend_request(*args, **kwargs):
        judged.append(kwargs["seller"])
        return making(*args, **kwargs)

    monkeypatch.setattr(budgets, "create_spend_request", create_spend_request)
    bought = payments.buy(USER, URL, seller_token_id="77")
    assert bought["paid"]["transaction"] == TX
    assert asked == [("77", SELLER)] and judged[0].verified and judged[0].token_id == "77"


def test_a_free_answer_costs_nothing_and_writes_no_spend(world, monkeypatch):
    _budget()
    monkeypatch.setattr(payments, "_fetch", lambda url, headers, host: httpx.Response(200, text="free", request=httpx.Request("GET", url)))
    assert payments.buy(USER, URL) == {"status": 200, "body": "free", "price": None, "paid": None}
    assert world["db"].tables.get("persona_spend_requests", []) == []


# ── Which addresses the persona may fetch ─────────────────────────────


@pytest.mark.parametrize(
    "url",
    [
        "http://weather.example/today",
        "https://user:pass@weather.example/today",
        "https://127.0.0.1/admin",
        "https://10.0.0.1/internal",
        "https://169.254.169.254/latest/meta-data/",
        "https://[::1]/x",
        "https://[::ffff:127.0.0.1]/x",
        "https://weather.example:0/today",
    ],
)
def test_an_address_off_the_public_internet_is_never_fetched(world, url):
    _budget()
    with pytest.raises(payments.PaymentError, match="Nothing was bought"):
        payments.buy(USER, url, run=lambda request: pytest.fail("the paying script was run"))
    assert world["seller"].calls == []
    assert world["db"].tables.get("persona_spend_requests", []) == []


def test_a_name_with_one_private_answer_among_public_ones_is_refused(world):
    _budget()
    world["dns"]["mixed.example"] = [SELLER_IP, "10.0.0.5"]
    with pytest.raises(payments.PaymentError, match="not on the public internet"):
        payments.buy(USER, "https://mixed.example/today")
    assert world["seller"].calls == []


def test_a_public_name_is_reached_at_the_checked_ip_with_its_own_name_in_host_and_tls(world):
    _budget()
    with pytest.raises(payments.ApprovalNeeded):
        payments.buy(USER, URL)
    (call,) = world["seller"].calls
    assert (call["url"], call["headers"]["Host"], call["host"]) == (f"https://{SELLER_IP}:443/today", "weather.example", "weather.example")


def test_a_redirect_is_never_followed(world):
    _budget()
    world["seller"].redirect = "https://169.254.169.254/latest/meta-data/"
    with pytest.raises(payments.PaymentError, match="redirect"):
        payments.buy(USER, URL)
    assert len(world["seller"].calls) == 1


def test_a_name_that_moved_to_a_private_address_after_the_tap_is_not_paid(world):
    _budget()
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, _offer())
    _tap(device, spend["id"])
    world["dns"]["weather.example"] = ["127.0.0.1"]
    with pytest.raises(payments.PaymentError, match="not on the public internet"):
        payments.pay_spend(USER, spend["id"])
    assert world["seller"].calls == [] and world["vault"]["signed"] == []
    assert budgets.spend(USER, spend["id"])["status"] == "failed"


def test_the_fetch_goes_to_the_ip_sends_the_name_and_stops_at_a_redirect_and_the_size_cap(monkeypatch):
    seen: list[httpx.Request] = []
    answers = iter([httpx.Response(302, headers={"location": "https://169.254.169.254/"}), httpx.Response(200, content=b"x" * (payments._MAX_BODY_BYTES + 10))])

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return next(answers)

    real_client = httpx.Client
    monkeypatch.setattr(payments.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs))
    moved = payments._fetch(f"https://{SELLER_IP}:443/today", {"Host": "weather.example"}, "weather.example")
    assert moved.status_code == 302 and len(seen) == 1
    (request,) = seen
    assert (request.url.host, request.headers["host"], request.extensions["sni_hostname"]) == (SELLER_IP, "weather.example", "weather.example")
    big = payments._fetch(f"https://{SELLER_IP}:443/today", {"Host": "weather.example"}, "weather.example")
    assert len(big.content) == payments._MAX_BODY_BYTES


# ── The facilitator's check ───────────────────────────────────────────


def test_the_facilitator_may_cosign_only_an_approved_spend_from_a_persona_account(world):
    _budget()
    device = _with_passkey(world)
    stranger = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
    # someone else's wallet is not this server's to limit
    assert budgets.spend_check(payer=stranger, payee=SELLER, amount_micro_ccd=20000, asset="CCD", memo_hash=None)[0] is True
    spend = budgets.create_spend_request(USER, URL, _offer())
    approved = _tap(device, spend["id"])
    budgets.claim_for_payment(USER, spend["id"])
    budgets.note_payer(spend["id"], PERSONA_ACCOUNT)

    def check(**changes):
        terms = {"payer": PERSONA_ACCOUNT, "payee": SELLER, "amount_micro_ccd": 20000, "asset": "CCD", "memo_hash": approved["receipt_hash"], **changes}
        return budgets.spend_check(**terms)[0]

    assert check() is True
    assert [check(amount_micro_ccd=20001), check(payee=stranger), check(memo_hash=None), check(memo_hash="0" * 64)] == [False] * 4


# ── Routes ────────────────────────────────────────────────────────────


@pytest.fixture
def client(world, monkeypatch):
    app = FastAPI()
    app.include_router(budgets_api.router, prefix="/api/budgets")
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "gate")
    return TestClient(app)


def test_the_spend_check_answers_only_the_gateway(client):
    body = {"payer": SELLER, "payee": SELLER, "amount": "1", "asset": "CCD"}
    assert client.post("/api/budgets/spend-check", json=body).status_code == 404
    answer = client.post("/api/budgets/spend-check", json=body, headers={"X-Gate-Key": "gate"})
    assert answer.status_code == 200 and answer.json()["allowed"] is True


def test_a_wallet_export_gives_one_testnet_key(world):
    export = {
        "type": "concordium-browser-wallet-account",
        "environment": "testnet",
        "value": {"address": PERSONA_ACCOUNT, "accountKeys": {"threshold": 1, "keys": {"0": {"threshold": 1, "keys": {"0": {"signKey": "11" * 32, "verifyKey": "22" * 32}}}}}},
    }
    assert budgets_api._account_key(json.dumps(export)) == (PERSONA_ACCOUNT, "11" * 32, "22" * 32)
    with pytest.raises(budgets.BudgetError, match="testnet"):
        budgets_api._account_key(json.dumps({**export, "environment": "mainnet"}))
    two_keys = json.loads(json.dumps(export))
    two_keys["value"]["accountKeys"]["keys"]["0"]["keys"]["1"] = {"signKey": "33" * 32, "verifyKey": "44" * 32}
    with pytest.raises(budgets.BudgetError, match="single key"):
        budgets_api._account_key(json.dumps(two_keys))


def test_amounts_leave_the_api_as_text(world):
    _budget()
    out = budgets_api._amounts_as_text(budgets.list_budgets(USER)[0])
    assert (out["cap_micro_ccd"], out["remaining_micro_ccd"], out["spent_micro_ccd"]) == ("100000", "100000", "0")


# ── Telling the owner a spend waits ───────────────────────────────────


def test_telegram_gets_a_button_that_opens_the_app_and_no_way_to_approve_there():
    link = "https://app.playdeck.co/dashboard/wallet?spend=abc"
    text, keyboard = telegram_notify.spend_message("weather.example asks 0.02 CCD.", link)
    assert "weather.example asks 0.02 CCD." in text
    assert keyboard == {"inline_keyboard": [[{"text": "Approve in Playdeck", "url": link}]]}
    # No callback button: approving is the passkey tap in the app, never a Telegram answer.
    assert all("callback_data" not in button for row in keyboard["inline_keyboard"] for button in row)


def test_a_development_link_is_written_out_since_telegram_takes_no_localhost_button():
    text, keyboard = telegram_notify.spend_message("asks 0.02 CCD.", "http://localhost:3000/dashboard/wallet?spend=abc")
    assert keyboard is None and text.endswith("Approve it here: http://localhost:3000/dashboard/wallet?spend=abc")


def test_the_spend_push_goes_to_the_linked_chat_only(monkeypatch):
    sent: list[dict] = []

    async def send_raw(chat_id, text, *, parse_mode=None, reply_markup=None, **_kwargs):
        sent.append({"chat_id": chat_id, "text": text, "parse_mode": parse_mode, "reply_markup": reply_markup})
        return True

    started: list = []
    monkeypatch.setattr(telegram_notify, "send_raw", send_raw)
    monkeypatch.setattr(telegram_notify, "_run_detached", started.append)
    chats = {USER: "4242"}
    monkeypatch.setattr(telegram_notify.telegram_store, "get_chat_id_for_user", chats.get)
    link = "https://app.playdeck.co/dashboard/wallet?spend=abc"
    telegram_notify.push_spend("someone-unlinked", "asks 0.02 CCD.", link)
    assert started == []
    telegram_notify.push_spend(USER, "asks 0.02 CCD.", link)
    (job,) = started
    asyncio.run(job)
    (message,) = sent
    assert (message["chat_id"], message["parse_mode"]) == ("4242", None)
    assert message["reply_markup"]["inline_keyboard"][0][0] == {"text": "Approve in Playdeck", "url": link}


def test_the_persona_is_told_the_sentence_and_the_link_to_hand_the_owner(world):
    _budget()
    answer = buy_tool.buy_from_agent_service(URL, user_id=USER)
    (spend,) = world["db"].tables["persona_spend_requests"]
    link = f"{ORIGIN}/dashboard/wallet?spend={spend['id']}"
    assert (answer["status"], answer["approve_url"]) == ("needs_approval", link)
    assert answer["error_message"] == f"{payments._waiting_words(spend)} Approve it here: {link}"
    assert world["vault"]["signed"] == []


def test_an_impostor_price_is_refused_with_a_receipt_and_the_owner_is_never_asked(world):
    _budget()
    world["verdicts"][SELLER] = sellers.SellerCheck("refused", f"weather.example asks to be paid at {SELLER}, but agent BadgeOfSeller1 is paid at another account on Concordium", "BadgeOfSeller1", "77")
    with pytest.raises(payments.PaymentError, match="agent BadgeOfSeller1 is paid at another account"):
        payments.buy(USER, URL)
    (row,) = world["db"].tables["persona_spend_requests"]
    assert row["status"] == "refused" and row["request"]["seller"]["verdict"] == "refused"
    assert world["receipts"][-1]["outcome"] == "refused" and "paid at another account" in world["receipts"][-1]["detail"]
    assert world["pushed"] == [] and world["vault"]["signed"] == []


def test_an_unverified_seller_follows_the_owners_rule(world):
    stranger = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
    _budget(verified_only=False)
    made = budgets.create_spend_request(USER, URL, _offer(1000, pay_to=stranger))
    assert made["status"] == "pending" and made["request"]["seller"]["verdict"] == "unverified"


# ── EUDemo, a test euro token ─────────────────────────────────────────

EUDEMO_PRICE = [("CCD", "20000"), ("EUDemo", "500000")]


@pytest.fixture
def eudemo(world, monkeypatch):
    """A seller that takes CCD or EUDemo, and an allow list holding the persona's account and the seller's."""
    world["seller"].prices = EUDEMO_PRICE
    listed = {PERSONA_ACCOUNT, SELLER}
    monkeypatch.setattr(tokens, "listed", lambda account, unit: account in listed)
    return listed


def test_a_budget_pays_only_in_its_own_unit(world):
    ccd = _budget()
    euro = _budget(name="Euro trips", asset="EUDemo")
    assert (ccd["asset"], euro["asset"]) == ("CCD", "EUDemo")
    assert world["receipts"][-1]["what"] == "Gave your agent a budget of 0.1 EUDemo for Euro trips"
    offer = budgets.read_offer(_required(prices=EUDEMO_PRICE), "EUDemo")
    assert (offer.asset, offer.amount_micro_ccd) == ("EUDemo", 500000)
    # A CCD budget never pays an EUDemo price, however much room it has.
    ccd_row = next(b for b in budgets.list_budgets(USER) if b["asset"] == "CCD")
    assert budgets.allows(ccd_row, host="weather.example", payee=SELLER, amount=1, verified=True, unit="EUDemo")[1] == "unit"
    with pytest.raises(budgets.BudgetError):
        budgets.create_budget(USER, name="Other", cap_micro_ccd=1, ends_at=datetime.now(timezone.utc) + timedelta(days=1), payees=[], asset="EURR")


def test_a_ccd_budget_refuses_an_eudemo_price_with_a_receipt(world, eudemo):
    _budget()
    offer = budgets.read_offer(_required(prices=[("EUDemo", "500000")]))
    with pytest.raises(budgets.BudgetError, match="none of your active budgets is in EUDemo \\(test euro token\\)"):
        budgets.create_spend_request(USER, URL, offer, payer=PERSONA_ACCOUNT)
    assert world["receipts"][-1]["outcome"] == "refused"


def test_the_persona_asks_in_the_unit_the_owner_budgeted_and_pays_eudemo_after_the_tap(world, eudemo):
    _budget(name="Euro trips", asset="EUDemo", cap=1_000_000)
    device = _with_passkey(world)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, URL)
    assert "asks 0.5 EUDemo" in str(waiting.value)
    spend = waiting.value.spend
    assert (spend["asset"], int(spend["amount_micro_ccd"]), spend["request"]["asset"]) == ("EUDemo", 500000, "EUDemo")
    _tap(device, spend["id"])
    bought = payments.pay_spend(USER, spend["id"])
    assert bought["paid"]["amount"] == "0.5 EUDemo"
    (signed,) = world["vault"]["signed"]
    assert signed["request"]["asset"] == "EUDemo"
    payment = json.loads(base64.b64decode(world["seller"].calls[-1]["headers"]["PAYMENT-SIGNATURE"]))
    assert (payment["accepted"]["asset"], payment["accepted"]["amount"]) == ("EUDemo", "500000")
    assert world["receipts"][-1]["what"].startswith("Paid 0.5 EUDemo to ")


def test_an_account_off_the_allow_list_is_said_in_words_and_nothing_is_signed(world, eudemo):
    _budget(name="Euro trips", asset="EUDemo", cap=1_000_000)
    eudemo.discard(PERSONA_ACCOUNT)
    with pytest.raises(payments.PaymentError, match=f"your agent's account {PERSONA_ACCOUNT} is not on the EUDemo allow list yet"):
        payments.buy(USER, URL)
    assert world["vault"]["signed"] == []
    eudemo.add(PERSONA_ACCOUNT)
    eudemo.discard(SELLER)
    with pytest.raises(payments.PaymentError, match="the seller's account .* is not on the EUDemo allow list yet"):
        payments.buy(USER, URL)


def test_a_listed_account_dropped_after_the_tap_is_not_paid(world, eudemo):
    _budget(name="Euro trips", asset="EUDemo", cap=1_000_000)
    device = _with_passkey(world)
    with pytest.raises(payments.ApprovalNeeded) as waiting:
        payments.buy(USER, URL)
    _tap(device, waiting.value.spend["id"])
    eudemo.discard(SELLER)
    with pytest.raises(payments.PaymentError, match="not on the EUDemo allow list yet. Nothing was paid"):
        payments.pay_spend(USER, waiting.value.spend["id"])
    assert world["vault"]["signed"] == []


def test_the_vault_gets_a_no_tap_limit_and_a_ceiling_per_unit(world):
    _budget(ask_above_micro_ccd=20_000)
    _budget(name="Euro trips", asset="EUDemo", cap=700_000, ask_above_micro_ccd=100_000)
    assert world["vault"]["limits"][-1] == 20_000
    assert world["vault"]["token_limits"][-1] == {"EUDemo": {"no_tap": 100_000, "max_spend": 700_000}}


def test_the_facilitator_check_matches_the_unit_whatever_its_case(world, eudemo):
    _budget(name="Euro trips", asset="EUDemo", cap=1_000_000)
    device = _with_passkey(world)
    spend = budgets.create_spend_request(USER, URL, budgets.read_offer(_required(prices=EUDEMO_PRICE), "EUDemo"), payer=PERSONA_ACCOUNT)
    approved = _tap(device, spend["id"])
    budgets.claim_for_payment(USER, spend["id"])
    budgets.note_payer(spend["id"], PERSONA_ACCOUNT)

    def check(asset):
        return budgets.spend_check(payer=PERSONA_ACCOUNT, payee=SELLER, amount_micro_ccd=500000, asset=asset, memo_hash=approved["receipt_hash"])[0]

    assert [check("EUDemo"), check("EUDEMO"), check("CCD"), check("EURR")] == [True, True, False, False]


def test_the_allow_list_is_read_from_the_wallet_proxy():
    def proxy(answers):
        def get(url, timeout=None):
            status, body = answers[url.rsplit("/", 1)[-1]]
            return httpx.Response(status, json=body, request=httpx.Request("GET", url))

        return type("Http", (), {"get": staticmethod(get)})

    held = {"finalizedBalance": {"accountTokens": [{"token": {"tokenId": "EUDemo"}, "tokenAccountState": {"state": {"allowList": True}}}]}}
    other = {"finalizedBalance": {"accountTokens": [{"token": {"tokenId": "EURR"}, "tokenAccountState": {"state": {"allowList": True}}}]}}
    http = proxy({"listed": (200, held), "other": (200, other), "gone": (404, {}), "down": (503, {})})
    assert [tokens.listed(name, "EUDemo", http=http) for name in ("listed", "other", "gone")] == [True, False, False]
    assert tokens.listed("anyone", "CCD", http=http) is True
    with pytest.raises(tokens.TokenStateUnavailable):
        tokens.listed("down", "EUDemo", http=http)
    assert [tokens.money(500000, "EUDemo"), tokens.money(1, "CCD"), tokens.unit_of("eudemo")] == ["0.5 EUDemo", "0.000001 CCD", "EUDemo"]
