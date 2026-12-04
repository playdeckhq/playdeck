"""
The owner's view of their agent's mailbox (api/agent_mail.py). The body is a fake that stands in for httpx, so every
request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, receipts
from api import agent_mail
from api.auth import get_current_user

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
BODY_URL = "https://agents.example"
MAIL_ID = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f"


def _mail(**overrides) -> dict:
    return {
        "id": MAIL_ID,
        "received_at": 1764720000000,
        "from": "eve@example.net",
        "subject": "<b>You won</b>",
        "excerpt": "Click here",
        "excerpt_truncated": False,
        "dmarc": "fail",
        "arrived_as": "held",
        "state": "held",
        "held_reason": "sender",
        "delivery": "sent",
        **overrides,
    }


class _Body:
    """The body with one agent, "ada", owned by USER. Keeps every request it was sent."""

    def __init__(self):
        self.sent: list[tuple[str, str, dict | None]] = []
        self.senders: list[str] = ["bob@example.com"]
        self.state_reply: httpx.Response | None = None
        self.off = False

    def request(self, method, url, json=None, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path, json))
        if path == f"/internal/agents/by-user/{USER}":
            return httpx.Response(200, json={"name": "ada", "state": "active"})
        if path.startswith("/internal/agents/by-user/"):
            return httpx.Response(404, json={"error": "not_found"})
        if path.startswith("/internal/agents/ada/mail?"):
            return httpx.Response(200, json={"name": "ada", "address": "ada@mail.example", "held": 1, "mail": [_mail()]})
        if path == f"/internal/agents/ada/mail/{MAIL_ID}/state":
            if self.state_reply is not None:
                return self.state_reply
            return httpx.Response(200, json={"name": "ada", "mail": _mail(state=json["state"])})
        if path == "/internal/agents/ada/mail/known-senders":
            if method == "PUT":
                if self.off:
                    return httpx.Response(410, json={"error": "off"})
                self.senders = json["known_senders"]
            return httpx.Response(200, json={"name": "ada", "known_senders": self.senders, "limit": 100})
        return httpx.Response(404, json={"error": "not_found"})


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "api-calls-the-body-with-this")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    return fake


@pytest.fixture
def written(monkeypatch) -> list[dict]:
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_mail.router, prefix="/api/agent")
    return app


def _signed_in(user_id: str = USER) -> TestClient:
    app = _app()
    app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


def _mail_calls(body: _Body) -> list[tuple[str, str, dict | None]]:
    return [sent for sent in body.sent if "/mail" in sent[1]]


def test_nobody_signed_in_reaches_the_mailbox(body, written):
    client = TestClient(_app())
    assert client.get("/api/agent/mail").status_code == 401
    assert client.post(f"/api/agent/mail/{MAIL_ID}/state", json={"state": "done"}).status_code == 401
    assert client.get("/api/agent/mail/known-senders").status_code == 401
    assert client.put("/api/agent/mail/known-senders", json={"known_senders": []}).status_code == 401
    assert body.sent == []


def test_the_owner_sees_their_own_agents_mail_field_by_field(body, written):
    answer = _signed_in().get("/api/agent/mail")
    assert answer.status_code == 200
    data = answer.json()
    assert (data["name"], data["address"], data["held"]) == ("ada", "ada@mail.example", 1)
    # The sender's words come back as text, exactly; the fields the app is not given stay behind.
    assert data["mail"] == [
        {"id": MAIL_ID, "received_at": 1764720000000, "from": "eve@example.net", "subject": "<b>You won</b>",
         "excerpt": "Click here", "excerpt_truncated": False, "arrived_as": "held", "state": "held", "held_reason": "sender",
         "delivery": "sent"}
    ]
    assert ("GET", "/internal/agents/ada/mail?limit=100", None) in body.sent


def test_a_filter_is_passed_on_and_an_unknown_one_is_refused(body, written):
    assert _signed_in().get("/api/agent/mail?state=held").status_code == 200
    assert ("GET", "/internal/agents/ada/mail?limit=100&state=held", None) in body.sent
    assert _signed_in().get("/api/agent/mail?state=spam").status_code == 400


def test_marking_a_mail_done_goes_to_the_owners_own_agent(body, written):
    answer = _signed_in().post(f"/api/agent/mail/{MAIL_ID}/state", json={"state": "done"})
    assert answer.status_code == 200 and answer.json()["mail"]["state"] == "done"
    assert ("POST", f"/internal/agents/ada/mail/{MAIL_ID}/state", {"state": "done"}) in body.sent
    assert written == []


def test_a_held_mail_stays_held_and_the_owner_is_told_how_to_let_their_agent_read_the_next(body, written):
    body.state_reply = httpx.Response(409, json={"error": "state_invalid"})
    answer = _signed_in().post(f"/api/agent/mail/{MAIL_ID}/state", json={"state": "known"})
    assert answer.status_code == 409
    assert "known senders" in answer.json()["detail"]


@pytest.mark.parametrize(
    ("mail_id", "payload", "status"),
    [("not-an-id", {"state": "done"}, 404), (MAIL_ID.upper(), {"state": "done"}, 404), (MAIL_ID, {"state": "spam"}, 400),
     (MAIL_ID, None, 400)],
)
def test_a_change_of_the_wrong_form_never_reaches_the_body(body, written, mail_id, payload, status):
    assert _signed_in().post(f"/api/agent/mail/{mail_id}/state", json=payload).status_code == status
    assert _mail_calls(body) == []


def test_a_mail_that_is_gone_is_said_plainly(body, written):
    body.state_reply = httpx.Response(409, json={"error": "mail_not_found"})
    answer = _signed_in().post(f"/api/agent/mail/{MAIL_ID}/state", json={"state": "done"})
    assert answer.status_code == 404 and answer.json()["detail"] == "That mail is not in your agent's mailbox."


def test_known_senders_are_read_and_replaced_with_a_receipt_for_each_change(body, written):
    assert _signed_in().get("/api/agent/mail/known-senders").json() == {
        "name": "ada", "known_senders": ["bob@example.com"], "limit": 100
    }
    answer = _signed_in().put("/api/agent/mail/known-senders", json={"known_senders": ["Carol@Example.org", "carol@example.org"]})
    assert answer.status_code == 200 and answer.json()["known_senders"] == ["carol@example.org"]
    assert ("PUT", "/internal/agents/ada/mail/known-senders", {"known_senders": ["carol@example.org"]}) in body.sent
    assert [(r["kind"], r["what"], r["detail"]) for r in written] == [
        ("permission", "Let your agent read mail from carol@example.org", "granted"),
        ("permission", "Stopped your agent reading mail from bob@example.com", "removed"),
    ]


def test_an_unchanged_list_writes_no_receipt(body, written):
    assert _signed_in().put("/api/agent/mail/known-senders", json={"known_senders": ["bob@example.com"]}).status_code == 200
    assert written == []


@pytest.mark.parametrize(
    "payload",
    [{"known_senders": ["Bob <bob@example.com>"]}, {"known_senders": "bob@example.com"}, {"known_senders": [7]},
     {"known_senders": [f"p{n}@example.com" for n in range(101)]}, None],
)
def test_known_senders_of_the_wrong_form_never_reach_the_body(body, written, payload):
    answer = _signed_in().put("/api/agent/mail/known-senders", json=payload)
    assert answer.status_code == 400
    assert "Bob <" not in answer.json()["detail"]
    assert _mail_calls(body) == [] and written == []


def test_an_agent_that_is_off_keeps_its_list(body, written):
    body.off = True
    assert _signed_in().put("/api/agent/mail/known-senders", json={"known_senders": []}).status_code == 410
    assert written == []


def test_an_owner_with_no_agent_gets_a_404(body, written):
    other = "9d2f5d0e-41a8-4b7e-9a51-6f1f3c7b2a10"
    assert _signed_in(other).get("/api/agent/mail").status_code == 404
    assert _mail_calls(body) == []
