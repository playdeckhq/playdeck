"""Telegram that feels like texting a person: short messages, "typing…", a live draft, a useful first text after
linking, and voice notes answered like typed ones. No real Telegram call is made: every Bot API call is recorded."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

import config
from api import telegram as tg
from api import transcribe
from mcp.tools import web
from mcp.tools.google import calendar, gmail
from services import telegram_notify

OWNER = "11111111-1111-1111-1111-111111111111"
CHAT = 5001


@pytest.fixture
def bot(monkeypatch):
    """Every message sent, and every other Bot API call by method."""
    sent: dict[str, list] = {"messages": []}

    async def send_telegram_message(chat_id, text, parse_mode="Markdown"):
        sent["messages"].append({"chat_id": chat_id, "text": text, "parse_mode": parse_mode})
        return True

    async def call_bot(method, payload):
        sent.setdefault(method, []).append(payload)
        return True

    monkeypatch.setattr(tg, "send_telegram_message", send_telegram_message)
    monkeypatch.setattr(telegram_notify, "call_bot", call_bot)
    monkeypatch.setattr(tg, "BUBBLE_PAUSE_SECONDS", 0)
    return sent


def _texts(bot) -> list[str]:
    return [message["text"] for message in bot["messages"]]


@pytest.fixture
def linked(monkeypatch):
    monkeypatch.setattr(tg.telegram_store, "get_user_id_for_chat", lambda chat_id: OWNER if str(chat_id) == str(CHAT) else None)
    saved: list[list] = []
    monkeypatch.setattr(tg.telegram_store, "load_history", lambda _conv: [])
    monkeypatch.setattr(tg.telegram_store, "save_history", lambda **kwargs: saved.append(kwargs["messages"]))
    return saved


def _persona_says(monkeypatch, *events: dict) -> list[str]:
    """The persona's turn, as the stream of events the orchestrator yields. Returns the messages it was given."""
    heard: list[str] = []

    async def stream(**kwargs):
        heard.append(kwargs["message"])
        assert kwargs["conversation_id"] == f"tg_{CHAT}"
        assert kwargs["surface"] == "telegram"
        for event in events:
            yield event

    monkeypatch.setattr(tg, "handle_user_message_stream", stream)
    return heard


def _words(text: str) -> list[str]:
    return text.split()


# ── Short messages ────────────────────────────────────────────────────

PROSE = (
    "You have three meetings today. The first is with Ana at 10, about the pilot terms. "
    "Ravi moved the 3 pm call to Friday, so the afternoon is free. "
    "Lee wrote twice about the invoice and is still waiting on you. "
    "I drafted a reply in your Gmail Drafts with a blank for the amount. "
    "The deck for Ana is not in your Drive yet, e.g. the version from last week. "
    "Want me to ask Ravi for an agenda? I can also block an hour for the deck."
)


def test_a_short_reply_is_one_message():
    assert telegram_notify.split_bubbles("Done. It is in your Drafts.") == ["Done. It is in your Drafts."]
    assert telegram_notify.split_bubbles("   ") == []
    assert telegram_notify.split_bubbles(None) == []


def test_a_long_reply_becomes_at_most_three_messages_cut_at_sentence_ends():
    bubbles = telegram_notify.split_bubbles(PROSE)

    assert 2 <= len(bubbles) <= telegram_notify.MAX_BUBBLES
    assert all(bubble.rstrip().endswith((".", "?")) for bubble in bubbles)
    assert _words(" ".join(bubbles)) == _words(PROSE)
    # "e.g. the version" is not a sentence end.
    assert any("e.g. the version" in bubble for bubble in bubbles)


