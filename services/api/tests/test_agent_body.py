"""
The routes that join the agents' body to the brain (api/agent_body.py): the level the body asks for, and the owner's
"Stop now" and "Resume". The body is a fake that stands in for httpx, so nothing leaves the machine.
"""

from __future__ import annotations

import inspect
from datetime import datetime, timezone

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, power, receipts
from agent.concordium.identity import OnChainIdentity
from api import agent_body
from api.auth import get_current_user

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER_USER = "9f1d2c3b-4a5e-4f60-8a7b-1c2d3e4f5a6b"
SERVICE_KEY = "supabase-service-key-for-tests"
OTHER_SERVICE_KEY = "another-service-calls-the-api-with-this"
BODY_KEY_IN_API = "agents-body-calls-the-api-with-this"
BODY_URL = "https://agents.example"


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_body.router, prefix="/api/agent")
    app.include_router(agent_body.internal_router, prefix="/internal/agents")
    return app


@pytest.fixture
def keys(monkeypatch):
    monkeypatch.setattr(config, "SUPABASE_SERVICE_KEY", SERVICE_KEY)
    monkeypatch.setattr(config, "INTERNAL_SERVICE_KEYS", [OTHER_SERVICE_KEY])
    monkeypatch.setattr(config, "AGENTS_BODY_API_KEYS", [BODY_KEY_IN_API])


@pytest.fixture
def levels(monkeypatch, keys) -> list[str]:
    """The user ids the route asked power.py about. Every one of them is verified."""
    asked: list[str] = []

    def read_current_level(user_id):
        asked.append(user_id)
        return power.VERIFIED

    monkeypatch.setattr(power, "read_current_level", read_current_level)
    return asked


def _level(client: TestClient, user_id: str | None = USER, key: str | None = BODY_KEY_IN_API):
    headers = {"Authorization": f"Bearer {key}"} if key is not None else {}
    params = {"user_id": user_id} if user_id is not None else {}
    return client.get("/internal/agents/level", params=params, headers=headers)


# ── The level the body asks for ───────────────────────────────────────


def test_the_body_gets_the_level_power_decides_naming_the_user_and_never_cached(levels):
    answer = _level(TestClient(_app()))
    assert answer.status_code == 200 and answer.json() == {"user_id": USER, "level": "verified"}
    assert answer.headers["Cache-Control"] == "no-store"
    assert levels == [USER]


@pytest.mark.parametrize("key", [SERVICE_KEY, OTHER_SERVICE_KEY])
def test_the_other_services_keys_are_refused(levels, key):
    # Only the body needs levels, so the keys that let a service act for any user do not reach this route either.
    answer = _level(TestClient(_app()), key=key)
    assert answer.status_code == 401 and levels == []


def test_a_second_body_key_is_taken_so_a_new_one_can_be_rotated_in(levels, monkeypatch):
    monkeypatch.setattr(config, "AGENTS_BODY_API_KEYS", ["the-old-body-key", BODY_KEY_IN_API])
    assert _level(TestClient(_app())).status_code == 200
    assert _level(TestClient(_app()), key="the-old-body-key").status_code == 200


@pytest.mark.parametrize("key", [None, "", "wrong-key", "eyJhbGciOiJIUzI1NiJ9.a-users-token.sig"])
def test_without_a_service_key_there_is_no_level(levels, key):
    # A signed-in user's token is refused like any other key that is not a service's: the level is for the body.
    answer = _level(TestClient(_app()), key=key)
    assert answer.status_code == 401 and levels == []


@pytest.mark.parametrize("user_id", [None, "", "not-a-user", "../" + USER, USER + "0"])
def test_a_malformed_user_id_is_a_bad_request(levels, user_id):
    answer = _level(TestClient(_app()), user_id=user_id)
    assert answer.status_code == 400 and levels == []


def test_an_id_written_another_way_asks_about_the_same_user_and_is_answered_in_the_kept_form(levels):
    # The body stored the lower-case form at create (body_client.create_agent sends it), and it compares the echo
    # exactly, so the answer names the user in that form whatever form was asked with.
    answer = _level(TestClient(_app()), user_id=USER.upper())
    assert answer.status_code == 200 and answer.json()["user_id"] == USER
    assert levels == [USER]


