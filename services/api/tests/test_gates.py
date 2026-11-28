"""Gate URLs: making, listing, switching and deleting gates, and what the gateway is told."""

from __future__ import annotations

import uuid

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import gates
from agent.a2a import open_client
from api import gates as gates_api
from api.auth import get_current_user

OWNER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER = "9d1c3a51-0f7e-4c55-8a44-2e1f0e6d7b10"
GATE_KEY = "test-gate-key"


class _Missing(Exception):
    code = "PGRST205"


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, table: "_Table"):
        self.table = table
        self.filters: list[tuple[str, object]] = []
        self.action = "select"
        self.payload: dict = {}
        self.descending: str | None = None

    def select(self, _columns):
        return self

    def eq(self, column, value):
        self.filters.append((column, value))
        return self

    def order(self, column, desc=False):
        self.descending = column if desc else None
        return self

    def insert(self, row):
        self.action, self.payload = "insert", row
        return self

    def update(self, values):
        self.action, self.payload = "update", values
        return self

    def delete(self):
        self.action = "delete"
        return self

    def _matches(self, row):
        return all(row.get(column) == value for column, value in self.filters)

    def execute(self):
        if self.table.missing:
            raise _Missing("relation does not exist")
        rows = self.table.rows
        if self.action == "insert":
            row = {"id": str(uuid.uuid4()), "created_at": f"2026-11-22T10:{len(rows):02d}:00+00:00", **self.payload}
            rows.append(row)
            return _Result([dict(row)])
        matched = [row for row in rows if self._matches(row)]
        if self.action == "update":
            for row in matched:
                row.update(self.payload)
        if self.action == "delete":
            self.table.rows = [row for row in rows if not self._matches(row)]
        if self.descending:
            matched = sorted(matched, key=lambda row: row[self.descending], reverse=True)
        return _Result([dict(row) for row in matched])


class _Table:
    def __init__(self):
        self.rows: list[dict] = []
        self.missing = False


class _Database:
    def __init__(self):
        self.gates = _Table()

    def table(self, name):
        assert name == "agent_gates"
        return _Query(self.gates)


@pytest.fixture
def database(monkeypatch):
    db = _Database()
    monkeypatch.setattr(config, "get_supabase", lambda: db)
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "ab" * 32)
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", GATE_KEY)
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "http://gateway.internal:8010")
    return db


@pytest.fixture
def written(monkeypatch):
    receipts: list[dict] = []
    monkeypatch.setattr(gates_api.receipts, "record", lambda user_id, **fields: receipts.append({"user_id": user_id, **fields}))
    return receipts


@pytest.fixture
def addresses(monkeypatch):
    """Every name is public unless a test says otherwise; no address is looked up for real."""
    blocked: set[str] = set()

    async def public_address(host, _port):
        if host in blocked:
            raise open_client.OpenA2AError("blocked_address", f"{host} points at an address that is not on the public internet.")
        return "93.184.215.14"

    async def fetch_card(given):
        if "playdeck" in given:
            return open_client.AgentCardInfo(given, "Ada", "", "https://app.playdeck.co/a2a", "1.0", True, False, True)
        return open_client.AgentCardInfo(
            "https://hermes.example.com/.well-known/agent-card.json", "Hermes", "", "https://hermes.example.com/a2a", "1.0", False, False, False
        )

    monkeypatch.setattr(open_client, "public_address", public_address)
    monkeypatch.setattr(open_client, "fetch_card", fetch_card)
    return blocked


@pytest.fixture
def client(database, written, addresses):
    app = FastAPI()
    app.include_router(gates_api.router, prefix="/api/gates")
    app.dependency_overrides[get_current_user] = lambda: {"id": OWNER}
    return TestClient(app)


def _make(client, **overrides):
    body = {"name": "Hermes", "kind": "a2a", "target_url": "https://hermes.example.com", "access": "verified", **overrides}
    return client.post("/api/gates/", json=body)


def test_a_gate_is_made_with_its_secret_shown_once_and_kept_encrypted(client, database, written):
    response = _make(client)
    assert response.status_code == 200
    made = response.json()
    secret = made["secret"]
    assert secret.startswith("pd_gate_")
    gate = made["gate"]
    assert gate["url"] == f"https://gate.playdeck.co/g/{gate['slug']}"
    assert gate["target_url"] == "https://hermes.example.com/a2a"
    assert gate["card_url"].endswith(f"/g/{gate['slug']}/.well-known/agent-card.json")
    assert gate["secret_hint"] == secret[-4:]
    assert "secret" not in gate

    stored = database.gates.rows[0]
    assert stored["secret"] != secret and stored["secret"].startswith("enc:")
    assert stored["card_url"] == "https://hermes.example.com/.well-known/agent-card.json"
    assert [receipt["what"] for receipt in written] == ["Put a gate in front of Hermes"]

    listed = client.get("/api/gates/").json()["gates"]
    assert [one["id"] for one in listed] == [gate["id"]]
    assert all("secret" not in one for one in listed)


def test_the_price_is_stored_and_shown_as_not_charged(client):
    gate = _make(client, kind="web", target_url="https://api.example.com/report", access="public", public_per_minute=5, price_micro_ccd=250000).json()["gate"]
    assert gate["price"] == {"micro_ccd": "250000", "charged": False}
    assert gate["public_per_minute"] == 5
    assert gate["card_url"] is None