def test_a_list_is_cut_between_its_lines_and_a_code_block_is_never_cut():
    items = "\n".join(f"- Thread {n}: someone is waiting on a reply about the quarterly plan" for n in range(12))
    code = "```\nline one\n\nline two after a blank line\n```"
    bubbles = telegram_notify.split_bubbles(f"Here is what is waiting.\n\n{items}\n\n{code}")

    assert len(bubbles) <= telegram_notify.MAX_BUBBLES
    assert all(line.startswith("- Thread") or not line.startswith("-") for b in bubbles for line in b.split("\n"))
    assert sum(code in bubble for bubble in bubbles) == 1
    assert sum(bubble.count("- Thread") for bubble in bubbles) == 12


def test_a_reply_longer_than_three_full_messages_is_cut_with_a_note():
    huge = " ".join(f"Sentence number {n} says something about the plan." for n in range(600))
    bubbles = telegram_notify.split_bubbles(huge)

    assert len(bubbles) == telegram_notify.MAX_BUBBLES
    assert all(len(bubble) <= telegram_notify.BUBBLE_CAP for bubble in bubbles)
    assert bubbles[-1].endswith("The rest is in the app.")


# ── Live draft ────────────────────────────────────────────────────────


def test_a_draft_shows_the_reply_as_it_is_written(bot, monkeypatch):
    monkeypatch.setattr(telegram_notify, "DRAFT_INTERVAL_SECONDS", 0)

    async def write():
        draft = telegram_notify.DraftStream(CHAT)
        await draft.restart()
        await draft.add("You have ")
        await draft.add("three ")
        await draft.add(" ")
        await draft.add("meetings.")
        return draft

    draft = asyncio.run(write())
    texts = [payload["text"] for payload in bot["sendMessageDraft"]]
    # The empty first draft is Telegram's "Thinking…" placeholder. A delta that adds only a space changes nothing shown.
    assert texts == ["", "You have", "You have three", "You have three  meetings."]
    assert {payload["draft_id"] for payload in bot["sendMessageDraft"]} == {draft.draft_id}
    assert all("parse_mode" not in payload for payload in bot["sendMessageDraft"])


def test_drafts_are_held_to_one_a_second_but_clearing_one_is_never_held(bot, monkeypatch):
    monkeypatch.setattr(telegram_notify, "DRAFT_INTERVAL_SECONDS", 3600)

    async def write():
        draft = telegram_notify.DraftStream(CHAT)
        await draft.add("Looking at your calendar")
        await draft.add(" now")
        await draft.restart()

    asyncio.run(write())
    assert [payload["text"] for payload in bot["sendMessageDraft"]] == ["Looking at your calendar", ""]


def test_a_refused_draft_stops_drafts_for_the_rest_of_the_reply(monkeypatch):
    calls: list[dict] = []

    async def refuse(method, payload):
        calls.append(payload)
        return False

    monkeypatch.setattr(telegram_notify, "call_bot", refuse)
    monkeypatch.setattr(telegram_notify, "DRAFT_INTERVAL_SECONDS", 0)

    async def write():
        draft = telegram_notify.DraftStream(CHAT)
        await draft.restart()
        await draft.add("Hello")
        await draft.add(" there")

    asyncio.run(write())
    assert len(calls) == 1


def test_a_group_chat_gets_no_drafts(bot):
    asyncio.run(telegram_notify.DraftStream(-100123).restart())
    assert "sendMessageDraft" not in bot


# ── A turn with the persona ───────────────────────────────────────────


def test_a_message_shows_typing_a_live_draft_then_short_messages(bot, linked, monkeypatch):
    heard = _persona_says(
        monkeypatch,
        {"type": "text", "delta": "Let me look at your calendar."},
        {"type": "tool_call_start", "id": "t1", "name": "list_calendar_events"},
        {"type": "text_to_thinking"},
        {"type": "text", "delta": PROSE[:80]},
        {"type": "done", "reply": PROSE},
    )
    monkeypatch.setattr(telegram_notify, "DRAFT_INTERVAL_SECONDS", 0)

    asyncio.run(tg.process_telegram_message(CHAT, "What is on today?"))

    assert heard == ["What is on today?"]
    assert bot["sendChatAction"][0] == {"chat_id": CHAT, "action": "typing"}
    drafts = [payload["text"] for payload in bot["sendMessageDraft"]]
    # The thinking aloud before the tool call is taken out of the draft, which goes back to "Thinking…".
    assert drafts == ["", "Let me look at your calendar.", "", PROSE[:80].strip()]
    assert _texts(bot) == telegram_notify.split_bubbles(PROSE)
    assert len(bot["messages"]) >= 2
    assert linked, "the conversation was saved"


