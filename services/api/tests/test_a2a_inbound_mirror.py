from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

import config
from agent import a2a_router

THREAD = "thread-1"
SENDER = "zns:sender-agent"
OPENING = "Hi, would you be up for a call about the market launch?"


class _Result:
    def __init__(self, data):
        self.data = data


class _FakeTable:
    def __init__(self, db, name: str):
        self.db = db
        self.name = name
        self.equals: dict[str, object] = {}
        self.since: dict[str, str] = {}
        self.row = None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, key, value):
        self.equals[key] = value
        return self

    def gte(self, key, value):
        self.since[key] = value
        return self

    def limit(self, _count):
        return self

    def insert(self, row):
        self.row = row
        return self

    def execute(self):
        if self.db.broken:
            raise RuntimeError("database unreachable")
        rows = self.db.tables.setdefault(self.name, [])
        if self.row is not None:
            stored = {"created_at": datetime.now(timezone.utc).isoformat(), **self.row}
            rows.append(stored)
            return _Result([stored])
        found = [
            row
            for row in rows
            if all(row.get(key) == value for key, value in self.equals.items())
            and all(row.get(key, "") >= value for key, value in self.since.items())
        ]
        return _Result(found)


class _FakeSupabase:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {"dm_messages": [], "persona_agents": []}
        self.broken = False

    def table(self, name: str):
        return _FakeTable(self, name)

    def thread_rows(self) -> list[dict]:
        return [row for row in self.tables["dm_messages"] if row["thread_id"] == THREAD]


@pytest.fixture
def db(monkeypatch):
    fake = _FakeSupabase()
    monkeypatch.setattr(a2a_router, "_get_supabase", lambda: fake)
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    return fake


def _sender_side_row(db: _FakeSupabase, *, sender_type: str, age: timedelta = timedelta(seconds=1)) -> None:
    db.tables["dm_messages"].append({
        "thread_id": THREAD,
        "sender_id": SENDER,
        "sender_type": sender_type,
        "channel": "agent",
        "content": OPENING,
        "created_at": (datetime.now(timezone.utc) - age).isoformat(),
    })


def _sender_is_local(db: _FakeSupabase) -> None:
    db.tables["persona_agents"].append({"agent_id": SENDER, "user_id": "sender-user"})


@pytest.mark.parametrize("sender_type", ["human", "agent"])
def test_message_from_an_agent_sharing_the_database_is_not_written_twice(db, sender_type):
    _sender_is_local(db)
    _sender_side_row(db, sender_type=sender_type)

    a2a_router._mirror_inbound(THREAD, SENDER, OPENING)

    assert [row["content"] for row in db.thread_rows()] == [OPENING]


def test_message_from_another_host_is_mirrored(db):
    a2a_router._mirror_inbound(THREAD, SENDER, OPENING)

    rows = db.thread_rows()
    assert len(rows) == 1
    assert rows[0]["sender_id"] == SENDER
    assert rows[0]["sender_type"] == "agent"


def test_repeated_line_from_another_host_is_mirrored_again(db):
    a2a_router._mirror_inbound(THREAD, SENDER, OPENING)
    a2a_router._mirror_inbound(THREAD, SENDER, OPENING)

    assert len(db.thread_rows()) == 2


def test_local_sender_whose_own_write_is_missing_is_mirrored(db):
    _sender_is_local(db)

    a2a_router._mirror_inbound(THREAD, SENDER, OPENING)

    assert len(db.thread_rows()) == 1


def test_local_sender_different_text_is_mirrored(db):
    _sender_is_local(db)
    _sender_side_row(db, sender_type="human")

    a2a_router._mirror_inbound(THREAD, SENDER, "And Thursday works too.")

    assert [row["content"] for row in db.thread_rows()] == [OPENING, "And Thursday works too."]


def test_identical_line_older_than_the_window_does_not_hide_a_new_message(db):
    _sender_is_local(db)
    _sender_side_row(db, sender_type="human", age=a2a_router.SENDER_COPY_WINDOW + timedelta(minutes=1))

    a2a_router._mirror_inbound(THREAD, SENDER, OPENING)

    assert len(db.thread_rows()) == 2


def test_failed_copy_check_still_mirrors(db, monkeypatch):
    _sender_is_local(db)
    _sender_side_row(db, sender_type="human")
    inserted: list[tuple[str, dict]] = []

    def broken_lookup():
        db.broken = True
        return db

    monkeypatch.setattr(a2a_router, "_get_supabase", broken_lookup)
    monkeypatch.setattr(a2a_router.agent_peers, "insert_degrading", lambda table, row: inserted.append((table, row)) or [row])

    a2a_router._mirror_inbound(THREAD, SENDER, OPENING)

    assert inserted == [("dm_messages", {
        "thread_id": THREAD,
        "sender_id": SENDER,
        "sender_type": "agent",
        "channel": "agent",
        "content": OPENING,
    })]
