"""
The owner's workflows (api/agent_workflows.py) and the browser's picture (api/agent_browser.py, GET
/api/agent/browser/screenshot). The body is a fake that stands in for httpx, so every request is seen as it would go out
and nothing leaves the machine. tests/test_workflow_tools.py and tests/test_workflow_events.py use the same fake.
"""

from __future__ import annotations

import hashlib
import threading
import time

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, power, receipts
from api import agent_browser, agent_workflows
from api.auth import get_current_user

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
BODY_URL = "https://agents.example"
WF_ID = "wf_0123456789abcdef"
OTHER_WF_ID = "wf_fedcba9876543210"
WEEKDAYS = {"kind": "schedule", "time": "09:00", "days": [1, 2, 3, 4, 5], "zone": "Asia/Kolkata"}
STEPS = ["Read today's calendar", "Write /workspace/plans/today.md with the plan"]
HOOK_URL = "https://agents.example/w/ada/c2VjcmV0LWhvb2staWQtdGhhdC1pcy1sb25nLWVub3VnaA"
JPEG = b"\xff\xd8\xff\xe0fake-jpeg\xff\xd9"


def workflow(**overrides) -> dict:
    return {
        "id": WF_ID,
        "name": "Daily plan note",
        "steps": list(STEPS),
        "trigger": dict(WEEKDAYS),
        "status": "live",
        "version": 3,
        "versions": [],
        "webhook_url": None,
        "last_test": None,
        "runs": [],
        "next_run_at": 1765180800000,
        "created_at": 1765000000000,
        "updated_at": 1765100000000,
        **overrides,
    }


class Body:
    """
    The body with one agent, "ada", owned by USER, holding the workflows in `held`. Keeps every request it was sent.
    It also runs commands (with a live output stream) and keeps a browser picture, for the computer and browser tests.
    """

    def __init__(self):
        self.sent: list[tuple[str, str, dict | None]] = []
        self.held: dict[str, dict] = {WF_ID: workflow()}
        self.down = False
        # What the body answers to the next workflow call instead, when a test sets it.
        self.refusal: httpx.Response | None = None
        self.reports: list[tuple[str, str, dict]] = []
        self.picture: tuple[bytes, str] | None = (JPEG, "1765180800123")
        # The command's output as it is printed, piece by piece, and how long the command runs.
        self.output_pieces: list[str] = []
        self.output_fails = False
        self.exec_seconds = 0.0
        # The computer's network mode its status answers, the body's default; None answers the status with a failure.
        self.network_mode: str | None = "packages"
        self._printed = ""
        self._done = False
        self._lock = threading.Lock()

    def request(self, method, url, json=None, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path, json))
        if self.down:
            raise httpx.ConnectError("refused")
        if path == f"/internal/agents/by-user/{USER}":
            return httpx.Response(200, json={"name": "ada", "state": "active"})
        if path.startswith("/internal/agents/by-user/"):
            return httpx.Response(404, json={"error": "not_found"})
        if path.startswith("/internal/agents/ada/workflows"):
            if self.refusal is not None:
                return self.refusal
            return self._workflows(method, path.removeprefix("/internal/agents/ada/workflows"), json)
        if path == "/internal/agents/ada/computer/exec":
            return self._exec(json)
        if path == "/internal/agents/ada/computer/status":
            if self.network_mode is None:
                return httpx.Response(500, json={"error": "internal"})
            return httpx.Response(200, json={
                "name": "ada", "state": "active", "level": "verified", "mode": self.network_mode, "computer": {},
            })
        if path.startswith("/internal/agents/ada/computer/output/"):
            return self._output(path)
        if path == "/internal/agents/ada/browser/screenshot":
            if self.picture is None:
                return httpx.Response(404, json={"error": "no_screenshot"})
            picture, shot_at = self.picture
            return httpx.Response(200, content=picture, headers={"content-type": "image/jpeg", "x-shot-at": shot_at})
        return httpx.Response(404, json={"error": "not_found"})

    def _workflows(self, method, rest, payload):
        if rest == "" and method == "GET":
            return httpx.Response(200, json={"workflows": list(self.held.values()), "limit": 20})
        if rest == "" and method == "POST":
            made = workflow(id=OTHER_WF_ID, status="testing", version=1, **payload)
            self.held[OTHER_WF_ID] = made
            return httpx.Response(201, json=made)
        workflow_id, _, action = rest.removeprefix("/").partition("/")
        kept = self.held.get(workflow_id)
        if kept is None:
            return httpx.Response(409, json={"error": "workflow_not_found"})
        if action == "" and method == "GET":
            return httpx.Response(200, json=kept)
        if action == "" and method == "PUT":
            kept.update(payload, version=kept["version"] + 1, status="testing")
            return httpx.Response(200, json=kept)
        if action == "" and method == "DELETE":
            del self.held[workflow_id]
            return httpx.Response(200, json={"id": workflow_id, "removed": True})
        if action == "test":
            kept["status"] = "testing"
            return httpx.Response(200, json=kept)
        if action == "run":
            if kept["status"] != "live":
                return httpx.Response(409, json={"error": "not_live"})
            return httpx.Response(200, json={"run_id": "run_manual1"})
        if action == "pause":
            kept["status"] = "paused"
            return httpx.Response(200, json=kept)
        if action == "resume":
            if kept["status"] != "paused":
                return httpx.Response(409, json={"error": "not_paused"})
            kept["status"] = "live"
            return httpx.Response(200, json=kept)
        if action.startswith("runs/"):
            self.reports.append((workflow_id, action.removeprefix("runs/"), payload))
            return httpx.Response(200, json=kept)
        return httpx.Response(404, json={"error": "not_found"})

    def _exec(self, payload):
        for piece in self.output_pieces:
            with self._lock:
                self._printed += piece
            time.sleep(self.exec_seconds / max(len(self.output_pieces), 1))
        with self._lock:
            self._done = True
        return httpx.Response(200, json={
            "exit_code": 0,
            "stdout": "".join(self.output_pieces),
            "stderr": "",
            "stdout_truncated": False,
            "stderr_truncated": False,
            "time_limit_hit": False,
            "deadline_exceeded": False,
            "ms": 12,
            "timeout_sec": payload["timeout_sec"],
            "cmd_sha256": hashlib.sha256(payload["cmd"].encode()).hexdigest(),
        })

    def _output(self, path):
        if self.output_fails:
            return httpx.Response(500, text="boom")
        offset = int(path.rsplit("?from=", 1)[1])
        with self._lock:
            return httpx.Response(200, json={"text": self._printed[offset:], "next": len(self._printed), "done": self._done})