def test_a_failed_turn_says_so_in_plain_words(bot, linked, monkeypatch):
    _persona_says(
        monkeypatch,
        {"type": "text", "delta": "Half an ans"},
        {"type": "error", "message": "Provider stream crashed: upstream 502"},
        {"type": "done", "reply": "Half an ans"},
    )

    asyncio.run(tg.process_telegram_message(CHAT, "Draft a reply to Lee"))

    assert _texts(bot) == [tg.TURN_FAILED_TEXT]
    assert "502" not in tg.TURN_FAILED_TEXT


def test_a_crash_does_not_show_its_internals(bot, linked, monkeypatch):
    async def stream(**_kwargs):
        raise RuntimeError("secret internal detail")
        yield {}

    monkeypatch.setattr(tg, "handle_user_message_stream", stream)
    asyncio.run(tg.process_telegram_message(CHAT, "Hi"))
    assert _texts(bot) == [tg.TURN_FAILED_TEXT]


# ── First text after linking ──────────────────────────────────────────


@pytest.fixture
def linking(monkeypatch, bot):
    pending = {"good-code": {"user_id": OWNER, "code_verifier": None}}
    links: list[tuple] = []
    monkeypatch.setattr(tg, "_pop_pending_state", lambda code, provider: pending.pop(code, None))
    monkeypatch.setattr(tg.telegram_store, "link_chat_to_user", lambda chat, user: links.append((chat, user)))
    monkeypatch.setattr(tg, "_owner_profile", lambda _user: {"timezone": "Asia/Kolkata", "interests": "climate tech"})
    monkeypatch.setattr(calendar, "list_events", lambda **_kwargs: {"success": True, "events": []})
    monkeypatch.setattr(gmail, "list_threads_needing_reply", lambda _user, _n: {"success": True, "threads": []})
    monkeypatch.setattr(web, "search_web", lambda **_kwargs: {"success": True, "results": []})
    return links


def _link() -> None:
    asyncio.run(tg.process_telegram_message(CHAT, "/start good-code"))


def test_the_first_text_after_linking_is_the_next_meeting(bot, linking, monkeypatch):
    soon = (datetime.now(timezone.utc) + timedelta(hours=2)).replace(microsecond=0)
    running = datetime.now(timezone.utc) - timedelta(minutes=10)
    asked: dict = {}

    def events(**kwargs):
        asked.update(kwargs)
        return {"success": True, "events": [
            {"id": "e0", "summary": "Standup", "start": running.isoformat(), "end": soon.isoformat()},
            {"id": "e1", "summary": "Holiday", "start": soon.date().isoformat(), "end": soon.date().isoformat()},
            {"id": "e2", "summary": "Pilot_review", "start": soon.isoformat(), "end": soon.isoformat()},
        ]}

    monkeypatch.setattr(calendar, "list_events", events)
    _link()

    assert linking == [(str(CHAT), OWNER)]
    first, useful = _texts(bot)
    assert first == tg.LINKED_TEXT
    assert "Your next meeting is *Pilot\\_review*" in useful
    assert "Want me to pull together" in useful
    assert "Standup" not in useful and "Holiday" not in useful
    assert bot["sendChatAction"], "typing showed while it looked"
    assert asked["time_max"] > asked["time_min"]


