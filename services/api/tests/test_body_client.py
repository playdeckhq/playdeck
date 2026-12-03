"""
The API's client for the agents' body (agent/body_client.py). The body is a fake that stands in for httpx, so every
request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

import re
from pathlib import Path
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


# The body's own malformed names (services/agents/test/create.test.ts): too short or long, a hyphen at an end or
# doubled, punycode, capitals, other characters, and a trailing newline.
@pytest.mark.parametrize("name", ["ab", "a" * 31, "ada-", "a--b", "xn--ada", "Ada", "ADA", "ada_b", "ada b", "ádá", "ada\n"])
def test_a_name_the_body_would_refuse_for_its_form_is_never_sent(body, name):
    with pytest.raises(ValueError):
        body_client.stop(name)
    assert body.sent == []


@pytest.mark.parametrize("name", ["abc", "a" * 30, "ada-2-lovelace", "007"])
def test_a_name_the_body_takes_is_sent(body, name):
    body_client.stop(name)
    assert body.sent[0]["url"] == f"{URL}/internal/agents/{name}/stop"


def test_names_follow_the_bodys_own_pattern():
    source = (Path(__file__).resolve().parents[3] / "services" / "agents" / "src" / "names.ts").read_text(encoding="utf-8")
    # Matches the body's rule as it is written, "const NAME_PATTERN = /^...$/;", capturing what is between the anchors.
    found = re.search(r"const NAME_PATTERN = /\^(.+)\$/;", source)
    assert found is not None, "services/agents/src/names.ts no longer names NAME_PATTERN"
    # JavaScript's "$" closing the length lookahead is Python's "\Z" here: the very end, never before a final newline.
    assert found.group(1).replace("$)", r"\Z)") == body_client._NAME.pattern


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


@pytest.mark.parametrize("answer", [{}, {"name": None}, {"name": "../admin"}, {"name": 7}, {"name": "Ada"}, {"name": "ab"}])
def test_a_name_from_the_body_that_cannot_be_one_is_not_used(body, answer):
    body.answers[f"/internal/agents/by-user/{USER}"] = httpx.Response(200, json=answer)
    with pytest.raises(body_client.BodyUnavailable):
        body_client.name_for_user(USER)


# ── The body's refusals ───────────────────────────────────────────────


@pytest.mark.parametrize(
    ("status", "code", "error"),
    [
        (409, "not_ready", body_client.AgentNotReady),
        (410, "off", body_client.AgentOff),
        (423, "stopped", body_client.AgentStopped),
        (429, "cap", body_client.OverCap),
        (400, "level_invalid", body_client.BodyRefused),
        (403, "level", body_client.BodyRefused),
        (409, "name_taken", body_client.BodyRefused),
    ],
)
def test_each_refusal_is_its_own_error_carrying_the_bodys_reason(body, status, code, error):
    body.answers["/internal/agents/ada/stop"] = httpx.Response(status, json={"error": code})
    with pytest.raises(body_client.BodyRefused) as raised:
        body_client.stop("ada")
    assert raised.type is error
    assert (raised.value.status, raised.value.code) == (status, code)


def test_a_refusal_keeps_what_else_the_body_said(body):
    # "user_has_agent" names the live agent the user already has.
    body.answers["/internal/agents"] = httpx.Response(409, json={"error": "user_has_agent", "name": "ada"})
    with pytest.raises(body_client.BodyRefused) as raised:
        body_client.create_agent(USER, "eve", "verified")
    assert raised.value.code == "user_has_agent" and raised.value.answer["name"] == "ada"


def test_over_the_cap_says_when_it_renews(body):
    cap = {"error": "cap", "kind": "mail_sent", "day": "2026-12-03", "used": 20, "cap": 20, "remaining": 0}
    body.answers["/internal/agents/ada/stop"] = httpx.Response(429, json=cap, headers={"Retry-After": "3600"})
    with pytest.raises(body_client.OverCap) as raised:
        body_client.stop("ada")
    assert raised.value.retry_after == 3600 and raised.value.answer["remaining"] == 0


@pytest.mark.parametrize("retry_after", [None, "", "soon", "-5", "1.5", b"\xb2"])
def test_a_retry_after_that_is_not_whole_seconds_is_not_used(body, retry_after):
    # b"\xb2" reads as "²" (Latin-1 superscript two): a digit to str.isdigit, but not one int() takes or the body sends.
    headers = {} if retry_after is None else {"Retry-After": retry_after}
    body.answers["/internal/agents/ada/stop"] = httpx.Response(429, json={"error": "cap"}, headers=headers)
    with pytest.raises(body_client.OverCap) as raised:
        body_client.stop("ada")
    assert raised.value.retry_after is None


@pytest.mark.parametrize(
    "answer",
    [
        # Not in the body's refusal shape, so something in between answered, not the body.
        httpx.Response(429, text="<html>Too many requests</html>"),
        httpx.Response(410, json=["off"]),
        httpx.Response(423, json={"detail": "locked"}),
        httpx.Response(409, json={"error": ""}),
        # A server error means "try again", never a refusal.
        httpx.Response(502, json={"error": "bad_gateway"}),
        httpx.Response(503, json={"error": "not_configured"}),
    ],
)
def test_only_the_bodys_own_refusals_count_as_refusals(body, answer):
    body.answers["/internal/agents/ada/stop"] = answer
    with pytest.raises(body_client.BodyUnavailable):
        body_client.stop("ada")


def test_a_timeout_is_unavailable_and_keeps_the_cause(body):
    body.answers["/internal/agents/ada/stop"] = httpx.ReadTimeout("slow")
    with pytest.raises(body_client.BodyUnavailable) as raised:
        body_client.stop("ada")
    assert isinstance(raised.value.__cause__, httpx.ReadTimeout)
