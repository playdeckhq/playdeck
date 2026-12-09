"""
The API's client for the agents' body: the Worker in services/agents that gives each verified owner's agent its
computer, mail and channels (BUILD-PLAN-COMPUTER.md, sections 4.3 and 4.12).

The brain stays in this API (decision D3). The body keeps each agent in its own directory (D1) and does what it is
told here: make an agent, hold it at a level, stop it, start it again. Which level an agent may have is decided by
agent/power.py alone. The body is told the answer, and asks for it again before every wake, run and send, so when a
call from here is lost the body still learns the level at its next check.

Every call sends AGENTS_BODY_KEY as a bearer key and follows no redirect, so the key never goes anywhere but the
address it was configured for. It waits at most five seconds, except for the computer calls that cannot answer that
fast (below). With AGENTS_BODY_URL or AGENTS_BODY_KEY empty this deployment has no body: every call raises
BodyUnavailable and nothing is sent.

What can come back, besides the answer (services/agents/README.md, "Internal contract: API to body"):

    NoAgent          404: the body has no such agent
    AgentNotReady    409 not_ready: the agent is still being set up
    AgentOff         410: switched off for good
    AgentStopped     423: the owner pressed "Stop now"
    OverCap          429 cap: today's allowance is spent
    BodyRefused      any other refusal the body gave a reason for (400, 403, the other 409s, 429 busy, and the
                     computer's 503 start_failed: it could not start, so the command never ran); `code` is that reason
    BodyUnavailable  no body here, no answer in time, a server error (every other 503 included, computer_unavailable
                     too: the command may have run), or an answer that is not the agreed one

The refusals are the body's answer, so a caller tells the owner what it means; only BodyUnavailable means "try again".

The computer calls (exec, computer_status, computer_save, computer_stop, set_mode, sessions) reach the agent's own
Linux computer, only ever through its body (README, "The computer routes"). The body checks the level, Stop now, off
and the daily caps before each one; these check only that a call has the form the body takes.

The schedule calls (list_schedules, create_schedule, delete_schedule) keep the owner's schedules in the body, which
fires each one when it is due by posting an event to this API (README, "The schedule routes"; api/agent_events.py).

The mail calls (list_mail, set_mail_state, known_senders, set_known_senders, send_mail) reach the agent's mailbox at
<name>@<MAIL_DOMAIN> (README, "The mail routes"). Mail text in their answers is the sender's own words: data for the
owner, and untrusted wherever the model reads it (mcp/tools/mail.py). send_mail is called only after the owner's yes.

The workflow calls (list_workflows, get_workflow, create_workflow, update_workflow, delete_workflow,
start_workflow_test, run_workflow, pause_workflow, resume_workflow, report_workflow_run) reach the workflows the body
keeps and fires (WORKFLOWS-LIVE-SPEC.md, sections 1 and 2). A workflow comes back as the body keeps it, unchanged. The body answers 404
only for an unknown agent, so a workflow that is not there is its 409 workflow_not_found (get_workflow reads it as None).

command_output reads what a running command has printed so far (run_command's live terminal), and browser_screenshot
the picture of the page the agent's browser is on.

The market calls (market_listings, market_listing, create_listing, create_listing_with_file, replace_listing_file,
update_listing, delete_listing, add_listing_photo, delete_listing_photo, own_listings, create_deal, update_deal,
get_deal, buyer_deals, seller_deals, listing_file) reach the listings and deals the body keeps (MARKET-SPEC.md,
sections 1 and 4). The body is the source of truth for both and enforces the listing's status rules; money is checked
on the chain by api/market.py, never taken from the body.
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from typing import NoReturn
from urllib.parse import quote

import httpx

import config

# The levels of agent/power.py, as the body's routes take them. Written out rather than imported: power.py reads the
# registry record through registration.py, which calls this module, so importing it here would make a cycle.
# tests/test_body_client.py holds the two lists together.
LEVELS = ("visitor", "verified", "facts", "off")
OFF = "off"

# The body answers from a Worker next to its directory. Longer than this and it is not going to, and the caller
# (a route the owner is waiting on, or a refresh of the registry record) should not wait on it.
_TIMEOUT_SECONDS = 5.0

# The computer's limits, as the body checks them (services/agents/src/computer-handlers.ts, src/computer.ts and
# src/body.ts). Checked here too, so a call the body would refuse for its form is never sent.
MAX_CMD_BYTES = 64 * 1024
DEFAULT_TIMEOUT_SEC = 120
MAX_TIMEOUT_SEC = 300
NETWORK_MODES = ("off", "packages", "open")
MAX_SESSIONS_LIMIT = 100
# A command answers only when it ends (README, "The API must wait long enough for exec"): its time limit, then 5 s for
# timeout's --kill-after, a 30 s backstop for processes that left the group, up to 15 s for the body's re-check of the
# level with this API, and a start with restore (S0 measured about 7 s for 500 MiB; the rest is room for a slow R2).
# For the longest limit that is 380 s, past the README's "at least 6 minutes".
_EXEC_WAIT_BEYOND_LIMIT_SECONDS = 5 + 30 + 15 + 30
# Setting "open" makes the body re-check the level with this API first, and the body waits up to 15 s for that.
_MODE_WAIT_SECONDS = 20.0
# A save writes /workspace to R2: S0 measured 6.8 s for 500 MiB, the cap per agent. The rest is room for a slow R2.
_SAVE_WAIT_SECONDS = 60.0
# Matches a SHA-256 as the body writes it: exactly 64 lower-case hex digits (used with fullmatch).
_SHA256_HEX = re.compile(r"[0-9a-f]{64}")

# The schedules' limits, as the body checks them (services/agents/src/schedules.ts). Checked here too, so a schedule
# the body would refuse for its form is never sent.
MAX_SCHEDULES = 20
MAX_TASK_CHARS = 2000
# A create re-checks the level with this API when the stored one is too low, and the body waits up to 15 s for that.
_SCHEDULE_CREATE_WAIT_SECONDS = 20.0
# Matches a time of day as the body takes it: HH:MM on the 24-hour clock, 00:00 to 23:59 (used with fullmatch).
_TIME_OF_DAY = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d")
# Matches a UTC moment as the body takes it: YYYY-MM-DDTHH:MM, optional seconds and up to three decimals, then Z (used
# with fullmatch). The body also refuses a date that does not exist; here only the form is checked.
_UTC_MOMENT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z")

# The mailbox's limits, as the body checks them (services/agents/src/mail.ts). Checked here too, so a call the body would
# refuse for its form is never sent.
MAIL_STATES = ("held", "known", "done")
MAX_MAIL_LIMIT = 100
MAX_KNOWN_SENDERS = 100
MAX_MAIL_SUBJECT_CHARS = 300
MAX_MAIL_TEXT_CHARS = 10_000
# A send re-checks the level with this API first (the body waits up to 15 s for that), then hands the mail to the mail
# service. Past this the send's fate is unknown, which the body's send id makes safe to ask about again.
_MAIL_SEND_WAIT_SECONDS = 30.0
# Matches a plain mail address in lower case, by the body's own rule (src/mail.ts, ADDRESS_PATTERN), used with
# fullmatch: a local part of 1 to 64 characters made of a-z 0-9 _ % + - in runs joined by single dots, "@", then
# dot-separated labels of a-z 0-9 and inner hyphens ending in a label of 2 to 63 letters; 3 to 254 characters in all
# (the lookaheads). No quoted local part, comment, IP literal or non-ASCII letter.
_ADDRESS = re.compile(
    r"(?=.{3,254}\Z)(?=[^@]{1,64}@)[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}"
)
# Matches the characters the body takes out of a subject: every control character (C0, DEL, C1), line breaks included
# (src/mail.ts, ANY_CONTROL).
_SUBJECT_CONTROLS = re.compile(r"[\x00-\x1f\x7f-\x9f]")

# The workflows' limits, as the body checks them (WORKFLOWS-LIVE-SPEC.md, section 1). Checked here too, so a workflow the
# body would refuse for its form is never sent.
MAX_WORKFLOWS = 20
MAX_WORKFLOW_NAME_CHARS = 80
MAX_WORKFLOW_STEPS = 20
MAX_WORKFLOW_STEP_CHARS = 500
MAX_WORKFLOW_SENDERS = 10
WORKFLOW_TRIGGER_KINDS = ("manual", "schedule", "mail", "webhook")
WORKFLOW_RUN_OUTCOMES = ("done", "failed", "passed")
# A save, change or test makes the body send a test run to this API before it answers, and a save may re-check the
# level with this API (up to 15 s), as a schedule's create does.
_WORKFLOW_WRITE_WAIT_SECONDS = 20.0
# Matches a workflow's id as the body makes it: "wf_" and 16 lower-case hex digits (used with fullmatch).
_WORKFLOW_ID = re.compile(r"wf_[0-9a-f]{16}")
# Matches a run's id: "run_" and 1 to 64 of A-Z a-z 0-9 _ - (used with fullmatch). Nothing that matches can leave its
# path segment.
_RUN_ID = re.compile(r"run_[A-Za-z0-9_-]{1,64}")
# Matches a command's output stream id as the body takes it: 8 to 64 of A-Z a-z 0-9 _ - (used with fullmatch).
_STREAM_ID = re.compile(r"[A-Za-z0-9_-]{8,64}")
# Matches the form of an IANA time zone name ("Asia/Kolkata", "America/Argentina/Buenos_Aires", "UTC", "Etc/GMT+5"):
# 1 to 64 of letters, digits, _ + - and slashes between parts (used with fullmatch). Whether the zone exists is the
# body's to judge (Intl), so this server's own zone files never decide it.
_ZONE = re.compile(r"(?=.{1,64}\Z)[A-Za-z0-9_+-]+(?:/[A-Za-z0-9_+-]+)*")
# A command's output is read every 0.7 s while it runs; an answer slower than this is skipped and the next read
# catches up from the same offset.
_OUTPUT_WAIT_SECONDS = 3.0
# The body keeps at most 64 KB of a stream; an answer much bigger than that is not its answer.
_MAX_OUTPUT_CHARS = 128 * 1024
# A picture the body makes is a JPEG at quality ~60, at most 1280 px wide: a few hundred KB. Much more is not its answer.
MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024
_SCREENSHOT_WAIT_SECONDS = 10.0

# An agent's name, by the body's own rule (services/agents/src/names.ts, NAME_PATTERN): 3 to 30 characters (the
# lookahead) made of runs of a-z and 0-9 joined by single hyphens, so no hyphen at either end and no "--", which also
# keeps out punycode "xn--" look-alikes. Checked here so this API never sends a name the body refuses for its form;
# the reserved names and brands stay the body's to judge. Nothing that matches can leave its path segment: no slash,
# dot, percent sign or question mark. tests/test_body_client.py reads the body's pattern to hold the two together.
_NAME = re.compile(r"(?=.{3,30}\Z)[a-z0-9]+(?:-[a-z0-9]+)*")


class BodyUnavailable(RuntimeError):
    """There is no body configured, or it could not be reached in time, or it failed, or it did not answer as agreed."""


class NoAgent(LookupError):
    """The body has no agent by that name."""


class BodyRefused(Exception):
    """
    The body answered and turned the call down. `code` is its reason, the "error" of its answer (for example
    "name_taken" or "level_refused"); `answer` is the whole answer, which for some refusals says more ("user_has_agent"
    names the agent the user has).
    """

    def __init__(self, status: int, code: str, answer: dict, asked: str):
        super().__init__(f"The agents' body refused to {asked}: {status} {code}.")
        self.status = status
        self.code = code
        self.answer = answer


class AgentNotReady(BodyRefused):
    """The agent's create has not finished, so there is nothing set up to act on yet. Asking again later can work."""