@pytest.fixture
def body(monkeypatch) -> Body:
    fake = Body()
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
    app.include_router(agent_workflows.router, prefix="/api/agent")
    app.include_router(agent_browser.router, prefix="/api/agent")
    return app


def signed_in(user_id: str = USER) -> TestClient:
    app = _app()
    app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


def workflow_calls(fake: Body) -> list[tuple[str, str, dict | None]]:
    return [sent for sent in fake.sent if "/workflows" in sent[1]]


ROUTES = [
    ("get", "/api/agent/workflows"),
    ("get", f"/api/agent/workflows/{WF_ID}"),
    ("post", f"/api/agent/workflows/{WF_ID}/test"),
    ("post", f"/api/agent/workflows/{WF_ID}/run"),
    ("post", f"/api/agent/workflows/{WF_ID}/pause"),
    ("post", f"/api/agent/workflows/{WF_ID}/resume"),
    ("delete", f"/api/agent/workflows/{WF_ID}"),
    ("get", "/api/agent/browser/screenshot"),
]


@pytest.mark.parametrize(("method", "path"), ROUTES)
def test_nobody_signed_in_reaches_any_route(body, written, method, path):
    assert getattr(TestClient(_app()), method)(path).status_code == 401
    assert body.sent == [] and written == []


@pytest.mark.parametrize(("method", "path"), ROUTES)
def test_the_routes_are_mounted_where_the_app_calls_them(body, method, path):
    import main

    assert getattr(TestClient(main.app), method)(path).status_code == 401


# ── Reading ──────────────────────────────────────────────────────────


def test_the_list_is_the_bodys_answer_passed_through(body):
    body.held[WF_ID]["webhook_url"] = HOOK_URL
    answer = signed_in().get("/api/agent/workflows")
    assert answer.status_code == 200
    assert answer.json() == {"name": "ada", "limit": 20, "workflows": [workflow(webhook_url=HOOK_URL)]}
    assert workflow_calls(body) == [("GET", "/internal/agents/ada/workflows", None)]


def test_one_workflow_is_the_bodys_answer_with_its_private_link_for_the_owner(body):
    body.held[WF_ID]["webhook_url"] = HOOK_URL
    answer = signed_in().get(f"/api/agent/workflows/{WF_ID}")
    assert answer.status_code == 200 and answer.json() == workflow(webhook_url=HOOK_URL)


def test_a_workflow_the_body_does_not_hold_is_a_404(body):
    answer = signed_in().get(f"/api/agent/workflows/{OTHER_WF_ID}")
    assert answer.status_code == 404 and answer.json()["detail"] == "That is not one of your workflows."


@pytest.mark.parametrize("workflow_id", ["wf_short", "WF_0123456789ABCDEF", "..%2Fstop", "wf_0123456789abcdeg"])
def test_an_id_that_is_not_a_workflows_sends_nothing(body, workflow_id):
    assert signed_in().get(f"/api/agent/workflows/{workflow_id}").status_code in (400, 404)
    assert workflow_calls(body) == []


def test_an_owner_with_no_agent_has_no_workflows(body):
    assert signed_in("9f1d2c3b-4a5e-4f60-8a7b-1c2d3e4f5a6b").get("/api/agent/workflows").status_code == 404
    assert workflow_calls(body) == []


