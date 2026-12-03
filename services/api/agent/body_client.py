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
"""

from __future__ import annotations

import re
import uuid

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

# An agent's name as it goes into a path: one to 63 letters, digits, hyphens or underscores, starting with a letter or
# digit (63 is the longest DNS label, and a name becomes a host name). Nothing in it can leave its path segment: no
# slash, dot, percent sign or question mark.
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}")


class BodyUnavailable(RuntimeError):
    """There is no body configured, or it could not be reached, or it did not answer as agreed."""


class NoAgent(LookupError):
    """The body has no agent by that name."""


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
    Where this user's agent stands in the body, or None when the user has none there. The body's directory is the
    only record of which agent belongs to which user; this API keeps no table of its own for it.
    """
    return _read(f"/internal/agents/by-user/{_user(user_id)}", "find a user's agent")


def name_for_user(user_id: str) -> str | None:
    """The name of this user's agent in the body, or None when the user has none there."""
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


def _answer(response: httpx.Response, asked: str) -> dict:
    """The JSON object the body answered with. Anything else, a redirect among them, is not an answer."""
    if response.status_code == 404:
        raise NoAgent(f"The agents' body has no such agent (asked to {asked}).")
    if not 200 <= response.status_code < 300:
        raise BodyUnavailable(f"The agents' body answered {response.status_code} when asked to {asked}.")
    if not response.content:
        return {}
    try:
        answer = response.json()
    except ValueError as error:
        raise BodyUnavailable(f"The agents' body did not answer in JSON when asked to {asked}.") from error
    if not isinstance(answer, dict):
        raise BodyUnavailable(f"The agents' body answered with something other than an object when asked to {asked}.")
    return answer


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
