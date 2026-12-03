"""
The API's client for the agents' body (agent/body_client.py). The body is a fake that stands in for httpx, so every
request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

from typing import get_args

import httpx
import pytest

import config
from agent import body_client, power

URL = "https://agents.example"
KEY = "body-key-for-tests"
USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"


class _Body:
    """Answers each request with what the test lined up for its path, and keeps every request it was sent."""

    def __init__(self):
        self.sent: list[dict] = []
        self.answers: dict[str, httpx.Response | Exception] = {}

    def request(self, method, url, **kwargs):
        self.sent.append({"method": method, "url": url, **kwargs})
        answer = self.answers.get(url.removeprefix(URL), httpx.Response(200, json={"ok": True}))
        if isinstance(answer, Exception):
            raise answer
        return answer


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", KEY)
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    return fake


def test_the_levels_are_the_ones_power_decides():
    assert set(body_client.LEVELS) == set(get_args(power.Level)) and body_client.OFF == power.OFF


@pytest.mark.parametrize(("url", "key"), [("", KEY), (URL, ""), ("", "")])
def test_without_a_body_every_call_is_refused_and_nothing_is_sent(body, monkeypatch, url, key):
    # given a deployment that names no body, or no key for it
    monkeypatch.setattr(config, "AGENTS_BODY_URL", url)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", key)
    # when any call is made
    calls = [
        lambda: body_client.create_agent(USER, "ada", "verified"),
        lambda: body_client.push_level("ada", "off"),
        lambda: body_client.stop("ada"),
        lambda: body_client.resume("ada"),
        lambda: body_client.status("ada"),
        lambda: body_client.status_for_user(USER),
    ]
    for call in calls:
        with pytest.raises(body_client.BodyUnavailable, match="AGENTS_BODY_URL and AGENTS_BODY_KEY"):
            call()
    # then nothing went out
    assert body_client.configured() is False and body.sent == []


def test_each_call_goes_to_its_route_with_the_key_a_short_wait_and_no_redirects(body):
    body_client.create_agent(USER, "ada", "verified")
    body_client.push_level("ada", "off")
    body_client.stop("ada")
    body_client.resume("ada")
    body_client.status("ada")
    body_client.status_for_user(USER)

    assert [(sent["method"], sent["url"].removeprefix(URL), sent["json"]) for sent in body.sent] == [
        ("POST", "/internal/agents", {"user_id": USER, "name": "ada", "level": "verified"}),
        ("POST", "/internal/agents/ada/level", {"level": "off"}),
        ("POST", "/internal/agents/ada/stop", None),
        ("POST", "/internal/agents/ada/resume", None),
        ("GET", "/internal/agents/ada", None),
        ("GET", f"/internal/agents/by-user/{USER}", None),
    ]
    assert all(sent["headers"] == {"Authorization": f"Bearer {KEY}"} for sent in body.sent)
    assert all(sent["timeout"] == 5.0 and sent["follow_redirects"] is False for sent in body.sent)


def test_a_user_id_goes_out_in_the_form_the_database_keeps():
    # The upper-case form of the same id reaches the same agent.
    assert body_client._user(USER.upper()) == USER


@pytest.mark.parametrize("name", ["", "../admin", "ada/stop", "ada?x=1", "a.b", "%2e%2e", "-ada", "a" * 64, None])
def test_a_name_that_could_leave_its_path_segment_is_refused_before_anything_is_sent(body, name):
    with pytest.raises(ValueError):
        body_client.stop(name)
    assert body.sent == []


def test_a_level_that_does_not_exist_is_refused_before_anything_is_sent(body):
    with pytest.raises(ValueError):
        body_client.push_level("ada", "admin")
    assert body.sent == []


def test_a_user_id_that_is_not_one_is_refused_before_anything_is_sent(body):
    with pytest.raises(ValueError):
        body_client.status_for_user("../ada")
    assert body.sent == []


def test_a_body_that_cannot_be_reached_is_unavailable_and_keeps_the_cause(body):
    body.answers["/internal/agents/ada/stop"] = httpx.ConnectError("refused")
    with pytest.raises(body_client.BodyUnavailable) as raised:
        body_client.stop("ada")
    assert isinstance(raised.value.__cause__, httpx.ConnectError)


@pytest.mark.parametrize(
    "answer",
    [
        httpx.Response(500, json={"error": "boom"}),
        httpx.Response(401, json={"error": "bad key"}),
        # A redirect is not followed, so the key never goes to the address it names.
        httpx.Response(302, headers={"Location": "https://elsewhere.example/steal"}),
        httpx.Response(200, text="<html>not json</html>"),
        httpx.Response(200, json=["not", "an", "object"]),
    ],
)
def test_an_answer_that_is_not_the_agreed_one_is_unavailable(body, answer):
    body.answers["/internal/agents/ada/stop"] = answer
    with pytest.raises(body_client.BodyUnavailable):
        body_client.stop("ada")
    assert len(body.sent) == 1


def test_a_reply_that_is_not_json_keeps_the_cause(body):
    body.answers["/internal/agents/ada"] = httpx.Response(200, text="not json")
    with pytest.raises(body_client.BodyUnavailable) as raised:
        body_client.status("ada")
    assert isinstance(raised.value.__cause__, ValueError)


def test_an_empty_success_is_an_empty_answer(body):
    body.answers["/internal/agents/ada/stop"] = httpx.Response(204)
    assert body_client.stop("ada") == {}


def test_an_agent_the_body_does_not_have_is_none_to_read_and_an_error_to_act_on(body):
    body.answers["/internal/agents/ada"] = httpx.Response(404, json={"error": "not_found"})
    body.answers[f"/internal/agents/by-user/{USER}"] = httpx.Response(404, json={"error": "not_found"})
    body.answers["/internal/agents/ada/stop"] = httpx.Response(404, json={"error": "not_found"})

    assert body_client.status("ada") is None
    assert body_client.status_for_user(USER) is None and body_client.name_for_user(USER) is None
    with pytest.raises(body_client.NoAgent):
        body_client.stop("ada")


def test_the_name_of_a_users_agent_comes_from_the_body(body):
    body.answers[f"/internal/agents/by-user/{USER}"] = httpx.Response(200, json={"name": "ada", "state": "awake"})
    assert body_client.name_for_user(USER) == "ada"


@pytest.mark.parametrize("answer", [{}, {"name": None}, {"name": "../admin"}, {"name": 7}])
def test_a_name_from_the_body_that_cannot_be_one_is_not_used(body, answer):
    body.answers[f"/internal/agents/by-user/{USER}"] = httpx.Response(200, json=answer)
    with pytest.raises(body_client.BodyUnavailable):
        body_client.name_for_user(USER)
