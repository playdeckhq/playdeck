"""
The API's client for the agents' body: the Worker in services/agents that gives each verified owner's agent its
computer, mail and channels (BUILD-PLAN-COMPUTER.md, sections 4.3 and 4.12).

The brain stays in this API (decision D3). The body keeps each agent in its own directory (D1) and does what it is
told here: make an agent, hold it at a level, stop it, start it again. Which level an agent may have is decided by
agent/power.py alone. The body is told the answer, and asks for it again before every wake, run and send, so when a
call from here is lost the body still learns the level at its next check.

Every call sends AGENTS_BODY_KEY as a bearer key, waits at most five seconds and follows no redirect, so the key never
goes anywhere but the address it was configured for. With AGENTS_BODY_URL or AGENTS_BODY_KEY empty this deployment
has no body: every call raises BodyUnavailable and nothing is sent.

What can come back, besides the answer (services/agents/README.md, "Internal contract: API to body"):

    NoAgent          404: the body has no such agent
    AgentNotReady    409 not_ready: the agent is still being set up
    AgentOff         410: switched off for good
    AgentStopped     423: the owner pressed "Stop now"
    OverCap          429: today's allowance is spent
    BodyRefused      any other refusal the body gave a reason for (400, 403, the other 409s); `code` is that reason
    BodyUnavailable  no body here, no answer in time, a server error, or an answer that is not the agreed one

The refusals are the body's answer, so a caller tells the owner what it means; only BodyUnavailable means "try again".
"""

from __future__ import annotations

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


def _send(method: str, path: str, payload: dict | None = None) -> httpx.Response:
    if not configured():
        raise BodyUnavailable("No agents' body is configured here (AGENTS_BODY_URL and AGENTS_BODY_KEY).")
    try:
        return httpx.request(
            method,
            f"{config.AGENTS_BODY_URL.rstrip('/')}{path}",
            headers={"Authorization": f"Bearer {config.AGENTS_BODY_KEY}"},
            json=payload,
            timeout=_TIMEOUT_SECONDS,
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


def _answer(response: httpx.Response, asked: str) -> dict:
    """The JSON object the body answered with, or the error its refusal means. A redirect is never an answer."""
    if response.status_code == 404:
        raise NoAgent(f"The agents' body has no such agent (asked to {asked}).")
    if response.status_code in _REFUSAL_STATUSES:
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
    if status == 429:
        raise OverCap(status, code, answer, asked, _retry_after(response))
    raise BodyRefused(status, code, answer, asked)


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