class AgentOff(BodyRefused):
    """The agent is switched off for good. Nothing brings it back."""


class AgentStopped(BodyRefused):
    """The owner pressed "Stop now", and the agent does nothing until they resume it."""


class MailFateUnknown(BodyRefused):
    """
    The body handed a mail to the mail service and the call failed without saying whether it went (503 send_unknown).
    It stays counted against the day's cap. Never send it again: the owner checks with the recipient instead.
    """


class OverCap(BodyRefused):
    """Today's allowance of this kind is spent. `retry_after` is the seconds until it renews, when the body said."""

    def __init__(self, status: int, code: str, answer: dict, asked: str, retry_after: int | None):
        super().__init__(status, code, answer, asked)
        self.retry_after = retry_after


def configured() -> bool:
    return bool(config.AGENTS_BODY_URL and config.AGENTS_BODY_KEY)


def create_agent(user_id: str, name: str, level: str) -> dict:
    """Have the body make this user's agent under `name`, held at `level`. Returns the body's answer."""
    payload = {"user_id": _user(user_id), "name": _segment(name), "level": _level(level)}
    return _answer(_send("POST", "/internal/agents", payload), f"make the agent {name}")


def push_level(name: str, level: str) -> dict:
    """Tell the body the level its agent `name` is at now. "off" stops it at once."""
    return _answer(_send("POST", f"/internal/agents/{_segment(name)}/level", {"level": _level(level)}), f"set the level of {name}")


def stop(name: str) -> dict:
    """The owner's "Stop now": the body stops the agent and keeps it stopped until resumed."""
    return _answer(_send("POST", f"/internal/agents/{_segment(name)}/stop"), f"stop {name}")


def resume(name: str) -> dict:
    """The owner's "Resume", after a "Stop now". The body still checks the level before the agent does anything."""
    return _answer(_send("POST", f"/internal/agents/{_segment(name)}/resume"), f"resume {name}")


def status(name: str) -> dict | None:
    """Where the agent `name` stands in the body, or None when the body has no agent by that name."""
    return _read(f"/internal/agents/{_segment(name)}", f"describe {name}")


def status_for_user(user_id: str) -> dict | None:
    """
    Where this user's live agent stands in the body, or None when the user has none there (an agent that is off is
    not live). The body's directory is the only record of which agent belongs to which user; this API keeps no table
    of its own for it.
    """
    return _read(f"/internal/agents/by-user/{_user(user_id)}", "find a user's agent")


def name_for_user(user_id: str) -> str | None:
    """The name of this user's live agent in the body, or None when the user has none there."""
    found = status_for_user(user_id)
    if found is None:
        return None
    name = found.get("name")
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise BodyUnavailable("The agents' body did not name the user's agent with something that can be an agent's name.")
    return name


# ── The agent's computer ─────────────────────────────────────────────


def exec(name: str, cmd: str, timeout_sec: int = DEFAULT_TIMEOUT_SEC, *, stream_id: str | None = None) -> dict:
    """
    Run one command on the computer of the agent `name` and wait until it ends. Returns the body's answer: exit code,
    output (at most 64 KiB per stream), timing, and the SHA-256 of the command. The command's text is sent only here
    and is never kept by the body. With `stream_id`, the body also keeps the output as it comes, for command_output.
    """
    command = command_text(cmd)
    limit = time_limit(timeout_sec)
    path = f"/internal/agents/{_segment(name)}/computer/exec"
    payload: dict = {"cmd": command, "timeout_sec": limit}
    if stream_id is not None:
        payload["stream_id"] = stream_ref(stream_id)
    # A connection that cannot be made fails as fast as any other call; only the wait for the answer is long.
    wait = httpx.Timeout(limit + _EXEC_WAIT_BEYOND_LIMIT_SECONDS, connect=_TIMEOUT_SECONDS)
    asked = f"run a command on {name}'s computer"
    answer = _answer(_send("POST", path, payload, timeout=wait), asked)
    return _exec_answer(answer, command, asked)


def command_output(name: str, stream_id: str, offset: int = 0) -> dict | None:
    """
    What a command run with `stream_id` printed from character `offset` on: {"text", "next", "done"}, stdout and
    stderr interleaved as they came. A stream the body does not hold reads as nothing new; a 404 (no such agent, as
    every body 404 is) as None.
    """
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise ValueError("offset must be a whole number from 0")
    path = f"/internal/agents/{_segment(name)}/computer/output/{stream_ref(stream_id)}?from={offset}"
    asked = f"read a command's output on {name}'s computer"
    response = _send("GET", path, timeout=_OUTPUT_WAIT_SECONDS)
    if response.status_code == 404:
        return None
    answer = _answer(response, asked)
    text, following, done = answer.get("text"), answer.get("next"), answer.get("done")
    if not isinstance(text, str) or len(text) > _MAX_OUTPUT_CHARS or not isinstance(done, bool):
        raise BodyUnavailable(f"The agents' body answered without usable output when asked to {asked}.")
    if isinstance(following, bool) or not isinstance(following, int) or following < 0:
        raise BodyUnavailable(f"The agents' body answered without a usable next offset when asked to {asked}.")
    # A stream the body does not hold (not started yet, or dropped) answers {"text": "", "next": 0, "done": false}:
    # nothing new, so the reader stays where it was.
    if not text and following < offset:
        return {"text": "", "next": offset, "done": done}
    if following < offset:
        raise BodyUnavailable(f"The agents' body answered without a usable next offset when asked to {asked}.")
    return {"text": text, "next": following, "done": done}


def stream_ref(stream_id: object) -> str:
    """A command output stream's id in the form the body takes. Raises ValueError for anything else."""
    if not isinstance(stream_id, str) or not _STREAM_ID.fullmatch(stream_id):
        raise ValueError("not a stream id")
    return stream_id


def computer_status(name: str) -> dict:
    """What the computer of the agent `name` is doing. Never wakes it."""
    return _answer(_send("GET", f"/internal/agents/{_segment(name)}/computer/status"), f"describe {name}'s computer")


def computer_save(name: str) -> dict:
    """Save /workspace of the agent `name` to its archive now. Never wakes the computer."""
    path = f"/internal/agents/{_segment(name)}/computer/save"
    return _answer(_send("POST", path, timeout=_SAVE_WAIT_SECONDS), f"save {name}'s computer")


def computer_stop(name: str) -> dict:
    """Save, then stop the computer of the agent `name`; the agent stays active. It answers before the stop ends."""
    return _answer(_send("POST", f"/internal/agents/{_segment(name)}/computer/stop"), f"stop {name}'s computer")


def set_mode(name: str, mode: str) -> dict:
    """Set the network mode of the computer of the agent `name`: off, packages or open."""
    if mode not in NETWORK_MODES:
        raise ValueError(f"not a network mode: {mode!r}")
    path = f"/internal/agents/{_segment(name)}/computer/mode"
    return _answer(_send("POST", path, {"mode": mode}, timeout=_MODE_WAIT_SECONDS), f"set the network mode of {name}")


