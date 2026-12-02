"""
Facts an owner proves about themselves (agent/concordium/owner_proof.py). The gate, the registry service and the
database are functions that answer as the real ones do; nothing leaves the machine.
"""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import config
from agent import receipts
from agent.concordium import owner_proof, registration, service
from api import owner_proofs as routes

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OWNER = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
SPONSOR = "2y57FyMyqAfY7X1SuSWJ5VMt1Z3ZgxbKt9w5mGoTwqA7YcpbXr"
STRANGER = "4UC8o4m8AgTxt5VBFMdLwMCwwJQVJwjesNzW7RPXkACynrULmd"
BADGE = "JyP9YKdMU6vqcwZE7jxPm"
VRA = "15f2d20645b3886f7f4ddac6acec66aa2cfaaf9f6bc93a49f627961957e3c6a1"
VAA = "0cbe6b693bb885114e04df1e5120fc19441b404cb00675daa58f9f8f63ae4599"
PIN_TX = "5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d"
PIN_VALUE = VAA + "ab" * 32
REQUEST = {"type": "ConcordiumVerificationRequestV1", "context": {"given": [], "requested": ["BlockHash"]}, "subjectClaims": [], "transactionRef": VRA}
PRESENTATION = {"type": ["VerifiablePresentation", "ConcordiumVerifiablePresentationV1"], "verifiableCredential": []}


class _Result:
    def __init__(self, data):
        self.data = data


class _Table:
    """The owner_proofs table of the fake database, with the few calls the code makes."""

    def __init__(self, database):
        self._database = database
        self._filters: dict = {}
        self._change: dict | None = None
        self._limit: int | None = None
        self._order: tuple[str, bool, bool] | None = None

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self._filters[column] = value
        return self

    def order(self, column, desc=False, nullsfirst=None):
        # Postgres' own default when none is asked for: nulls first in a descending order, last in an ascending one.
        self._order = (column, desc, desc if nullsfirst is None else nullsfirst)
        return self

    def limit(self, count):
        self._limit = count
        return self

    def insert(self, row):
        saved = {"id": f"proof-{len(self._database.rows) + 1}", "created_at": "2026-11-22T09:00:00+00:00", **row}
        self._database.rows.append(saved)
        self._filters = {"id": saved["id"]}
        return self

    def update(self, change):
        self._change = change
        return self

    def execute(self):
        if self._database.missing:
            raise APIError({"code": "PGRST205", "message": "Could not find the table 'public.owner_proofs' in the schema cache"})
        rows = [row for row in self._database.rows if all(row.get(k) == v for k, v in self._filters.items())]
        if self._change is not None:
            for row in rows:
                row.update(self._change)
        if self._order is not None and self._order[0] == "proved_at":
            _column, descending, nulls_first = self._order
            dated = sorted((row for row in rows if row.get("proved_at") is not None), key=lambda row: row["proved_at"], reverse=descending)
            undated = [row for row in rows if row.get("proved_at") is None]
            rows = undated + dated if nulls_first else dated + undated
        else:
            rows = sorted(rows, key=lambda row: row.get("proved_at") or row.get("created_at") or "", reverse=True)
        return _Result(rows if self._limit is None else rows[: self._limit])


class _Database:
    def __init__(self):
        self.rows: list[dict] = []
        self.missing = False

    def table(self, name):
        assert name == "owner_proofs"
        return _Table(self)


@pytest.fixture
def world(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "https://gate.internal")
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "gate-key")
    database = _Database()
    monkeypatch.setattr(config, "get_supabase", lambda: database)
    persona = {"owner_account": OWNER, "badge": BADGE, "token_id": "1259", "status": "pinned"}
    monkeypatch.setattr(registration, "load_record", lambda user_id: persona)
    sent: list[dict] = []
    record = {"type": "concordium-owner-proof", "version": 1, "badge": BADGE, "account": OWNER, "proves": ["adult", "eu-nationality"], "anchors": {"request": VRA, "record": VAA}}
    answers = {
        "start": (200, {"badge": BADGE, "facts": ["adult", "eu-nationality"], "request": REQUEST}),
        "finish": (
            200,
            {
                "record": record,
                "check": {"ok": True, "proves": ["adult", "eu-nationality"], "provedOn": "2026-11-21T20:19:10.623Z"},
                "pin": {"key": "owner-proof", "valueHex": PIN_VALUE},
            },
        ),
    }

    def post(url, headers=None, json=None, timeout=None):
        step = url.rsplit("/", 1)[-1]
        sent.append({"url": url, "headers": headers, "json": json})
        status, body = answers[step]
        if status == "down":
            raise httpx.ConnectError("no route")
        return httpx.Response(status, json=body, request=httpx.Request("POST", url))

    monkeypatch.setattr(owner_proof.httpx, "post", post)
    written: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append(fields) or {"hash": "ab" * 32, **fields})
    built: list[dict] = []
    monkeypatch.setattr(service, "call", lambda tool, **arguments: built.append({"tool": tool, **arguments}) or {"receive_name": "CIS-8004.setMetadata"})
    return {"database": database, "persona": persona, "sent": sent, "answers": answers, "written": written, "built": built, "record": record}


