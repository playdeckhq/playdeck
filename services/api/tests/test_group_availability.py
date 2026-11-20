"""The team availability route keeps its database calls off the event loop and still turns outsiders away."""

from __future__ import annotations

import asyncio
import threading
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from api import groups

WINDOW = dict(start="2026-05-15T09:00:00Z", end="2026-05-15T17:00:00Z", duration_minutes=30, tz_offset_minutes=0)


def _call(**overrides):
    kwargs = {**WINDOW, **overrides}
    return asyncio.run(groups.group_availability("g1", user={"id": "u1"}, **kwargs))


def test_an_outsider_gets_not_found():
    # given someone who is not in the team
    with patch.object(groups, "_supabase", return_value=MagicMock()), \
         patch.object(groups, "_membership", return_value=None):
        # when they ask for the team's free times
        with pytest.raises(HTTPException) as caught:
            _call()
    # then the team stays invisible to them
    assert caught.value.status_code == 404


def test_a_member_without_calendar_rights_is_refused():
    # given a member whose role may not read calendars
    with patch.object(groups, "_supabase", return_value=MagicMock()), \
         patch.object(groups, "_membership", return_value={"role": "member"}), \
         patch.object(groups, "_permissions_for_member_row", return_value={"can_query_calendar": False}):
        with pytest.raises(HTTPException) as caught:
            _call()
    assert caught.value.status_code == 403


def test_the_roster_is_read_off_the_event_loop():
    # given a member with calendar rights in a team of one
    loop_thread = threading.get_ident()
    seen_threads: list[int] = []

    def membership(*_args):
        seen_threads.append(threading.get_ident())
        return {"role": "owner"}

    sb = MagicMock()
    sb.table.return_value.select.return_value.eq.return_value.execute.return_value.data = []
    with patch.object(groups, "_supabase", return_value=sb), \
         patch.object(groups, "_membership", side_effect=membership), \
         patch.object(groups, "_permissions_for_member_row", return_value={"can_query_calendar": True}):
        result = _call()

    # then the database was asked from a worker thread, not the loop's own
    assert seen_threads and seen_threads[0] != loop_thread
    assert result == {"members": [], "common_slots": []}
