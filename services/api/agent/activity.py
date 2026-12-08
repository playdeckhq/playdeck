"""
The owner's live activity feed: every turn of their agent as it happens, for the app to poll (GET /api/agent/activity,
api/agent_activity.py).

A turn leaves turn_start, then a tool_call and a tool_result for each tool it used, then turn_end. Every turn is on it,
whatever started it: the app's chat and desktop, a schedule, a workflow (surface "workflow", or "workflow_test" for a
test run), a mail, the owner's Telegram, and another agent's message (surface "agent"). One event:

    {"id": int, "conversation_id": str, "surface": str,
     "type": "turn_start"|"tool_call"|"tool_progress"|"tool_result"|"turn_end",
     "tool": str|null, "args": object|null, "result": object|null, "text": str|null, "at": ISO-8601 UTC}

tool_progress comes between a tool's tool_call and its tool_result while it runs: run_command's output as it is printed
(mcp/tools/computer.py), with args {"stream_id": str}, result null and text the new output, at most 4000 characters an
event. The tool reaches its turn's feed through current(), which both kinds of turn set while their tools run.

turn_start's text is the request (its first 300 characters) and turn_end's the reply (its first 600; null when the turn
failed). tool_call's args and tool_result's result are the very payloads the chat stream sends for the same call
(tool_call_end's "arguments", tool_result's "result"), so the app reads both with one reducer; every string inside them
is cut to 4000 characters. Nothing else of a turn is kept: never its system prompt, a key or a header.

Kept in this process's memory only: the last 300 events of each owner, for the 500 owners who used their agent last.
Ids rise by one across the whole process and start again at 1 when it restarts; BOOT, fixed for the life of the process,
tells the app when that happened so it can start its cursor again.

Recording never stops a turn: every failure to record is logged and dropped (TurnFeed).
"""

from __future__ import annotations

import functools
import itertools
import logging
import math
import secrets
import threading
from collections import OrderedDict, deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any, ParamSpec

logger = logging.getLogger(__name__)

EVENTS_PER_OWNER = 300
MAX_OWNERS = 500
MAX_PAGE = 200
START_TEXT_CHARS = 300
END_TEXT_CHARS = 600
VALUE_TEXT_CHARS = 4000
# What one event may hold besides strings, so the whole feed stays a bounded amount of memory whatever a tool answered.
_MAX_ITEMS = 100
_MAX_DEPTH = 8

TURN_START = "turn_start"
TOOL_CALL = "tool_call"
TOOL_PROGRESS = "tool_progress"
TOOL_RESULT = "tool_result"
TURN_END = "turn_end"

# The surface a turn from another agent is shown under, whatever channel carried it: it was not the owner who asked.
FROM_ANOTHER_AGENT = "agent"

BOOT = secrets.token_hex(8)


class _Feed:
    """
    Every owner's last events. The turns that record run on the event loop and in worker threads, and the route that
    reads is a sync route in FastAPI's thread pool, so every access holds the lock.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._owners: OrderedDict[str, deque[dict]] = OrderedDict()
        self._ids = itertools.count(1)

    def add(self, user_id: str, fields: dict) -> None:
        with self._lock:
            # Invariant: an id is taken and its event appended under one hold of the lock, so each owner's deque is in
            # rising id order, which page() relies on.
            event = {"id": next(self._ids), **fields}
            events = self._owners.get(user_id)
            if events is None:
                events = self._owners[user_id] = deque(maxlen=EVENTS_PER_OWNER)
                while len(self._owners) > MAX_OWNERS:
                    self._owners.popitem(last=False)
            else:
                self._owners.move_to_end(user_id)
            events.append(event)

    def page(self, user_id: str, after: int, limit: int) -> list[dict]:
        """This owner's events with an id above `after`, oldest first, at most `limit`. Events are never changed once added."""
        with self._lock:
            events = self._owners.get(user_id)
            if events is None:
                return []
            # An owner whose app is polling is in use, so their events outlive those of owners nobody looks at.
            self._owners.move_to_end(user_id)
            return list(itertools.islice((event for event in events if event["id"] > after), limit))

    def clear(self) -> None:
        with self._lock:
            self._owners.clear()


_feed = _Feed()

P = ParamSpec("P")


def _never_raises(method: Callable[P, None]) -> Callable[P, None]:
    @functools.wraps(method)
    def guarded(*args: P.args, **kwargs: P.kwargs) -> None:
        try:
            method(*args, **kwargs)
        except Exception:
            logger.exception("[activity] an event was not recorded (%s)", method.__name__)

    return guarded


