"""Who the proactive loop pushes to: only owners it can reach on Telegram, at their own hours."""

import asyncio
from types import SimpleNamespace

import pytest

import config
from agent import proactive_loop
from api import chat


class _Query:
    def __init__(self, rows):
        self._rows = rows
        self._filters = []

    def select(self, *_a, **_k):
        return self

    def eq(self, key, value):
        self._filters.append(lambda r: r.get(key) == value)
        return self

    def in_(self, key, values):
        self._filters.append(lambda r: r.get(key) in values)
        return self

    def execute(self):
        return SimpleNamespace(data=[r for r in self._rows if all(f(r) for f in self._filters)])


class _Db:
    def __init__(self, tables):
        self.tables = tables

    def table(self, name):
        return _Query(self.tables[name])


def test_only_owners_on_telegram_with_a_time_zone(monkeypatch):
    db = _Db({
        "telegram_links": [{"user_id": "linked-with-zone"}, {"user_id": "linked-no-zone"}],
        "persona_agents": [
            {"user_id": "linked-with-zone", "active": True, "profile": {"timezone": "Asia/Kolkata"}},
            {"user_id": "linked-no-zone", "active": True, "profile": {}},
            {"user_id": "example-persona", "active": True, "profile": {"timezone": "UTC"}},
        ],
    })
    monkeypatch.setattr(config, "get_supabase", lambda: db)
    assert asyncio.run(proactive_loop._get_active_users()) == [("linked-with-zone", "Asia/Kolkata")]


def test_nobody_linked_means_nobody_scanned(monkeypatch):
    db = _Db({"telegram_links": [], "persona_agents": [{"user_id": "u", "active": True, "profile": {"timezone": "UTC"}}]})
    monkeypatch.setattr(config, "get_supabase", lambda: db)
    assert asyncio.run(proactive_loop._get_active_users()) == []


@pytest.mark.parametrize("zone", [None, ""])
def test_chat_without_a_zone_stores_nothing(monkeypatch, zone):
    calls = []
    monkeypatch.setattr(chat, "remember_time_zone", lambda *a: calls.append(a))
    monkeypatch.setattr(chat, "_stored_time_zones", {})
    chat._keep_time_zone("u", zone)
    assert calls == []


def test_chat_stores_a_zone_once_per_change(monkeypatch):
    calls = []
    monkeypatch.setattr(chat, "remember_time_zone", lambda *a: calls.append(a) or True)
    monkeypatch.setattr(chat, "_stored_time_zones", {})

    async def run():
        chat._keep_time_zone("u", "Asia/Kolkata")
        chat._keep_time_zone("u", "Asia/Kolkata")
        await asyncio.sleep(0.05)
        chat._keep_time_zone("u", "Europe/Lisbon")
        await asyncio.sleep(0.05)

    asyncio.run(run())
    assert calls == [("u", "Asia/Kolkata"), ("u", "Europe/Lisbon")]


def test_unknown_zone_is_ignored(monkeypatch):
    from agent import persona_manager

    monkeypatch.setattr(persona_manager, "_get_supabase", lambda: pytest.fail("no database call for a bad zone"))
    assert persona_manager.remember_time_zone("u", "Mars/Olympus") is False
