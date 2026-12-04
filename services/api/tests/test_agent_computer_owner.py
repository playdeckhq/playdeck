"""
The owner's own use of their agent's computer from the app's desktop (api/agent_console.py): one command run, one
folder listed and one file read, each without a chat turn. Most tests put stand-ins in place of the three tools
(mcp/tools/computer.py), to see what a route hands its tool and what it makes of the tool's answer. The last ones go
through the real tools to a fake body that stands in for httpx, so nothing leaves the machine.
"""

from __future__ import annotations

import copy
import hashlib
import inspect

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import body_client, power, receipts
from api import agent_console
from api.auth import get_current_user
from mcp.tools import computer

USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
OTHER_USER = "9f1d2c3b-4a5e-4f60-8a7b-1c2d3e4f5a6b"
BODY_URL = "https://agents.example"

RUN = "/api/agent/computer/run"
FILES = "/api/agent/computer/files"
FILE = "/api/agent/computer/file"

# Each route with a request it can read, and the tool that request is handed to.
REQUESTS = [
    ("POST", RUN, {"json": {"cmd": "npm test"}}, "run_command"),
    ("GET", FILES, {"params": {"path": "site"}}, "list_files"),
    ("GET", FILE, {"params": {"path": "notes.txt"}}, "read_file"),
]
ROUTES = [agent_console.run_computer_command, agent_console.list_computer_files, agent_console.read_computer_file]

# What the desktop is sent of a command's output: everything the tool gave but its flag and its note for the model.
SHOWN_OUTPUT = {"stdout": "hello\n", "stderr": "", "stdout_truncated": False, "stderr_truncated": False}

REFUSALS = [
    computer._error(*computer._REFUSALS["stopped"]),
    computer._error(*computer._REFUSALS["cap"]),
    computer._error("level", computer._NEEDS_VERIFIED),
    computer._error("path_refused", "Nothing was read: /etc/passwd is outside /workspace, the only folder these tools reach."),
]


def _ran(**more) -> dict:
    """A result as the tools give it for a command that reached the computer (mcp/tools/computer.py, _result)."""
    return {
        "status": "done",
        "exit_code": 0,
        "time_limit_hit": False,
        "deadline_exceeded": False,
        "ms": 42,
        "timeout_sec": 120,
        "output": {"untrusted": True, "note": computer.OUTPUT_NOTE, **SHOWN_OUTPUT},
        **more,
    }


class _Tools:
    """
    Stand-ins for the three tools the routes hand to, taking what the tools take. Keeps every call, and answers each
    with `answer`, which a test sets.
    """

    def __init__(self):
        self.calls: list[dict] = []
        self.answer: dict = _ran()

    def run_command(self, cmd, timeout_sec=body_client.DEFAULT_TIMEOUT_SEC, user_id=""):
        self.calls.append({"tool": "run_command", "cmd": cmd, "timeout_sec": timeout_sec, "user_id": user_id})
        return self.answer

    def read_file(self, path, user_id=""):
        self.calls.append({"tool": "read_file", "path": path, "user_id": user_id})
        return self.answer

    def list_files(self, path=computer.WORKSPACE, user_id=""):
        self.calls.append({"tool": "list_files", "path": path, "user_id": user_id})
        return self.answer


@pytest.fixture
def tools(monkeypatch) -> _Tools:
    fake = _Tools()
    for name in ("run_command", "read_file", "list_files"):
        monkeypatch.setattr(computer, name, getattr(fake, name))
    return fake


def _app() -> FastAPI:
    app = FastAPI()
    app.include_router(agent_console.router, prefix="/api/agent")
    return app


def _signed_in(user_id: str = USER) -> TestClient:
    app = _app()
    app.dependency_overrides[get_current_user] = lambda: {"id": user_id}
    return TestClient(app)


@pytest.mark.parametrize("name", ["run_command", "read_file", "list_files"])
def test_the_stand_ins_take_what_the_tools_take(name):
    # Otherwise a tool could change its parameters and the tests below would go on passing against the old ones.
    real = inspect.signature(getattr(computer, name)).parameters.values()
    stand_in = inspect.signature(getattr(_Tools(), name)).parameters.values()
    assert [(param.name, param.default) for param in stand_in] == [(param.name, param.default) for param in real]


# ── Every route ───────────────────────────────────────────────────────


