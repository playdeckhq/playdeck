"""The reads a dashboard page makes when it opens must not run on the event loop.

Each of them waits on the database with a blocking call. Declared `async def` they would be answered one
after another by the single worker, and the page would wait for the last (see the note in `main.py`).
"""

from __future__ import annotations

import inspect

import pytest

from api import approvals, chat, connections, groups, linkedin, meetings, persona, todos

PAGE_LOAD_READS = [
    persona.persona_status,
    chat.chat_history,
    connections.list_connections,
    linkedin.my_linkedin,
    approvals.list_approvals,
    meetings.list_pending_meetings_route,
    todos.list_todos,
    groups.list_incoming_invitations,
    groups.list_my_groups,
]


@pytest.mark.parametrize("route", PAGE_LOAD_READS, ids=lambda route: route.__name__)
def test_a_page_load_read_runs_in_the_thread_pool(route):
    # given a read route whose body blocks on the database
    # then it is a plain function, which FastAPI runs off the event loop
    assert not inspect.iscoroutinefunction(route)


def _async_routes_that_never_await():
    import ast
    from pathlib import Path

    verbs = {"get", "post", "put", "patch", "delete"}
    for path in sorted((Path(__file__).parent.parent / "api").glob("*.py")):
        for node in ast.parse(path.read_text()).body:
            if not isinstance(node, ast.AsyncFunctionDef):
                continue
            is_route = any(
                isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr in verbs
                for d in node.decorator_list
            )
            awaits = any(isinstance(n, (ast.Await, ast.AsyncFor, ast.AsyncWith)) for n in ast.walk(node))
            if is_route and not awaits:
                yield f"{path.name}:{node.name}"


# These two hand work to the event loop with asyncio.create_task, so they need to run on it.
SCHEDULES_LOOP_TASKS = {"groups.py:transfer_owner", "groups.py:post_message"}


def test_no_route_is_async_without_awaiting():
    # given every route in the API
    # then a route that never awaits is a plain function, so its database calls run in the thread pool
    assert set(_async_routes_that_never_await()) == SCHEDULES_LOOP_TASKS