class TurnFeed:
    """One turn's events on its owner's feed. No method raises: a turn goes on whether or not it was recorded."""

    def __init__(self, user_id: str, conversation_id: str, surface: str) -> None:
        self._user_id = user_id
        self._conversation_id = conversation_id
        self._surface = surface
        self._ended = False

    @_never_raises
    def start(self, request: object) -> None:
        self._record(TURN_START, text=_text(request, START_TEXT_CHARS))

    @_never_raises
    def observe(self, event: dict) -> None:
        """One event of the chat stream: a finished tool call, a tool's result, or the turn's end. Others are not kept."""
        kind = event.get("type")
        if kind == "tool_call_end":
            self._record(TOOL_CALL, tool=_tool(event), args=bounded(event.get("arguments")))
        elif kind == "tool_result":
            self._record(TOOL_RESULT, tool=_tool(event), result=bounded(event.get("result")))
        elif kind == "done":
            self.end(event.get("reply"))

    @_never_raises
    def progress(self, tool: str, args: dict, text: str) -> None:
        """Output a running tool printed, in events of at most 4000 characters each. Empty text records nothing."""
        for start in range(0, len(text), VALUE_TEXT_CHARS):
            self._record(TOOL_PROGRESS, tool=tool, args=bounded(args), text=text[start : start + VALUE_TEXT_CHARS])

    @_never_raises
    def end(self, reply: object) -> None:
        """The turn's end, once: a turn that failed ends with no text."""
        if self._ended:
            return
        self._ended = True
        self._record(TURN_END, text=_text(reply, END_TEXT_CHARS))

    def _record(self, kind: str, *, tool: str | None = None, args: Any = None, result: Any = None, text: str | None = None) -> None:
        _feed.add(self._user_id, {
            "conversation_id": self._conversation_id,
            "surface": self._surface,
            "type": kind,
            "tool": tool,
            "args": args,
            "result": result,
            "text": text,
            "at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        })


# The turn a non-streaming turn's code is running in. A coroutine runs in one task's context from start to end, so the
# value set at its start is the one every step of it reads; a tool that starts a turn of its own (a delegation) runs in
# a copy of that context and sets its own.
_current: ContextVar[TurnFeed | None] = ContextVar("activity_turn", default=None)


@contextmanager
def turn(user_id: str, conversation_id: str, surface: str, request: object) -> Iterator[TurnFeed]:
    """A turn on the feed for the length of the block: started now, ended on leaving it (with no text if it raised)."""
    feed = TurnFeed(user_id, conversation_id, surface)
    feed.start(request)
    token = _current.set(feed)
    try:
        yield feed
    finally:
        _current.reset(token)
        feed.end(None)


@contextmanager
def stepping(feed: TurnFeed) -> Iterator[None]:
    """
    `feed` is the current turn's for the length of the block. For a streaming turn, whose generator must not hold a
    ContextVar across its yields (orchestrator.handle_user_message_stream), set around one step of it at a time.
    """
    token = _current.set(feed)
    try:
        yield
    finally:
        _current.reset(token)


def current() -> TurnFeed | None:
    """The feed of the turn whose code is running here, or None outside a turn. A tool's worker thread has a copy."""
    return _current.get()


def observe(event: dict) -> None:
    """One stream event of the turn in progress, if any. Never raises."""
    feed = _current.get()
    if feed is not None:
        feed.observe(event)


def surface_for(is_external: bool, surface: str) -> str:
    return FROM_ANOTHER_AGENT if is_external else surface


def page(user_id: str, after: int, limit: int) -> list[dict]:
    return _feed.page(user_id, after, limit)


def bounded(value: Any, depth: int = 0) -> Any:
    """
    `value` as JSON can carry it, with every string cut to 4000 characters, at most 100 items in each list or object
    and 8 levels of nesting. Anything else is its text, as the chat stream writes it (json.dumps default=str).
    """
    if isinstance(value, str):
        return value[:VALUE_TEXT_CHARS]
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        # The route's JSON refuses NaN and infinities, and one such number would fail the owner's whole page.
        return value if math.isfinite(value) else str(value)
    if depth >= _MAX_DEPTH:
        return "…"
    if isinstance(value, dict):
        return {str(key)[:VALUE_TEXT_CHARS]: bounded(item, depth + 1) for key, item in itertools.islice(value.items(), _MAX_ITEMS)}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [bounded(item, depth + 1) for item in itertools.islice(value, _MAX_ITEMS)]
    return str(value)[:VALUE_TEXT_CHARS]


def _text(value: object, limit: int) -> str | None:
    return value[:limit] if isinstance(value, str) else None


def _tool(event: dict) -> str | None:
    name = event.get("name")
    return name if isinstance(name, str) else None
