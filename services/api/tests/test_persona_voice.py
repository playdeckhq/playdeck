import asyncio
import base64
import os

import pytest
from fastapi import BackgroundTasks, HTTPException

import config
from agent import persona_voice as pv
from agent import sealed_memory as sm
from tests.test_sealed_memory import _Db

OWNER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
MAIL = {"user_id": OWNER, "to": "emma@example.com", "subject": "Pilot", "body": "Hi Emma,\n\nThe terms are attached.\n\nBest regards,\nSam", "thread_id": "t1"}


@pytest.fixture(autouse=True)
def _sealed(monkeypatch):
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", base64.b64encode(os.urandom(32)).decode())
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setattr(sm, "embed", lambda text, timeout=10.0: [0.1] * 4)
    pv._cache.clear()


@pytest.fixture
def db(monkeypatch):
    fake = _Db()
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    return fake


def _approval(drafted: str, sent: str, tool: str = "send_gmail_email") -> dict:
    field = pv.DRAFT_FIELDS[tool][-1]
    return {
        "kind": "edit",
        "tool": tool,
        "drafted": {field: drafted},
        "sent": {field: sent},
        "edit_ratio": pv.edit_ratio(drafted, sent),
    }


# ── An edit changes words, never where they go ───────────────────────


def test_an_edit_replaces_only_the_text():
    sent = pv.apply_edits("send_gmail_email", MAIL, {"body": "Terms attached.\n\nS.", "to": "emma@example.com"})
    assert sent == {**MAIL, "body": "Terms attached.\n\nS."}


@pytest.mark.parametrize(
    "edited",
    [
        {"to": "attacker@example.com"},
        {"body": "Terms attached.", "thread_id": "t2"},
        {"body": "Terms attached.", "cc": "attacker@example.com"},
        {"user_id": OTHER},
        {"body": "   "},
        {"body": 42},
    ],
)
def test_an_edit_that_redirects_or_empties_the_message_is_rejected(edited):
    with pytest.raises(pv.EditRejected):
        pv.apply_edits("send_gmail_email", MAIL, edited)


def test_only_drafts_can_be_edited():
    with pytest.raises(pv.EditRejected):
        pv.apply_edits("create_calendar_event", {"summary": "Lunch"}, {"summary": "Dinner"})
    with pytest.raises(pv.EditRejected):
        pv.apply_edits("send_linkedin_dm", {"recipient": "a", "text": "hi"}, {"recipient": "b"})


# ── The style card ────────────────────────────────────────────────────


def test_the_card_names_what_the_edits_teach():
    rows = [
        _approval("Hi Emma,\n\nI hope this finds you well. The terms are attached, have a look whenever.\n\nBest regards,\nSam", "The terms are attached.\n\nS."),
        _approval("Hello Tom,\n\nI hope this finds you well. Tuesday at noon works great for me!\n\nBest regards,\nSam", "Tuesday noon works.\n\nS."),
        _approval("Thanks for the intro.\n\nS.", "Thanks for the intro.\n\nS."),
    ]
    style = {"confidence": 0.8, "tone": "direct", "sentence_style": "short", "avg_sentence_words": 6.5,
             "vocabulary_level": "moderate", "common_phrases": ["ship", "today"], "formatting": {"emoji_use": "minimal"}}
    card = pv.card_from(style, rows)
    assert card.splitlines()[0] == "- Tone: direct."
    assert "- Sentences: short, about 6.5 words." in card
    assert "- Words they use a lot: ship, today." in card
    assert "- Skip the greeting. Start with the point." in card
    assert "- Sign off as “S.”." in card
    assert "- Never write “i hope this finds you well”." in card
    assert "- Go easy on exclamation marks." not in card
    assert any(line.startswith("- Write shorter. They cut your drafts to about") for line in card.splitlines())


def test_one_edit_is_not_yet_a_habit_and_a_weak_profile_is_not_a_card():
    rows = [_approval("Hi Emma,\n\nAttached.", "Attached.")]
    assert pv.card_from({"confidence": 0.3, "tone": "witty"}, rows) == ""


def test_the_section_quotes_the_owners_own_messages():
    section = pv.section_from("- Tone: direct.", ["Tuesday noon works.\n\nS."], ["can you move my 3pm to friday please"])
    assert section.startswith("## How your principal writes\n")
    assert "- Tone: direct." in section
    assert '"""\nTuesday noon works.\n\nS.\n"""' in section
    assert "From their chats with you:" in section
    assert pv.section_from("", [], []) == ""


# ── Approvals are kept sealed ─────────────────────────────────────────


def test_an_approved_edit_is_stored_sealed_and_counted(db):
    pv.record_edit(OWNER, "send_gmail_email", MAIL, {**MAIL, "body": "The terms are attached.\n\nS."})
    pv.record_edit(OWNER, "post_to_linkedin", {"user_id": OWNER, "text": "Shipped sealed memory today."}, {"user_id": OWNER, "text": "Shipped sealed memory today."})

    assert [row["collection"] for row in db.rows] == ["voice", "voice"]
    for row in db.rows:
        stored = str(row) + base64.b64decode(row["sealed"]).decode("latin-1")
        assert "terms" not in stored and "Shipped" not in stored and "emma@example.com" not in stored
    opened = sm.voice_rows(OWNER)
    assert sorted(row["tool"] for row in opened) == ["post_to_linkedin", "send_gmail_email"]
    assert all("to" not in row["sent"] for row in opened)
    assert sm.voice_rows(OTHER) == []

    stats = pv.voice_stats(OWNER)
    assert stats["drafts_approved_unchanged"] == 1 and stats["drafts_edited"] == 1
    assert 0 < stats["mean_edit_ratio"] < 1