def test_a_level_that_could_not_be_read_is_a_503_never_visitor(keys, monkeypatch):
    # given a database that cannot be reached just now
    def unreachable(_user_id):
        raise RuntimeError("connection failure")

    monkeypatch.setattr(power.identity, "of_user", unreachable)
    monkeypatch.setattr(power.registration, "load_record", unreachable)
    # when the body asks for the level
    answer = _level(TestClient(_app()))
    # then it is told the read failed, which it takes as a failed read and keeps the level it stored, not "visitor"
    assert answer.status_code == 503
    assert "level" not in answer.json()
    assert answer.headers["Cache-Control"] == "no-store"
    # and every other caller still gets the fail-closed visitor from the same failure
    assert power.level_of(USER) == power.VISITOR
    assert power.current_level(USER) == power.VISITOR


def test_proofs_that_could_not_be_read_are_a_503_never_verified(keys, monkeypatch):
    # given a live entry read a moment ago, so no chain read is needed, and a proofs read that fails just now
    entry = OnChainIdentity(
        agent_id=1259,
        badge="JyP9YKdMU6vqcwZE7jxPm",
        owner_account="3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s",
        key_namespace="eip155",
        key_address="0x3fa1c6b5d2e4a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
        network="testnet",
        revoked=False,
    )

    def unreachable(*_args, **_kwargs):
        raise RuntimeError("connection failure")

    monkeypatch.setattr(power.identity, "of_user", lambda _user_id: entry)
    monkeypatch.setattr(power.registration, "load_record", lambda _user_id: {"updated_at": datetime.now(timezone.utc).isoformat()})
    monkeypatch.setattr(power.owner_proof, "newest_checked_for", unreachable)
    # when the body asks for the level
    answer = _level(TestClient(_app()))
    # then it is told the read failed: a verified it stored would move an open computer back to packages for good
    assert answer.status_code == 503
    assert "level" not in answer.json()
    assert answer.headers["Cache-Control"] == "no-store"
    # and every other caller still gets the fail-closed verified from the same failure
    assert power.level_of(USER) == power.VERIFIED
    assert power.current_level(USER) == power.VERIFIED


def test_the_level_is_read_off_the_event_loop():
    # It reads the database and may read the chain, so it runs in the thread pool (see the note in main.py).
    assert not inspect.iscoroutinefunction(agent_body.agent_level)


def test_the_routes_are_mounted_where_the_body_and_the_app_call_them(keys):
    import main

    # Without a key each is turned away by its guard, which it can only be if the path leads to it.
    client = TestClient(main.app)
    assert client.get("/internal/agents/level", params={"user_id": USER}).status_code == 401
    assert client.post("/api/agent/stop").status_code == 401
    assert client.post("/api/agent/resume").status_code == 401


# ── "Stop now" and "Resume" ───────────────────────────────────────────


class _Body:
    """The body's directory with one agent, "ada", owned by USER. Keeps every request it was sent."""

    def __init__(self):
        self.sent: list[tuple[str, str]] = []
        self.down = False
        # What the body answers to stop and resume instead of doing them, when a test sets it.
        self.refusal: httpx.Response | None = None

    def request(self, method, url, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path))
        if self.down:
            raise httpx.ConnectError("refused")
        if path == f"/internal/agents/by-user/{USER}":
            return httpx.Response(200, json={"name": "ada", "state": "active"})
        if self.refusal is not None and path in ("/internal/agents/ada/stop", "/internal/agents/ada/resume"):
            return self.refusal
        if path.startswith("/internal/agents/by-user/"):
            return httpx.Response(404, json={"error": "not_found"})
        if path in ("/internal/agents/ada/stop", "/internal/agents/ada/resume"):
            return httpx.Response(200, json={"name": "ada", "state": path.rsplit("/", 1)[1]})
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


def _signed_in(user_id: str = USER) -> TestClient:
    app = _app()
    app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


@pytest.mark.parametrize("action", ["stop", "resume"])
def test_nobody_signed_in_can_stop_or_resume(body, written, action):
    answer = TestClient(_app()).post(f"/api/agent/{action}")
    assert answer.status_code == 401 and body.sent == [] and written == []


@pytest.mark.parametrize("action", ["stop", "resume"])
def test_the_owner_acts_on_their_own_agent_whatever_the_request_names(body, written, action):
    # given an owner whose request names someone else's agent and user
    answer = _signed_in().post(f"/api/agent/{action}", json={"name": "eve", "user_id": OTHER_USER})
    # then the body is asked which agent is the caller's own, and only that one is acted on
    assert answer.status_code == 200 and answer.json()["name"] == "ada"
    assert body.sent == [("GET", f"/internal/agents/by-user/{USER}"), ("POST", f"/internal/agents/ada/{action}")]


