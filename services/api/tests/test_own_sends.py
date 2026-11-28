"""The owner's own sends are shown first by default, and sent at once only when the owner chose that."""

from types import SimpleNamespace

import pytest

import config
from agent import orchestrator, own_sends

USER = "11111111-2222-3333-4444-555555555555"


class _Table:
    def __init__(self, db, name):
        self.db, self.name, self.filters, self.patch, self.row = db, name, {}, None, None

    def select(self, *_a, **_k):
        return self

    def eq(self, key, value):
        self.filters[key] = value
        return self

    def limit(self, _n):
        return self

    def insert(self, row):
        self.row = row
        return self

    def update(self, patch):
        self.patch = patch
        return self

    def execute(self):
        if self.row is not None:
            if self.db.fail_insert:
                raise RuntimeError("database down")
            self.db.inserted.append(self.row)
            return SimpleNamespace(data=[{"id": "approval-1", **self.row}])
        if self.patch is not None:
            self.db.profile = self.patch["profile"]
            return SimpleNamespace(data=[])
        return SimpleNamespace(data=[{"profile": self.db.profile}] if self.db.profile is not None else [])


class _Db:
    def __init__(self, profile):
        self.profile, self.inserted, self.fail_insert = profile, [], False

    def table(self, name):
        return _Table(self, name)


@pytest.fixture
def db(monkeypatch):
    fake = _Db({"rules": {"mail": "ask"}})
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    monkeypatch.setattr(orchestrator, "_is_seeded_user", lambda _u: False)
    monkeypatch.setattr(orchestrator, "_ping_telegram_approval", lambda *_a: None)
    monkeypatch.setattr(orchestrator, "_thread_id_from_conv", lambda _c: None)
    return fake


MAIL = {"to": "me@example.com", "subject": "Hello", "body": "Two lines."}


def test_owner_mail_is_shown_first_by_default(db):
    staged = orchestrator._maybe_stage_approval(USER, "send_gmail_email", MAIL, False, "c1", None)
    assert staged["status"] == "queued_for_approval"
    assert db.inserted[0]["summary"] == "Send mail to me@example.com: “Hello”"
    assert db.inserted[0]["tool_args"] == MAIL


def test_owner_who_chose_send_at_once_is_not_stopped(db):
    own_sends.save(USER, own_sends.SEND)
    assert orchestrator._maybe_stage_approval(USER, "send_gmail_email", MAIL, False, "c1", None) is None
    assert db.inserted == []


def test_saving_keeps_the_rules(db):
    own_sends.save(USER, own_sends.SEND)
    assert db.profile == {"rules": {"mail": "ask"}, "own_sends": "send"}


def test_tools_that_do_not_speak_for_the_owner_run(db):
    assert orchestrator._maybe_stage_approval(USER, "list_calendar_events", {}, False, "c1", None) is None


def test_staging_failure_sends_nothing(db):
    db.fail_insert = True
    staged = orchestrator._maybe_stage_approval(USER, "send_gmail_email", MAIL, False, "c1", None)
    assert staged["status"] == "error"


def test_unreadable_setting_shows_first(monkeypatch):
    def broken():
        raise RuntimeError("down")

    monkeypatch.setattr(config, "get_supabase", broken)
    assert own_sends.mode(USER) == own_sends.SHOW


def test_bad_mode_rejected(db):
    with pytest.raises(ValueError):
        own_sends.save(USER, "sometimes")