@pytest.mark.parametrize(("method", "path", "asked", "_tool"), REQUESTS)
def test_nobody_signed_in_reaches_a_tool(tools, method, path, asked, _tool):
    answer = TestClient(_app()).request(method, path, **asked)
    assert answer.status_code == 401 and tools.calls == []


@pytest.mark.parametrize(("method", "path", "asked", "_tool"), REQUESTS)
def test_the_routes_are_mounted_where_the_desktop_calls_them(method, path, asked, _tool):
    import main

    # Without a token each is turned away by its sign-in check, which it can only be if the path leads to it.
    assert TestClient(main.app).request(method, path, **asked).status_code == 401


@pytest.mark.parametrize("route", ROUTES, ids=lambda route: route.__name__)
def test_the_routes_wait_on_the_computer_off_the_event_loop(route):
    # A command may run for 300 seconds, so each route runs in the thread pool (see the note in main.py).
    assert not inspect.iscoroutinefunction(route)


@pytest.mark.parametrize("route", ROUTES, ids=lambda route: route.__name__)
def test_no_route_has_a_parameter_that_names_a_user_or_an_agent(route):
    assert set(inspect.signature(route).parameters) <= {"payload", "path", "user"}


@pytest.mark.parametrize(("method", "path", "asked", "tool"), REQUESTS)
def test_the_tool_is_called_for_the_signed_in_owner_whatever_the_request_names(tools, method, path, asked, tool):
    # given a request that names another user and another agent everywhere a request can
    named = {"user_id": OTHER_USER, "name": "eve", "agent": "eve"}
    sent = {"params": {**asked.get("params", {}), **named}}
    if "json" in asked:
        sent["json"] = {**asked["json"], **named}
    # when the signed-in owner sends it
    answer = _signed_in().request(method, path, **sent)
    # then the one call made is for the owner the session names
    assert answer.status_code == 200
    assert [call["tool"] for call in tools.calls] == [tool] and tools.calls[0]["user_id"] == USER


@pytest.mark.parametrize(("method", "path", "asked", "_tool"), REQUESTS)
def test_the_note_written_for_the_model_never_reaches_the_desktop(tools, method, path, asked, _tool):
    tools.answer = _ran(path="/workspace/notes.txt")
    answer = _signed_in().request(method, path, **asked)
    assert answer.status_code == 200 and answer.json()["output"] == SHOWN_OUTPUT
    assert computer.OUTPUT_NOTE not in answer.text and "untrusted" not in answer.text and '"note"' not in answer.text


@pytest.mark.parametrize("refusal", REFUSALS, ids=lambda refusal: refusal["error"])
@pytest.mark.parametrize(("method", "path", "asked", "_tool"), REQUESTS)
def test_a_refusal_comes_back_as_the_tool_gave_it_with_a_200(tools, method, path, asked, _tool, refusal):
    tools.answer = refusal
    answer = _signed_in().request(method, path, **asked)
    # The desktop reads `status`, as it does in the chat stream, so a refusal is not an HTTP error.
    assert answer.status_code == 200 and answer.json() == refusal


# ── POST /api/agent/computer/run ──────────────────────────────────────


def test_the_owners_command_goes_to_the_tool_and_its_result_comes_back(tools):
    answer = _signed_in().post(RUN, json={"cmd": "npm test"})
    assert answer.status_code == 200
    assert answer.json() == {
        "status": "done",
        "exit_code": 0,
        "time_limit_hit": False,
        "deadline_exceeded": False,
        "ms": 42,
        "timeout_sec": 120,
        "output": SHOWN_OUTPUT,
    }
    assert tools.calls == [
        {"tool": "run_command", "cmd": "npm test", "timeout_sec": body_client.DEFAULT_TIMEOUT_SEC, "user_id": USER}
    ]


def test_a_command_reaches_the_tool_as_the_owner_typed_it(tools):
    typed = "  cd site &&\n\tnpm run build  \n"
    _signed_in().post(RUN, json={"cmd": typed})
    assert tools.calls[0]["cmd"] == typed


def test_what_the_tool_says_went_wrong_with_the_output_is_kept(tools):
    tools.answer = _ran(exit_code=None, time_limit_hit=True)
    tools.answer["output"]["output_error"] = "the output could not be read"
    answer = _signed_in().post(RUN, json={"cmd": "sleep 400"}).json()
    assert answer["exit_code"] is None and answer["time_limit_hit"] is True
    assert answer["output"] == {**SHOWN_OUTPUT, "output_error": "the output could not be read"}


