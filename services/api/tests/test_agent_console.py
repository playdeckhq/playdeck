"""
The owner's agent console (api/agent_console.py): their agent made and read, and its computer read, saved, put to sleep
and given its internet access. The body is a fake that stands in for httpx, so nothing leaves the machine.
"""

from __future__ import annotations

import inspect
import re

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, power, receipts
from api import agent_body, agent_console
from api.auth import get_current_user

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER_USER = "9f1d2c3b-4a5e-4f60-8a7b-1c2d3e4f5a6b"
NEW_USER = "5b2e8f10-7c3d-4e9a-9b1f-0a1b2c3d4e5f"
BODY_URL = "https://agents.example"

CAPS = {
    "computer_seconds": {"used": 120, "cap": 3600, "remaining": 3480},
    "outbound_requests": {"used": 7, "cap": 2000, "remaining": 1993},
    "mail_sent": {"used": 0, "cap": 20, "remaining": 20},
}
STATUS = {
    "name": "ada",
    "state": "active",
    "level": "verified",
    "mode": "packages",
    "computer": {
        "running": False,
        "ready": False,
        "stopping": False,
        "off": False,
        "running_commands": 0,
        "idle_limit_ms": 600000,
        "last_activity": None,
        "saved_at": "2026-12-03T09:00:00.000Z",
        "has_unsaved_commands": False,
        "backup": None,
        "last_start": None,
        "last_save": None,
    },
}
COMMANDS = [
    {
        "started_at": "2026-12-03T09:00:00.000Z",
        "ms": 412,
        "exit_code": 0,
        "cmd_sha256": "a" * 64,
        "bytes_out": 18,
        "charged_seconds": 1,
        "session_started_at": "2026-12-03T08:59:58.000Z",
        "status": "done",
    }
]
SAVED = {"at": "2026-12-03T09:05:00.000Z", "ms": 3700, "bytes": 52428800, "reason": "manual", "backup_id": "bk-1"}


class _Body:
    """
    The body's directory and its routes, as services/agents/README.md describes them. USER owns "ada"; names are never
    released. Keeps every request it was sent. A test sets `answers` to have one call refused or answered otherwise, or
    to an httpx error to have it fail on the way.
    """

    def __init__(self):
        self.sent: list[tuple[str, str]] = []
        self.payloads: list[dict | None] = []
        self.down = False
        self.level = power.VERIFIED
        self.agents: dict[str, dict] = {
            USER: {"name": "ada", "state": "active", "level": "verified", "stopped": False, "capsDay": "2026-12-03", "caps": CAPS}
        }
        self.answers: dict[tuple[str, str], httpx.Response | httpx.HTTPError] = {}

    def request(self, method, url, *, json=None, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path))
        self.payloads.append(json)
        if self.down:
            raise httpx.ConnectError("refused")
        if (method, path) in self.answers:
            answer = self.answers[(method, path)]
            if isinstance(answer, httpx.HTTPError):
                raise answer
            return answer
        if method == "GET" and path.startswith("/internal/agents/by-user/"):
            found = self.agents.get(path.rsplit("/", 1)[1])
            return httpx.Response(200, json=found) if found else httpx.Response(404)
        if method == "POST" and path == "/internal/agents":
            return self._create(json)
        return self._computer(method, path, json)

    def _create(self, payload: dict) -> httpx.Response:
        held = self.agents.get(payload["user_id"])
        # The body's claimName "resume": the same user sending the same name again carries on with its half-made agent.
        if held is not None and held["state"] == "creating" and held["name"] == payload["name"]:
            held.update(state="active", level=payload["level"], stopped=False, capsDay="2026-12-03", caps=CAPS)
            return httpx.Response(201, json={"name": payload["name"], "state": "active", "level": payload["level"]})
        if held is not None:
            return httpx.Response(409, json={"error": "user_has_agent", "name": held["name"]})
        if any(agent["name"] == payload["name"] for agent in self.agents.values()):
            return httpx.Response(409, json={"error": "name_taken"})
        self.agents[payload["user_id"]] = {"name": payload["name"], "state": "active", "level": payload["level"]}
        return httpx.Response(201, json={"name": payload["name"], "state": "active", "level": payload["level"]})

    def _computer(self, method: str, path: str, payload: dict | None) -> httpx.Response:
        computer = "/internal/agents/ada/computer"
        if (method, path) == ("GET", f"{computer}/status"):
            return httpx.Response(200, json=STATUS)
        if (method, path) == ("GET", f"{computer}/sessions?limit=20"):
            return httpx.Response(200, json={"name": "ada", "commands": COMMANDS})
        if (method, path) == ("POST", f"{computer}/save"):
            return httpx.Response(200, json={"name": "ada", "saved": SAVED})
        if (method, path) == ("POST", f"{computer}/stop"):
            return httpx.Response(200, json={"name": "ada", "computer": "stopping"})
        if (method, path) == ("POST", f"{computer}/mode"):
            return httpx.Response(200, json={"name": "ada", "mode": payload["mode"]})
        return httpx.Response(404)

    def touched(self, name: str) -> list[tuple[str, str]]:
        return [sent for sent in self.sent if sent[1].startswith(f"/internal/agents/{name}/")]


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "api-calls-the-body-with-this")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    monkeypatch.setattr(power, "level_of", lambda _user_id: fake.level)
    return fake


