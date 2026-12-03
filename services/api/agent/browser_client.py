"""
The API's client for the agent's remote browser, which lives in the agents' body (services/agents, src/browser*.ts;
BUILD-PLAN-COMPUTER.md, section 4.7).

    open_page(name, url, confirmed=...)     open one address and read the page
    act(name, action, target, value, ...)   one click, typing, choice or form submit on the open page
    handoff(name)                           a live-view link the owner opens to do a sign-in or a check themselves
    close(name)                             end the browser session

It speaks through agent/body_client.py's request helper, so it sends the same key, follows no redirect and raises the
same errors (NoAgent, AgentNotReady, AgentOff, AgentStopped, OverCap, BodyRefused, BodyUnavailable). The body checks
the level (facts), Stop now, off and the daily cap of outbound requests before each call; this module checks only that
a call has the form the body takes, so nothing the body would refuse for its form is sent.

Everything a page wrote (its title, its text, the labels of its links and fields) comes back under "page" or
"preview", marked untrusted by the body. Answers in any other shape are BodyUnavailable.
"""

from __future__ import annotations

from urllib.parse import urlsplit

import httpx

# The error classes, configured() and name_for_user() are re-exported, so the browser's callers need this module only.
from agent.body_client import (  # noqa: F401
    AgentNotReady,
    AgentOff,
    AgentStopped,
    BodyRefused,
    BodyUnavailable,
    NoAgent,
    OverCap,
    _answer,
    _segment,
    _send,
    configured,
    name_for_user,
)

# The body's own limits (services/agents/src/browser-policy.ts). tests/test_browser_client.py reads them from there.
ACTIONS = ("click", "type", "select", "submit")
MAX_URL_CHARS = 2048
# The longest address of a page the body passes on (MAX_PAGE_URL_CHARS): a longer one it leaves as a payload.
MAX_PAGE_URL_CHARS = 2 * MAX_URL_CHARS
MAX_TARGET_CHARS = 500
MAX_VALUE_CHARS = 2000
MAX_LABEL_CHARS = 80
# An element's tag and type, as the body cuts them (browser-policy.ts, readTarget).
MAX_TAG_CHARS = 20
MAX_READING_ID_CHARS = 64
# The live view's host (browser-policy.ts, LIVE_VIEW_HOST). A link anywhere else is never passed on: it would control
# the agent's browser for whoever holds it.
LIVE_VIEW_HOST = "live.browser.run"

# An open waits for the body's re-check of the level with this API (up to 15 s), a browser start when none is open
# (a few seconds), the page (the body gives up after 30 s) and a short settle; the rest is room.
_OPEN_WAIT_SECONDS = 70.0
# An action waits up to 10 s for its target, then for what it led to, like an open.
_ACT_WAIT_SECONDS = 70.0
# A hand-off is one call to the browser after the body's re-check.
_HANDOFF_WAIT_SECONDS = 30.0
_CLOSE_WAIT_SECONDS = 20.0
# What the API waits for a connection, whatever the call: as long as any other body call.
_CONNECT_SECONDS = 5.0


def page_url(url: object) -> str:
    """
    An address in the form the body opens: http or https, with a host, at most 2048 characters, no spaces or control
    characters, and no user name or password (the owner signs in themselves, through the hand-off). Which hosts are
    refused is the body's to say. Raises ValueError for anything else.
    """
    if not isinstance(url, str) or not url or len(url) > MAX_URL_CHARS:
        raise ValueError(f"give one web address, at most {MAX_URL_CHARS} characters")
    if any(ord(char) <= 0x20 or ord(char) == 0x7F for char in url):
        raise ValueError("the address holds a space or a control character")
    try:
        parts = urlsplit(url)
    except ValueError as error:
        raise ValueError("that is not a web address") from error
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError("only http and https addresses open")
    if parts.username is not None or parts.password is not None:
        raise ValueError("an address with a user name or password in it is refused; your principal signs in themselves")
    return url


def browser_action(action: object, target: object, value: object = None) -> dict:
    """
    One action in the form the body takes, or ValueError: `action` is click, type, select or submit; `target` is a
    ref from the last page answer (e12) or a selector; `value` is what to type or the option to pick, for type and
    select only.
    """
    if action not in ACTIONS:
        raise ValueError(f"the action is one of {', '.join(ACTIONS)}")
    if not isinstance(target, str) or not target.strip() or len(target) > MAX_TARGET_CHARS or "\0" in target:
        raise ValueError(f"give the target as a ref from the page (like e12) or a selector, at most {MAX_TARGET_CHARS} characters")
    if action in ("click", "submit"):
        if value not in (None, ""):
            raise ValueError(f"{action} takes no value")
        return {"action": action, "target": target}
    if not isinstance(value, str) or len(value) > MAX_VALUE_CHARS or "\0" in value:
        raise ValueError(f"{action} needs a value as text, at most {MAX_VALUE_CHARS} characters")
    return {"action": action, "target": target, "value": value}


def open_page(name: str, url: str, *, confirmed: bool = False) -> dict:
    """
    Open `url` in the browser of the agent `name` and read it. Returns the body's answer with the page under "page".
    After a live view of the browser was made, the body refuses an open to another site with needs_approval;
    `confirmed` says the owner said yes to this very open.
    """
    address = page_url(url)
    path = f"/internal/agents/{_segment(name)}/browser/open"
    payload: dict = {"url": address}
    if confirmed:
        payload["confirmed"] = True
    answer = _answer(_send("POST", path, payload, timeout=_wait(_OPEN_WAIT_SECONDS)), f"open a page in {name}'s browser")
    return _page_answer(answer, "page", f"open a page in {name}'s browser")