# 0, 301 and -1 are outside what a command may have; saying so is the tool's, in its own refusal.
@pytest.mark.parametrize("seconds", [1, 45, 300, 0, 301, -1])
def test_a_whole_number_time_limit_goes_to_the_tool_which_checks_its_range(tools, seconds):
    answer = _signed_in().post(RUN, json={"cmd": "npm test", "timeout_sec": seconds})
    assert answer.status_code == 200 and tools.calls[0]["timeout_sec"] == seconds


def test_a_null_time_limit_is_no_time_limit_asked_for(tools):
    answer = _signed_in().post(RUN, json={"cmd": "npm test", "timeout_sec": None})
    assert answer.status_code == 200 and tools.calls[0]["timeout_sec"] == body_client.DEFAULT_TIMEOUT_SEC


@pytest.mark.parametrize(
    "payload",
    [None, {}, {"cmd": None}, {"cmd": ""}, {"cmd": " \n\t "}, {"cmd": 5}, {"cmd": True}, {"cmd": ["ls"]}, {"cmd": {"text": "ls"}}, ["ls"], "ls"],
)
def test_a_request_without_a_command_in_text_is_a_422_and_runs_nothing(tools, payload):
    answer = _signed_in().post(RUN, json=payload)
    assert answer.status_code == 422 and answer.json()["detail"] == agent_console._COMMAND_RULE
    assert tools.calls == []


def test_a_body_that_is_not_json_is_refused_like_any_missing_command(tools):
    answer = _signed_in().post(RUN, content=b"cmd=ls", headers={"content-type": "text/plain"})
    assert answer.status_code == 422 and answer.json()["detail"] == agent_console._COMMAND_RULE
    assert tools.calls == []


def test_json_that_cannot_be_parsed_runs_nothing(tools):
    answer = _signed_in().post(RUN, content=b'{"cmd": "ls"', headers={"content-type": "application/json"})
    assert answer.status_code == 422 and tools.calls == []


@pytest.mark.parametrize("seconds", [True, False, "60", 60.5, 60.0, [60], {"sec": 60}])
def test_a_time_limit_that_is_not_a_whole_number_is_a_422_and_runs_nothing(tools, seconds):
    answer = _signed_in().post(RUN, json={"cmd": "npm test", "timeout_sec": seconds})
    assert answer.status_code == 422 and answer.json()["detail"] == agent_console._TIME_LIMIT_RULE
    assert tools.calls == []


# ── GET /api/agent/computer/files ─────────────────────────────────────


def test_a_listing_without_a_path_is_of_workspace(tools):
    tools.answer = _ran(path="/workspace")
    answer = _signed_in().get(FILES)
    assert answer.status_code == 200 and answer.json() == {**_ran(path="/workspace"), "output": SHOWN_OUTPUT}
    assert tools.calls == [{"tool": "list_files", "path": "/workspace", "user_id": USER}]


# The last two are not folders the tool lists; it is the tool that says so, so they reach it as they were sent.
@pytest.mark.parametrize("path", ["site", "/workspace/site/public", "my notes/2026", "../etc", ""])
def test_a_listing_hands_the_tool_the_path_as_it_was_sent(tools, path):
    _signed_in().get(FILES, params={"path": path})
    assert tools.calls == [{"tool": "list_files", "path": path, "user_id": USER}]


# ── GET /api/agent/computer/file ──────────────────────────────────────


def test_a_read_hands_the_tool_the_path_and_gives_back_the_file(tools):
    tools.answer = _ran(path="/workspace/notes.txt")
    answer = _signed_in().get(FILE, params={"path": "notes.txt"})
    assert answer.status_code == 200 and answer.json() == {**_ran(path="/workspace/notes.txt"), "output": SHOWN_OUTPUT}
    assert tools.calls == [{"tool": "read_file", "path": "notes.txt", "user_id": USER}]


def test_a_read_without_a_path_is_left_to_the_tool_to_refuse(tools):
    _signed_in().get(FILE)
    assert tools.calls == [{"tool": "read_file", "path": "", "user_id": USER}]


# ── What the desktop is sent of a result ──────────────────────────────