@pytest.fixture
def no_body(body, monkeypatch) -> _Body:
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "")
    return body


@pytest.fixture
def written(monkeypatch) -> list[dict]:
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_body.router, prefix="/api/agent")
    app.include_router(agent_console.router, prefix="/api/agent")
    return app


def _signed_in(user_id: str = USER) -> TestClient:
    app = _app()
    app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


def _refused(status: int, code: str, **more) -> httpx.Response:
    return httpx.Response(status, json={"error": code, **more})


ROUTES = [
    ("GET", "/api/agent"),
    ("POST", "/api/agent"),
    ("GET", "/api/agent/computer"),
    ("POST", "/api/agent/computer/mode"),
    ("POST", "/api/agent/computer/save"),
    ("POST", "/api/agent/computer/stop"),
]


# ── Every route ───────────────────────────────────────────────────────


@pytest.mark.parametrize(("method", "path"), ROUTES)
def test_nobody_signed_in_reaches_the_body(body, written, method, path):
    answer = TestClient(_app()).request(method, path, json={"name": "bob", "mode": "off"})
    assert answer.status_code == 401 and body.sent == [] and written == []


@pytest.mark.parametrize(("method", "path"), ROUTES)
def test_the_routes_are_mounted_where_the_app_calls_them_next_to_stop_and_resume(method, path):
    import main

    # Without a token each is turned away by its sign-in check, which it can only be if the path leads to it.
    client = TestClient(main.app)
    assert client.request(method, path, json={}).status_code == 401
    assert client.post("/api/agent/stop").status_code == 401
    assert client.post("/api/agent/resume").status_code == 401


@pytest.mark.parametrize(
    "route",
    [
        agent_console.read_agent,
        agent_console.create_agent,
        agent_console.read_computer,
        agent_console.set_computer_mode,
        agent_console.save_computer,
        agent_console.stop_computer,
    ],
    ids=lambda route: route.__name__,
)
def test_the_routes_wait_on_the_body_off_the_event_loop(route):
    # Each one blocks on the body for up to a minute, so it runs in the thread pool (see the note in main.py).
    assert not inspect.iscoroutinefunction(route)


def test_the_name_rule_is_the_one_the_body_client_checks():
    assert agent_console._NAME.pattern == body_client._NAME.pattern