def _proved(world) -> dict:
    started = owner_proof.start(USER, OWNER, ["adult", "eu-nationality"])
    return owner_proof.finish(USER, started["id"], OWNER, PRESENTATION)


def test_starting_asks_the_gate_for_a_request_that_names_the_personas_badge(world):
    started = owner_proof.start(USER, OWNER, ["eu-nationality", "adult"])
    assert started == {"id": "proof-1", "badge": BADGE, "facts": ["adult", "eu-nationality"], "request": REQUEST}
    (sent,) = world["sent"]
    assert sent["url"] == "https://gate.internal/internal/owner-proof/start" and sent["headers"] == {"X-Gate-Key": "gate-key"}
    assert sent["json"] == {"badge": BADGE, "facts": ["adult", "eu-nationality"]}
    (row,) = world["database"].rows
    assert row["status"] == "pending" and row["request_tx"] == VRA and row["owner_account"] == OWNER


@pytest.mark.parametrize("facts", [[], ["rich"], ["adult", "date-of-birth"]])
def test_only_the_known_facts_can_be_asked_for(world, facts):
    with pytest.raises(owner_proof.OwnerProofError) as refused:
        owner_proof.start(USER, OWNER, facts)
    assert refused.value.status == 400 and world["sent"] == []


def test_only_the_account_that_owns_the_persona_can_prove_for_it(world):
    with pytest.raises(owner_proof.OwnerProofError, match="account that owns this persona"):
        owner_proof.start(USER, STRANGER, ["adult"])
    assert world["sent"] == []


def test_a_persona_without_a_badge_cannot_carry_a_proof(world):
    world["persona"].update(badge=None, status="key_bound")
    with pytest.raises(owner_proof.OwnerProofError, match="Register your persona"):
        owner_proof.start(USER, OWNER, ["adult"])


def test_finishing_keeps_the_checked_record_and_writes_a_receipt(world):
    shown = _proved(world)
    assert shown["status"] == "proved" and shown["proves"] == ["adult", "eu-nationality"]
    assert shown["request_transaction"] == VRA and shown["record_transaction"] == VAA
    finish = world["sent"][1]
    assert finish["url"].endswith("/internal/owner-proof/finish")
    assert finish["json"] == {"request": REQUEST, "presentation": PRESENTATION, "account": OWNER}
    (row,) = world["database"].rows
    assert row["record"] == world["record"] and row["pin_value"] == PIN_VALUE and row["proved_at"] == "2026-11-21T20:19:10.623Z"
    (receipt,) = world["written"]
    assert receipt["what"] == "You proved that you are an adult, an EU national, for your persona to carry"
    assert VRA in receipt["detail"] and VAA in receipt["detail"] and receipt["source"] == f"concordium:{VAA}"


def test_a_proof_the_gate_refuses_is_not_kept(world):
    started = owner_proof.start(USER, OWNER, ["adult"])
    check = {"ok": False, "lines": [{"id": "owner_credential", "ok": False}]}
    world["answers"]["finish"] = (422, {"error": "proof_refused", "detail": "the credential belongs to another account", "check": check})
    with pytest.raises(owner_proof.OwnerProofError) as refused:
        owner_proof.finish(USER, started["id"], OWNER, PRESENTATION)
    assert refused.value.status == 422 and refused.value.check == check and "another account" in str(refused.value)
    (row,) = world["database"].rows
    assert row["status"] == "pending" and row.get("record") is None and world["written"] == []