def test_the_flag_and_the_note_for_the_model_are_left_out_of_the_output_and_nothing_else_is():
    result = _ran(path="/workspace/notes.txt")
    result["output"]["output_error"] = "cut short"
    assert agent_console._for_owner(result) == {
        "status": "done",
        "exit_code": 0,
        "time_limit_hit": False,
        "deadline_exceeded": False,
        "ms": 42,
        "timeout_sec": 120,
        "path": "/workspace/notes.txt",
        "output": {**SHOWN_OUTPUT, "output_error": "cut short"},
    }


def test_the_result_the_tool_gave_is_not_changed():
    result = _ran()
    before = copy.deepcopy(result)
    agent_console._for_owner(result)
    assert result == before


@pytest.mark.parametrize("result", [*REFUSALS, {"status": "done", "output": None}], ids=lambda result: str(result.get("error")))
def test_a_result_without_output_comes_back_as_it_is(result):
    assert agent_console._for_owner(result) == result


def test_only_the_two_fields_written_for_the_model_are_left_out():
    assert set(agent_console._MODEL_ONLY_OUTPUT_FIELDS) == {"untrusted", "note"}


# ── Through the real tools: nothing they check is skipped ─────────────


def _exec_answer(cmd: str, **overrides) -> dict:
    """An exec answer as the body gives it (services/agents/src/computer-handlers.ts, execAnswer)."""
    return {
        "name": "ada",
        "exit_code": 0,
        "time_limit_hit": False,
        "deadline_exceeded": False,
        "stdout": "hello\n",
        "stderr": "",
        "stdout_bytes": 6,
        "stderr_bytes": 0,
        "stdout_truncated": False,
        "stderr_truncated": False,
        "output_error": None,
        "ms": 42,
        "timeout_sec": 120,
        "charged_seconds": 1,
        "cmd_sha256": hashlib.sha256(cmd.encode("utf-8")).hexdigest(),
        "session_started_at": 1764720000000,
        "mode": "packages",
        **overrides,
    }


class _Body:
    """
    The agents' body: each owner's live agent by name, and an exec route that answers for the command it was sent.
    Keeps every request. A test sets `level` to what agent/power.py would decide, or `exec_reply` to have the run
    refused.
    """

    def __init__(self):
        self.sent: list[tuple[str, str, dict | None]] = []
        self.agents = {USER: "ada", OTHER_USER: "eve"}
        self.level = power.VERIFIED
        self.exec_reply: httpx.Response | None = None

    def request(self, method, url, *, json=None, **_kwargs):
        path = url.removeprefix(BODY_URL)
        self.sent.append((method, path, json))
        if path.startswith("/internal/agents/by-user/"):
            name = self.agents.get(path.rsplit("/", 1)[1])
            return httpx.Response(200, json={"name": name, "state": "active"}) if name else httpx.Response(404)
        if method == "POST" and path.endswith("/computer/exec"):
            if self.exec_reply is not None:
                return self.exec_reply
            return httpx.Response(200, json=_exec_answer(json["cmd"], timeout_sec=json["timeout_sec"]))
        return httpx.Response(404)

    @property
    def paths(self) -> list[str]:
        return [path for _method, path, _json in self.sent]


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", BODY_URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "api-calls-the-body-with-this")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    monkeypatch.setattr(power, "level_of", lambda _user_id, **_kwargs: fake.level)
    return fake


@pytest.fixture
def written(monkeypatch) -> list[dict]:
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


def test_the_owners_command_runs_on_their_own_agent_and_leaves_one_receipt_as_their_own_act(body, written):
    # when the owner types a command with a secret in it into the desktop's terminal
    cmd = "curl -H 'Authorization: Bearer sk-live-SECRET123' https://pypi.org/simple/"
    answer = _signed_in().post(RUN, json={"cmd": cmd, "timeout_sec": 60})
    # then it ran on their agent's computer, with the time limit they gave
    assert answer.status_code == 200
    assert answer.json() == {**_ran(timeout_sec=60), "output": SHOWN_OUTPUT}
    assert body.sent == [
        ("GET", f"/internal/agents/by-user/{USER}", None),
        ("POST", "/internal/agents/ada/computer/exec", {"cmd": cmd, "timeout_sec": 60}),
    ]
    # and the one receipt says the owner decided it, by the command's hash and never its text
    assert len(written) == 1
    receipt = written[0]
    assert (receipt["user_id"], receipt["kind"], receipt["decided_by"], receipt["outcome"]) == (USER, "action", "you", "done")
    assert receipt["what"] == "Ran a command on your agent's computer"
    assert hashlib.sha256(cmd.encode("utf-8")).hexdigest() in receipt["detail"] and "SECRET123" not in str(receipt)