@pytest.mark.parametrize(
    ("method", "path", "payload"),
    [
        ("GET", "/api/agent/computer", None),
        ("POST", "/api/agent/computer/mode", {"mode": "packages", "name": "ada"}),
        ("POST", "/api/agent/computer/save", {"name": "ada"}),
        ("POST", "/api/agent/computer/stop", {"name": "ada"}),
    ],
)
def test_a_second_owner_can_never_reach_the_first_owners_computer(body, written, method, path, payload):
    # given OTHER_USER, who has no agent, asking about USER's agent by its name
    answer = _signed_in(OTHER_USER).request(method, path, json=payload, params={"name": "ada", "user_id": USER})
    # then they are told they have no agent, and nothing of "ada" is asked for or changed
    assert answer.status_code == 404 and "no agent" in answer.json()["detail"]
    assert body.touched("ada") == [] and written == []
    assert body.sent == [("GET", f"/internal/agents/by-user/{OTHER_USER}")]


def test_a_second_owner_does_not_see_the_first_owners_agent(body):
    answer = _signed_in(OTHER_USER).get("/api/agent", params={"name": "ada", "user_id": USER})
    assert answer.status_code == 200 and answer.json()["agent"] is None
    assert body.sent == [("GET", f"/internal/agents/by-user/{OTHER_USER}")]


def test_a_second_owner_cannot_take_the_first_owners_name(body, written):
    answer = _signed_in(OTHER_USER).post("/api/agent", json={"name": "ada"})
    assert answer.status_code == 409 and answer.json()["detail"] == agent_console._NAME_TAKEN
    assert body.agents[USER]["name"] == "ada" and OTHER_USER not in body.agents and written == []


@pytest.mark.parametrize(
    ("path", "payload"),
    [("/api/agent/computer/mode", {"mode": "off", "name": "eve"}), ("/api/agent/computer/stop", {"name": "eve"})],
)
def test_the_owners_computer_is_found_from_the_directory_whatever_the_request_names(body, path, payload):
    answer = _signed_in().post(path, json=payload, params={"name": "eve"})
    assert answer.status_code == 200
    assert body.touched("eve") == [] and body.sent[0] == ("GET", f"/internal/agents/by-user/{USER}")
    assert body.sent[-1][1].startswith("/internal/agents/ada/computer/")


# ── GET /api/agent ────────────────────────────────────────────────────


def test_without_a_body_the_console_says_so_and_asks_nothing(no_body):
    answer = _signed_in().get("/api/agent")
    assert answer.status_code == 200
    assert answer.json() == {"configured": False, "level": "verified", "agent": None}
    assert no_body.sent == []


def test_the_owner_sees_their_agent_with_todays_allowances(body):
    answer = _signed_in().get("/api/agent")
    assert answer.status_code == 200
    assert answer.json() == {
        "configured": True,
        "level": "verified",
        "agent": {"name": "ada", "state": "active", "level": "verified", "stopped": False, "caps": CAPS},
    }
    assert body.sent == [("GET", f"/internal/agents/by-user/{USER}")]


def test_the_owners_level_is_powers_and_the_agents_is_the_bodys(body):
    # given an owner who proved their facts since the body was last told their level
    body.level = power.FACTS
    answer = _signed_in().get("/api/agent").json()
    assert answer["level"] == "facts" and answer["agent"]["level"] == "verified"


def test_a_stopped_agent_reads_as_stopped(body):
    body.agents[USER].update(state="stopped", stopped=True)
    agent = _signed_in().get("/api/agent").json()["agent"]
    assert agent["state"] == "stopped" and agent["stopped"] is True


def test_a_half_made_agent_comes_back_without_allowances(body):
    body.agents[USER] = {"name": "ada", "state": "creating"}
    agent = _signed_in().get("/api/agent").json()["agent"]
    assert agent == {"name": "ada", "state": "creating", "level": "verified", "stopped": False, "caps": None}


def test_an_owner_without_an_agent_gets_none(body):
    answer = _signed_in(NEW_USER).get("/api/agent")
    assert answer.status_code == 200 and answer.json() == {"configured": True, "level": "verified", "agent": None}


def test_an_agent_the_body_has_switched_off_is_not_shown_as_live(body):
    body.agents[USER].update(state="off")
    assert _signed_in().get("/api/agent").json()["agent"] is None