def test_a_gate_that_is_down_keeps_nothing_and_says_so(world):
    started = owner_proof.start(USER, OWNER, ["adult"])
    world["answers"]["finish"] = ("down", None)
    with pytest.raises(owner_proof.OwnerProofError) as refused:
        owner_proof.finish(USER, started["id"], OWNER, PRESENTATION)
    assert refused.value.status == 502 and world["database"].rows[0]["status"] == "pending"


def test_a_finished_proof_cannot_be_finished_again(world):
    shown = _proved(world)
    with pytest.raises(owner_proof.OwnerProofError, match="already finished"):
        owner_proof.finish(USER, shown["id"], OWNER, PRESENTATION)
    assert len(world["sent"]) == 2


def test_the_public_record_is_the_newest_finished_proof_and_nothing_else(world):
    assert owner_proof.public_record(USER) is None and owner_proof.carried(USER) == []
    owner_proof.start(USER, OWNER, ["adult"])
    assert owner_proof.public_record(USER) is None
    _proved(world)
    assert owner_proof.public_record(USER) == world["record"]
    assert owner_proof.carried(USER) == [
        {"fact": "adult", "proved_on": "2026-11-21", "record_transaction": VAA, "pinned": False},
        {"fact": "eu-nationality", "proved_on": "2026-11-21", "record_transaction": VAA, "pinned": False},
    ]


def test_an_undated_proved_row_does_not_hide_a_dated_one(world):
    _proved(world)
    undated_record = {**world["record"], "anchors": {"request": VRA, "record": "cd" * 32}}
    world["database"].rows.append(
        {"id": "proof-undated", "user_id": USER, "status": "proved", "proves": ["eu-residence"], "record": undated_record, "record_tx": "cd" * 32, "proved_at": None}
    )
    assert owner_proof.public_record(USER) == world["record"]
    assert [fact["fact"] for fact in owner_proof.carried(USER)] == ["adult", "eu-nationality"]


def test_the_pin_is_a_set_metadata_call_built_for_the_owner_to_sign(world):
    shown = _proved(world)
    pin = owner_proof.build_pin(USER, shown["id"], OWNER)
    assert pin == {"transaction": {"receive_name": "CIS-8004.setMetadata"}, "key": "owner-proof", "value_hex": PIN_VALUE}
    assert world["built"] == [{"tool": "build_set_metadata", "token_id": "1259", "key": "owner-proof", "value_hex": PIN_VALUE, "sender": OWNER}]


def test_an_unfinished_proof_is_not_pinned(world):
    started = owner_proof.start(USER, OWNER, ["adult"])
    with pytest.raises(owner_proof.OwnerProofError, match="Finish the proof first"):
        owner_proof.build_pin(USER, started["id"], OWNER)
    assert world["built"] == []


def test_a_sent_pin_is_noted_with_who_paid_its_fee(world):
    shown = _proved(world)
    pinned = owner_proof.pinned(USER, shown["id"], transaction=PIN_TX, owner=OWNER, sponsor_account=SPONSOR)
    assert pinned["pin_transaction"] == PIN_TX and world["database"].rows[0]["pin_tx"] == PIN_TX
    assert f"Playdeck paid the fee as sponsor ({SPONSOR})" in world["written"][-1]["detail"]
    assert owner_proof.carried(USER)[0]["pinned"] is True
    with pytest.raises(owner_proof.OwnerProofError):
        owner_proof.pinned(USER, shown["id"], transaction="not-a-hash", owner=OWNER, sponsor_account=None)


def test_before_the_table_exists_lists_are_empty_and_starting_says_why(world):
    world["database"].missing = True
    assert owner_proof.list_for(USER) == [] and owner_proof.public_record(USER) is None and owner_proof.carried(USER) == []
    with pytest.raises(owner_proof.OwnerProofError) as refused:
        owner_proof.start(USER, OWNER, ["adult"])
    assert refused.value.status == 503


def test_the_record_is_served_at_a_well_known_address_anyone_can_cache(world):
    app = FastAPI()
    app.include_router(routes.router, prefix="/api/concordium")
    client = TestClient(app)
    assert client.get(f"/api/concordium/{USER}/.well-known/concordium-proof.json").status_code == 404
    _proved(world)
    answer = client.get(f"/api/concordium/{USER}/.well-known/concordium-proof.json")
    assert answer.status_code == 200 and answer.json() == world["record"]
    assert answer.headers["cache-control"] == "public, max-age=300"
    facts = client.get(f"/api/concordium/{USER}/owner-facts").json()["facts"]
    assert [entry["fact"] for entry in facts] == ["adult", "eu-nationality"]