def act(
    name: str,
    action: str,
    target: str,
    value: str | None = None,
    *,
    expect_url: str | None = None,
    expect_reading: str | None = None,
    expect_target: dict | None = None,
    preview: bool = False,
) -> dict:
    """
    One action on the page open in the browser of the agent `name`. With `preview` the body only says what the action
    would touch (under "preview", with the reading it belongs to); without it the action is done and the page it led
    to comes back (under "page"). The expectations hold an approved action to what the owner saw: `expect_url` the
    page, `expect_reading` the reading its ref came from, `expect_target` the element's tag, type and label. The body
    refuses with page_changed when any of them no longer holds.
    """
    payload: dict = browser_action(action, target, value)
    if expect_url is not None:
        if not isinstance(expect_url, str) or not expect_url or len(expect_url) > MAX_PAGE_URL_CHARS:
            raise ValueError("the page to expect is not an address")
        payload["expect_url"] = expect_url
    if expect_reading is not None:
        if not isinstance(expect_reading, str) or not expect_reading or len(expect_reading) > MAX_READING_ID_CHARS:
            raise ValueError("the reading to expect is not one the body names")
        payload["expect_reading"] = expect_reading
    if expect_target is not None:
        payload["expect_target"] = _expected_target(expect_target)
    if preview:
        payload["preview"] = True
    path = f"/internal/agents/{_segment(name)}/browser/act"
    asked = f"act in {name}'s browser"
    answer = _answer(_send("POST", path, payload, timeout=_wait(_ACT_WAIT_SECONDS)), asked)
    return _page_answer(answer, "preview" if preview else "page", asked)


def handoff(name: str) -> dict:
    """
    A live-view link to the browser of the agent `name`, made now. Only for the owner, who opens it at once: it must be
    opened within five minutes, and whoever holds it controls the browser.
    """
    path = f"/internal/agents/{_segment(name)}/browser/handoff"
    asked = f"hand {name}'s browser to its owner"
    answer = _answer(_send("GET", path, timeout=_wait(_HANDOFF_WAIT_SECONDS)), asked)
    link = answer.get("live_view_url")
    if not isinstance(link, str) or not is_live_view_link(link):
        raise BodyUnavailable(f"The agents' body answered without a usable live-view link when asked to {asked}.")
    for field in ("expires_at", "idle_limit_ms"):
        number = answer.get(field)
        if isinstance(number, bool) or not isinstance(number, int):
            raise BodyUnavailable(f"The agents' body answered without a usable {field} when asked to {asked}.")
    return answer


def close(name: str) -> dict:
    """End the browser session of the agent `name`. Works at any level and while stopped."""
    path = f"/internal/agents/{_segment(name)}/browser/close"
    asked = f"close {name}'s browser"
    answer = _answer(_send("POST", path, timeout=_wait(_CLOSE_WAIT_SECONDS)), asked)
    if not isinstance(answer.get("closed"), bool):
        raise BodyUnavailable(f"The agents' body answered without saying whether it closed anything when asked to {asked}.")
    return answer


def is_live_view_link(link: str) -> bool:
    """An https link on the live view's own host, with no user name or password in it."""
    try:
        parts = urlsplit(link)
    except ValueError:
        return False
    return parts.scheme == "https" and parts.hostname == LIVE_VIEW_HOST and parts.username is None and parts.password is None


def _wait(seconds: float) -> httpx.Timeout:
    return httpx.Timeout(seconds, connect=_CONNECT_SECONDS)


def _expected_target(target: object) -> dict:
    """An element as its preview showed it, in the form the body takes: tag, type and label as text within its limits."""
    if not isinstance(target, dict):
        raise ValueError("the target to expect is not an element")
    limits = {"tag": MAX_TAG_CHARS, "type": MAX_TAG_CHARS, "label": MAX_LABEL_CHARS}
    shown = {field: target.get(field) for field in limits}
    if any(not isinstance(text, str) or len(text) > limits[field] for field, text in shown.items()):
        raise ValueError("the target to expect is not an element as a preview shows one")
    return shown


def _page_answer(answer: dict, key: str, asked: str) -> dict:
    """The body's page (or preview) answer, once it has the agreed form and is marked untrusted."""
    url = answer.get("url")
    content = answer.get(key)
    if not isinstance(url, str) or not isinstance(content, dict) or content.get("untrusted") is not True:
        raise BodyUnavailable(f"The agents' body answered in a form not agreed when asked to {asked}.")
    # The body leaves a page with a longer address; one that reached here anyway is not passed on to the model.
    if len(url) > MAX_PAGE_URL_CHARS:
        raise BodyUnavailable(f"The agents' body answered with an address too long to pass on when asked to {asked}.")
    if not isinstance(content.get("title"), str):
        raise BodyUnavailable(f"The agents' body answered without a usable title when asked to {asked}.")
    if key == "page":
        if not isinstance(content.get("text"), str) or not isinstance(content.get("text_truncated"), bool):
            raise BodyUnavailable(f"The agents' body answered without usable page text when asked to {asked}.")
        if not isinstance(content.get("elements"), list):
            raise BodyUnavailable(f"The agents' body answered without the page's elements when asked to {asked}.")
    elif not isinstance(content.get("target"), dict):
        raise BodyUnavailable(f"The agents' body answered a preview without its target when asked to {asked}.")
    else:
        reading = answer.get("reading")
        if not isinstance(reading, str) or not reading or len(reading) > MAX_READING_ID_CHARS:
            raise BodyUnavailable(f"The agents' body answered a preview without its reading when asked to {asked}.")
    return answer