@pytest.mark.parametrize(
    ("overrides", "status"),
    [
        ({"kind": "mcp", "target_url": "http://mcp.example.com/mcp"}, 422),
        ({"kind": "mcp", "target_url": "https://user:pw@mcp.example.com/mcp"}, 422),
        ({"kind": "web", "target_url": "https://api.example.com/x?key=1"}, 422),
        ({"kind": "web", "target_url": "https://inside.example.com/"}, 422),
        ({"kind": "a2a", "target_url": "https://app.playdeck.co/ada"}, 422),
        ({"access": "everyone"}, 422),
        ({"public_per_minute": 0}, 422),
        ({"price_micro_ccd": 0}, 422),
    ],
)
def test_addresses_and_settings_a_gate_does_not_take(client, addresses, database, overrides, status):
    addresses.add("inside.example.com")
    assert _make(client, **overrides).status_code == status
    assert database.gates.rows == []


def test_no_gate_is_made_without_a_key_to_keep_its_secret(client, monkeypatch, database):
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "")
    response = _make(client)
    assert response.status_code == 503
    assert database.gates.rows == []


def test_before_the_migration_runs_the_app_is_told_gates_are_not_set_up(client, database):
    database.gates.missing = True
    assert client.get("/api/gates/").status_code == 503
    assert _make(client).status_code == 503
    assert gates.for_gateway("abcdefgh2345") is None


def test_an_owner_has_a_limit(client, monkeypatch):
    monkeypatch.setattr(gates, "MAX_GATES", 1)
    assert _make(client).status_code == 200
    assert _make(client).status_code == 409


def test_switching_off_hides_the_gate_from_the_gateway_and_deleting_removes_it(client, database, written):
    made = _make(client).json()
    gate_id, slug = made["gate"]["id"], made["gate"]["slug"]
    asked = lambda: client.get(f"/api/gates/internal/{slug}", headers={"X-Gate-Key": GATE_KEY})  # noqa: E731

    served = asked()
    assert served.status_code == 200
    assert served.json()["secret"] == made["secret"]
    assert served.json()["target_url"] == "https://hermes.example.com/a2a"

    assert client.patch(f"/api/gates/{gate_id}", json={"enabled": False}).json()["gate"]["enabled"] is False
    assert asked().status_code == 404
    assert client.patch(f"/api/gates/{gate_id}", json={"enabled": True}).status_code == 200
    assert asked().status_code == 200

    assert client.delete(f"/api/gates/{gate_id}").status_code == 200
    assert asked().status_code == 404
    assert client.delete(f"/api/gates/{gate_id}").status_code == 404
    assert [receipt["what"].split(" the gate")[0] for receipt in written[1:]] == ["Switched off", "Switched on", "Deleted"]


def test_the_gateway_route_needs_the_gate_key(client):
    slug = _make(client).json()["gate"]["slug"]
    assert client.get(f"/api/gates/internal/{slug}").status_code == 404
    assert client.get(f"/api/gates/internal/{slug}", headers={"X-Gate-Key": "wrong"}).status_code == 404
    assert client.get("/api/gates/internal/NOT_A_SLUG", headers={"X-Gate-Key": GATE_KEY}).status_code == 404


def test_another_owner_cannot_switch_or_delete_a_gate(client, database):
    gate_id = _make(client).json()["gate"]["id"]
    database.gates.rows[0]["user_id"] = OTHER
    assert client.patch(f"/api/gates/{gate_id}", json={"enabled": False}).status_code == 404
    assert client.delete(f"/api/gates/{gate_id}").status_code == 404
    assert client.get(f"/api/gates/{gate_id}/decisions").status_code == 404
    assert client.patch("/api/gates/not-a-uuid", json={"enabled": False}).status_code == 404


def test_decisions_are_read_from_the_gateway_with_the_gate_key(client, monkeypatch):
    made = _make(client).json()["gate"]
    seen: list[tuple[str, str]] = []
    decision = {"at": "2026-11-22T10:00:00Z", "allowed": False, "error": "agent_proof_required", "path": "/"}

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append((request.url.path, request.headers.get("X-Gate-Key", "")))
        return httpx.Response(200, json={"decisions": [decision]})

    real = httpx.AsyncClient
    monkeypatch.setattr(gates_api.httpx, "AsyncClient", lambda **kwargs: real(transport=httpx.MockTransport(answer), **kwargs))
    response = client.get(f"/api/gates/{made['id']}/decisions")
    assert response.json() == {"decisions": [decision], "available": True}
    assert seen == [(f"/internal/gates/{made['slug']}/decisions", GATE_KEY)]


def test_decisions_without_a_gateway_are_empty_not_an_error(client, monkeypatch):
    made = _make(client).json()["gate"]
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "")
    assert client.get(f"/api/gates/{made['id']}/decisions").json() == {"decisions": [], "available": False}


def test_slugs_are_hard_to_guess_and_easy_to_read():
    slugs = {gates.new_slug() for _ in range(200)}
    assert len(slugs) == 200
    assert all(len(slug) == 12 and not set(slug) & set("lo01") for slug in slugs)