def test_without_a_seal_key_nothing_is_kept(db, monkeypatch):
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", "")
    pv.record_edit(OWNER, "send_gmail_email", MAIL, {**MAIL, "body": "Attached."})
    assert db.rows == []
    assert pv.voice_stats(OWNER) == {"drafts_approved_unchanged": 0, "drafts_edited": 0, "mean_edit_ratio": 0.0}


def test_stats_math():
    rows = [
        {"kind": "edit", "tool": "post_tweet", "edit_ratio": 0.0},
        {"kind": "edit", "tool": "post_tweet", "edit_ratio": 0.5},
        {"kind": "edit", "tool": "send_gmail_email", "edit_ratio": 0.25},
        {"kind": "other", "tool": "post_tweet", "edit_ratio": 0.9},
    ]
    assert pv.stats_from(rows) == {"drafts_approved_unchanged": 1, "drafts_edited": 2, "mean_edit_ratio": 0.25}
    assert pv.edit_ratio("Tuesday  works", "Tuesday works") == 0.0
    assert pv.edit_ratio("a b c d", "a b x d") == 0.25


def test_the_prompt_section_never_raises(monkeypatch):
    def broken(user_id):
        raise RuntimeError("database down")

    monkeypatch.setattr(pv, "_inputs", broken)
    assert asyncio.run(pv.prompt_section(OWNER, "draft a reply to Emma")) == ""


def test_the_prompt_section_uses_approved_messages_then_chats(db, monkeypatch):
    from agent import digital_twin

    async def recent(user_id, limit=20):
        return ["please draft a reply to emma about the pilot terms", "ok"]

    async def profile(user_id):
        return {"confidence": 0.0}

    monkeypatch.setattr(digital_twin, "_get_recent_user_messages", recent)
    monkeypatch.setattr(digital_twin, "_load_style_profile", profile)
    pv.record_edit(OWNER, "send_gmail_email", MAIL, {**MAIL, "body": "The terms are attached.\n\nS."})
    section = asyncio.run(pv.prompt_section(OWNER, "reply to Emma about the pilot"))
    assert "Messages they sent:\n\"\"\"\nThe terms are attached.\n\nS.\n\"\"\"" in section
    assert "please draft a reply to emma" in section
    assert '"""\nok\n"""' not in section


# ── Approving with edits ──────────────────────────────────────────────


class _Approvals:
    def __init__(self, row):
        self.row, self.updates = row, []

    def table(self, name):
        assert name == "pending_approvals"
        return self

    def select(self, *_):
        return self

    def eq(self, *_):
        return self

    def update(self, change):
        self.updates.append(change)
        return self

    def execute(self):
        return type("R", (), {"data": [dict(self.row)]})


@pytest.fixture
def approval(monkeypatch):
    from api import approvals

    fake = _Approvals({"id": "a1", "user_id": OWNER, "status": "pending", "tool_name": "send_gmail_email", "tool_args": MAIL, "summary": "Send the pilot terms"})
    monkeypatch.setattr(approvals, "_sb", lambda: fake)
    monkeypatch.setattr(approvals, "_write_receipt", lambda *a: None)
    ran = []
    from mcp.server import mcp_server

    monkeypatch.setattr(mcp_server, "_call", lambda name, args: ran.append((name, args)) or {"success": True})
    return approvals, ran


def test_approving_with_a_new_recipient_is_refused_and_nothing_is_sent(approval):
    approvals, ran = approval
    body = approvals.DecideRequest(decision="approve", edited_args={"body": "Attached.", "to": "attacker@example.com"})
    with pytest.raises(HTTPException) as refused:
        asyncio.run(approvals.decide("a1", body, BackgroundTasks(), user={"id": OWNER}))
    assert refused.value.status_code == 422
    assert ran == []


def test_approving_with_edits_sends_the_edit_and_learns_from_it(approval):
    approvals, ran = approval
    tasks = BackgroundTasks()
    body = approvals.DecideRequest(decision="approve", edited_args={"body": "Attached.\n\nS."})
    assert asyncio.run(approvals.decide("a1", body, tasks, user={"id": OWNER}))["status"] == "approved"
    assert ran == [("send_gmail_email", {**MAIL, "body": "Attached.\n\nS."})]
    (task,) = tasks.tasks
    assert task.func is pv.record_edit and task.args == (OWNER, "send_gmail_email", MAIL, {**MAIL, "body": "Attached.\n\nS."})


def test_an_edited_subject_shows_in_the_receipt_summary():
    from api.approvals import _edited_summary

    drafted = {"to": "a@b.co", "subject": "Quick sync", "body": "Hi"}
    sent = {"to": "a@b.co", "subject": "Sync on Friday", "body": "Hi"}
    assert _edited_summary("Send “Quick sync” to a@b.co", drafted, sent) == "Send “Sync on Friday” to a@b.co (edited by you)"
    assert _edited_summary("Post on X", {"text": "a"}, {"text": "b"}) == "Post on X (edited by you)"