def sessions(name: str, limit: int = 20) -> dict:
    """The last commands of the agent `name`, newest first, by their hash: the body keeps no text or output of them."""
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_SESSIONS_LIMIT:
        raise ValueError(f"limit must be a whole number from 1 to {MAX_SESSIONS_LIMIT}")
    path = f"/internal/agents/{_segment(name)}/computer/sessions?limit={limit}"
    return _answer(_send("GET", path), f"list {name}'s last commands")


# ── The owner's schedules ────────────────────────────────────────────


def list_schedules(name: str) -> list[dict]:
    """The schedules of the agent `name`, oldest first, each with when it fires next. Answers in every state."""
    asked = f"list {name}'s schedules"
    answer = _answer(_send("GET", f"/internal/agents/{_segment(name)}/schedules"), asked)
    schedules = answer.get("schedules")
    if not isinstance(schedules, list) or not all(isinstance(item, dict) for item in schedules):
        raise BodyUnavailable(f"The agents' body answered without a list of schedules when asked to {asked}.")
    return schedules


def create_schedule(name: str, task: str, when: dict) -> dict:
    """
    Make one schedule for the agent `name`: `task` is what the agent is asked to do, `when` is {"kind": "once", "at":
    <UTC moment>} or {"kind": "daily", "time": "HH:MM"} in UTC. Returns the schedule as the body keeps it.
    """
    payload = {"task": task_text(task), "when": schedule_when(when)}
    path = f"/internal/agents/{_segment(name)}/schedules"
    asked = f"make a schedule for {name}"
    answer = _answer(_send("POST", path, payload, timeout=_SCHEDULE_CREATE_WAIT_SECONDS), asked)
    schedule = answer.get("schedule")
    if not isinstance(schedule, dict) or not isinstance(schedule.get("id"), str):
        raise BodyUnavailable(f"The agents' body answered without the schedule when asked to {asked}.")
    return schedule


def delete_schedule(name: str, schedule_id: str) -> bool:
    """Remove one schedule of the agent `name`. False when it was not there, so asking twice is safe."""
    path = f"/internal/agents/{_segment(name)}/schedules/{schedule_ref(schedule_id)}"
    asked = f"remove a schedule of {name}"
    removed = _answer(_send("DELETE", path), asked).get("removed")
    if not isinstance(removed, bool):
        raise BodyUnavailable(f"The agents' body did not say whether it removed the schedule when asked to {asked}.")
    return removed


# ── The agent's workflows ────────────────────────────────────────────

WORKFLOW_NOT_FOUND = "workflow_not_found"


def list_workflows(name: str) -> dict:
    """The workflows of the agent `name` and how many it may hold: {"workflows": [...], "limit": int}."""
    asked = f"list {name}'s workflows"
    answer = _answer(_send("GET", f"/internal/agents/{_segment(name)}/workflows"), asked)
    workflows, limit = answer.get("workflows"), answer.get("limit")
    if not isinstance(workflows, list) or not all(_is_workflow(item) for item in workflows):
        raise BodyUnavailable(f"The agents' body answered without a list of workflows when asked to {asked}.")
    if isinstance(limit, bool) or not isinstance(limit, int):
        limit = MAX_WORKFLOWS
    return {"workflows": workflows, "limit": limit}


def get_workflow(name: str, workflow_id: str) -> dict | None:
    """One workflow of the agent `name` as the body keeps it, or None when it holds no such workflow."""
    asked = f"read a workflow of {name}"
    try:
        answer = _answer(_send("GET", _workflow_path(name, workflow_id)), asked)
    except BodyRefused as refused:
        if refused.status == 409 and refused.code == WORKFLOW_NOT_FOUND:
            return None
        raise
    return _workflow(answer, asked)


def create_workflow(name: str, *, title: str, steps: list[str], trigger: dict) -> dict:
    """
    Save a new workflow for the agent `name`. The body starts its test run at once, so the answer is the workflow in
    "testing".
    """
    payload = {"name": workflow_name(title), "steps": workflow_steps(steps), "trigger": workflow_trigger(trigger)}
    asked = f"save a workflow for {name}"
    path = f"/internal/agents/{_segment(name)}/workflows"
    return _workflow(_answer(_send("POST", path, payload, timeout=_WORKFLOW_WRITE_WAIT_SECONDS), asked), asked)


def update_workflow(name: str, workflow_id: str, changes: dict) -> dict:
    """
    Change a workflow's name, steps or trigger (only the keys given). The body keeps the old version, makes a new one
    and starts its test run.
    """
    checks = {"name": workflow_name, "steps": workflow_steps, "trigger": workflow_trigger}
    if not changes or not set(changes) <= set(checks):
        raise ValueError("a change is one or more of name, steps and trigger")
    payload = {key: checks[key](value) for key, value in changes.items()}
    asked = f"change a workflow of {name}"
    response = _send("PUT", _workflow_path(name, workflow_id), payload, timeout=_WORKFLOW_WRITE_WAIT_SECONDS)
    return _workflow(_answer(response, asked), asked)


def delete_workflow(name: str, workflow_id: str) -> bool:
    """Remove one workflow of the agent `name`. False when it was not there, so asking twice is safe."""
    asked = f"remove a workflow of {name}"
    try:
        removed = _answer(_send("DELETE", _workflow_path(name, workflow_id)), asked).get("removed")
    except BodyRefused as refused:
        if refused.status == 409 and refused.code == WORKFLOW_NOT_FOUND:
            return False
        raise
    if not isinstance(removed, bool):
        raise BodyUnavailable(f"The agents' body did not say whether it removed the workflow when asked to {asked}.")
    return removed


def start_workflow_test(name: str, workflow_id: str) -> dict:
    """Start a test run of one workflow again. Returns the workflow, now "testing"."""
    asked = f"test a workflow of {name}"
    path = f"{_workflow_path(name, workflow_id)}/test"
    return _workflow(_answer(_send("POST", path, timeout=_WORKFLOW_WRITE_WAIT_SECONDS), asked), asked)


def run_workflow(name: str, workflow_id: str) -> dict:
    """Run one live workflow now, by hand. Returns {"run_id"}; the body refuses (409 not_live) unless it is live."""
    asked = f"run a workflow of {name}"
    path = f"{_workflow_path(name, workflow_id)}/run"
    answer = _answer(_send("POST", path, timeout=_WORKFLOW_WRITE_WAIT_SECONDS), asked)
    run_id = answer.get("run_id")
    if not isinstance(run_id, str) or not _RUN_ID.fullmatch(run_id):
        raise BodyUnavailable(f"The agents' body answered without the run's id when asked to {asked}.")
    return {"run_id": run_id}


def pause_workflow(name: str, workflow_id: str) -> dict:
    """Stop a live workflow from firing on its trigger until it is resumed. Returns the workflow."""
    asked = f"pause a workflow of {name}"
    return _workflow(_answer(_send("POST", f"{_workflow_path(name, workflow_id)}/pause"), asked), asked)


def resume_workflow(name: str, workflow_id: str) -> dict:
    """Let a paused workflow fire on its trigger again. Returns the workflow."""
    asked = f"resume a workflow of {name}"
    return _workflow(_answer(_send("POST", f"{_workflow_path(name, workflow_id)}/resume"), asked), asked)


def report_workflow_run(
    name: str, workflow_id: str, run_id: str, *, outcome: str, summary: str, held: list[dict], conversation_id: str | None = None
) -> dict:
    """
    Tell the body how one run of a workflow ended, and in which of the owner's chats its turn is. Returns the workflow
    as it now stands.
    """
    if outcome not in WORKFLOW_RUN_OUTCOMES:
        raise ValueError(f"not a run outcome: {outcome!r}")
    path = f"{_workflow_path(name, workflow_id)}/runs/{run_ref(run_id)}"
    asked = f"report a workflow run of {name}"
    payload: dict = {"outcome": outcome, "summary": summary, "held": held}
    if conversation_id is not None:
        payload["conversation_id"] = conversation_id
    return _workflow(_answer(_send("POST", path, payload), asked), asked)


def workflow_ref(workflow_id: object) -> str:
    """A workflow's id in the one form the body makes it. Raises ValueError for anything else."""
    if not isinstance(workflow_id, str) or not _WORKFLOW_ID.fullmatch(workflow_id):
        raise ValueError("not a workflow id")
    return workflow_id


def run_ref(run_id: object) -> str:
    """A workflow run's id in the form the body makes it. Raises ValueError for anything else."""
    if not isinstance(run_id, str) or not _RUN_ID.fullmatch(run_id):
        raise ValueError("not a run id")
    return run_id


def workflow_name(value: object) -> str:
    """A workflow's name as the body keeps it: trimmed, 1 to 80 characters, one line. Raises ValueError otherwise."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("the name is empty")
    text = value.strip()
    if _SUBJECT_CONTROLS.search(text):
        raise ValueError("the name must be one line")
    _utf8(text)
    if len(text) > MAX_WORKFLOW_NAME_CHARS:
        raise ValueError(f"the name is longer than {MAX_WORKFLOW_NAME_CHARS} characters")
    return text


def workflow_steps(value: object) -> list[str]:
    """A workflow's steps as the body keeps them: 1 to 20, each trimmed text of 1 to 500 characters."""
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_WORKFLOW_STEPS:
        raise ValueError(f"steps must be a list of 1 to {MAX_WORKFLOW_STEPS} sentences")
    steps = []
    for step in value:
        if not isinstance(step, str) or not step.strip():
            raise ValueError("a step is empty")
        text = step.strip()
        if "\0" in text:
            raise ValueError("a step holds a NUL character")
        _utf8(text)
        if len(text) > MAX_WORKFLOW_STEP_CHARS:
            raise ValueError(f"a step is longer than {MAX_WORKFLOW_STEP_CHARS} characters")
        steps.append(text)
    return steps