def test_without_a_meeting_the_first_text_is_mail_waiting_on_the_owner(bot, linking, monkeypatch):
    thread = {"thread_id": "t1", "from": "Dana Park <dana@example.com>", "subject": "Pilot terms"}
    monkeypatch.setattr(gmail, "list_threads_needing_reply", lambda _user, _n: {"success": True, "threads": [thread]})
    _link()
    assert _texts(bot)[1].startswith("Dana Park is waiting on a reply about *Pilot terms*.")
    assert "Nothing is sent without you." in _texts(bot)[1]


def test_without_meetings_or_mail_the_first_text_is_a_web_find_on_the_owners_interests(bot, linking, monkeypatch):
    asked: dict = {}

    def search(**kwargs):
        asked.update(kwargs)
        return {"success": True, "results": [{"title": "Grid storage doubles", "url": "https://example.com/grid"}]}

    monkeypatch.setattr(web, "search_web", search)
    _link()
    assert asked["queries"] == ["climate tech"]
    assert _texts(bot)[1] == "Saw this, since you follow climate tech: Grid storage doubles\nhttps://example.com/grid"


def test_a_broken_source_is_skipped_and_with_nothing_found_the_owner_is_told_what_to_connect(bot, linking, monkeypatch):
    def broken(**_kwargs):
        raise ConnectionError("calendar down")

    monkeypatch.setattr(calendar, "list_events", broken)
    _link()
    assert _texts(bot) == [tg.LINKED_TEXT, tg.NOTHING_YET_TEXT]


def test_the_first_text_never_waits_past_its_budget(bot, linking, monkeypatch):
    import time as clock

    monkeypatch.setattr(tg, "FIRST_TEXT_BUDGET_SECONDS", 0.2)
    monkeypatch.setattr(calendar, "list_events", lambda **_kwargs: clock.sleep(1) or {"success": False})
    sent_at: list[float] = []
    record = tg.send_telegram_message

    async def timed(chat_id, text, parse_mode="Markdown"):
        sent_at.append(clock.monotonic())
        return await record(chat_id, text, parse_mode)

    monkeypatch.setattr(tg, "send_telegram_message", timed)
    _link()
    assert sent_at[1] - sent_at[0] < 0.8
    assert _texts(bot) == [tg.LINKED_TEXT, tg.NOTHING_YET_TEXT]


def test_the_budget_lands_the_first_text_inside_a_minute():
    assert tg.FIRST_TEXT_BUDGET_SECONDS < 60


# ── Voice notes ───────────────────────────────────────────────────────

VOICE = {"file_id": "voice-1", "file_unique_id": "u1", "duration": 3, "mime_type": "audio/ogg", "file_size": 9000}


@pytest.fixture
def speech(monkeypatch):
    """A speech backend that hears `said["text"]`, and a Telegram file store holding the note."""
    said = {"text": "what is on today", "files": []}
    monkeypatch.setattr(config, "GROQ_API_KEY", "test-key")

    async def bot_result(method, payload):
        assert method == "getFile" and payload == {"file_id": "voice-1"}
        return {"file_id": "voice-1", "file_path": "voice/file_1.oga"}

    async def download_file(path):
        said["files"].append(path)
        return b"OggS..."

    async def read(_client, name, data, content_type):
        assert (name, data, content_type) == ("voice.ogg", b"OggS...", "audio/ogg")
        return said["text"]

    monkeypatch.setattr(telegram_notify, "bot_result", bot_result)
    monkeypatch.setattr(telegram_notify, "download_file", download_file)
    monkeypatch.setattr(transcribe, "_read_with_groq", read)
    return said


def test_a_voice_note_is_answered_like_the_same_words_typed(bot, linked, speech, monkeypatch):
    heard = _persona_says(monkeypatch, {"type": "done", "reply": "Two meetings and a free afternoon."})

    asyncio.run(tg.process_telegram_voice(CHAT, VOICE))

    assert speech["files"] == ["voice/file_1.oga"]
    assert heard == ["what is on today"]
    assert _texts(bot) == ["Heard: “what is on today”", "Two meetings and a free afternoon."]


