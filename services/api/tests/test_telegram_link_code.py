"""Linking a Telegram chat needs a one-time code, never a bare user id.

User ids are public (gate and card URLs carry them), so "/start <user id>" used to let anyone link their own
chat to someone else's persona and act as them.
"""

from __future__ import annotations

import pytest

from api import telegram as tg


class _Recorder:
    def __init__(self):
        self.texts: list[str] = []

    async def __call__(self, chat_id, text, parse_mode="Markdown", **kwargs):
        self.texts.append(text)
        return True


@pytest.fixture
def setup(monkeypatch):
    rec = _Recorder()
    links: list[tuple[str, str]] = []
    pending = {"good-code": {"user_id": "user-1", "code_verifier": None}}

    def pop(code, provider):
        assert provider == tg.TELEGRAM_LINK_PROVIDER
        return pending.pop(code, None)

    monkeypatch.setattr(tg, "send_telegram_message", rec)
    monkeypatch.setattr(tg, "_pop_pending_state", pop)
    monkeypatch.setattr(tg.telegram_store, "link_chat_to_user", lambda chat, user: links.append((chat, user)))
    return rec, links


@pytest.mark.asyncio
async def test_bare_user_id_does_not_link(setup):
    rec, links = setup
    await tg.process_telegram_message(77, "/start user-1")
    assert links == []
    assert "expired" in rec.texts[-1]


@pytest.mark.asyncio
async def test_one_time_code_links_once(setup):
    rec, links = setup
    await tg.process_telegram_message(77, "/start good-code")
    assert links == [("77", "user-1")]
    await tg.process_telegram_message(88, "/start good-code")
    assert links == [("77", "user-1")]


def test_link_code_is_stored_for_the_caller(monkeypatch):
    stored = []
    monkeypatch.setattr(tg, "_store_pending_state", lambda code, user, provider: stored.append((code, user, provider)))
    out = tg.create_link_code({"id": "user-1"})
    assert stored == [(out["code"], "user-1", tg.TELEGRAM_LINK_PROVIDER)]
    assert len(out["code"]) <= 64