@pytest.mark.parametrize(
    "caps",
    [None, {}, {**CAPS, "mail_sent": None}, {**CAPS, "computer_seconds": {"used": True, "cap": 3600, "remaining": 1}}],
)
def test_allowances_not_in_the_agreed_form_are_left_out_and_the_agent_still_shown(body, caps):
    body.agents[USER]["caps"] = caps
    agent = _signed_in().get("/api/agent").json()["agent"]
    assert agent["name"] == "ada" and agent["caps"] is None


@pytest.mark.parametrize(
    "found",
    [
        {"name": "Not A Name", "state": "active", "level": "verified"},
        {"state": "active", "level": "verified"},
        {"name": "ada", "state": "sleeping", "level": "verified"},
        {"name": "ada", "state": "active", "level": "admin"},
    ],
)
def test_an_answer_not_in_the_agreed_form_is_a_503(body, found):
    body.agents[USER] = found
    answer = _signed_in().get("/api/agent")
    assert answer.status_code == 503 and "could not be reached" in answer.json()["detail"]


@pytest.mark.parametrize("failure", ["down", "server_error"])
def test_a_body_that_cannot_answer_is_a_503(body, failure):
    if failure == "down":
        body.down = True
    else:
        body.answers[("GET", f"/internal/agents/by-user/{USER}")] = _refused(500, "internal")
    answer = _signed_in().get("/api/agent")
    assert answer.status_code == 503 and "could not be reached" in answer.json()["detail"]


# ── POST /api/agent ───────────────────────────────────────────────────


def test_a_verified_owner_names_their_agent_and_gets_one_receipt(body, written):
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob-2"})
    assert answer.status_code == 201
    assert answer.json() == {"name": "bob-2", "state": "active", "level": "verified"}
    assert body.sent == [("POST", "/internal/agents")]
    assert body.payloads == [{"user_id": NEW_USER, "name": "bob-2", "level": "verified"}]
    assert [(row["user_id"], row["kind"], row["decided_by"], row["outcome"], row["what"]) for row in written] == [
        (NEW_USER, "action", "you", "done", "Named your agent")
    ]
    assert "bob-2" in written[0]["detail"] and written[0]["source"] == "agent-named:bob-2"


def test_an_owner_with_facts_makes_their_agent_at_that_level(body, written):
    body.level = power.FACTS
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 201 and answer.json()["level"] == "facts"
    assert body.payloads == [{"user_id": NEW_USER, "name": "bob", "level": "facts"}]


def test_without_a_body_no_agent_can_be_made(no_body, written):
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 503 and "not switched on here" in answer.json()["detail"]
    assert no_body.sent == [] and written == []


def test_a_visitor_is_asked_to_verify_first(body, written):
    body.level = power.VISITOR
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 403 and answer.json()["detail"] == "Verify yourself as the owner first."
    assert body.sent == [] and written == []


def test_a_revoked_owner_cannot_make_an_agent(body, written):
    body.level = power.OFF
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 410 and "revoked" in answer.json()["detail"]
    assert body.sent == [] and written == []


@pytest.mark.parametrize(
    "payload",
    [
        {"name": "Robert-Tables"},
        {"name": "evil--name"},
        {"name": "-sneaky"},
        {"name": "sneaky-"},
        {"name": "ab"},
        {"name": "x" * 31},
        {"name": "ada\n"},
        {"name": "ada/../eve"},
        {"name": "ada.example"},
        {"name": "ádám"},
        {"name": ""},
        {"name": 123},
        {"name": None},
        {"name": ["ada"]},
        {},
        ["ada"],
        "ada",
        None,
    ],
)
def test_a_name_that_breaks_the_rule_is_refused_without_repeating_it(body, written, payload):
    answer = _signed_in(NEW_USER).post("/api/agent", json=payload)
    # The detail is the fixed rule, so nothing of what was typed comes back.
    assert answer.status_code == 400 and answer.json()["detail"] == agent_console._NAME_RULE
    assert body.sent == [] and written == []


def test_a_body_that_is_not_json_is_refused_like_any_bad_name(body, written):
    answer = _signed_in(NEW_USER).post("/api/agent", content=b"name=bob", headers={"content-type": "text/plain"})
    assert answer.status_code == 400 and body.sent == [] and written == []