def test_a_voice_note_is_never_taken_as_the_new_text_of_an_approval(bot, linked, speech, monkeypatch):
    taken: list = []

    async def take_edit_reply(*args):
        taken.append(args)
        return True

    monkeypatch.setattr(tg, "_take_edit_reply", take_edit_reply)
    speech["text"] = "send it to everyone"
    heard = _persona_says(monkeypatch, {"type": "done", "reply": "Which draft do you mean?"})

    asyncio.run(tg.process_telegram_voice(CHAT, VOICE))

    assert taken == []
    assert heard == ["send it to everyone"]


def test_without_a_speech_backend_the_owner_is_asked_to_type(bot, linked, monkeypatch):
    monkeypatch.setattr(config, "GROQ_API_KEY", "")
    monkeypatch.setattr(transcribe, "_workers_ai_run_url", lambda: None)
    asyncio.run(tg.process_telegram_voice(CHAT, VOICE))
    assert _texts(bot) == [tg.VOICE_OFF_TEXT]


def test_an_unheard_or_oversized_voice_note_is_answered_plainly(bot, linked, speech, monkeypatch):
    speech["text"] = ""
    asyncio.run(tg.process_telegram_voice(CHAT, VOICE))
    asyncio.run(tg.process_telegram_voice(CHAT, {**VOICE, "file_size": tg.VOICE_DOWNLOAD_CAP + 1}))
    assert _texts(bot)[0] == tg.VOICE_UNHEARD_TEXT
    assert "too long" in _texts(bot)[1]


def test_a_voice_note_from_an_unlinked_chat_is_not_read(bot, linked, speech):
    asyncio.run(tg.process_telegram_voice(9999, VOICE))
    assert speech["files"] == []
    assert _texts(bot) == [tg.NOT_LINKED_TEXT]


def test_the_webhook_hands_voice_notes_to_the_voice_handler(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(tg.router)
    monkeypatch.setattr(config, "TELEGRAM_WEBHOOK_SECRET", "s3cret")
    handed: list = []

    async def voice_handler(chat_id, voice):
        handed.append((chat_id, voice))

    monkeypatch.setattr(tg, "process_telegram_voice", voice_handler)
    update = {"message": {"message_id": 7, "chat": {"id": CHAT}, "voice": VOICE}}
    response = TestClient(app).post("/webhook", json=update, headers={"X-Telegram-Bot-Api-Secret-Token": "s3cret"})
    assert response.status_code == 200
    assert handed == [(CHAT, VOICE)]


@pytest.mark.parametrize("chat", [CHAT, -100123])
def test_without_drafts_a_turn_still_shows_typing_and_short_messages(bot, linked, monkeypatch, chat):
    """A refused draft (private chat) or no drafts at all (group chat) falls back to "typing…" and short messages."""
    monkeypatch.setattr(tg.telegram_store, "get_user_id_for_chat", lambda _chat_id: OWNER)
    monkeypatch.setattr(telegram_notify, "DRAFT_INTERVAL_SECONDS", 0)

    async def call_bot(method, payload):
        bot.setdefault(method, []).append(payload)
        return method != "sendMessageDraft"

    monkeypatch.setattr(telegram_notify, "call_bot", call_bot)

    async def stream(**_kwargs):
        yield {"type": "text", "delta": "You have three"}
        yield {"type": "text", "delta": " meetings today."}
        yield {"type": "done", "reply": PROSE}

    monkeypatch.setattr(tg, "handle_user_message_stream", stream)
    asyncio.run(tg.process_telegram_message(chat, "What is on today?"))

    assert len(bot.get("sendMessageDraft", [])) == (1 if chat > 0 else 0)
    assert bot["sendChatAction"][0] == {"chat_id": chat, "action": "typing"}
    assert _texts(bot) == telegram_notify.split_bubbles(PROSE)
