"""
The API's client for the agents' body (agent/body_client.py). The body is a fake that stands in for httpx, so every
request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

import hashlib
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
        httpx.Response(503, json={"error": "computer_unavailable"}),
        # Only the body's own 503 start_failed is a refusal, never one from something in between.
        httpx.Response(503, text="start_failed"),
        httpx.Response(503, json=["start_failed"]),
        httpx.Response(502, json={"error": "start_failed"}),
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


# ── The agent's computer ──────────────────────────────────────────────


def _exec_answer(cmd: str, **overrides) -> dict:
    """An exec answer as the body gives it (services/agents/src/computer-handlers.ts, execAnswer)."""
    return {
        "name": "ada",
        "exit_code": 0,
        "time_limit_hit": False,
        "deadline_exceeded": False,
        "stdout": "hi\n",
        "stderr": "",
        "stdout_bytes": 3,
        "stderr_bytes": 0,
        "stdout_truncated": False,
        "stderr_truncated": False,
        "output_error": None,
        "ms": 12,
        "timeout_sec": 120,
        "charged_seconds": 1,
        "cmd_sha256": hashlib.sha256(cmd.encode("utf-8")).hexdigest(),
        "session_started_at": 1764720000000,
        "mode": "packages",
        **overrides,
    }


def test_each_computer_call_goes_to_its_route_with_the_key_and_a_wait_it_can_answer_in(body):
    body.answers["/internal/agents/ada/computer/exec"] = httpx.Response(200, json=_exec_answer("echo hi", timeout_sec=30))

    body_client.exec("ada", "echo hi", 30)
    body_client.computer_status("ada")
    body_client.computer_save("ada")
    body_client.computer_stop("ada")
    body_client.set_mode("ada", "open")
    body_client.sessions("ada", 5)

    assert [(sent["method"], sent["url"].removeprefix(URL), sent["json"]) for sent in body.sent] == [
        ("POST", "/internal/agents/ada/computer/exec", {"cmd": "echo hi", "timeout_sec": 30}),
        ("GET", "/internal/agents/ada/computer/status", None),
        ("POST", "/internal/agents/ada/computer/save", None),
        ("POST", "/internal/agents/ada/computer/stop", None),
        ("POST", "/internal/agents/ada/computer/mode", {"mode": "open"}),
        ("GET", "/internal/agents/ada/computer/sessions?limit=5", None),
    ]
    assert all(sent["headers"] == {"Authorization": f"Bearer {KEY}"} for sent in body.sent)
    assert all(sent["follow_redirects"] is False for sent in body.sent)
    # A command answers only when it ends: its own limit and the body's overheads, but a connection still fails fast.
    exec_wait = body.sent[0]["timeout"]
    assert isinstance(exec_wait, httpx.Timeout) and exec_wait.read == 30 + 80 and exec_wait.connect == 5.0
    assert [sent["timeout"] for sent in body.sent[1:]] == [5.0, 60.0, 5.0, 20.0, 5.0]


def test_the_longest_command_is_waited_for_at_least_six_minutes(body):
    cmd = "sleep 299"
    body.answers["/internal/agents/ada/computer/exec"] = httpx.Response(200, json=_exec_answer(cmd, timeout_sec=300))
    body_client.exec("ada", cmd, 300)
    assert body.sent[0]["timeout"].read >= 360


def test_without_a_body_no_computer_call_is_sent(body, monkeypatch):
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "")
    calls = [
        lambda: body_client.exec("ada", "true"),
        lambda: body_client.computer_status("ada"),
        lambda: body_client.computer_save("ada"),
        lambda: body_client.computer_stop("ada"),
        lambda: body_client.set_mode("ada", "packages"),
        lambda: body_client.sessions("ada"),
    ]
    for call in calls:
        with pytest.raises(body_client.BodyUnavailable):
            call()
    assert body.sent == []


@pytest.mark.parametrize("cmd", ["", "   \n", "echo a\0b", "x" * (64 * 1024 + 1), "é" * (32 * 1024 + 1), "echo \ud800", None, 7])
def test_a_command_the_body_would_refuse_for_its_form_is_never_sent(body, cmd):
    with pytest.raises(ValueError):
        body_client.exec("ada", cmd)
    assert body.sent == []


def test_a_command_of_exactly_64_kib_is_sent(body):
    cmd = "x" * (64 * 1024)
    body.answers["/internal/agents/ada/computer/exec"] = httpx.Response(200, json=_exec_answer(cmd))
    body_client.exec("ada", cmd)
    assert body.sent[0]["json"]["cmd"] == cmd


@pytest.mark.parametrize("timeout_sec", [0, 301, -1, True, 1.5, "120", None])
def test_a_time_limit_the_body_would_refuse_is_never_sent(body, timeout_sec):
    with pytest.raises(ValueError):
        body_client.exec("ada", "true", timeout_sec)
    assert body.sent == []


@pytest.mark.parametrize("mode", ["", "OPEN", "web", None])
def test_a_network_mode_that_does_not_exist_is_never_sent(body, mode):
    with pytest.raises(ValueError):
        body_client.set_mode("ada", mode)
    assert body.sent == []


@pytest.mark.parametrize("limit", [0, 101, -5, True, "20", 2.0])
def test_a_sessions_limit_the_body_would_refuse_is_never_sent(body, limit):
    with pytest.raises(ValueError):
        body_client.sessions("ada", limit)
    assert body.sent == []


def test_a_computer_call_for_a_name_that_could_leave_its_segment_is_never_sent(body):
    for call in (
        lambda: body_client.exec("../ada", "true"),
        lambda: body_client.computer_status("ada/x"),
        lambda: body_client.sessions("ada?limit=1"),
    ):
        with pytest.raises(ValueError):
            call()
    assert body.sent == []


@pytest.mark.parametrize(
    ("status", "code", "error"),
    [
        (409, "not_ready", body_client.AgentNotReady),
        (410, "off", body_client.AgentOff),
        (423, "stopped", body_client.AgentStopped),
        (429, "cap", body_client.OverCap),
        (403, "level", body_client.BodyRefused),
        (409, "stopping", body_client.BodyRefused),
        (400, "cmd_invalid", body_client.BodyRefused),
        (503, "start_failed", body_client.BodyRefused),
    ],
)
def test_the_computers_refusals_map_like_every_other_route(body, status, code, error):
    body.answers["/internal/agents/ada/computer/exec"] = httpx.Response(status, json={"error": code})
    with pytest.raises(body_client.BodyRefused) as raised:
        body_client.exec("ada", "true")
    assert raised.type is error and raised.value.code == code


def test_a_computer_that_could_not_start_ran_nothing_while_one_that_failed_after_may_have(body):
    route = "/internal/agents/ada/computer/exec"
    body.answers[route] = httpx.Response(503, json={"error": "start_failed"})
    with pytest.raises(body_client.BodyRefused) as raised:
        body_client.exec("ada", "true")
    assert (raised.value.status, raised.value.code) == (503, "start_failed")

    body.answers[route] = httpx.Response(503, json={"error": "computer_unavailable"})
    with pytest.raises(body_client.BodyUnavailable):
        body_client.exec("ada", "true")


def test_two_commands_already_running_is_a_refusal_not_a_spent_allowance(body):
    body.answers["/internal/agents/ada/computer/exec"] = httpx.Response(429, json={"error": "busy"})
    with pytest.raises(body_client.BodyRefused) as raised:
        body_client.exec("ada", "true")
    assert raised.type is body_client.BodyRefused and raised.value.code == "busy"


def test_an_unknown_agent_is_no_agent_for_the_computer_too(body):
    body.answers["/internal/agents/ada/computer/status"] = httpx.Response(404)
    with pytest.raises(body_client.NoAgent):
        body_client.computer_status("ada")


def test_a_command_that_outlived_its_deadline_has_no_exit_code_and_is_still_an_answer(body):
    answer = _exec_answer("sleep 9", exit_code=None, deadline_exceeded=True)
    body.answers["/internal/agents/ada/computer/exec"] = httpx.Response(200, json=answer)
    assert body_client.exec("ada", "sleep 9")["exit_code"] is None


@pytest.mark.parametrize(
    "broken",
    [
        {"stdout": None},
        {"stderr": 5},
        {"ms": True},
        {"ms": "12"},
        {"timeout_sec": None},
        {"time_limit_hit": 0},
        {"stdout_truncated": "no"},
        {"exit_code": "0"},
        {"exit_code": False},
        {"cmd_sha256": "ABC"},
        {"cmd_sha256": hashlib.sha256(b"rm -rf /").hexdigest()},
    ],
)
def test_an_exec_answer_that_is_not_the_agreed_one_is_unavailable(body, broken):
    body.answers["/internal/agents/ada/computer/exec"] = httpx.Response(200, json=_exec_answer("true", **broken))
    with pytest.raises(body_client.BodyUnavailable):
        body_client.exec("ada", "true")


def test_the_command_hash_is_the_sha256_of_its_utf8_text():
    assert body_client.command_sha256("echo é") == hashlib.sha256("echo é".encode("utf-8")).hexdigest()


# ── The owner's schedules ────────────────────────────────────────────

SCHEDULE_ID = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f"
SCHEDULE = {
    "id": SCHEDULE_ID,
    "task": "Send me the weather",
    "when": {"kind": "daily", "time": "07:30"},
    "created_at": 1764720000000,
    "last_run_at": None,
    "last_outcome": None,
    "next_run_at": 1764747000000,
}


def test_each_schedule_call_goes_to_its_route_with_the_key_and_a_wait_it_can_answer_in(body):
    body.answers["/internal/agents/ada/schedules"] = httpx.Response(200, json={"name": "ada", "schedules": [SCHEDULE]})
    assert body_client.list_schedules("ada") == [SCHEDULE]
    body.answers["/internal/agents/ada/schedules"] = httpx.Response(201, json={"name": "ada", "schedule": SCHEDULE})
    assert body_client.create_schedule("ada", "  Send me the weather ", {"kind": "daily", "time": "07:30"}) == SCHEDULE
    body.answers[f"/internal/agents/ada/schedules/{SCHEDULE_ID}"] = httpx.Response(
        200, json={"name": "ada", "id": SCHEDULE_ID, "removed": True}
    )
    assert body_client.delete_schedule("ada", SCHEDULE_ID) is True

    assert [(sent["method"], sent["url"].removeprefix(URL), sent["json"]) for sent in body.sent] == [
        ("GET", "/internal/agents/ada/schedules", None),
        ("POST", "/internal/agents/ada/schedules", {"task": "Send me the weather", "when": {"kind": "daily", "time": "07:30"}}),
        ("DELETE", f"/internal/agents/ada/schedules/{SCHEDULE_ID}", None),
    ]
    assert all(sent["headers"] == {"Authorization": f"Bearer {KEY}"} and sent["follow_redirects"] is False for sent in body.sent)
    # A create may make the body re-check the level with this API, which it waits up to 15 s for.
    assert [sent["timeout"] for sent in body.sent] == [5.0, 20.0, 5.0]


def test_a_one_time_schedule_goes_out_as_the_owner_wrote_it_in_utc(body):
    body.answers["/internal/agents/ada/schedules"] = httpx.Response(201, json={"name": "ada", "schedule": SCHEDULE})
    body_client.create_schedule("ada", "t", {"kind": "once", "at": "2027-01-15T07:30:00.000Z"})
    assert body.sent[0]["json"]["when"] == {"kind": "once", "at": "2027-01-15T07:30:00.000Z"}


def test_removing_a_schedule_that_is_gone_is_an_answer_not_an_error(body):
    body.answers[f"/internal/agents/ada/schedules/{SCHEDULE_ID}"] = httpx.Response(
        200, json={"name": "ada", "id": SCHEDULE_ID, "removed": False}
    )
    assert body_client.delete_schedule("ada", SCHEDULE_ID) is False


@pytest.mark.parametrize(
    "task", [None, 7, "", "   ", "a\0b", "\ud800", "x" * (body_client.MAX_TASK_CHARS + 1)]
)
def test_a_task_the_body_would_refuse_for_its_form_is_never_sent(body, task):
    with pytest.raises(ValueError):
        body_client.create_schedule("ada", task, {"kind": "daily", "time": "07:30"})
    assert body.sent == []


def test_a_task_of_the_longest_length_counts_characters_not_bytes(body):
    body.answers["/internal/agents/ada/schedules"] = httpx.Response(201, json={"name": "ada", "schedule": SCHEDULE})
    task = "é" * body_client.MAX_TASK_CHARS
    body_client.create_schedule("ada", task, {"kind": "daily", "time": "07:30"})
    assert body.sent[0]["json"]["task"] == task


@pytest.mark.parametrize(
    "when",
    [
        None,
        "daily",
        {"kind": "daily"},
        {"kind": "daily", "time": "24:00"},
        {"kind": "daily", "time": "7:30"},
        {"kind": "daily", "time": "07:30", "extra": 1},
        {"kind": "hourly", "time": "07:30"},
        {"kind": "once", "at": "2027-01-15T07:30:00+01:00"},
        {"kind": "once", "at": "2027-01-15T07:30:00"},
        {"kind": "once", "at": 1764747000000},
        {"kind": "once", "time": "07:30"},
    ],
)
def test_a_when_the_body_would_refuse_for_its_form_is_never_sent(body, when):
    with pytest.raises(ValueError):
        body_client.create_schedule("ada", "t", when)
    assert body.sent == []


@pytest.mark.parametrize("schedule_id", ["", "not-an-id", SCHEDULE_ID.upper(), "{" + SCHEDULE_ID + "}", "../x", None])
def test_a_schedule_id_that_is_not_the_bodys_form_is_never_sent(body, schedule_id):
    with pytest.raises(ValueError):
        body_client.delete_schedule("ada", schedule_id)
    assert body.sent == []


@pytest.mark.parametrize(
    "path, answer, call",
    [
        ("/internal/agents/ada/schedules", {"name": "ada"}, lambda: body_client.list_schedules("ada")),
        ("/internal/agents/ada/schedules", {"schedules": ["x"]}, lambda: body_client.list_schedules("ada")),
        ("/internal/agents/ada/schedules", {"name": "ada"}, lambda: body_client.create_schedule("ada", "t", {"kind": "daily", "time": "07:30"})),
        (f"/internal/agents/ada/schedules/{SCHEDULE_ID}", {"removed": "yes"}, lambda: body_client.delete_schedule("ada", SCHEDULE_ID)),
    ],
)
def test_a_schedule_answer_that_is_not_the_agreed_one_is_unavailable(body, path, answer, call):
    body.answers[path] = httpx.Response(200, json=answer)
    with pytest.raises(body_client.BodyUnavailable):
        call()


@pytest.mark.parametrize(
    "status, code, error",
    [
        (409, "schedule_limit", body_client.BodyRefused),
        (400, "at_too_soon", body_client.BodyRefused),
        (403, "level", body_client.BodyRefused),
        (423, "stopped", body_client.AgentStopped),
        (410, "off", body_client.AgentOff),
        (409, "not_ready", body_client.AgentNotReady),
    ],
)
def test_the_schedules_refusals_map_like_every_other_route(body, status, code, error):
    body.answers["/internal/agents/ada/schedules"] = httpx.Response(status, json={"error": code})
    with pytest.raises(error) as raised:
        body_client.create_schedule("ada", "t", {"kind": "daily", "time": "07:30"})
    assert raised.value.code == code


def test_the_schedule_limits_are_the_bodys():
    source = (Path(__file__).resolve().parents[3] / "services" / "agents" / "src" / "schedules.ts").read_text(encoding="utf-8")
    # Matches "export const MAX_SCHEDULES = 20;" and the like, capturing the number.
    for constant, value in (("MAX_SCHEDULES", body_client.MAX_SCHEDULES), ("MAX_TASK_CHARS", body_client.MAX_TASK_CHARS)):
        found = re.search(rf"export const {constant} = (\d+);", source)
        assert found is not None and int(found.group(1)) == value