@pytest.mark.parametrize(
    ("refusal", "status", "detail"),
    [
        (_refused(400, "name_invalid"), 400, agent_console._NAME_RULE),
        (_refused(400, "name_reserved"), 400, agent_console._NAME_RESERVED),
        (_refused(403, "level_refused"), 403, "Verify yourself as the owner first."),
        (_refused(403, "not_invited"), 403, "Agents with their own computer are invite-only for now."),
        (_refused(409, "name_taken"), 409, agent_console._NAME_TAKEN),
        (_refused(409, "user_has_agent", name="ada"), 409, "You already have an agent: ada."),
        (_refused(409, "user_has_agent"), 409, "You already have an agent."),
        (_refused(409, "user_has_agent", name="<b>Not a name</b>"), 409, "You already have an agent."),
        (httpx.Response(503, json={"error": "body_unavailable"}), 503, agent_console._NOT_MADE),
        (_refused(500, "internal"), 503, agent_console._NOT_MADE),
        (httpx.Response(404), 503, agent_console._NOT_MADE),
    ],
)
def test_a_refused_create_is_answered_plainly_never_repeats_the_name_and_leaves_no_receipt(
    body, written, refusal, status, detail
):
    body.answers[("POST", "/internal/agents")] = refusal
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "chosen-name"})
    assert answer.status_code == status and answer.json()["detail"] == detail
    assert "chosen-name" not in answer.json()["detail"] and written == []


def test_a_create_refused_for_a_reason_the_console_has_no_words_for_says_nothing_changed(body, written):
    body.answers[("POST", "/internal/agents")] = _refused(400, "level_invalid")
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 409 and "nothing changed" in answer.json()["detail"] and written == []


def test_a_body_that_is_down_makes_no_agent(body, written):
    body.down = True
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 503 and answer.json()["detail"] == agent_console._NOT_MADE and written == []


def test_an_owner_with_an_agent_is_told_which_one_they_have(body, written):
    answer = _signed_in().post("/api/agent", json={"name": "second-one"})
    assert answer.status_code == 409 and answer.json()["detail"] == "You already have an agent: ada."
    assert written == []


def test_a_refused_create_is_logged_with_the_short_user_id_only(body, caplog):
    body.answers[("POST", "/internal/agents")] = _refused(400, "name_reserved")
    with caplog.at_level("INFO"):
        _signed_in(NEW_USER).post("/api/agent", json={"name": "support"})
    logged = " ".join(record.getMessage() for record in caplog.records)
    assert NEW_USER[:8] in logged and "name_reserved" in logged
    assert NEW_USER not in logged and "support" not in logged


@pytest.mark.parametrize(
    "failure",
    [httpx.Response(503, json={"error": "body_unavailable"}), httpx.ReadTimeout("timed out")],
    ids=["body_unavailable", "timeout"],
)
def test_a_create_that_failed_on_the_way_never_logs_the_name_typed(body, caplog, failure):
    body.answers[("POST", "/internal/agents")] = failure
    with caplog.at_level("INFO"):
        answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "my-secret-handle"})
    assert answer.status_code == 503
    logged = " ".join(record.getMessage() for record in caplog.records)
    assert NEW_USER[:8] in logged and "BodyUnavailable" in logged
    assert "my-secret-handle" not in logged and NEW_USER not in logged


def test_a_computer_that_could_not_be_reached_is_logged_without_the_agents_name(body, caplog):
    body.answers[("GET", "/internal/agents/ada/computer/status")] = _refused(500, "internal")
    with caplog.at_level("INFO"):
        assert _signed_in().get("/api/agent/computer").status_code == 503
    logged = " ".join(record.getMessage() for record in caplog.records)
    # Matches "ada" as a word of its own, so "ada's computer" is caught and a longer word holding it is not.
    assert USER[:8] in logged and not re.search(r"\bada\b", logged)