def test_a_body_that_is_down_is_a_503(body):
    body.down = True
    assert signed_in().get("/api/agent/workflows").status_code == 503


# ── Acting ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(("action", "status"), [("test", "testing"), ("pause", "paused")])
def test_test_and_pause_answer_with_the_workflow(body, written, action, status):
    answer = signed_in().post(f"/api/agent/workflows/{WF_ID}/{action}")
    assert answer.status_code == 200 and answer.json()["status"] == status
    assert workflow_calls(body) == [("POST", f"/internal/agents/ada/workflows/{WF_ID}/{action}", None)]


def test_run_now_answers_the_run_id_and_needs_a_live_workflow(body, written):
    assert signed_in().post(f"/api/agent/workflows/{WF_ID}/run").json() == {"run_id": "run_manual1"}
    body.held[WF_ID]["status"] = "paused"
    refused = signed_in().post(f"/api/agent/workflows/{WF_ID}/run")
    assert refused.status_code == 409 and "Only a live workflow" in refused.json()["detail"]
    # A run writes its receipt when it ends (api/agent_events.py), not when it is asked for.
    assert written == []


def test_pause_then_resume_each_write_a_receipt_and_resume_needs_a_paused_one(body, written):
    refused = signed_in().post(f"/api/agent/workflows/{WF_ID}/resume")
    assert refused.status_code == 409 and refused.json()["detail"] == "Only a paused workflow can be resumed."
    assert signed_in().post(f"/api/agent/workflows/{WF_ID}/pause").status_code == 200
    assert signed_in().post(f"/api/agent/workflows/{WF_ID}/resume").json()["status"] == "live"
    assert [row["what"] for row in written] == ["Paused workflow Daily plan note", "Resumed workflow Daily plan note"]


@pytest.mark.parametrize("action", ["test", "run"])
@pytest.mark.parametrize(("level", "status"), [(power.VISITOR, 403), (power.OFF, 410)])
def test_below_verified_no_test_or_run_is_asked_for(body, monkeypatch, action, level, status):
    monkeypatch.setattr(power, "level_of", lambda _user_id: level)
    assert signed_in().post(f"/api/agent/workflows/{WF_ID}/{action}").status_code == status
    assert workflow_calls(body) == []


def test_delete_removes_it_and_the_receipt_names_it(body, written):
    answer = signed_in().delete(f"/api/agent/workflows/{WF_ID}")
    assert answer.json() == {"name": "ada", "id": WF_ID, "removed": True}
    assert ("DELETE", f"/internal/agents/ada/workflows/{WF_ID}", None) in body.sent
    assert [(row["what"], row["source"]) for row in written] == [("Removed workflow Daily plan note", f"workflow-removed:{WF_ID}")]


def test_deleting_one_that_is_gone_is_not_an_error_and_leaves_no_receipt(body, written):
    answer = signed_in().delete(f"/api/agent/workflows/{OTHER_WF_ID}")
    assert answer.status_code == 200 and answer.json()["removed"] is False
    assert written == []


def test_a_refusal_the_route_has_no_words_for_says_nothing_changed(body, written):
    body.refusal = httpx.Response(409, json={"error": "something_new"})
    assert signed_in().post(f"/api/agent/workflows/{WF_ID}/pause").status_code == 409
    assert written == []


# ── The browser's picture ────────────────────────────────────────────


def test_the_picture_is_the_bodys_jpeg_never_kept_on_the_way_with_its_moment(body):
    answer = signed_in().get("/api/agent/browser/screenshot")
    assert answer.status_code == 200
    assert answer.content == JPEG
    assert answer.headers["content-type"] == "image/jpeg"
    assert answer.headers["cache-control"] == "no-store"
    assert answer.headers["x-shot-at"] == "1765180800123"
    assert ("GET", "/internal/agents/ada/browser/screenshot", None) in body.sent


def test_no_picture_is_a_404(body):
    body.picture = None
    answer = signed_in().get("/api/agent/browser/screenshot")
    assert answer.status_code == 404


def test_an_answer_that_is_not_a_jpeg_is_not_passed_on(body, monkeypatch):
    body.picture = (b"<html>not a picture</html>", "1")
    real = body.request

    def html(method, url, json=None, **kwargs):
        answer = real(method, url, json=json, **kwargs)
        if url.endswith("/browser/screenshot"):
            return httpx.Response(200, content=answer.content, headers={"content-type": "text/html"})
        return answer

    monkeypatch.setattr(body_client.httpx, "request", html)
    assert signed_in().get("/api/agent/browser/screenshot").status_code == 503


def test_a_moment_that_is_not_a_number_is_left_out(body):
    body.picture = (JPEG, "soon\r\nset-cookie: x=1")
    answer = signed_in().get("/api/agent/browser/screenshot")
    assert answer.status_code == 200 and "x-shot-at" not in answer.headers
