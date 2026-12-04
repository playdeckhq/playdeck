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
"""

from __future__ import annotations

import hashlib
import re
import uuid
from typing import NoReturn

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


def exec(name: str, cmd: str, timeout_sec: int = DEFAULT_TIMEOUT_SEC) -> dict:
    """
    Run one command on the computer of the agent `name` and wait until it ends. Returns the body's answer: exit code,
    output (at most 64 KiB per stream), timing, and the SHA-256 of the command. The command's text is sent only here
    and is never kept by the body.
    """
    command = command_text(cmd)
    limit = time_limit(timeout_sec)
    path = f"/internal/agents/{_segment(name)}/computer/exec"
    # A connection that cannot be made fails as fast as any other call; only the wait for the answer is long.
    wait = httpx.Timeout(limit + _EXEC_WAIT_BEYOND_LIMIT_SECONDS, connect=_TIMEOUT_SECONDS)
    asked = f"run a command on {name}'s computer"
    answer = _answer(_send("POST", path, {"cmd": command, "timeout_sec": limit}, timeout=wait), asked)
    return _exec_answer(answer, command, asked)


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
    method: str, path: str, payload: dict | None = None, *, timeout: float | httpx.Timeout = _TIMEOUT_SECONDS
) -> httpx.Response:
    if not configured():
        raise BodyUnavailable("No agents' body is configured here (AGENTS_BODY_URL and AGENTS_BODY_KEY).")
    try:
        return httpx.request(
            method,
            f"{config.AGENTS_BODY_URL.rstrip('/')}{path}",
            headers={"Authorization": f"Bearer {config.AGENTS_BODY_KEY}"},
            json=payload,
            timeout=timeout,
            follow_redirects=False,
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