def test_a_half_made_agent_is_finished_by_the_same_create_sent_again(body, written):
    # given a create that failed after the body claimed the name, leaving the row half made
    body.agents[USER] = {"name": "ada", "state": "creating"}
    # when the owner presses "Finish setting up", which sends the same name again
    answer = _signed_in().post("/api/agent", json={"name": "ada"})
    # then the body carries on with it, and the owner gets the one receipt for naming it
    assert answer.status_code == 201 and answer.json() == {"name": "ada", "state": "active", "level": "verified"}
    assert body.agents[USER]["state"] == "active"
    assert [row["source"] for row in written] == ["agent-named:ada"]
    assert _signed_in().get("/api/agent").json()["agent"]["state"] == "active"


def test_a_half_made_agent_cannot_be_swapped_for_another_name(body, written):
    body.agents[USER] = {"name": "ada", "state": "creating"}
    answer = _signed_in().post("/api/agent", json={"name": "someone-else"})
    assert answer.status_code == 409 and answer.json()["detail"] == "You already have an agent: ada."
    assert body.agents[USER]["state"] == "creating" and written == []


@pytest.mark.parametrize("state", ["active", "stopped"])
@pytest.mark.parametrize(
    "failure",
    [httpx.Response(503, json={"error": "body_unavailable"}), httpx.ReadTimeout("timed out")],
    ids=["body_unavailable", "timeout"],
)
def test_a_create_the_body_finished_after_the_api_stopped_waiting_is_made_with_its_receipt(
    body, written, failure, state
):
    # given a body that finished the create after the API's wait ran out
    body.answers[("POST", "/internal/agents")] = failure
    body.agents[NEW_USER] = {
        "name": "bob", "state": state, "level": "verified", "stopped": state == "stopped", "caps": CAPS
    }
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    # then the owner is told it is made, and gets the receipt for naming it
    assert answer.status_code == 201 and answer.json() == {"name": "bob", "state": state, "level": "verified"}
    assert body.sent == [("POST", "/internal/agents"), ("GET", f"/internal/agents/by-user/{NEW_USER}")]
    assert [(row["what"], row["source"]) for row in written] == [("Named your agent", "agent-named:bob")]


@pytest.mark.parametrize(
    "found",
    [
        None,
        {"name": "bob", "state": "creating"},
        {"name": "bob", "state": "off", "level": "off"},
        {"name": "another-one", "state": "active", "level": "verified", "stopped": False, "caps": CAPS},
    ],
    ids=["none", "half_made", "off", "another_name"],
)
def test_a_create_that_failed_and_left_no_live_agent_by_that_name_is_a_503_without_a_receipt(body, written, found):
    body.answers[("POST", "/internal/agents")] = httpx.Response(503, json={"error": "body_unavailable"})
    if found is not None:
        body.agents[NEW_USER] = found
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 503 and answer.json()["detail"] == agent_console._NOT_MADE and written == []
    # One look at the body's directory, never a second create.
    assert body.sent.count(("POST", "/internal/agents")) == 1


def test_a_create_that_failed_and_could_not_be_checked_is_a_503_without_a_receipt(body, written):
    body.answers[("POST", "/internal/agents")] = httpx.ReadTimeout("timed out")
    body.answers[("GET", f"/internal/agents/by-user/{NEW_USER}")] = _refused(500, "internal")
    answer = _signed_in(NEW_USER).post("/api/agent", json={"name": "bob"})
    assert answer.status_code == 503 and answer.json()["detail"] == agent_console._NOT_MADE and written == []


# ── GET /api/agent/computer ───────────────────────────────────────────


def test_the_owner_reads_their_computer_and_its_last_twenty_commands_without_waking_it(body):
    answer = _signed_in().get("/api/agent/computer")
    assert answer.status_code == 200 and answer.json() == {"status": STATUS, "sessions": COMMANDS}
    assert body.sent == [
        ("GET", f"/internal/agents/by-user/{USER}"),
        ("GET", "/internal/agents/ada/computer/status"),
        ("GET", "/internal/agents/ada/computer/sessions?limit=20"),
    ]


