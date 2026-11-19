"""App tokens are encrypted before they are stored, and bound to the row they belong to."""

import pytest

import config
from services import token_crypto, token_store

KEY = "ab" * 32
USER, OTHER_USER = "u-alex", "u-jordan"


@pytest.fixture
def key(monkeypatch):
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", KEY)


def _seal(value, user_id=USER, provider="google", field="access_token"):
    return token_crypto.encrypt(value, user_id=user_id, provider=provider, field=field)


def _open(stored, user_id=USER, provider="google", field="access_token"):
    return token_crypto.decrypt(stored, user_id=user_id, provider=provider, field=field)


def test_a_token_is_stored_unreadable_and_comes_back_whole(key):
    stored = _seal("ya29.a-google-token")
    assert stored.startswith(token_crypto.PREFIX)
    assert "ya29" not in stored
    assert _open(stored) == "ya29.a-google-token"


def test_the_same_token_is_stored_differently_each_time(key):
    assert _seal("ya29.a-google-token") != _seal("ya29.a-google-token")


@pytest.mark.parametrize("moved", [{"user_id": OTHER_USER}, {"provider": "github"}, {"field": "refresh_token"}])
def test_a_token_moved_to_another_row_or_column_does_not_open(key, moved):
    stored = _seal("ya29.a-google-token")
    with pytest.raises(token_crypto.TokenUnreadable):
        _open(stored, **moved)


def test_a_changed_value_does_not_open(key):
    stored = _seal("ya29.a-google-token")
    changed = stored[:-4] + ("AAAA" if not stored.endswith("AAAA") else "BBBB")
    with pytest.raises(token_crypto.TokenUnreadable):
        _open(changed)
    with pytest.raises(token_crypto.TokenUnreadable):
        _open(token_crypto.PREFIX + "not base64 !!")


def test_another_key_does_not_open_it(key, monkeypatch):
    stored = _seal("ya29.a-google-token")
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "cd" * 32)
    with pytest.raises(token_crypto.TokenUnreadable):
        _open(stored)


def test_a_token_stored_before_encryption_is_still_read(key):
    assert _open("ya29.stored-in-the-clear") == "ya29.stored-in-the-clear"
    assert _open(None) is None


def test_without_a_key_nothing_is_encrypted_and_nothing_encrypted_can_be_read(key, monkeypatch):
    stored = _seal("ya29.a-google-token")
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "")
    assert token_crypto.enabled() is False
    assert _seal("ya29.a-google-token") == "ya29.a-google-token"
    with pytest.raises(token_crypto.TokenUnreadable):
        _open(stored)


@pytest.mark.parametrize("bad", ["not-hex", "abcd", "ab" * 31, "ab" * 33])
def test_a_key_that_is_not_a_key_is_refused_out_loud(monkeypatch, bad):
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", bad)
    with pytest.raises(token_crypto.TokenKeyError):
        token_crypto.enabled()


def test_nothing_and_the_empty_string_stay_as_they_are(key):
    assert _seal(None) is None
    assert _seal("") == ""


# ── The store ─────────────────────────────────────────────────────────


class _Table:
    """The api_tokens table, as much of it as the store uses."""

    def __init__(self):
        self.rows: list[dict] = []
        self._filters: list = []
        self._changes: dict | None = None

    def upsert(self, row, on_conflict=None):
        self.rows = [kept for kept in self.rows if (kept["user_id"], kept["provider"]) != (row["user_id"], row["provider"])] + [dict(row)]
        return self

    def select(self, _columns):
        self._filters, self._changes = [], None
        return self

    def update(self, changes):
        self._filters, self._changes = [], changes
        return self

    def eq(self, column, value):
        self._filters.append((column, value))
        return self

    def maybe_single(self):
        self._single = True
        return self

    def execute(self):
        found = [row for row in self.rows if all(row.get(column) == value for column, value in self._filters)]
        if self._changes is not None:
            for row in found:
                row.update(self._changes)
            self._changes = None
        single = getattr(self, "_single", False)
        self._single = False
        return type("Result", (), {"data": (found[0] if found else None) if single else found})()


@pytest.fixture
def table(monkeypatch):
    stored = _Table()
    monkeypatch.setattr(token_store, "_sb", lambda: type("Database", (), {"table": lambda self, name: stored})())
    return stored


ANSWER = {"access_token": "ya29.access", "refresh_token": "1//refresh", "id_token": "eyJ.id", "expires_in": 3600, "scope": "calendar", "username": "alex"}


def test_tokens_reach_the_database_encrypted_and_come_back_whole(key, table):
    token_store.save_tokens(USER, "google", dict(ANSWER))

    [row] = table.rows
    assert row["access_token"].startswith(token_crypto.PREFIX) and row["refresh_token"].startswith(token_crypto.PREFIX)
    # Nothing secret is left anywhere in the row in the clear.
    assert "ya29" not in str(row) and "1//refresh" not in str(row) and "eyJ.id" not in str(row)
    # What the app shows about a connection is still there.
    assert row["raw_data"] == {"expires_in": 3600, "scope": "calendar", "username": "alex"}

    tokens = token_store.get_tokens(USER, "google")
    assert (tokens["access_token"], tokens["refresh_token"], tokens["scope"]) == ("ya29.access", "1//refresh", "calendar")


def test_without_a_key_tokens_are_stored_as_before_but_never_twice(table, monkeypatch):
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "")
    token_store.save_tokens(USER, "google", dict(ANSWER))
    [row] = table.rows
    assert row["access_token"] == "ya29.access"
    assert "access_token" not in row["raw_data"] and "refresh_token" not in row["raw_data"]
    assert token_store.get_tokens(USER, "google")["access_token"] == "ya29.access"


def test_a_token_that_cannot_be_read_counts_as_not_connected(key, table, monkeypatch, caplog):
    token_store.save_tokens(USER, "google", dict(ANSWER))
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "cd" * 32)
    assert token_store.get_tokens(USER, "google") is None
    assert "cannot be read" in caplog.text
    assert "ya29" not in caplog.text


def test_an_answer_with_no_token_is_refused_without_repeating_what_it_held(key, table):
    with pytest.raises(ValueError) as raised:
        token_store.save_tokens(USER, "google", {"refresh_token": "1//refresh", "error": "invalid_grant"})
    assert "1//refresh" not in str(raised.value)
    assert "refresh_token" in str(raised.value)
    assert table.rows == []


def test_tokens_stored_before_the_key_are_encrypted_in_place(table, monkeypatch):
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "")
    token_store.save_tokens(USER, "google", dict(ANSWER))
    # A row as the older code wrote it: tokens in the clear, and a second copy of them in raw_data.
    table.rows.append({"user_id": OTHER_USER, "provider": "github", "access_token": "gho_clear", "refresh_token": None, "raw_data": {"access_token": "gho_clear", "username": "jordan"}})
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", KEY)

    assert token_store.encrypt_stored_tokens() == 2
    assert "ya29" not in str(table.rows) and "gho_clear" not in str(table.rows)
    assert token_store.get_tokens(USER, "google")["refresh_token"] == "1//refresh"
    assert token_store.get_tokens(OTHER_USER, "github")["access_token"] == "gho_clear"
    assert [row["raw_data"] for row in table.rows if row["provider"] == "github"] == [{"username": "jordan"}]
    # A second run finds nothing left to do.
    assert token_store.encrypt_stored_tokens() == 0


def test_encrypting_what_is_stored_needs_a_key(table, monkeypatch):
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "")
    with pytest.raises(RuntimeError):
        token_store.encrypt_stored_tokens()