def workflow_trigger(value: object) -> dict:
    """
    A workflow's trigger in the one form the body takes. Weekdays come back sorted and without repeats, and mail
    senders lower-cased, as the body keeps them. Raises ValueError for anything else.
    """
    if not isinstance(value, dict):
        raise ValueError("the trigger must be an object with a kind")
    # Fields another kind uses are left out rather than refused, as the body does: a model that adds one has still said
    # what it means.
    kind = value.get("kind")
    if kind in ("manual", "webhook"):
        return {"kind": kind}
    if kind == "schedule":
        time, days, zone = value.get("time"), value.get("days"), value.get("zone")
        if not isinstance(time, str) or not _TIME_OF_DAY.fullmatch(time):
            raise ValueError("time must be HH:MM on the 24-hour clock")
        if not isinstance(days, list) or not days or not all(
            isinstance(day, int) and not isinstance(day, bool) and 1 <= day <= 7 for day in days
        ):
            raise ValueError("days must be weekday numbers, 1 for Monday to 7 for Sunday")
        if not isinstance(zone, str) or not _ZONE.fullmatch(zone):
            raise ValueError("zone must be a time zone name such as Asia/Kolkata")
        return {"kind": "schedule", "time": time, "days": sorted(set(days)), "zone": zone}
    if kind == "mail":
        senders = value.get("from")
        if not isinstance(senders, list) or not 1 <= len(senders) <= MAX_WORKFLOW_SENDERS:
            raise ValueError(f"from must be a list of 1 to {MAX_WORKFLOW_SENDERS} mail addresses")
        return {"kind": "mail", "from": sorted({mail_address(sender) for sender in senders})}
    raise ValueError("the trigger is not one the body takes")


def _workflow_path(name: str, workflow_id: str) -> str:
    return f"/internal/agents/{_segment(name)}/workflows/{workflow_ref(workflow_id)}"


def _is_workflow(value: object) -> bool:
    return isinstance(value, dict) and isinstance(value.get("id"), str) and isinstance(value.get("name"), str)


def _workflow(answer: dict, asked: str) -> dict:
    """The body's answer, once it is a workflow. Passed on as the body keeps it."""
    if not _is_workflow(answer):
        raise BodyUnavailable(f"The agents' body answered without the workflow when asked to {asked}.")
    return answer


# ── The market ───────────────────────────────────────────────────────
# The limits of MARKET-SPEC.md (section 1, as section 7 changed it: digital first), as the body checks them. Checked
# here too, so a listing the body would refuse for its form is never sent.

# digital: a ready file, bought at once over x402. commission: custom digital work, paid into escrow, delivered later.
LISTING_KINDS = ("digital", "commission")
LISTING_CATEGORIES = (
    "data", "reports", "design", "templates", "code", "media", "courses", "agent-services", "games", "passes", "other",
)
# Paid per answer from the seller's agent: the one digital category with no file to hand over.
ANSWER_CATEGORY = "agent-services"
# A listing limited to buyers whose owner holds a fresh proof of living in this region.
LISTING_REGIONS = ("EU",)
LISTING_STATUSES = ("active", "reserved", "sold", "withdrawn")
# The statuses an owner may set by hand; the others follow the deal rules, which the body enforces.
OWNER_LISTING_STATUSES = ("active", "withdrawn")
DEAL_STATUSES = (
    "offered", "countered", "accepted", "declined", "funded", "delivered", "released", "refunded", "paid", "cancelled",
)
MIN_TITLE_CHARS = 3
MAX_TITLE_CHARS = 80
MAX_DESCRIPTION_CHARS = 2000
MAX_LOCATION_CHARS = 60
MAX_FILE_PATH_CHARS = 1024
MAX_OFFER_NOTE_CHARS = 500
MAX_PHOTO_BYTES = 5 * 1024 * 1024
PHOTO_TYPES = ("image/jpeg", "image/png", "image/webp")
MAX_MARKET_PAGE = 50
# 100,000 CCD in micro CCD (1 CCD = 1,000,000), the most one listing may ask.
MAX_PRICE_MICRO_CCD = 100_000 * 1_000_000
# A digital file is handed to its buyer through the API. Far bigger than this is not a market file.
MAX_FILE_BYTES = 50 * 1024 * 1024
# A commission's delivered file, as the body takes it in one request (MARKET-SPEC.md, section 7).
MAX_DELIVERY_BYTES = 25 * 1024 * 1024
MAX_DELIVERY_NAME_CHARS = 120
# Matches one character a delivered file's name may not hold in the body: anything but letters, digits, ".", "_", "-"
# and space (its PATH_SEGMENT rule). Each is replaced by "_".
_DELIVERY_NAME_UNSAFE = re.compile(r"[^A-Za-z0-9._\- ]")
# A delivery is copied from the seller agent's computer before the body answers: a 25 MB file, plus waking it.
_DELIVERY_WAIT_SECONDS = 120.0
# A listing's uploaded file goes straight to the market's store (no computer to wake): 25 MB written before it answers.
_LISTING_UPLOAD_WAIT_SECONDS = 60.0
# A listing's file as the owner uploads it: the body takes it in one request, as it does a delivery.
MAX_LISTING_UPLOAD_BYTES = MAX_DELIVERY_BYTES
_FILE_WAIT_SECONDS = 30.0
# A photo upload carries up to 5 MB to the body, which writes it to R2 before it answers.
_PHOTO_WAIT_SECONDS = 20.0
# The ids the body makes: a prefix and 16 lower-case hex digits (used with fullmatch). Nothing that matches can leave
# its path segment.
_LISTING_ID = re.compile(r"lst_[0-9a-f]{16}")
_DEAL_ID = re.compile(r"dl_[0-9a-f]{16}")
_PHOTO_ID = re.compile(r"ph_[0-9a-f]{16}")
# Matches a price as the market keeps it: a whole number of micro CCD in decimal digits, no sign, no leading zero.
_MICRO_CCD = re.compile(r"[1-9][0-9]{0,17}")


def listing_ref(listing_id: object) -> str:
    """A listing's id in the one form the body makes it. Raises ValueError for anything else."""
    if not isinstance(listing_id, str) or not _LISTING_ID.fullmatch(listing_id):
        raise ValueError("not a listing id")
    return listing_id


def deal_ref(deal_id: object) -> str:
    """A deal's id in the one form the body makes it. Raises ValueError for anything else."""
    if not isinstance(deal_id, str) or not _DEAL_ID.fullmatch(deal_id):
        raise ValueError("not a deal id")
    return deal_id


def photo_ref(photo_id: object) -> str:
    """A photo's id in the one form the body makes it. Raises ValueError for anything else."""
    if not isinstance(photo_id, str) or not _PHOTO_ID.fullmatch(photo_id):
        raise ValueError("not a photo id")
    return photo_id


def micro_ccd(value: object) -> str:
    """
    A price as the market keeps it: a string of a whole number of micro CCD, above 0 and at most 100,000 CCD. Raises
    ValueError for anything else, a float or a bool included: money is never a float here.
    """
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ValueError("a price is a whole number of micro CCD")
    text = str(value)
    if not _MICRO_CCD.fullmatch(text) or int(text) > MAX_PRICE_MICRO_CCD:
        raise ValueError("a price is above 0 and at most 100000 CCD")
    return text


def listing_fields(fields: object, *, partial: bool = False, uploaded_file: bool = False) -> dict:
    """
    A new listing (or, with `partial`, a change to one) in the form the body takes. Raises ValueError naming the rule,
    never the text that broke it. Unknown keys are refused, so nothing the owner did not mean reaches the body.
    `uploaded_file` says a new listing's file comes uploaded with it, in place of a path in the agent's workspace.
    """
    if not isinstance(fields, dict):
        raise ValueError("a listing is an object")
    allowed = {"title", "description", "kind", "category", "price_micro_ccd", "adult_only", "region_only", "location", "file_path"}
    if partial:
        allowed |= {"status"}
    unknown = set(fields) - allowed
    if unknown:
        raise ValueError(f"a listing has no field {sorted(unknown)[0]}")
    checks = {
        "title": _listing_title,
        "description": _listing_description,
        "kind": _one_of(LISTING_KINDS, "kind"),
        "category": _one_of(LISTING_CATEGORIES, "category"),
        "price_micro_ccd": micro_ccd,
        "adult_only": _flag,
        "region_only": _region,
        "location": _listing_location,
        "file_path": _file_path,
        "status": _one_of(OWNER_LISTING_STATUSES, "status"),
    }
    checked = {key: checks[key](value) for key, value in fields.items()}
    if partial:
        if not checked:
            raise ValueError("a change names at least one field")
        return checked
    for required in ("title", "kind", "category", "price_micro_ccd"):
        if required not in checked:
            raise ValueError(f"a listing needs a {required}")
    checked.setdefault("description", "")
    checked.setdefault("adult_only", False)
    checked.setdefault("region_only", None)
    # Nothing on the market is shipped or picked up any more (section 7): a location is never sent.
    if checked.get("location"):
        raise ValueError("a listing has no location")
    checked.pop("location", None)
    if uploaded_file:
        if checked["kind"] != "digital":
            raise ValueError("a commission has no file yet: it is made after the sale and delivered then")
        if "file_path" in checked:
            raise ValueError("a listing's file is uploaded or taken from the workspace, not both")
    elif checked["kind"] == "digital":
        if not checked.get("file_path") and checked["category"] != ANSWER_CATEGORY:
            raise ValueError("a digital listing needs the file to sell, from the agent's workspace")
    elif checked.get("file_path"):
        raise ValueError("a commission has no file yet: it is made after the sale and delivered then")
    return checked