def test_stopping_leaves_one_receipt_that_reads_as_the_owners_act(body, written):
    _signed_in().post("/api/agent/stop")
    assert [(row["user_id"], row["kind"], row["decided_by"], row["outcome"], row["what"], row["detail"]) for row in written] == [
        (USER, "action", "you", "done", "Stopped your agent", "pressed Stop now")
    ]


def test_resuming_leaves_one_receipt_that_reads_as_the_owners_act(body, written):
    _signed_in().post("/api/agent/resume")
    assert [(row["what"], row["detail"]) for row in written] == [("Started your agent again", "pressed Resume")]


@pytest.mark.parametrize("action", ["stop", "resume"])
def test_a_body_that_is_down_is_a_503_and_nothing_is_claimed(body, written, action):
    body.down = True
    answer = _signed_in().post(f"/api/agent/{action}")
    assert answer.status_code == 503 and "nothing changed" in answer.json()["detail"]
    assert written == []


@pytest.mark.parametrize("action", ["stop", "resume"])
def test_without_a_body_configured_it_is_a_503_and_nothing_is_sent(body, written, monkeypatch, action):
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "")
    answer = _signed_in().post(f"/api/agent/{action}")
    assert answer.status_code == 503 and "not switched on here" in answer.json()["detail"]
    assert body.sent == [] and written == []


def test_an_owner_with_no_agent_in_the_body_has_nothing_to_stop(body, written):
    answer = _signed_in(OTHER_USER).post("/api/agent/stop")
    assert answer.status_code == 404 and written == []
    assert body.sent == [("GET", f"/internal/agents/by-user/{OTHER_USER}")]


def test_resume_does_not_undo_a_revoke_on_concordium(body, written, monkeypatch):
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.OFF)
    answer = _signed_in().post("/api/agent/resume")
    # The same status and words as when the body itself says the agent is off.
    assert answer.status_code == 410 and "switched off on Concordium" in answer.json()["detail"]
    assert body.sent == [] and written == []


def test_a_stopped_agent_can_be_stopped_while_revoked(body, written, monkeypatch):
    # Stopping is always allowed: it can only take power away.
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.OFF)
    assert _signed_in().post("/api/agent/stop").status_code == 200


@pytest.mark.parametrize("action", ["stop", "resume"])
@pytest.mark.parametrize(
    ("refusal", "status", "words"),
    [
        (httpx.Response(409, json={"error": "not_ready"}), 409, "still being set up"),
        (httpx.Response(410, json={"error": "off"}), 410, "switched off on Concordium"),
        (httpx.Response(423, json={"error": "stopped"}), 423, "Press Resume"),
        (httpx.Response(429, json={"error": "cap"}), 429, "allowance"),
        (httpx.Response(403, json={"error": "level"}), 409, "nothing changed"),
        (httpx.Response(400, json={"error": "invalid_json"}), 409, "nothing changed"),
    ],
)
def test_a_refusal_from_the_body_is_answered_plainly_and_leaves_no_receipt(body, written, action, refusal, status, words):
    # given a body that turns the owner's call down
    body.refusal = refusal
    # when the owner presses the button
    answer = _signed_in().post(f"/api/agent/{action}")
    # then they are told why, never that the body could not be reached, and nothing is written to their record
    assert answer.status_code == status and words in answer.json()["detail"]
    assert answer.status_code != 503 and written == []
    assert body.sent[-1] == ("POST", f"/internal/agents/ada/{action}")


def test_over_the_cap_passes_on_when_the_allowance_renews(body, written):
    body.refusal = httpx.Response(429, json={"error": "cap"}, headers={"Retry-After": "120"})
    answer = _signed_in().post("/api/agent/stop")
    assert answer.status_code == 429 and answer.headers["Retry-After"] == "120" and written == []


@pytest.mark.parametrize("action", ["stop", "resume"])
def test_a_server_error_in_the_body_is_a_503_and_nothing_is_claimed(body, written, action):
    body.refusal = httpx.Response(500, json={"error": "internal"})
    answer = _signed_in().post(f"/api/agent/{action}")
    assert answer.status_code == 503 and "nothing changed" in answer.json()["detail"] and written == []