def test_without_a_body_the_computer_cannot_be_read(no_body):
    answer = _signed_in().get("/api/agent/computer")
    assert answer.status_code == 503 and no_body.sent == []


@pytest.mark.parametrize("call", [("GET", "/internal/agents/ada/computer/status"), ("GET", "/internal/agents/ada/computer/sessions?limit=20")])
@pytest.mark.parametrize(
    ("refusal", "status", "words"),
    [
        (_refused(409, "not_ready"), 409, "still being set up"),
        (_refused(410, "off"), 410, "switched off on Concordium"),
        (_refused(500, "internal"), 503, "could not be reached"),
    ],
)
def test_a_computer_that_cannot_be_read_is_answered_plainly(body, call, refusal, status, words):
    body.answers[call] = refusal
    answer = _signed_in().get("/api/agent/computer")
    assert answer.status_code == status and words in answer.json()["detail"]
    # Reading changes nothing, so it never says that nothing changed.
    assert status == 503 or "nothing changed" not in answer.json()["detail"]


def test_a_list_of_commands_not_in_the_agreed_form_is_a_503(body):
    body.answers[("GET", "/internal/agents/ada/computer/sessions?limit=20")] = httpx.Response(200, json={"name": "ada"})
    assert _signed_in().get("/api/agent/computer").status_code == 503


# ── POST /api/agent/computer/mode ─────────────────────────────────────


@pytest.mark.parametrize(
    ("level", "mode", "words"),
    [
        (power.VERIFIED, "off", "turned its internet off"),
        (power.VERIFIED, "packages", "let it download packages only"),
        (power.FACTS, "open", "opened the public internet to it"),
    ],
)
def test_the_owner_sets_internet_access_and_gets_one_receipt(body, written, level, mode, words):
    body.level = level
    answer = _signed_in().post("/api/agent/computer/mode", json={"mode": mode})
    assert answer.status_code == 200 and answer.json() == {"name": "ada", "mode": mode}
    assert body.sent[-1] == ("POST", "/internal/agents/ada/computer/mode") and body.payloads[-1] == {"mode": mode}
    assert [(row["user_id"], row["kind"], row["decided_by"], row["outcome"], row["what"], row["detail"]) for row in written] == [
        (USER, "action", "you", "done", "Set your agent's internet access", words)
    ]


@pytest.mark.parametrize("level", [power.VISITOR, power.VERIFIED, power.OFF])
def test_the_open_internet_below_facts_is_refused_before_the_body_is_asked(body, written, level):
    body.level = level
    answer = _signed_in().post("/api/agent/computer/mode", json={"mode": "open"})
    assert answer.status_code == 403 and answer.json()["detail"] == agent_console._OPEN_NEEDS_FACTS
    assert body.sent == [] and written == []


@pytest.mark.parametrize("payload", [{"mode": "OPEN"}, {"mode": ""}, {"mode": "wide"}, {"mode": None}, {"mode": 1}, {"mode": ["open"]}, {}, None])
def test_a_mode_that_is_not_one_is_refused_before_the_body_is_asked(body, written, payload):
    answer = _signed_in().post("/api/agent/computer/mode", json=payload)
    assert answer.status_code == 400 and answer.json()["detail"] == agent_console._MODE_RULE
    assert body.sent == [] and written == []


@pytest.mark.parametrize(
    ("refusal", "status", "words"),
    [
        (_refused(403, "level"), 403, agent_console._OPEN_NOT_CONFIRMED),
        (_refused(400, "mode_invalid"), 400, agent_console._MODE_RULE),
        (_refused(423, "stopped"), 423, "Press Resume"),
        (_refused(409, "not_ready"), 409, "still being set up"),
        (_refused(410, "off"), 410, "switched off on Concordium"),
        (_refused(500, "internal"), 503, "could not be reached"),
    ],
)
def test_a_refused_mode_is_answered_plainly_and_leaves_no_receipt(body, written, refusal, status, words):
    body.level = power.FACTS
    body.answers[("POST", "/internal/agents/ada/computer/mode")] = refusal
    answer = _signed_in().post("/api/agent/computer/mode", json={"mode": "open"})
    assert answer.status_code == status and words in answer.json()["detail"] and written == []


