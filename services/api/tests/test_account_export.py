"""Taking everything out: one file, the owner's memory opened for them alone, no token in it, and a receipt left."""

from __future__ import annotations

import base64
import json
import os
import re

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import persona_manager, persona_voice, receipts, sealed_memory
from agent.concordium import gate
from api import account_export
from api.auth import get_current_user
from services import telegram_store

OWNER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"


class _Query:
    """Enough of the database client for the reads an export makes: filters on equality, ordering and pages."""

    def __init__(self, rows: list[dict]):
        self._rows, self._where, self._order, self._range = rows, [], None, None

    def select(self, *_columns):
        return self

    def eq(self, key, value):
        self._where.append((key, value))
        return self

    def order(self, key, desc=False):
        self._order = (key, desc)
        return self

    def limit(self, _count):
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        rows = [dict(row) for row in self._rows if all(row.get(key) == value for key, value in self._where)]
        if self._order:
            key, desc = self._order
            rows.sort(key=lambda row: row.get(key) or "", reverse=desc)
        if self._range:
            rows = rows[self._range[0] : self._range[1] + 1]
        return type("Result", (), {"data": rows})()


class _Database:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables

    def table(self, name: str):
        return _Query(self.tables.setdefault(name, []))


def _sealed_fact(owner: str, row_id: str, fact: str) -> dict:
    payload = {"data": fact, "user_id": owner, "source": "you", "created_at": "2026-11-20T10:00:00Z"}
    return {
        "id": row_id,
        "user_id": owner,
        "collection": sealed_memory.COLLECTION,
        "created_at": payload["created_at"],
        "sealed": sealed_memory.seal(owner, sealed_memory.COLLECTION, row_id, payload),
    }


class _Engine:
    """Mem0's get_all over the real sealed store, so facts are opened the way the running service opens them."""

    def get_all(self, filters=None, top_k=100):
        rows = sealed_memory.SealedVectorStore().list(filters=filters, top_k=top_k)[0]
        return {
            "results": [
                {"id": row.id, "memory": row.payload["data"], "created_at": row.payload.get("created_at"), "metadata": {"source": row.payload.get("source")}}
                for row in rows
            ]
        }


def _receipt(seq: int) -> dict:
    return {
        "id": f"r{seq}",
        "user_id": OWNER,
        "seq": seq,
        "at": f"2026-11-2{seq}T08:00:00.000Z",
        "kind": "action",
        "decided_by": "you",
        "outcome": "done",
        "what": f"Thing {seq}",
        "detail": None,
        "app": None,
        "source": None,
        "prev_hash": f"{seq - 1:064x}",
        "hash": f"{seq:064x}",
    }


@pytest.fixture
def tables(monkeypatch):
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", base64.b64encode(os.urandom(32)).decode())
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", "http://model.test")
    data = {
        "persona_agents": [
            {
                "user_id": OWNER,
                "active": True,
                "agent_id": "agent-1",
                "name": "Ada",
                "description": "Builds things",
                "capabilities": [],
                "webhook_url": "https://example.test/hook",
                "public_key": "pk",
                "brief_content": "Working on engines",
                "profile": {"rules": {"mail": "never"}, "timezone": "Europe/London"},
            }
        ],
        "api_tokens": [
            {
                "user_id": OWNER,
                "provider": "google",
                "access_token": "ya29.SECRET-ACCESS",
                "refresh_token": "1//SECRET-REFRESH",
                "raw_data": {"access_token": "SECRET-RAW"},
                "scopes": "calendar",
                "created_at": "2026-11-01T09:00:00Z",
            },
            {"user_id": OTHER, "provider": "github", "access_token": "gho_SECRET-OTHER", "created_at": "2026-11-02T09:00:00Z"},
        ],
        "persona_memory_vectors": [
            _sealed_fact(OWNER, "m1", "Prefers calls after 2pm"),
            _sealed_fact(OTHER, "m2", "The other owner's secret plan"),
        ],
        "persona_receipts": [_receipt(seq) for seq in range(1, 6)],
        "brief_todos": [{"id": "t1", "user_id": OWNER, "title": "Send the deck", "done": False, "created_at": "2026-11-20T09:00:00Z"}],
        "chat_messages": [{"user_id": OWNER, "role": "user", "content": "hello", "created_at": "2026-11-20T09:00:00Z"}],
    }
    database = _Database(data)
    monkeypatch.setattr(config, "get_supabase", lambda: database)
    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: database)
    monkeypatch.setattr(sealed_memory, "engine", lambda: _Engine())
    monkeypatch.setattr(telegram_store, "get_chat_id_for_user", lambda user_id: "chat-7" if user_id == OWNER else None)
    monkeypatch.setattr(
        gate, "record_of", lambda user_id: gate.GateRecord(calls=[], witnessed={f"{1:064x}": "tx-anchor-1", f"{2:064x}": None})
    )

    async def overview(user_id):
        return "Writes short and plain.", {"edited": 1, "sent": 4}

    monkeypatch.setattr(persona_voice, "overview", overview)
    return data


