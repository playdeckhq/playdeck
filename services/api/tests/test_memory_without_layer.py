import asyncio
import importlib

import config
from mcp.tools import memory


def _playbook(monkeypatch, content="", ok=True):
    # test_brief_tools reloads this module, so the copy memory.py imports is looked up now, not at collection.
    brief = importlib.import_module("mcp.tools.brief")
    saved = []
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", "")
    monkeypatch.setattr(brief, "read_my_brief", lambda user_id: {"success": ok, "content": content})
    monkeypatch.setattr(
        brief, "append_to_my_brief", lambda user_id, text: saved.append(text) or {"success": True, "appended": text}
    )
    return saved


def test_what_i_know_comes_from_the_playbook(monkeypatch):
    _playbook(monkeypatch, "Founder of Playdeck. Prefers mornings.")
    answer = asyncio.run(memory.what_do_you_know_about_me("u1"))
    assert "Prefers mornings" in answer
    assert "not configured" not in answer and "reach" not in answer


def test_empty_playbook_says_so_without_blaming_a_memory_store(monkeypatch):
    _playbook(monkeypatch, "")
    answer = asyncio.run(memory.what_do_you_know_about_me("u1"))
    assert answer.startswith("No notes")


def test_remember_this_writes_to_the_playbook(monkeypatch):
    saved = _playbook(monkeypatch)
    answer = asyncio.run(memory.remember_this("u1", "The principal is allergic to peanuts"))
    assert saved == ["The principal is allergic to peanuts"]
    assert "Saved" in answer


def test_structured_fact_writes_a_readable_line(monkeypatch):
    saved = _playbook(monkeypatch)
    asyncio.run(memory.remember_this_structured("u1", "is_learning", "Rust"))
    assert saved == ["The principal is learning Rust"]
