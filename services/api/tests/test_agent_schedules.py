"""
The owner's schedules for their agent (api/agent_schedules.py). The body is a fake that stands in for httpx, so every
request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, power, receipts
from api import agent_schedules
from api.auth import get_current_user

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
BODY_URL = "https://agents.example"
SCHEDULE_ID = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f"
DAILY = {"kind": "daily", "time": "07:30"}


def _schedule(**overrides) -> dict:
    return {
        "id": SCHEDULE_ID,
        "task": "Send me the weather",
        "when": DAILY,
        "created_at": 1764720000000,
        "last_run_at": None,
        "last_outcome": None,
        "next_run_at": 1764747000000,
        **overrides,
    }


class _Body:
    """The body with one agent, "ada", owned by USER, holding the schedules in `held`. Keeps every request it was sent."""

    def __init__(self):
        self.sent: list[tuple[str, str, dict | None]] = []
        self.held: list[dict] = [_schedule()]
        self.down = False
        # What the body answers to a create instead of making it, when a test sets it.
        self.refusal: httpx.Response | None = None

    def request(self, method, url, json=None, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path, json))
        if self.down:
            raise httpx.ConnectError("refused")
        if path == f"/internal/agents/by-user/{USER}":
            return httpx.Response(200, json={"name": "ada", "state": "active"})
        if path.startswith("/internal/agents/by-user/"):
            return httpx.Response(404, json={"error": "not_found"})
        if path == "/internal/agents/ada/schedules" and method == "GET":
            # A field the body may add later, which the app must not be handed.
            return httpx.Response(200, json={"name": "ada", "schedules": [{**item, "internal": 1} for item in self.held]})
        if path == "/internal/agents/ada/schedules" and method == "POST":
            if self.refusal is not None:
                return self.refusal
            made = _schedule(id="0b9f8e7d-6c5b-4a39-8281-7a6b5c4d3e2f", task=json["task"], when=json["when"])
            self.held.append(made)
            return httpx.Response(201, json={"name": "ada", "schedule": made})
        if path.startswith("/internal/agents/ada/schedules/") and method == "DELETE":
            ref = path.rsplit("/", 1)[1]
            before = len(self.held)
            self.held = [item for item in self.held if item["id"] != ref]
            return httpx.Response(200, json={"name": "ada", "id": ref, "removed": len(self.held) < before})
        return httpx.Response(404, json={"error": "not_found"})


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "api-calls-the-body-with-this")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.VERIFIED)
    return fake


@pytest.fixture
def written(monkeypatch) -> list[dict]:
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_schedules.router, prefix="/api/agent")
    return app


def _signed_in(user_id: str = USER) -> TestClient:
    app = _app()
    app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


def _schedule_calls(body: _Body) -> list[tuple[str, str, dict | None]]:
    return [sent for sent in body.sent if "/schedules" in sent[1]]


def test_nobody_signed_in_can_read_add_or_remove(body, written):
    client = TestClient(_app())
    assert client.get("/api/agent/schedules").status_code == 401
    assert client.post("/api/agent/schedules", json={"task": "t", "when": DAILY}).status_code == 401
    assert client.delete(f"/api/agent/schedules/{SCHEDULE_ID}").status_code == 401
    assert body.sent == [] and written == []


def test_the_routes_are_mounted_where_the_app_calls_them(body):
    import main

    client = TestClient(main.app)
    assert client.get("/api/agent/schedules").status_code == 401
    assert client.post("/api/agent/schedules", json={}).status_code == 401
    assert client.delete(f"/api/agent/schedules/{SCHEDULE_ID}").status_code == 401


# ── Reading ──────────────────────────────────────────────────────────


def test_the_owner_reads_their_own_agents_schedules_field_by_field(body):
    answer = _signed_in().get("/api/agent/schedules")
    assert answer.status_code == 200
    assert answer.json() == {"name": "ada", "limit": 20, "schedules": [_schedule()]}


def test_an_owner_with_no_agent_has_no_schedules(body):
    answer = _signed_in("9f1d2c3b-4a5e-4f60-8a7b-1c2d3e4f5a6b").get("/api/agent/schedules")
    assert answer.status_code == 404
    assert _schedule_calls(body) == []


def test_a_body_that_is_down_is_a_503_in_plain_words(body):
    body.down = True
    answer = _signed_in().get("/api/agent/schedules")
    assert answer.status_code == 503 and "Try again" in answer.json()["detail"]


# ── Adding ───────────────────────────────────────────────────────────


def test_the_owner_adds_a_task_to_their_own_agent_and_gets_one_receipt(body, written):
    answer = _signed_in().post(
        "/api/agent/schedules", json={"task": "  Summarise my inbox ", "when": DAILY, "name": "someone-else"}
    )
    assert answer.status_code == 201
    made = answer.json()["schedule"]
    assert answer.json()["name"] == "ada" and made["task"] == "Summarise my inbox"
    # The agent comes from the body's directory, never from the request.
    assert _schedule_calls(body) == [("POST", "/internal/agents/ada/schedules", {"task": "Summarise my inbox", "when": DAILY})]
    assert written == [{
        "user_id": USER,
        "kind": "action",
        "decided_by": "you",
        "outcome": "done",
        "what": "Scheduled a task: Summarise my inbox",
        "detail": "set it to run every day at 07:30 UTC",
        "source": f"schedule:{made['id']}",
    }]


def test_a_one_time_task_reads_in_utc_on_its_receipt(body, written):
    when = {"kind": "once", "at": "2027-01-15T07:30:00.000Z"}
    assert _signed_in().post("/api/agent/schedules", json={"task": "Call the bank", "when": when}).status_code == 201
    assert written[0]["detail"] == "set it to run once, on 2027-01-15 at 07:30 UTC"


@pytest.mark.parametrize(("level", "status"), [(power.VISITOR, 403), (power.OFF, 410)])
def test_an_owner_below_verified_cannot_add_a_task_and_nothing_is_sent(body, written, monkeypatch, level, status):
    monkeypatch.setattr(power, "level_of", lambda _user_id: level)
    answer = _signed_in().post("/api/agent/schedules", json={"task": "t", "when": DAILY})
    assert answer.status_code == status
    assert body.sent == [] and written == []


@pytest.mark.parametrize(
    "payload",
    [
        None,
        {"when": DAILY},
        {"task": "   ", "when": DAILY},
        {"task": "x" * 2001, "when": DAILY},
        {"task": "t"},
        {"task": "t", "when": {"kind": "daily", "time": "25:00"}},
        {"task": "t", "when": {"kind": "once", "at": "2027-01-15T07:30:00+01:00"}},
    ],
)
def test_a_task_or_time_that_breaks_the_rule_is_answered_without_asking_the_body(body, written, payload):
    answer = _signed_in().post("/api/agent/schedules", json=payload)
    assert answer.status_code == 400
    assert body.sent == [] and written == []


@pytest.mark.parametrize(
    ("status", "code", "answer_status", "words"),
    [
        (409, "schedule_limit", 409, "20 scheduled tasks"),
        (400, "at_too_soon", 400, "at least a minute"),
        (400, "at_too_far", 400, "within a year"),
        (403, "level", 403, "Verify yourself"),
        (423, "stopped", 423, "Press Resume"),
        (410, "off", 410, "for good"),
        (409, "not_ready", 409, "being set up"),
    ],
)
def test_the_bodys_refusals_are_answered_plainly_and_leave_no_receipt(body, written, status, code, answer_status, words):
    body.refusal = httpx.Response(status, json={"error": code})
    answer = _signed_in().post("/api/agent/schedules", json={"task": "t", "when": DAILY})
    assert answer.status_code == answer_status and words in answer.json()["detail"]
    assert written == []


def test_a_body_that_cannot_save_it_is_a_503_and_nothing_is_claimed(body, written):
    body.refusal = httpx.Response(503, json={"error": "schedule_unavailable"})
    answer = _signed_in().post("/api/agent/schedules", json={"task": "t", "when": DAILY})
    assert answer.status_code == 503 and answer.json()["detail"] == agent_schedules._NOT_SAVED
    assert written == []


# ── Removing ─────────────────────────────────────────────────────────


def test_the_owner_removes_a_task_and_the_receipt_names_it(body, written):
    answer = _signed_in().delete(f"/api/agent/schedules/{SCHEDULE_ID}")
    assert answer.status_code == 200 and answer.json() == {"name": "ada", "id": SCHEDULE_ID, "removed": True}
    assert ("DELETE", f"/internal/agents/ada/schedules/{SCHEDULE_ID}", None) in body.sent
    assert [(row["what"], row["source"]) for row in written] == [
        ("Removed a scheduled task: Send me the weather", f"schedule-removed:{SCHEDULE_ID}")
    ]


def test_removing_a_task_that_is_gone_is_not_an_error_and_leaves_no_receipt(body, written):
    body.held = []
    answer = _signed_in().delete(f"/api/agent/schedules/{SCHEDULE_ID}")
    assert answer.status_code == 200 and answer.json()["removed"] is False
    assert written == []


@pytest.mark.parametrize("schedule_id", ["not-an-id", SCHEDULE_ID.upper(), "..%2Fstop"])
def test_an_id_that_is_not_a_schedules_is_answered_without_asking_the_body(body, written, schedule_id):
    answer = _signed_in().delete(f"/api/agent/schedules/{schedule_id}")
    assert answer.status_code in (400, 404)
    assert _schedule_calls(body) == [] and written == []


def test_a_body_that_is_down_removes_nothing_and_claims_nothing(body, written):
    body.down = True
    assert _signed_in().delete(f"/api/agent/schedules/{SCHEDULE_ID}").status_code == 503
    assert written == []