@pytest.fixture
def written(monkeypatch):
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


@pytest.fixture
def client(tables, written):
    app = FastAPI()
    app.include_router(account_export.router, prefix="/api/account")
    app.dependency_overrides[get_current_user] = lambda: {"id": OWNER, "email": "ada@example.test"}
    return TestClient(app)


def test_the_export_is_a_dated_file_no_cache_keeps(client):
    answer = client.get("/api/account/export")

    assert answer.status_code == 200
    assert re.fullmatch(r'attachment; filename="playdeck-export-\d{4}-\d{2}-\d{2}\.json"', answer.headers["content-disposition"])
    assert answer.headers["cache-control"] == "no-store"
    assert answer.headers["content-type"].startswith("application/json")


def test_no_token_of_any_app_is_in_the_file(client):
    answer = client.get("/api/account/export")

    assert "SECRET" not in answer.text
    assert answer.json()["connections"] == [{"provider": "google", "connected_at": "2026-11-01T09:00:00Z"}]
    assert "connected_providers" not in answer.json()


def test_memory_is_opened_for_the_owner_and_holds_nothing_of_anyone_else(client, tables):
    answer = client.get("/api/account/export")

    facts = answer.json()["memory"]["facts"]
    assert [fact["fact"] for fact in facts] == ["Prefers calls after 2pm"]
    assert facts[0]["sha256"] == sealed_memory.fact_digest("Prefers calls after 2pm")
    assert "secret plan" not in answer.text
    assert tables["persona_memory_vectors"][0]["sealed"] not in answer.text


def test_the_export_leaves_a_receipt(client, written):
    client.get("/api/account/export")

    assert len(written) == 1
    assert written[0]["user_id"] == OWNER
    assert written[0]["what"] == "Exported your data"
    assert written[0]["decided_by"] == "you" and written[0]["outcome"] == "done"


def test_every_receipt_goes_in_with_its_hash_and_anchor(client, monkeypatch):
    # Pages of two, so five receipts take three reads.
    monkeypatch.setattr(account_export, "PAGE_ROWS", 2)

    own = client.get("/api/account/export").json()["receipts"]

    assert own["anchors_read"] is True
    assert [receipt["hash"] for receipt in own["own"]] == [f"{seq:064x}" for seq in range(1, 6)]
    assert own["own"][0]["previous"] == f"{0:064x}"
    assert [receipt["anchor"] for receipt in own["own"]] == ["tx-anchor-1", None, None, None, None]


def test_receipts_still_go_in_when_the_gate_does_not_answer(client, monkeypatch):
    def down(user_id):
        raise gate.GateUnavailable("The gate could not be reached (ConnectError).")

    monkeypatch.setattr(gate, "record_of", down)

    own = client.get("/api/account/export").json()["receipts"]

    assert own["anchors_read"] is False
    assert len(own["own"]) == 5


def test_the_rest_of_what_the_persona_keeps_is_in_the_file(client):
    bundle = client.get("/api/account/export").json()

    assert bundle["persona"]["profile"]["rules"] == {"mail": "never"}
    assert bundle["voice"] == {"card": "Writes short and plain.", "stats": {"edited": 1, "sent": 4}}
    assert [todo["title"] for todo in bundle["todos"]] == ["Send the deck"]
    assert bundle["telegram_linked"] is True
    assert bundle["chat_messages"][0]["content"] == "hello"
    assert bundle["brief"]["content"] == "Working on engines"


def test_when_memory_cannot_be_opened_nothing_is_downloaded_and_no_receipt_is_left(client, written, monkeypatch):
    def broken():
        raise RuntimeError("store down")

    monkeypatch.setattr(sealed_memory, "engine", broken)

    answer = client.get("/api/account/export")

    assert answer.status_code == 500
    assert "nothing was downloaded" in answer.json()["detail"]
    assert written == []


def test_the_file_is_json_a_person_can_read(client):
    text = client.get("/api/account/export").text
    assert json.loads(text)["user_id"] == OWNER
    assert "\n  " in text
