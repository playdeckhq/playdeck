"""
Approvals on the owner's phone: a staged approval is pushed to their linked Telegram chat with Approve, Edit and
Deny buttons, and each press is decided through the same path as the app (api.approvals.decide_approval).

Telegram, the tools and the database are stood in for; nothing leaves the process.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.testclient import TestClient

import config
from agent import orchestrator, persona_voice, power, receipts
from api import approvals
from api import telegram as tg
from services import telegram_notify

OWNER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
OWNER_CHAT = 5001
OTHER_CHAT = 5002
CARD_MESSAGE = 77
MAIL = {"to": "emma@example.com", "subject": "Pilot terms", "body": "Hi Emma,\n\nThe terms are attached.\n\nSam"}


class _Query:
    def __init__(self, db: "_Db", table: str):
        self.db, self.table, self.filters, self.action, self.payload = db, table, [], "select", None

    def select(self, *_):
        return self

    def insert(self, row):
        self.action, self.payload = "insert", row
        return self

    def update(self, change):
        self.action, self.payload = "update", change
        return self

    def delete(self):
        self.action = "delete"
        return self

    def eq(self, key, value):
        self.filters.append(lambda row: str(row.get(key)) == str(value))
        return self

    def lt(self, key, value):
        self.filters.append(lambda row: row.get(key) is not None and row[key] < value)
        return self

    def limit(self, _):
        return self

    def order(self, *_, **__):
        return self

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.action == "insert":
            row = {"id": str(uuid.uuid4()), **self.payload}
            if self.table == "oauth_pending_state":
                row.setdefault("expires_at", (datetime.now(timezone.utc) + timedelta(minutes=15)).isoformat())
            rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        hits = [row for row in rows if all(match(row) for match in self.filters)]
        if self.action == "update":
            for row in hits:
                row.update(self.payload)
        if self.action == "delete":
            self.db.tables[self.table] = [row for row in rows if row not in hits]
        return SimpleNamespace(data=[dict(row) for row in hits])


class _Db:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "telegram_links": [
                {"user_id": OWNER, "chat_id": str(OWNER_CHAT)},
                {"user_id": OTHER, "chat_id": str(OTHER_CHAT)},
            ],
        }

    def table(self, name):
        return _Query(self, name)

    def stage(self, tool_name: str = "send_gmail_email", tool_args: dict | None = None, **fields) -> dict:
        row = {
            "id": str(uuid.uuid4()),
            "user_id": OWNER,
            "thread_id": None,
            "tool_name": tool_name,
            "tool_args": dict(MAIL if tool_args is None else tool_args),
            "summary": "Send email to emma@example.com: “Pilot terms”. Dana Park's persona asked for this.",
            "status": "pending",
            **fields,
        }
        self.tables.setdefault("pending_approvals", []).append(row)
        return row

    def approval(self, approval_id: str) -> dict:
        return next(row for row in self.tables["pending_approvals"] if row["id"] == approval_id)


@pytest.fixture
def db(monkeypatch):
    fake = _Db()
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    return fake


@pytest.fixture
def bot(monkeypatch):
    """Everything sent to Telegram, by method."""
    sent: dict[str, list] = {"sendMessage": [], "pushed": []}

    async def call_bot(method, payload):
        sent.setdefault(method, []).append(payload)
        return True

    async def send_raw(chat_id, text, **kwargs):
        sent["pushed"].append({"chat_id": chat_id, "text": text, **kwargs})
        return True

    async def send_telegram_message(chat_id, text, parse_mode="Markdown"):
        sent["sendMessage"].append({"chat_id": chat_id, "text": text})
        return True

    monkeypatch.setattr(telegram_notify, "call_bot", call_bot)
    monkeypatch.setattr(telegram_notify, "send_raw", send_raw)
    monkeypatch.setattr(tg, "send_telegram_message", send_telegram_message)
    return sent


@pytest.fixture
def ran(monkeypatch):
    calls: list[tuple[str, dict]] = []
    from mcp.server import mcp_server

    monkeypatch.setattr(mcp_server, "_call", lambda name, args: calls.append((name, args)) or {"success": True})
    return calls


@pytest.fixture
def written(monkeypatch):
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


@pytest.fixture
def learned(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(persona_voice, "record_edit", lambda *args: calls.append(args))
    return calls


def _press(approval_id: str, action: str, chat_id: int = OWNER_CHAT, from_id: int | None = None) -> dict:
    callback = {
        "id": f"cb-{action}",
        "from": {"id": chat_id if from_id is None else from_id},
        "message": {"message_id": CARD_MESSAGE, "chat": {"id": chat_id}},
        "data": f"apv:{action}:{approval_id}",
    }
    asyncio.run(tg.process_callback_query(callback))
    return callback


def _answer(bot) -> str:
    (answer,) = bot["answerCallbackQuery"]
    return answer["text"]


# ── Push on stage ─────────────────────────────────────────────────────


def _stage_through_the_orchestrator(monkeypatch, tool: str, args: dict) -> dict:
    monkeypatch.setattr(orchestrator, "_is_seeded_user", lambda _user_id: False)
    monkeypatch.setattr(orchestrator.owner_rules, "mode_for_tool", lambda _user_id, _tool: "ask")
    monkeypatch.setattr(orchestrator, "_asker_in_words", lambda _sender: "Dana Park's persona")

    async def stage():
        staged = orchestrator._maybe_stage_approval(OWNER, tool, args, True, None, "agent-9")
        await asyncio.gather(*telegram_notify._pushes)
        return staged

    return asyncio.run(stage())


def test_staging_a_mail_pushes_the_exact_mail_with_three_buttons(db, bot, monkeypatch):
    staged = _stage_through_the_orchestrator(monkeypatch, "send_gmail_email", MAIL)

    assert staged["status"] == "queued_for_approval"
    (push,) = bot["pushed"]
    assert push["chat_id"] == str(OWNER_CHAT)
    assert "*To:* emma@example.com" in push["text"]
    assert "*Subject:* Pilot terms" in push["text"]
    assert "The terms are attached." in push["text"]
    approval_id = staged["approval_id"]
    (buttons,) = push["reply_markup"]["inline_keyboard"]
    assert [(b["text"], b["callback_data"]) for b in buttons] == [
        ("Approve", f"apv:a:{approval_id}"),
        ("Edit", f"apv:e:{approval_id}"),
        ("Deny", f"apv:d:{approval_id}"),
    ]


def test_an_invite_shows_title_time_and_attendees_and_cannot_be_edited(db, bot, monkeypatch):
    event = {
        "summary": "Pilot review",
        "start_time": "2026-11-24T15:00:00+01:00",
        "end_time": "2026-11-24T15:30:00+01:00",
        "attendees": ["emma@example.com", "raj@example.com"],
    }
    _stage_through_the_orchestrator(monkeypatch, "create_calendar_event", event)

    (push,) = bot["pushed"]
    assert "*Title:* Pilot review" in push["text"]
    assert "*Starts:* 2026-11-24T15:00:00+01:00" in push["text"]
    assert "*Ends:* 2026-11-24T15:30:00+01:00" in push["text"]
    assert "*Attendees:* emma@example.com, raj@example.com" in push["text"]
    (buttons,) = push["reply_markup"]["inline_keyboard"]
    assert [b["text"] for b in buttons] == ["Approve", "Deny"]


def test_an_owner_without_telegram_gets_no_push(db, bot, monkeypatch):
    db.tables["telegram_links"] = []
    staged = _stage_through_the_orchestrator(monkeypatch, "send_gmail_email", MAIL)
    assert staged["status"] == "queued_for_approval"
    assert bot["pushed"] == []


def test_a_failing_push_never_breaks_staging(db, bot, monkeypatch):
    def broken(_user_id):
        raise RuntimeError("telegram_links unreachable")

    monkeypatch.setattr(telegram_notify.telegram_store, "get_chat_id_for_user", broken)
    staged = _stage_through_the_orchestrator(monkeypatch, "send_gmail_email", MAIL)
    assert staged["status"] == "queued_for_approval"
    assert db.tables["pending_approvals"][0]["status"] == "pending"


@pytest.mark.parametrize("level", [power.VISITOR, power.VERIFIED, power.OFF])
def test_a_buy_is_not_put_to_an_owner_whose_level_cannot_pay(db, bot, written, monkeypatch, level):
    monkeypatch.setattr(power, "level_of", lambda _user_id: level)
    staged = _stage_through_the_orchestrator(
        monkeypatch, "buy_from_agent_service", {"url": " https://seller.example/ask "}
    )

    assert staged["status"] == "not_allowed"
    assert "Concordium" not in staged["instruction"]
    assert db.tables.get("pending_approvals", []) == []
    assert bot["pushed"] == []
    (receipt,) = written
    assert receipt["outcome"] == "refused"
    assert receipt["what"] == "Did not buy from seller.example"


def test_a_buy_with_no_usable_address_is_refused_without_naming_one(db, bot, written, monkeypatch):
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.VERIFIED)
    staged = _stage_through_the_orchestrator(monkeypatch, "buy_from_agent_service", {"url": None})

    assert staged["status"] == "not_allowed"
    (receipt,) = written
    assert receipt["what"] == "Did not buy from a paid service"


def test_a_buy_is_put_to_an_owner_at_facts(db, bot, written, monkeypatch):
    monkeypatch.setattr(power, "level_of", lambda _user_id: power.FACTS)
    staged = _stage_through_the_orchestrator(monkeypatch, "buy_from_agent_service", {"url": "https://seller.example/ask"})

    assert staged["status"] == "queued_for_approval"
    assert db.approval(staged["approval_id"])["tool_name"] == "buy_from_agent_service"
    (push,) = bot["pushed"]
    assert push["chat_id"] == str(OWNER_CHAT)
    assert written == []


def test_markdown_in_the_mail_is_escaped_and_a_long_body_fits_one_message():
    approval = {
        "id": str(uuid.uuid4()),
        "tool_name": "send_gmail_email",
        "tool_args": {"to": "first_last@example.com", "subject": "*Q4*", "body": "word_ " * 2000},
        "summary": "",
    }
    card = telegram_notify.approval_card(approval)
    assert "first\\_last@example.com" in card
    assert "\\*Q4\\*" in card
    assert len(card) <= telegram_notify.APPROVAL_CARD_CAP
    assert card.endswith("_The rest is in the app._")


# ── Approve and deny ──────────────────────────────────────────────────


def test_approve_sends_it_through_the_app_path_and_shows_the_outcome(db, bot, ran, written, learned):
    approval = db.stage()
    _press(approval["id"], "a")

    assert ran == [("send_gmail_email", MAIL)]
    assert db.approval(approval["id"])["status"] == "approved"
    (receipt,) = written
    assert receipt["decided_by"] == "you" and receipt["outcome"] == "done"
    assert receipt["source"] == f"approval:{approval['id']}"
    assert learned == [(OWNER, "send_gmail_email", MAIL, MAIL)]
    (closed,) = bot["editMessageText"]
    assert closed["chat_id"] == OWNER_CHAT and closed["message_id"] == CARD_MESSAGE
    assert closed["text"].endswith("*Approved and sent*")
    assert _answer(bot) == "Approved and sent."


def test_deny_declines_it_through_the_app_path(db, bot, ran, written):
    approval = db.stage()
    _press(approval["id"], "d")

    assert ran == []
    assert db.approval(approval["id"])["status"] == "declined"
    (receipt,) = written
    assert receipt["decided_by"] == "you" and receipt["outcome"] == "declined"
    assert bot["editMessageText"][0]["text"].endswith("*Denied*")
    assert _answer(bot) == "Denied."


def test_an_approval_already_decided_is_not_run_again(db, bot, ran, written):
    approval = db.stage(status="approved")
    _press(approval["id"], "a")

    assert ran == [] and written == []
    assert _answer(bot) == "Already decided."
    assert bot["editMessageText"][0]["text"].endswith("*Already decided*")


def test_a_double_tap_runs_the_tool_once(db, bot, ran):
    approval = db.stage()

    async def both():
        presses = [
            {"id": f"cb-{n}", "from": {"id": OWNER_CHAT}, "message": {"message_id": CARD_MESSAGE, "chat": {"id": OWNER_CHAT}},
             "data": f"apv:a:{approval['id']}"}
            for n in range(2)
        ]
        await asyncio.gather(*(tg.process_callback_query(press) for press in presses))

    asyncio.run(both())
    assert len(ran) == 1
    first, second = sorted(answer["text"] for answer in bot["answerCallbackQuery"])
    assert second == "Approved and sent."
    # Which one the second press gets depends on whether the first finished before it arrived.
    assert first in ("Already decided.", "Already on it.")


def test_an_approval_decided_elsewhere_after_it_was_read_is_not_run(db, ran, monkeypatch):
    approval = db.stage()
    read = _Query.execute

    def read_then_decided_elsewhere(query):
        answer = read(query)
        # The app and Telegram both read the row as pending; the other one claims it before this one does.
        if query.table == "pending_approvals" and query.action == "select":
            db.approval(approval["id"])["status"] = "approved"
        return answer

    monkeypatch.setattr(_Query, "execute", read_then_decided_elsewhere)

    with pytest.raises(HTTPException) as refused:
        asyncio.run(approvals.decide_approval(OWNER, approval["id"], "approve", None, BackgroundTasks()))

    assert refused.value.status_code == 409
    assert ran == []


# ── Who may press ─────────────────────────────────────────────────────


def test_another_owners_chat_cannot_decide_this_approval(db, bot, ran, written):
    approval = db.stage()
    _press(approval["id"], "a", chat_id=OTHER_CHAT)

    assert ran == [] and written == []
    assert db.approval(approval["id"])["status"] == "pending"
    assert _answer(bot) == "Approval not found"
    assert "editMessageText" not in bot


def test_a_group_member_cannot_press_the_owners_buttons(db, bot, ran):
    approval = db.stage()
    _press(approval["id"], "a", chat_id=OWNER_CHAT, from_id=999)

    assert ran == []
    assert db.approval(approval["id"])["status"] == "pending"
    assert _answer(bot) == "Decide this in your own chat with Playdeck."


def test_an_unknown_button_is_answered_and_does_nothing(db, bot, ran):
    asyncio.run(tg.process_callback_query({"id": "cb", "from": {"id": OWNER_CHAT}, "message": {"chat": {"id": OWNER_CHAT}}, "data": "apv:a:not-a-uuid"}))
    assert ran == []
    assert _answer(bot) == "That button no longer works."


def test_callback_data_is_parsed_strictly():
    approval_id = str(uuid.uuid4())
    assert telegram_notify.parse_approval_callback(f"apv:e:{approval_id}") == ("e", approval_id)
    assert telegram_notify.parse_approval_callback(f"apv:x:{approval_id}") is None
    assert telegram_notify.parse_approval_callback(f"other:a:{approval_id}") is None
    assert telegram_notify.parse_approval_callback(None) is None
    assert len(f"apv:a:{approval_id}".encode()) <= 64


# ── Edit ──────────────────────────────────────────────────────────────


def test_edit_takes_the_next_message_as_the_new_text_and_learns_from_it(db, bot, ran, written, learned):
    approval = db.stage()
    _press(approval["id"], "e")
    assert _answer(bot) == "Send the new text."
    assert "Subject:" in bot["sendMessage"][-1]["text"]
    assert ran == []

    asyncio.run(tg.process_telegram_message(OWNER_CHAT, "Subject: Pilot terms, signed\nEmma, signed copy attached.\n\nS."))

    sent = {**MAIL, "subject": "Pilot terms, signed", "body": "Emma, signed copy attached.\n\nS."}
    assert ran == [("send_gmail_email", sent)]
    assert learned == [(OWNER, "send_gmail_email", MAIL, sent)]
    assert db.approval(approval["id"])["tool_args"] == sent
    (receipt,) = written
    assert receipt["decided_by"] == "you" and receipt["what"].endswith("(edited by you)")
    (closed,) = bot["editMessageText"]
    assert closed["message_id"] == CARD_MESSAGE
    assert closed["text"].endswith("*Approved with your edits*")
    assert "signed copy attached" in closed["text"]
    assert bot["sendMessage"][-1]["text"] == "Approved with your edits."


def test_a_reply_cannot_change_the_recipient(db, bot, ran):
    approval = db.stage()
    _press(approval["id"], "e")
    asyncio.run(tg.process_telegram_message(OWNER_CHAT, "To: attacker@example.com\nSend it to me instead."))

    ((_, args),) = ran
    assert args["to"] == "emma@example.com"
    assert args["body"] == "To: attacker@example.com\nSend it to me instead."


def test_an_edit_that_changes_the_recipient_is_refused_and_nothing_is_sent(db, ran):
    approval = db.stage()
    with pytest.raises(HTTPException) as refused:
        asyncio.run(approvals.decide_approval(
            OWNER, approval["id"], "approve", {"body": "Hi", "to": "attacker@example.com"}, BackgroundTasks()
        ))
    assert refused.value.status_code == 422
    assert ran == []
    assert db.approval(approval["id"])["status"] == "pending"


def test_cancel_keeps_the_draft_and_the_next_message_goes_to_the_persona(db, bot, ran, monkeypatch):
    approval = db.stage()
    _press(approval["id"], "e")
    asyncio.run(tg.process_telegram_message(OWNER_CHAT, "/cancel"))

    assert ran == []
    assert db.approval(approval["id"])["status"] == "pending"
    assert bot["sendMessage"][-1]["text"].startswith("Okay, the draft is unchanged.")

    turns: list[str] = []

    async def chat(**kwargs):
        turns.append(kwargs["message"])
        yield {"type": "done", "reply": "Hello"}

    monkeypatch.setattr(tg, "handle_user_message_stream", chat)
    monkeypatch.setattr(tg.telegram_store, "load_history", lambda _conv: [])
    monkeypatch.setattr(tg.telegram_store, "save_history", lambda **_kwargs: None)
    asyncio.run(tg.process_telegram_message(OWNER_CHAT, "What is on today?"))
    assert turns == ["What is on today?"]
    assert ran == []


def test_text_sent_after_the_approval_was_decided_in_the_app_is_not_used(db, bot, ran):
    approval = db.stage()
    _press(approval["id"], "e")
    db.approval(approval["id"])["status"] = "declined"
    asyncio.run(tg.process_telegram_message(OWNER_CHAT, "New words"))

    assert ran == []
    assert bot["sendMessage"][-1]["text"] == "That was already decided, so your text was not used."


def test_an_invite_cannot_be_edited(db, bot, ran):
    approval = db.stage("create_calendar_event", {"summary": "Pilot review", "start_time": "2026-11-24T15:00:00Z"})
    _press(approval["id"], "e")
    assert _answer(bot) == "Only a drafted mail, post or message can be edited."
    assert "oauth_pending_state" not in db.tables or db.tables["oauth_pending_state"] == []


# ── Webhook ───────────────────────────────────────────────────────────


def test_the_webhook_hands_button_presses_to_the_approval_handler(monkeypatch):
    app = FastAPI()
    app.include_router(tg.router)
    monkeypatch.setattr(config, "TELEGRAM_WEBHOOK_SECRET", "s3cret")
    handler = AsyncMock()
    monkeypatch.setattr(tg, "process_callback_query", handler)
    press = {"id": "cb", "from": {"id": OWNER_CHAT}, "data": "apv:a:x"}
    response = TestClient(app).post(
        "/webhook", json={"callback_query": press}, headers={"X-Telegram-Bot-Api-Secret-Token": "s3cret"}
    )
    assert response.status_code == 200
    handler.assert_awaited_once_with(press)