def test_a_facts_owner_whose_proof_the_body_could_not_confirm_is_not_told_they_lack_it(body, written):
    # given an owner at facts here, whose level the body's re-check read lower (the chain did not answer in time)
    body.level = power.FACTS
    body.answers[("POST", "/internal/agents/ada/computer/mode")] = _refused(403, "level")
    detail = _signed_in().post("/api/agent/computer/mode", json={"mode": "open"}).json()["detail"]
    # then they are asked to try again, never sent to prove what they have proved
    assert detail != agent_console._OPEN_NEEDS_FACTS and "try again" in detail and written == []


def test_without_a_body_the_mode_cannot_be_set(no_body, written):
    answer = _signed_in().post("/api/agent/computer/mode", json={"mode": "off"})
    assert answer.status_code == 503 and no_body.sent == [] and written == []


# ── POST /api/agent/computer/save ─────────────────────────────────────


def test_the_owner_saves_their_computer(body, written):
    answer = _signed_in().post("/api/agent/computer/save")
    assert answer.status_code == 200 and answer.json() == {"saved": SAVED}
    assert body.sent[-1] == ("POST", "/internal/agents/ada/computer/save")


@pytest.mark.parametrize(
    ("refusal", "status", "words"),
    [
        (_refused(409, "not_running"), 409, "asleep"),
        (_refused(409, "command_running"), 409, "still running"),
        (_refused(403, "level"), 403, "Verify yourself as the owner first."),
        (_refused(423, "stopped"), 423, "Press Resume"),
        (_refused(409, "not_ready"), 409, "still being set up"),
        (_refused(410, "off"), 410, "switched off on Concordium"),
        (httpx.Response(503, json={"error": "computer_unavailable"}), 503, "could not be reached"),
        (httpx.Response(200, json={"name": "ada"}), 503, "could not be reached"),
    ],
)
def test_a_save_that_did_not_happen_is_answered_plainly(body, written, refusal, status, words):
    body.answers[("POST", "/internal/agents/ada/computer/save")] = refusal
    answer = _signed_in().post("/api/agent/computer/save")
    assert answer.status_code == status and words in answer.json()["detail"] and written == []


# ── POST /api/agent/computer/stop ─────────────────────────────────────


@pytest.mark.parametrize("computer", ["stopping", "not_running"])
def test_the_owner_puts_the_computer_to_sleep_and_the_agent_stays_active(body, computer):
    body.answers[("POST", "/internal/agents/ada/computer/stop")] = httpx.Response(
        200, json={"name": "ada", "computer": computer}
    )
    answer = _signed_in().post("/api/agent/computer/stop")
    assert answer.status_code == 200 and answer.json() == {"computer": computer}
    # The computer's own stop, never the agent's Stop now.
    assert ("POST", "/internal/agents/ada/stop") not in body.sent
    assert body.sent[-1] == ("POST", "/internal/agents/ada/computer/stop")


@pytest.mark.parametrize(
    ("refusal", "status", "words"),
    [
        (_refused(409, "not_ready"), 409, "still being set up"),
        (_refused(410, "off"), 410, "switched off on Concordium"),
        (httpx.Response(200, json={"name": "ada", "computer": "exploded"}), 503, "could not be reached"),
    ],
)
def test_a_computer_that_could_not_be_put_to_sleep_is_answered_plainly(body, refusal, status, words):
    body.answers[("POST", "/internal/agents/ada/computer/stop")] = refusal
    answer = _signed_in().post("/api/agent/computer/stop")
    assert answer.status_code == status and words in answer.json()["detail"]


@pytest.mark.parametrize("path", ["/api/agent/computer/save", "/api/agent/computer/stop"])
def test_a_body_that_is_down_is_a_503_for_the_computer(body, path):
    body.down = True
    answer = _signed_in().post(path)
    assert answer.status_code == 503 and "could not be reached" in answer.json()["detail"]