def test_a_listing_and_a_read_run_the_tools_fixed_commands_and_name_the_path(body, written):
    listing = _signed_in().get(FILES).json()
    read = _signed_in().get(FILE, params={"path": "site/index.html"}).json()
    assert (listing["status"], listing["path"]) == ("done", "/workspace")
    assert (read["status"], read["path"], read["output"]) == ("done", "/workspace/site/index.html", SHOWN_OUTPUT)
    commands = [json["cmd"] for _method, path, json in body.sent if path.endswith("/computer/exec")]
    assert commands == [computer._list_script("/workspace"), computer._read_script("/workspace/site/index.html")]
    assert [row["what"] for row in written] == [
        "Listed files on your agent's computer",
        "Read a file on your agent's computer",
    ]


@pytest.mark.parametrize(("method", "path", "asked", "_tool"), REQUESTS)
def test_a_second_owner_who_names_the_first_reaches_only_their_own_computer(body, written, method, path, asked, _tool):
    # given OTHER_USER, whose agent is "eve", naming USER and USER's agent "ada" everywhere a request can
    named = {"user_id": USER, "name": "ada", "agent": "ada"}
    sent = {"params": {**asked.get("params", {}), **named}}
    if "json" in asked:
        sent["json"] = {**asked["json"], **named}
    answer = _signed_in(OTHER_USER).request(method, path, **sent)
    # then the agent looked up and the computer used are their own, and so is the receipt
    assert answer.status_code == 200 and answer.json()["status"] == "done"
    assert body.paths == [f"/internal/agents/by-user/{OTHER_USER}", "/internal/agents/eve/computer/exec"]
    assert [row["user_id"] for row in written] == [OTHER_USER]


@pytest.mark.parametrize(("level", "code"), [(power.VISITOR, "level"), (power.OFF, "off"), (None, "level")])
@pytest.mark.parametrize(("method", "path", "asked", "_tool"), REQUESTS)
def test_below_verified_the_tool_refuses_and_nothing_is_sent_or_written(body, written, method, path, asked, _tool, level, code):
    body.level = level
    answer = _signed_in().request(method, path, **asked)
    assert answer.status_code == 200
    assert answer.json()["status"] == "error" and answer.json()["error"] == code
    assert body.sent == [] and written == []


@pytest.mark.parametrize(("method", "path", "asked", "_tool"), REQUESTS)
def test_after_stop_now_the_bodys_refusal_comes_back_and_no_receipt_is_written(body, written, method, path, asked, _tool):
    body.exec_reply = httpx.Response(423, json={"error": "stopped"})
    answer = _signed_in().request(method, path, **asked)
    assert answer.status_code == 200 and answer.json() == computer._error(*computer._REFUSALS["stopped"])
    assert written == []


@pytest.mark.parametrize(
    ("path", "params"),
    [
        (FILES, {"path": "/etc"}),
        (FILES, {"path": "../.."}),
        (FILES, {"path": ""}),
        (FILE, {"path": "/workspace/../etc/passwd"}),
        (FILE, {"path": "/workspace"}),
        (FILE, {"path": "a" * (computer.MAX_PATH_BYTES + 1)}),
        (FILE, {}),
    ],
)
def test_a_path_the_tool_does_not_reach_is_refused_before_anything_is_sent(body, written, path, params):
    answer = _signed_in().get(path, params=params)
    assert answer.status_code == 200
    assert answer.json()["status"] == "error" and answer.json()["error"] == "path_refused"
    assert body.sent == [] and written == []


@pytest.mark.parametrize("seconds", [0, -1, body_client.MAX_TIMEOUT_SEC + 1])
def test_a_time_limit_out_of_range_is_refused_by_the_tool_before_anything_is_sent(body, written, seconds):
    answer = _signed_in().post(RUN, json={"cmd": "npm test", "timeout_sec": seconds})
    assert answer.status_code == 200
    assert answer.json()["status"] == "error" and answer.json()["error"] == "command_invalid"
    assert body.sent == [] and written == []