def _region(value: object) -> str | None:
    if value is None:
        return None
    if value not in LISTING_REGIONS:
        raise ValueError(f"region_only is one of {', '.join(LISTING_REGIONS)}, or null")
    return str(value)


def delivery_name(value: object) -> str:
    """
    A delivered file's name in the form the body keeps it: one path segment of letters, digits, ".", "_", "-" and
    space, at most 120 characters. Other characters become "_"; a name with nothing left is refused (ValueError).
    """
    if not isinstance(value, str):
        raise ValueError("a file has a name")
    base = value.replace("\\", "/").rsplit("/", 1)[-1]
    name = _DELIVERY_NAME_UNSAFE.sub("_", base).strip()[:MAX_DELIVERY_NAME_CHARS].strip()
    if not name or name in (".", "..") or not name.strip("._ "):
        raise ValueError("a file has a name")
    return name


def _listing_title(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("the title is text")
    text = " ".join(value.split())
    _utf8(text)
    if not MIN_TITLE_CHARS <= len(text) <= MAX_TITLE_CHARS:
        raise ValueError(f"the title is {MIN_TITLE_CHARS} to {MAX_TITLE_CHARS} characters")
    return text


def _listing_description(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str) or "\0" in value:
        raise ValueError("the description is text")
    text = value.strip()
    _utf8(text)
    if len(text) > MAX_DESCRIPTION_CHARS:
        raise ValueError(f"the description is at most {MAX_DESCRIPTION_CHARS} characters")
    return text


def _listing_location(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("the location is text")
    text = " ".join(value.split())
    _utf8(text)
    if len(text) > MAX_LOCATION_CHARS:
        raise ValueError(f"the location is at most {MAX_LOCATION_CHARS} characters")
    return text or None


def _file_path(value: object) -> str:
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise ValueError("the file is a path in the agent's workspace")
    text = value.strip()
    _utf8(text)
    if len(text) > MAX_FILE_PATH_CHARS:
        raise ValueError(f"the file's path is at most {MAX_FILE_PATH_CHARS} characters")
    return text


def _flag(value: object) -> bool:
    if not isinstance(value, bool):
        raise ValueError("adult_only is true or false")
    return value


def _one_of(choices: tuple[str, ...], field: str):
    def check(value: object) -> str:
        if not isinstance(value, str) or value not in choices:
            raise ValueError(f"{field} is one of {', '.join(choices)}")
        return value

    return check


def offer_note(value: object) -> str:
    """An offer's note: one line of plain text, at most 500 characters, empty when there is none."""
    if value is None:
        return ""
    if not isinstance(value, str) or "\0" in value:
        raise ValueError("the note is text")
    text = " ".join(value.split())
    _utf8(text)
    if len(text) > MAX_OFFER_NOTE_CHARS:
        raise ValueError(f"the note is at most {MAX_OFFER_NOTE_CHARS} characters")
    return text


def market_listings(
    *,
    q: str | None = None,
    category: str | None = None,
    kind: str | None = None,
    max_price_micro_ccd: str | None = None,
    cursor: str | None = None,
    limit: int = 20,
) -> dict:
    """
    The public market: active listings of live sellers at level verified or facts, as the body serves them to anyone.
    Returns {"listings": [...], "cursor": str | None}.
    """
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_MARKET_PAGE:
        raise ValueError(f"limit must be a whole number from 1 to {MAX_MARKET_PAGE}")
    query: dict[str, str] = {"limit": str(limit)}
    if q:
        query["q"] = q[:200]
    if category is not None:
        query["category"] = _one_of(LISTING_CATEGORIES, "category")(category)
    if kind is not None:
        query["kind"] = _one_of(LISTING_KINDS, "kind")(kind)
    if max_price_micro_ccd is not None:
        query["max_price"] = micro_ccd(max_price_micro_ccd)
    if cursor:
        query["cursor"] = cursor[:200]
    asked = "list the market"
    path = "/market/listings?" + str(httpx.QueryParams(query))
    answer = _market_answer(_send("GET", path), asked)
    listings, following = answer.get("listings"), answer.get("cursor")
    if not isinstance(listings, list) or not all(_is_listing(item) for item in listings):
        raise BodyUnavailable(f"The agents' body answered without a list of listings when asked to {asked}.")
    return {"listings": listings, "cursor": following if isinstance(following, str) and following else None}


def market_listing(listing_id: str) -> dict | None:
    """One public listing, or None when the body shows none by that id (withdrawn, or its seller is off)."""
    asked = "read a listing"
    response = _send("GET", f"/market/listings/{listing_ref(listing_id)}")
    if response.status_code == 404:
        return None
    return _market_object(_market_answer(response, asked), "listing", _is_listing, asked)


def internal_listing(listing_id: str) -> dict | None:
    """
    One listing in any status, or None when the body has none by that id. Its `seller` also carries the seller agent's
    `user_id` from the body's directory and whether the seller is `visible` on the market right now (live, not stopped,
    at level verified or facts): the facts the API checks before money moves.
    """
    asked = "read a listing"
    response = _send("GET", f"/internal/market/listings/{listing_ref(listing_id)}")
    if response.status_code == 404:
        return None
    return _market_object(_market_answer(response, asked), "listing", _is_listing, asked)


def own_listings(name: str) -> list[dict]:
    """Every listing of the agent `name`, in every status."""
    asked = f"list {name}'s listings"
    answer = _market_answer(_send("GET", f"/internal/agents/{_segment(name)}/market/listings"), asked)
    listings = answer.get("listings")
    if not isinstance(listings, list) or not all(_is_listing(item) for item in listings):
        raise BodyUnavailable(f"The agents' body answered without a list of listings when asked to {asked}.")
    return listings


def create_listing(name: str, fields: dict) -> dict:
    """Put one listing up for the agent `name`. `fields` as listing_fields checks them. Returns the listing."""
    payload = listing_fields(fields)
    asked = f"make a listing for {name}"
    path = f"/internal/agents/{_segment(name)}/market/listings"
    return _market_object(_market_answer(_send("POST", path, payload), asked), "listing", _is_listing, asked)


def create_listing_with_file(name: str, fields: dict, file_name: str, content: bytes) -> dict:
    """
    Put one digital listing up for the agent `name` with its file uploaded (no workspace, so no computer is woken):
    the body stores the bytes in the market's own store and makes the listing in one step. Returns the listing.
    """
    payload = listing_fields(fields, uploaded_file=True)
    _listing_upload(content)
    asked = f"make a listing with its file for {name}"
    path = f"/internal/agents/{_segment(name)}/market/listings"
    files = {
        "listing": (None, json.dumps(payload), "application/json"),
        "file": (delivery_name(file_name), content, "application/octet-stream"),
    }
    response = _send("POST", path, timeout=_LISTING_UPLOAD_WAIT_SECONDS, files=files)
    return _market_object(_market_answer(response, asked), "listing", _is_listing, asked)


def replace_listing_file(name: str, listing_id: str, file_name: str, content: bytes) -> dict:
    """Replace the file of a digital listing of the agent `name` with uploaded bytes. Returns the listing."""
    _listing_upload(content)
    asked = f"replace the file of {name}'s listing"
    path = f"/internal/agents/{_segment(name)}/market/listings/{listing_ref(listing_id)}/file"
    response = _send(
        "PUT",
        path,
        timeout=_LISTING_UPLOAD_WAIT_SECONDS,
        content=content,
        content_type="application/octet-stream",
        # The body reads the name URI-decoded, as on a delivery.
        headers={"X-File-Name": quote(delivery_name(file_name), safe="")},
    )
    return _market_object(_market_answer(response, asked), "listing", _is_listing, asked)


def _listing_upload(content: object) -> None:
    if not isinstance(content, bytes) or not content or len(content) > MAX_LISTING_UPLOAD_BYTES:
        raise ValueError(f"a listing's file is 1 byte to {MAX_LISTING_UPLOAD_BYTES // (1024 * 1024)} MB")


def update_listing(name: str, listing_id: str, changes: dict) -> dict:
    """Change one listing of the agent `name`: any of its fields, or status "withdrawn" or "active". Returns it."""
    payload = listing_fields(changes, partial=True)
    asked = f"change a listing of {name}"
    path = f"/internal/agents/{_segment(name)}/market/listings/{listing_ref(listing_id)}"
    return _market_object(_market_answer(_send("PATCH", path, payload), asked), "listing", _is_listing, asked)


def delete_listing(name: str, listing_id: str) -> bool:
    """Remove one listing of the agent `name`. False when it was not there, so asking twice is safe."""
    asked = f"remove a listing of {name}"
    path = f"/internal/agents/{_segment(name)}/market/listings/{listing_ref(listing_id)}"
    try:
        answer = _market_answer(_send("DELETE", path), asked)
    except BodyRefused as refused:
        if refused.status == 404:
            return False
        raise
    # The body answers {"id", "deleted": true}; "removed" is read too, as its other delete routes write it.
    deleted = answer.get("deleted", answer.get("removed"))
    if not isinstance(deleted, bool):
        raise BodyUnavailable(f"The agents' body did not say whether it removed it when asked to {asked}.")
    return deleted


def add_listing_photo(name: str, listing_id: str, content: bytes, content_type: str) -> str:
    """Add one photo to a listing of the agent `name`. Returns the photo's id."""
    kind = content_type.split(";")[0].strip().lower() if isinstance(content_type, str) else ""
    if kind not in PHOTO_TYPES:
        raise ValueError("a photo is a JPEG, PNG or WebP image")
    if not isinstance(content, bytes) or not content or len(content) > MAX_PHOTO_BYTES:
        raise ValueError(f"a photo is at most {MAX_PHOTO_BYTES // (1024 * 1024)} MB")
    asked = f"add a photo to a listing of {name}"
    path = f"/internal/agents/{_segment(name)}/market/listings/{listing_ref(listing_id)}/photos"
    response = _send("POST", path, timeout=_PHOTO_WAIT_SECONDS, content=content, content_type=kind)
    photo_id = _market_answer(response, asked).get("photo_id")
    if not isinstance(photo_id, str) or not _PHOTO_ID.fullmatch(photo_id):
        raise BodyUnavailable(f"The agents' body answered without the photo's id when asked to {asked}.")
    return photo_id


def delete_listing_photo(name: str, listing_id: str, photo_id: str) -> bool:
    """Remove one photo from a listing of the agent `name`. False when it was not there."""
    asked = f"remove a photo of {name}'s listing"
    path = f"/internal/agents/{_segment(name)}/market/listings/{listing_ref(listing_id)}/photos/{photo_ref(photo_id)}"
    return _removed(_market_answer(_send("DELETE", path), asked), asked)


def create_deal(fields: dict) -> dict:
    """
    Open one deal: {listing_id, buyer_user_id, buyer_agent, kind, amount_micro_ccd, status, offers}. The body moves the
    listing as the status says (accepted reserves it). Returns the deal.
    """
    asked = "open a deal"
    return _market_object(_market_answer(_send("POST", "/internal/market/deals", fields), asked), "deal", _is_deal, asked)


def update_deal(deal_id: str, changes: dict) -> dict:
    """Change one deal: status, an offer to append, escrow, payment or delivery. Returns the deal as it now stands."""
    asked = "change a deal"
    path = f"/internal/market/deals/{deal_ref(deal_id)}"
    return _market_object(_market_answer(_send("PATCH", path, changes), asked), "deal", _is_deal, asked)


def get_deal(deal_id: str) -> dict | None:
    """One deal, or None when the body holds none by that id."""
    asked = "read a deal"
    response = _send("GET", f"/internal/market/deals/{deal_ref(deal_id)}")
    if response.status_code == 404:
        return None
    return _market_object(_market_answer(response, asked), "deal", _is_deal, asked)


def buyer_deals(user_id: str) -> list[dict]:
    """Every deal this user is the buyer in, newest first as the body keeps them."""
    asked = "list a buyer's deals"
    path = "/internal/market/deals?" + str(httpx.QueryParams({"buyer_user_id": _user(user_id)}))
    return _deals(_market_answer(_send("GET", path), asked), asked)


def seller_deals(name: str) -> list[dict]:
    """Every deal the agent `name` is the seller in."""
    asked = f"list {name}'s sales"
    return _deals(_market_answer(_send("GET", f"/internal/agents/{_segment(name)}/market/deals"), asked), asked)


def listing_file(name: str, listing_id: str) -> tuple[bytes, str | None]:
    """The digital file of a listing of the agent `name`, with its content type when the body names one."""
    asked = f"read the file of {name}'s listing"
    path = f"/internal/agents/{_segment(name)}/market/files/{listing_ref(listing_id)}"
    response = _send("GET", path, timeout=_FILE_WAIT_SECONDS)
    if not 200 <= response.status_code < 300:
        _market_answer(response, asked)
        raise BodyUnavailable(f"The agents' body answered {response.status_code} when asked to {asked}.")
    if len(response.content) > MAX_FILE_BYTES:
        raise BodyUnavailable(f"The agents' body answered with too big a file when asked to {asked}.")
    content_type = response.headers.get("content-type")
    return response.content, content_type


def deliver_file(deal_id: str, name: str, content: bytes) -> dict:
    """
    Hand over a commission's file: the body keeps it for the buyer and moves the deal to delivered. A file sent again
    replaces the first. Returns the deal.
    """
    asked = "deliver a commission"
    if not content or len(content) > MAX_DELIVERY_BYTES:
        raise ValueError(f"a delivered file is 1 byte to {MAX_DELIVERY_BYTES // (1024 * 1024)} MB")
    path = f"/internal/market/deals/{deal_ref(deal_id)}/delivery"
    response = _send(
        "PUT",
        path,
        timeout=_DELIVERY_WAIT_SECONDS,
        content=content,
        content_type="application/octet-stream",
        # The body reads the name URI-decoded; percent-encoding keeps any character from breaking the header.
        headers={"X-File-Name": quote(delivery_name(name), safe="")},
    )
    return _market_object(_market_answer(response, asked), "deal", _is_deal, asked)


def workspace_path(value: object) -> str:
    """A file in an agent's workspace, as the market takes it. Raises ValueError for anything else."""
    return _file_path(value)


def deliver_from_workspace(deal_id: str, file_path: object) -> dict:
    """Hand over a commission's file from the seller agent's workspace; the body copies it off the agent's computer."""
    asked = "deliver a commission from the agent's workspace"
    path = f"/internal/market/deals/{deal_ref(deal_id)}/delivery/from-workspace"
    response = _send("POST", path, {"file_path": _file_path(file_path)}, timeout=_DELIVERY_WAIT_SECONDS)
    _raise_computer_refusal(response, asked)
    return _market_object(_market_answer(response, asked), "deal", _is_deal, asked)


# What the agent's computer, not the body, failed at while a file was copied off it: the body is up and says why, so
# the owner is told that, not that Playdeck is down.
_COMPUTER_REFUSALS = {502: "file_unreadable", 503: "computer_unavailable"}


def _raise_computer_refusal(response: httpx.Response, asked: str) -> None:
    expected = _COMPUTER_REFUSALS.get(response.status_code)
    if expected is None:
        return
    try:
        answer = response.json()
    except ValueError:
        return
    if isinstance(answer, dict) and answer.get("error") == expected:
        raise BodyRefused(response.status_code, expected, answer, asked)


def delivered_file(deal_id: str) -> tuple[bytes, str | None]:
    """A commission's delivered file, with its content type when the body names one."""
    asked = "read a commission's delivered file"
    response = _send("GET", f"/internal/market/deals/{deal_ref(deal_id)}/delivery", timeout=_FILE_WAIT_SECONDS)
    if not 200 <= response.status_code < 300:
        _market_answer(response, asked)
        raise BodyUnavailable(f"The agents' body answered {response.status_code} when asked to {asked}.")
    if len(response.content) > MAX_DELIVERY_BYTES:
        raise BodyUnavailable(f"The agents' body answered with too big a file when asked to {asked}.")
    return response.content, response.headers.get("content-type")


def _is_listing(value: object) -> bool:
    return isinstance(value, dict) and isinstance(value.get("id"), str) and isinstance(value.get("agent"), str)


def _is_deal(value: object) -> bool:
    return isinstance(value, dict) and isinstance(value.get("id"), str) and isinstance(value.get("listing_id"), str)


def _market_object(answer: dict, key: str, valid, asked: str) -> dict:
    """
    The listing or deal in the body's answer. MARKET-SPEC.md says a route answers "→ listing", which a body may write
    bare or under the object's name ({"listing": {...}}), as its schedule routes do; both are read, nothing else is.
    """
    inner = answer.get(key)
    found = inner if isinstance(inner, dict) else answer
    if not valid(found):
        raise BodyUnavailable(f"The agents' body answered without the {key} when asked to {asked}.")
    return found


# The statuses the market routes refuse with beyond the body's usual ones: 413 for a photo or file too big, 415 for a
# photo that is not the image it says.
_MARKET_REFUSAL_STATUSES = frozenset({413, 415})


def _market_answer(response: httpx.Response, asked: str) -> dict:
    """
    _answer, for the market routes. Their 404 names what is missing ({"error": "listing_not_found"}, "deal_not_found",
    "photo_not_found"); only the body's empty 404 means there is no such agent. 413 and 415 are refusals there too.
    """
    if response.status_code == 404 or response.status_code in _MARKET_REFUSAL_STATUSES:
        try:
            answer = response.json()
        except ValueError:
            answer = None
        code = answer.get("error") if isinstance(answer, dict) else None
        if isinstance(code, str) and code and isinstance(answer, dict):
            raise BodyRefused(response.status_code, code, answer, asked)
        if response.status_code != 404:
            raise BodyUnavailable(f"The agents' body answered {response.status_code} without a reason when asked to {asked}.")
    return _answer(response, asked)


def _deals(answer: dict, asked: str) -> list[dict]:
    deals = answer.get("deals")
    if not isinstance(deals, list) or not all(_is_deal(item) for item in deals):
        raise BodyUnavailable(f"The agents' body answered without a list of deals when asked to {asked}.")
    return deals


def _removed(answer: dict, asked: str) -> bool:
    removed = answer.get("removed")
    if not isinstance(removed, bool):
        raise BodyUnavailable(f"The agents' body did not say whether it removed it when asked to {asked}.")
    return removed


# ── The agent's browser picture ──────────────────────────────────────


def browser_screenshot(name: str) -> tuple[bytes, str | None] | None:
    """
    The JPEG of the page the browser of the agent `name` is on, with the moment it was taken (the x-shot-at header,
    milliseconds), or None when the body has none.
    """
    asked = f"read the picture of {name}'s browser"
    response = _send("GET", f"/internal/agents/{_segment(name)}/browser/screenshot", timeout=_SCREENSHOT_WAIT_SECONDS)
    if response.status_code == 404:
        return None
    if not 200 <= response.status_code < 300:
        _answer(response, asked)
        raise BodyUnavailable(f"The agents' body answered {response.status_code} when asked to {asked}.")
    if response.headers.get("content-type", "").split(";")[0].strip().lower() != "image/jpeg":
        raise BodyUnavailable(f"The agents' body did not answer with a JPEG when asked to {asked}.")
    if not response.content or len(response.content) > MAX_SCREENSHOT_BYTES:
        raise BodyUnavailable(f"The agents' body answered with no picture or too big a one when asked to {asked}.")
    shot_at = response.headers.get("x-shot-at", "")
    return response.content, shot_at if shot_at.isascii() and shot_at.isdigit() else None


# ── The agent's mailbox ──────────────────────────────────────────────


def list_mail(name: str, limit: int = 50, state: str | None = None) -> dict:
    """
    The mailbox of the agent `name`, newest first: {"name", "address", "held", "mail": [...]}. `address` is None where
    the body has no mail domain. Answers in every state. The mail's from, subject and excerpt are the sender's words.
    """
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_MAIL_LIMIT:
        raise ValueError(f"limit must be a whole number from 1 to {MAX_MAIL_LIMIT}")
    query = f"limit={limit}"
    if state is not None:
        if state not in MAIL_STATES:
            raise ValueError(f"not a mail state: {state!r}")
        query += f"&state={state}"
    asked = f"list {name}'s mail"
    answer = _answer(_send("GET", f"/internal/agents/{_segment(name)}/mail?{query}"), asked)
    mail, held, address = answer.get("mail"), answer.get("held"), answer.get("address")
    if not isinstance(mail, list) or not all(isinstance(item, dict) for item in mail):
        raise BodyUnavailable(f"The agents' body answered without a list of mail when asked to {asked}.")
    if isinstance(held, bool) or not isinstance(held, int) or held < 0:
        raise BodyUnavailable(f"The agents' body answered without a count of held mail when asked to {asked}.")
    if address is not None and not isinstance(address, str):
        raise BodyUnavailable(f"The agents' body answered without a usable address when asked to {asked}.")
    return answer


def get_mail(name: str, mail_id: str) -> dict | None:
    """
    One mail of the agent `name` by its id, held or known, however many came after it; None when the body keeps no such
    mail. Its from, subject and excerpt are the sender's words.
    """
    ref = mail_ref(mail_id)
    asked = f"read a mail of {name}"
    try:
        answer = _answer(_send("GET", f"/internal/agents/{_segment(name)}/mail/{ref}"), asked)
    except BodyRefused as refused:
        if refused.status == 409 and refused.code == "mail_not_found":
            return None
        raise
    mail = answer.get("mail")
    if not isinstance(mail, dict) or mail.get("id") != ref:
        raise BodyUnavailable(f"The agents' body answered without the mail asked for when asked to {asked}.")
    return mail


def set_mail_state(name: str, mail_id: str, state: str) -> dict:
    """Mark one mail of the agent `name` done, or open it again as what it arrived as. Returns the mail."""
    if state not in MAIL_STATES:
        raise ValueError(f"not a mail state: {state!r}")
    path = f"/internal/agents/{_segment(name)}/mail/{mail_ref(mail_id)}/state"
    asked = f"change a mail of {name}"
    mail = _answer(_send("POST", path, {"state": state}), asked).get("mail")
    if not isinstance(mail, dict) or not isinstance(mail.get("id"), str):
        raise BodyUnavailable(f"The agents' body answered without the mail when asked to {asked}.")
    return mail


def known_senders(name: str) -> list[str]:
    """The owner's known senders for the agent `name`, sorted: mail from them, with DMARC passing, reaches the agent."""
    asked = f"list {name}'s known senders"
    return _senders(_answer(_send("GET", f"/internal/agents/{_segment(name)}/mail/known-senders"), asked), asked)


def set_known_senders(name: str, senders: list[str]) -> list[str]:
    """Replace the owner's known senders for the agent `name`. Returns the list as the body keeps it."""
    if not isinstance(senders, list) or len(senders) > MAX_KNOWN_SENDERS:
        raise ValueError(f"known senders must be a list of at most {MAX_KNOWN_SENDERS} addresses")
    addresses = sorted({mail_address(sender) for sender in senders})
    path = f"/internal/agents/{_segment(name)}/mail/known-senders"
    asked = f"set {name}'s known senders"
    return _senders(_answer(_send("PUT", path, {"known_senders": addresses}), asked), asked)


def send_mail(
    name: str, *, to: str, subject: str, text: str, in_reply_to: str | None, send_id: str, sender: str
) -> dict:
    """
    Send one mail the owner approved, from the agent's own address to one recipient. `sender` is the address the owner
    was shown: the body refuses (from_changed) when the agent's address is no longer that one. `send_id` is kept by the
    body, so the same send id never sends twice. Raises MailFateUnknown when the mail may or may not have gone.
    """
    payload = {
        "to": mail_address(to),
        "subject": mail_subject(subject),
        "text": mail_text(text),
        "send_id": mail_ref(send_id),
        "from": mail_address(sender),
    }
    if in_reply_to is not None:
        payload["in_reply_to"] = mail_ref(in_reply_to)
    asked = f"send a mail from {name}"
    path = f"/internal/agents/{_segment(name)}/mail/send"
    response = _send("POST", path, payload, timeout=_MAIL_SEND_WAIT_SECONDS)
    if response.status_code == 503:
        _raise_mail_503(response, asked)
    answer = _answer(response, asked)
    if answer.get("sent") is not True or not isinstance(answer.get("message_id"), str):
        raise BodyUnavailable(f"The agents' body did not say the mail went when asked to {asked}.")
    return answer


def _raise_mail_503(response: httpx.Response, asked: str) -> None:
    """
    The send route's own 503s: send_unknown (it may have gone) and mail_not_configured (nothing was sent). Any other
    503, a page from something in between included, is left to _answer, which reads it as BodyUnavailable.
    """
    try:
        answer = response.json()
    except ValueError:
        return
    code = answer.get("error") if isinstance(answer, dict) else None
    if code == "send_unknown":
        raise MailFateUnknown(503, code, answer, asked)
    if code == "mail_not_configured":
        raise BodyRefused(503, code, answer, asked)


def _senders(answer: dict, asked: str) -> list[str]:
    senders = answer.get("known_senders")
    if not isinstance(senders, list) or not all(isinstance(item, str) for item in senders):
        raise BodyUnavailable(f"The agents' body answered without a list of known senders when asked to {asked}.")
    return senders


def mail_address(value: object) -> str:
    """
    One plain mail address in the form the body keeps it, lower-cased. Raises ValueError for anything else: a display
    name, two addresses, a non-ASCII letter. Lower-casing comes after the ASCII check, as in the body: str.lower maps
    some non-ASCII letters onto ASCII ones (the Kelvin sign onto "k"), which would let a look-alike pass as listed.
    """
    if not isinstance(value, str):
        raise ValueError("not a mail address")
    trimmed = value.strip()
    if not trimmed or not all("!" <= char <= "~" for char in trimmed):
        raise ValueError("not a mail address")
    address = trimmed.lower()
    if not _ADDRESS.fullmatch(address):
        raise ValueError("not a mail address")
    return address


def mail_ref(mail_id: object) -> str:
    """A mail's or a send's id in the one form the body writes it, a lower-case UUID. Raises ValueError otherwise."""
    if not isinstance(mail_id, str):
        raise ValueError("not a mail id")
    canonical = str(uuid.UUID(mail_id))
    if canonical != mail_id:
        raise ValueError("not a mail id")
    return canonical


def mail_subject(subject: object) -> str:
    """
    A subject the body sends as it is: one line, not blank, no control character, no space at either end or two in a
    row, at most 300 characters. Raises ValueError for anything else rather than changing what the owner approved.
    """
    if not isinstance(subject, str) or not subject.strip():
        raise ValueError("the subject is empty")
    if _SUBJECT_CONTROLS.search(subject) or subject != " ".join(subject.split()):
        raise ValueError("the subject must be one line with single spaces")
    _utf8(subject)
    if len(subject) > MAX_MAIL_SUBJECT_CHARS:
        raise ValueError(f"the subject is longer than {MAX_MAIL_SUBJECT_CHARS} characters")
    return subject


def mail_text(text: object) -> str:
    """A mail's text as the body sends it: not blank, no NUL, valid Unicode, at most 10,000 characters."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("the text is empty")
    if "\0" in text:
        raise ValueError("the text holds a NUL character")
    _utf8(text)
    if len(text) > MAX_MAIL_TEXT_CHARS:
        raise ValueError(f"the text is longer than {MAX_MAIL_TEXT_CHARS} characters")
    return text


def task_text(task: object) -> str:
    """
    A schedule's task in the form the body keeps it: trimmed, not blank, no NUL, valid Unicode, at most 2000 characters
    (code points, as the body counts them). Raises ValueError for anything else.
    """
    if not isinstance(task, str) or not task.strip():
        raise ValueError("the task is empty")
    text = task.strip()
    if "\0" in text:
        raise ValueError("the task holds a NUL character")
    _utf8(text)
    if len(text) > MAX_TASK_CHARS:
        raise ValueError(f"the task is longer than {MAX_TASK_CHARS} characters")
    return text


def schedule_when(when: object) -> dict:
    """A schedule's `when` in the one form the body takes. Raises ValueError for anything else."""
    if not isinstance(when, dict) or len(when) != 2:
        raise ValueError("when must be a kind and a time")
    kind, time, at = when.get("kind"), when.get("time"), when.get("at")
    if kind == "daily" and isinstance(time, str) and _TIME_OF_DAY.fullmatch(time):
        return {"kind": "daily", "time": time}
    if kind == "once" and isinstance(at, str) and _UTC_MOMENT.fullmatch(at):
        return {"kind": "once", "at": at}
    raise ValueError("when is not a time the body takes")


def schedule_ref(schedule_id: object) -> str:
    """A schedule's id in the one form the body writes it, a lower-case UUID. Raises ValueError for anything else."""
    if not isinstance(schedule_id, str):
        raise ValueError("not a schedule id")
    canonical = str(uuid.UUID(schedule_id))
    if canonical != schedule_id:
        raise ValueError("not a schedule id")
    return canonical


def command_text(cmd: object) -> str:
    """
    A command in the form the body runs it: text that is not blank, holds no NUL (it travels as one argv entry, and
    argv cannot hold one) and is at most 64 KiB in UTF-8. Raises ValueError for anything else.
    """
    if not isinstance(cmd, str) or not cmd.strip():
        raise ValueError("the command is empty")
    if "\0" in cmd:
        raise ValueError("the command holds a NUL character")
    if len(_utf8(cmd)) > MAX_CMD_BYTES:
        raise ValueError(f"the command is longer than {MAX_CMD_BYTES} bytes")
    return cmd


def time_limit(timeout_sec: object) -> int:
    """A command's time limit in whole seconds, 1 to 300. Raises ValueError for anything else."""
    if isinstance(timeout_sec, bool) or not isinstance(timeout_sec, int) or not 1 <= timeout_sec <= MAX_TIMEOUT_SEC:
        raise ValueError(f"the time limit must be a whole number of seconds from 1 to {MAX_TIMEOUT_SEC}")
    return timeout_sec


def command_sha256(cmd: str) -> str:
    """The SHA-256 of a command's UTF-8 text in hex: what the body records for it in place of the text."""
    return hashlib.sha256(_utf8(cmd)).hexdigest()


def _utf8(text: str) -> bytes:
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError as error:
        # A lone surrogate, which JSON can carry but UTF-8 cannot: the body would hash and run something else.
        raise ValueError("the text is not valid Unicode") from error


# What an exec answer must carry for a caller to read it, by the body's own answer (computer-handlers.ts, execAnswer).
_EXEC_FIELDS: dict[str, tuple[type, ...]] = {
    "stdout": (str,),
    "stderr": (str,),
    "stdout_truncated": (bool,),
    "stderr_truncated": (bool,),
    "time_limit_hit": (bool,),
    "deadline_exceeded": (bool,),
    "ms": (int,),
    "timeout_sec": (int,),
}


def _exec_answer(answer: dict, cmd: str, asked: str) -> dict:
    """The body's exec answer, once it is the agreed one and names the very command that was sent."""
    for field, kinds in _EXEC_FIELDS.items():
        value = answer.get(field)
        # bool is an int to Python, so a count or a time must be told apart from true and false explicitly.
        if not isinstance(value, kinds) or (bool not in kinds and isinstance(value, bool)):
            raise BodyUnavailable(f"The agents' body answered without a usable {field} when asked to {asked}.")
    exit_code = answer.get("exit_code")
    if exit_code is not None and (isinstance(exit_code, bool) or not isinstance(exit_code, int)):
        raise BodyUnavailable(f"The agents' body answered without a usable exit_code when asked to {asked}.")
    digest = answer.get("cmd_sha256")
    if not isinstance(digest, str) or not _SHA256_HEX.fullmatch(digest) or digest != command_sha256(cmd):
        raise BodyUnavailable(f"The agents' body answered for another command than the one sent when asked to {asked}.")
    return answer


def _send(
    method: str,
    path: str,
    payload: dict | None = None,
    *,
    timeout: float | httpx.Timeout = _TIMEOUT_SECONDS,
    content: bytes | None = None,
    content_type: str | None = None,
    headers: dict[str, str] | None = None,
    files: dict | None = None,
) -> httpx.Response:
    """
    One call to the body. `content` sends raw bytes of `content_type` in place of a JSON payload (a photo, a delivered
    file); `files` sends multipart/form-data parts as httpx takes them; `headers` adds to the call's own.
    """
    if not configured():
        raise BodyUnavailable("No agents' body is configured here (AGENTS_BODY_URL and AGENTS_BODY_KEY).")
    headers = {**(headers or {}), "Authorization": f"Bearer {config.AGENTS_BODY_KEY}"}
    extra: dict = {"json": payload}
    if content is not None:
        headers["Content-Type"] = content_type or "application/octet-stream"
        extra = {"content": content}
    elif files is not None:
        extra = {"files": files}
    try:
        return httpx.request(
            method,
            f"{config.AGENTS_BODY_URL.rstrip('/')}{path}",
            headers=headers,
            timeout=timeout,
            follow_redirects=False,
            **extra,
        )
    except httpx.HTTPError as error:
        raise BodyUnavailable(f"The agents' body could not be reached ({type(error).__name__}).") from error


def _read(path: str, asked: str) -> dict | None:
    response = _send("GET", path)
    if response.status_code == 404:
        return None
    return _answer(response, asked)


# The statuses the body refuses with (services/agents/README.md). Every one of its refusals carries {"error": <code>}.
_REFUSAL_STATUSES = frozenset({400, 403, 409, 410, 423, 429})
# A 503 means "try again", except the computer's own "could not start": the command never ran, so it is a refusal
# (README, "The computer routes"). Its 503 computer_unavailable, after which the command may have run, is not.
_NOT_STARTED = "start_failed"


def _answer(response: httpx.Response, asked: str) -> dict:
    """The JSON object the body answered with, or the error its refusal means. A redirect is never an answer."""
    if response.status_code == 404:
        raise NoAgent(f"The agents' body has no such agent (asked to {asked}).")
    if response.status_code in _REFUSAL_STATUSES or _is_not_started(response):
        _raise_refusal(response, asked)
    if not 200 <= response.status_code < 300:
        raise BodyUnavailable(f"The agents' body answered {response.status_code} when asked to {asked}.")
    if not response.content:
        return {}
    return _json_object(response, asked)


def _raise_refusal(response: httpx.Response, asked: str) -> NoReturn:
    """
    Raise the error a refusal stands for. Only an answer in the body's own refusal shape counts: a 4xx page from
    something in between (a proxy, a rate limit at the edge) is not the body speaking, so it is BodyUnavailable, never
    a reason to tell the owner their agent is off or out of allowance.
    """
    answer = _json_object(response, asked)
    code = answer.get("error")
    status = response.status_code
    if not isinstance(code, str) or not code:
        raise BodyUnavailable(f"The agents' body answered {status} without a reason when asked to {asked}.")
    if status == 409 and code == "not_ready":
        raise AgentNotReady(status, code, answer, asked)
    if status == 410:
        raise AgentOff(status, code, answer, asked)
    if status == 423:
        raise AgentStopped(status, code, answer, asked)
    # The computer's 429 "busy" (two commands already run) is not a spent allowance: asking again soon can work.
    if status == 429 and code == "cap":
        raise OverCap(status, code, answer, asked, _retry_after(response))
    raise BodyRefused(status, code, answer, asked)


def _is_not_started(response: httpx.Response) -> bool:
    """The body's own 503 start_failed. Any other 503, a page from something in between included, is not."""
    if response.status_code != 503:
        return False
    try:
        answer = response.json()
    except ValueError:
        return False
    return isinstance(answer, dict) and answer.get("error") == _NOT_STARTED


def _json_object(response: httpx.Response, asked: str) -> dict:
    try:
        answer = response.json()
    except ValueError as error:
        raise BodyUnavailable(f"The agents' body did not answer in JSON when asked to {asked}.") from error
    if not isinstance(answer, dict):
        raise BodyUnavailable(f"The agents' body answered with something other than an object when asked to {asked}.")
    return answer


def _retry_after(response: httpx.Response) -> int | None:
    """The body sends Retry-After as whole seconds until the next UTC midnight. Anything else is not used."""
    value = response.headers.get("Retry-After", "")
    return int(value) if value.isascii() and value.isdigit() else None


def _segment(name: str) -> str:
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise ValueError("not an agent's name")
    return name


def _user(user_id: str) -> str:
    """A user id in the one form the database keeps it. Raises ValueError for anything that is not a UUID."""
    return str(uuid.UUID(user_id))


def _level(level: str) -> str:
    if level not in LEVELS:
        raise ValueError(f"not a level: {level!r}")
    return level
