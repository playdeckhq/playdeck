"""What the persona learned from its owner: vault sealing, facts with their source and Correct, stored lessons with
Keep and Remove, and the Learned API."""

import asyncio
import base64
import os
from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import config
from agent import persona_voice as pv
from agent import receipts
from agent import sealed_memory as sm
from api import learned
from api.auth import get_current_user
from services import vault_client

OWNER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"


# ── Fakes: a database of several tables, a vault, Mem0 ───────────────


class _Result:
    def __init__(self, data):
        self.data = data


class _MissingTable(Exception):
    code = "PGRST205"


class _Query:
    def __init__(self, db, name):
        self.db, self.name = db, name
        self.where: list = []
        self.op, self.payload, self.ignore_duplicates = "select", None, False

    def select(self, *_):
        self.op = "select"
        return self

    def eq(self, key, value):
        self.where.append(lambda row: row.get(key) == value)
        return self

    def like(self, key, pattern):
        prefix = pattern.rstrip("%")
        self.where.append(lambda row: str(row.get(key) or "").startswith(prefix))
        return self

    def gte(self, key, value):
        self.where.append(lambda row: str(row.get(key) or "") >= value)
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_):
        return self

    def insert(self, rows):
        self.op, self.payload = "insert", rows if isinstance(rows, list) else [rows]
        return self

    def upsert(self, rows, on_conflict="id", ignore_duplicates=False):
        self.op, self.payload = "upsert", rows if isinstance(rows, list) else [rows]
        self.on_conflict, self.ignore_duplicates = on_conflict, ignore_duplicates
        return self

    def update(self, change):
        self.op, self.payload = "update", change
        return self

    def delete(self):
        self.op = "delete"
        return self

    def _rows(self):
        if self.name in self.db.missing:
            raise _MissingTable(f"no table {self.name}")
        return self.db.tables.setdefault(self.name, [])

    def _hits(self):
        return [row for row in self._rows() if all(test(row) for test in self.where)]

    def execute(self):
        rows = self._rows()
        if self.op == "insert":
            for row in self.payload:
                if self.name == "persona_lessons" and any(
                    r["user_id"] == row["user_id"] and r["rule"] == row["rule"] for r in rows
                ):
                    error = Exception("duplicate")
                    error.code = "23505"
                    raise error
                rows.append(self.db.stamped(row))
            return _Result(self.payload)
        if self.op == "upsert":
            key = getattr(self, "on_conflict", "id")
            for row in self.payload:
                if any(r[key] == row[key] for r in rows):
                    if self.ignore_duplicates:
                        continue
                    rows[:] = [r for r in rows if r[key] != row[key]]
                rows.append(self.db.stamped(row))
            return _Result(self.payload)
        if self.op == "update":
            for row in self._hits():
                row.update(self.payload)
            return _Result([])
        if self.op == "delete":
            hits = self._hits()
            rows[:] = [row for row in rows if row not in hits]
            return _Result([])
        return _Result([dict(row) for row in self._hits()])


class _Db:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.missing: set[str] = set()

    def table(self, name):
        return _Query(self, name)

    @staticmethod
    def stamped(row):
        """A stored row, with the updated_at the database sets by default."""
        return {"updated_at": datetime.now(timezone.utc).isoformat(), **row}

    def rows(self, name, collection=None):
        return [r for r in self.tables.get(name, []) if collection is None or r.get("collection") == collection]

    def rpc(self, name, args):
        hits = [
            r for r in self.tables.get("persona_memory_vectors", [])
            if r["user_id"] == args["match_user"] and r["collection"] == args["match_collection"]
        ]
        return type("Q", (), {"execute": lambda self: _Result([{"id": r["id"], "sealed": r["sealed"], "similarity": 0.9} for r in hits])})()


class _Vault:
    """A vault that seals with a key nobody outside it holds. `up` switches it on and off."""

    def __init__(self):
        self.up = True
        # The owner pressed stop: the vault answers 410 for this persona from then on.
        self.wiped = False
        self._key = os.urandom(32)
        self.opened = 0

    def _answer(self):
        if not self.up:
            raise vault_client.VaultUnavailable("the vault did not answer")
        if self.wiped:
            raise vault_client.VaultWiped("the vault refused: this persona was switched off")

    def seal(self, persona, plaintext: bytes) -> bytes:
        self._answer()
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        nonce = os.urandom(12)
        return nonce + AESGCM(self._key).encrypt(nonce, plaintext, persona.encode())

    def open(self, persona, sealed: bytes) -> bytes:
        self._answer()
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        self.opened += 1
        return AESGCM(self._key).decrypt(sealed[:12], sealed[12:], persona.encode())


class _Engine:
    """Mem0's calls that sealed memory makes, on the sealed store, without a model."""

    def __init__(self):
        self.store = sm.SealedVectorStore()

    def add(self, text, user_id, infer=True, metadata=None):
        if isinstance(text, list):
            text = " ".join(message["content"] for message in text if message["role"] == "user")
        row_id = os.urandom(16).hex()
        row_id = f"{row_id[:8]}-{row_id[8:12]}-{row_id[12:16]}-{row_id[16:20]}-{row_id[20:32]}"
        payload = {"data": text, "user_id": user_id, "created_at": datetime.now(timezone.utc).isoformat(), **(metadata or {})}
        self.store.insert([[0.1] * 4], [payload], [row_id])
        return {"results": [{"id": row_id, "memory": text, "event": "ADD"}]}

    def _item(self, row):
        payload = dict(row.payload or {})
        memory, owner, created = payload.pop("data", ""), payload.pop("user_id", None), payload.pop("created_at", None)
        return {"id": row.id, "memory": memory, "user_id": owner, "created_at": created, "metadata": payload}

    def get(self, memory_id):
        row = self.store.get(memory_id)
        return self._item(row) if row else None

    def get_all(self, filters, top_k=100):
        return {"results": [self._item(row) for row in self.store.list(filters=filters, top_k=top_k)[0]]}

    def delete(self, memory_id):
        self.store.delete(memory_id)


@pytest.fixture
def db(monkeypatch):
    fake = _Db()
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    return fake


@pytest.fixture
def vault(monkeypatch):
    fake = _Vault()
    # vault_client's own class once lane A's change is in; the same shape until then.
    wiped = getattr(vault_client, "VaultWiped", None) or type("VaultWiped", (vault_client.VaultUnavailable,), {})
    monkeypatch.setattr(vault_client, "VaultWiped", wiped, raising=False)
    monkeypatch.setattr(vault_client, "configured", lambda: True)
    monkeypatch.setattr(vault_client, "memory_seal", fake.seal, raising=False)
    monkeypatch.setattr(vault_client, "memory_open", fake.open, raising=False)
    return fake


@pytest.fixture(autouse=True)
def _sealed(monkeypatch):
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", base64.b64encode(os.urandom(32)).decode())
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setattr(vault_client, "configured", lambda: False)
    monkeypatch.setattr(sm, "embed", lambda text, timeout=10.0: [0.1] * 4)
    monkeypatch.setattr(sm, "_vault_keys", {})
    monkeypatch.setattr(sm, "_wipes_logged", set())
    monkeypatch.setattr(sm, "_resealing", set())
    # Moving rows to the vault runs at once here, so a test sees the result of the read that queued it.
    monkeypatch.setattr(sm, "_resealer", type("Now", (), {"submit": staticmethod(lambda fn, *args: fn(*args))})())
    pv._cache.clear()


@pytest.fixture
def written(monkeypatch):
    rows: list[dict] = []
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: rows.append({"user_id": user_id, **fields}))
    return rows


@pytest.fixture
def engine(monkeypatch, db):
    fake = _Engine()
    monkeypatch.setattr(sm, "engine", lambda: fake)
    return fake


def _drop_cached_vault_keys():
    sm._vault_keys.clear()


# ── Sealing moves to the vault, and never loses a row ────────────────


def test_with_the_vault_up_rows_are_sealed_under_a_key_only_the_vault_opens(db, vault):
    sealed = sm.seal(OWNER, "memories", "row-1", {"data": "Prefers mornings", "sealed_by": "vault"})
    assert sealed.startswith("vault:") and sm.sealed_by(sealed) == "vault"
    assert sm.unseal(OWNER, "memories", "row-1", sealed) == {"data": "Prefers mornings"}
    # What the database keeps is the key as the vault sealed it, never the key itself.
    (key_row,) = db.rows("persona_memory_keys")
    assert base64.b64decode(key_row["wrapped"]) != sm._vault_key(OWNER)
    # The server key opens none of it.
    with pytest.raises(Exception):
        sm.unseal(OWNER, "memories", "row-1", sealed.removeprefix("vault:"))
    # One owner's vault-held key opens nothing of another's.
    with pytest.raises(Exception):
        sm.unseal(OTHER, "memories", "row-1", sealed)


def test_the_vault_opens_an_owners_key_once_per_while(db, vault):
    for n in range(5):
        sm.unseal(OWNER, "memories", f"r{n}", sm.seal(OWNER, "memories", f"r{n}", {"n": n}))
    assert vault.opened == 1


def test_with_the_vault_down_memory_keeps_working_on_the_server_key_and_moves_later(db, vault):
    vault.up = False
    store = sm.SealedVectorStore()
    store.insert([[0.1] * 4], [{"data": "Lives in Lisbon", "user_id": OWNER}], ["m1"])
    (row,) = db.rows("persona_memory_vectors")
    assert sm.sealed_by(row["sealed"]) == "server"
    assert store.get("m1").payload["sealed_by"] == "server"

    vault.up = True
    _drop_cached_vault_keys()
    # The first read with the vault up says honestly how the row was sealed, and moves it.
    assert store.get("m1").payload["sealed_by"] == "server"
    assert sm.sealed_by(db.rows("persona_memory_vectors")[0]["sealed"]) == "vault"
    assert store.get("m1").payload == {"data": "Lives in Lisbon", "user_id": OWNER, "sealed_by": "vault"}


def test_rows_the_vault_sealed_wait_while_it_is_down_and_are_never_dropped(db, vault):
    store = sm.SealedVectorStore()
    store.insert([[0.1] * 4], [{"data": "Allergic to peanuts", "user_id": OWNER}], ["m1"])
    vault.up = False
    _drop_cached_vault_keys()
    assert store.list(filters={"user_id": OWNER})[0] == []
    assert store.search("food", [0.1] * 4, filters={"user_id": OWNER}) == []
    with pytest.raises(sm.VaultLocked):
        store.get("m1")
    assert len(db.rows("persona_memory_vectors")) == 1

    vault.up = True
    _drop_cached_vault_keys()
    assert [row.payload["data"] for row in store.list(filters={"user_id": OWNER})[0]] == ["Allergic to peanuts"]


def test_a_move_to_the_vault_never_overwrites_a_newer_write(db, vault):
    vault.up = False
    store = sm.SealedVectorStore()
    store.insert([[0.1] * 4], [{"data": "Old", "user_id": OWNER}], ["m1"])
    old = db.rows("persona_memory_vectors")[0]["sealed"]
    store.update("m1", payload={"data": "New", "user_id": OWNER})
    vault.up = True
    _drop_cached_vault_keys()
    sm._reseal(OWNER, "memories", "m1", old, {"data": "Old", "user_id": OWNER})
    assert store.get("m1").payload["data"] == "New"


def test_after_a_wipe_memory_is_off_not_moved_to_the_server_key(db, vault, engine, written, caplog):
    store = sm.SealedVectorStore()
    store.insert([[0.1] * 4], [{"data": "Allergic to peanuts", "user_id": OWNER}], ["m1"])
    vault.up = False
    _drop_cached_vault_keys()
    store.insert([[0.1] * 4], [{"data": "Lives in Lisbon", "user_id": OWNER}], ["m2"])
    kept = [dict(row) for row in db.rows("persona_memory_vectors")]

    vault.up, vault.wiped = True, True
    _drop_cached_vault_keys()

    # Nothing new is kept, under any key.
    with pytest.raises(sm.MemoryWiped):
        sm.seal(OWNER, "memories", "m3", {"data": "x"})
    asyncio.run(sm.remember_chat_later(OWNER, "I moved to Porto.", "Noted.", "c1"))
    assert db.rows("persona_memory_vectors") == kept
    # Nothing kept is opened, not even a row still on the server key; nothing is deleted either.
    assert store.list(filters={"user_id": OWNER})[0] == []
    assert sm.everything(OWNER) == []
    assert asyncio.run(sm.prompt_section_for(OWNER, "food")) == ""
    assert not sm.vault_holds_key(OWNER) and sm.memory_wiped(OWNER)
    # The persona keeps working, and the wipe is logged once, not on every turn.
    for _ in range(3):
        _drop_cached_vault_keys()
        asyncio.run(sm.remember_chat_later(OWNER, "I moved to Porto.", "Noted.", "c1"))
    assert sum("wiped their persona" in record.getMessage() for record in caplog.records) == 1
    assert not any(record.levelname == "ERROR" for record in caplog.records)

    # A vault that is merely down still falls back to the server key: only a wipe turns memory off.
    vault.up, vault.wiped = False, False
    _drop_cached_vault_keys()
    assert sm.sealed_by(sm.seal(OWNER, "memories", "m4", {"data": "y"})) == "server"


def test_a_wipe_forgets_for_good_even_if_the_vault_opens_again(db, vault):
    store = sm.SealedVectorStore()
    store.insert([[0.1] * 4], [{"data": "Allergic to peanuts", "user_id": OWNER}], ["m1"])
    assert db.rows("persona_memory_keys")

    assert sm.forget_vault_key(OWNER)

    assert db.rows("persona_memory_keys") == []
    # The vault opens this persona again: a fresh key is made, and the row sealed before the wipe never opens.
    assert store.list(filters={"user_id": OWNER})[0] == []
    assert len(db.rows("persona_memory_keys")) == 1
    assert len(db.rows("persona_memory_vectors")) == 1


def test_a_wipe_that_reached_the_vault_another_way_deletes_the_key_on_next_touch(db, vault):
    sm.seal(OWNER, "memories", "m1", {"data": "x"})
    vault.wiped = True
    _drop_cached_vault_keys()
    assert sm.memory_wiped(OWNER)
    assert db.rows("persona_memory_keys") == []


def test_an_edited_approval_after_a_wipe_keeps_nothing(db, vault, written):
    vault.wiped = True
    mail = {"user_id": OWNER, "to": "emma@example.com", "subject": "Pilot", "body": "Hi Emma,\n\nAttached.\n\nBest regards,\nSam"}
    pv.record_edit(OWNER, "send_gmail_email", mail, {**mail, "body": "Attached.\n\nS."})
    assert db.rows("persona_memory_vectors") == [] and written == []


def test_without_the_key_table_memory_stays_on_the_server_key(db, vault):
    db.missing.add("persona_memory_keys")
    sealed = sm.seal(OWNER, "memories", "row-1", {"data": "x"})
    assert sm.sealed_by(sealed) == "server"
    assert sm.unseal(OWNER, "memories", "row-1", sealed) == {"data": "x"}


def test_the_vault_alone_is_enough_to_run(monkeypatch, vault):
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", "")
    assert sm.available()


def test_seal_counts_read_the_rows_without_opening_them(db, vault):
    store = sm.SealedVectorStore()
    vault.up = False
    store.insert([[0.1] * 4], [{"data": "a", "user_id": OWNER}], ["m1"])
    vault.up = True
    _drop_cached_vault_keys()
    store.insert([[0.1] * 4], [{"data": "b", "user_id": OWNER}], ["m2"])
    assert sm.seal_counts(OWNER) == {"facts": 2, "by_vault": 1, "by_server": 1}


# ── Facts point back to the message they came from ───────────────────


def test_the_source_excerpt_is_the_sentence_the_fact_came_from():
    message = (
        "Morning. I spent the weekend sorting boxes and the new flat is finally livable. "
        "I moved to Bengaluru last month for the new job at Razorpay. "
        "Anyway, can you look up good coffee places near Indiranagar for Saturday and tell me what they cost?"
    )
    assert sm.excerpt(message, "Lives in Bengaluru") == "I moved to Bengaluru last month for the new job at Razorpay."
    assert sm.excerpt("Vegetarian, no eggs.", "Vegetarian") == "Vegetarian, no eggs."
    assert sm.excerpt("", "Vegetarian") == ""


def test_a_chat_fact_keeps_its_message_sealed_and_shows_where_it_came_from(db, engine, written):
    db.tables["chat_messages"] = [
        {"id": "msg-9", "user_id": OWNER, "conversation_id": "c1", "role": "user", "content": "I moved to Bengaluru last month."},
    ]
    (fact,) = sm.remember_chat(OWNER, "I moved to Bengaluru last month.", "Noted.", "c1")
    listed = sm.everything(OWNER)[0]
    assert listed["source_excerpt"] == "I moved to Bengaluru last month."
    assert listed["conversation_id"] == "c1" and listed["message_id"] == "msg-9"
    assert listed["sealed_by"] == "server"
    assert "Bengaluru" not in str(db.rows("persona_memory_vectors"))


# ── Correct keeps the old fact as replaced ───────────────────────────


def test_correcting_a_fact_keeps_the_old_one_as_replaced_with_a_receipt(db, engine, written):
    old = sm.remember(OWNER, "Lives in Pune")
    written.clear()

    result = sm.correct(OWNER, old["id"], "Lives in Bengaluru")

    assert result["replaced"]["fact"] == "Lives in Pune"
    assert [f["fact"] for f in sm.everything(OWNER)] == ["Lives in Bengaluru"]
    assert sm.everything(OWNER)[0]["corrects"] == old["id"]
    (history,) = sm.replaced(OWNER)
    assert history["fact"] == "Lives in Pune" and history["replaced_with"] == "Lives in Bengaluru"
    assert history["valid_to"]
    (receipt,) = written
    assert receipt["what"] == "Corrected something it knew about you"
    assert sm.fact_digest("Lives in Pune") in receipt["detail"] and sm.fact_digest("Lives in Bengaluru") in receipt["detail"]
    assert "Pune" not in str(receipt) and "Bengaluru" not in str(receipt)
    assert "Pune" not in str(db.rows("persona_memory_vectors"))


def test_a_failed_correction_leaves_the_old_fact_and_no_new_one(db, engine, written, monkeypatch):
    old = sm.remember(OWNER, "Lives in Pune")

    def broken(*_args):
        raise RuntimeError("database went away")

    monkeypatch.setattr(sm, "_retire", broken)
    with pytest.raises(RuntimeError):
        sm.correct(OWNER, old["id"], "Lives in Bengaluru")
    assert [f["fact"] for f in sm.everything(OWNER)] == ["Lives in Pune"]
    assert sm.replaced(OWNER) == []


def test_another_owners_fact_cannot_be_corrected(db, engine, written):
    theirs = sm.remember(OTHER, "Lives in Oslo")
    assert sm.correct(OWNER, theirs["id"], "Lives in Rome") is None
    assert [f["fact"] for f in sm.everything(OTHER)] == ["Lives in Oslo"]


def test_forgetting_a_corrected_fact_forgets_what_it_replaced(db, engine, written):
    first = sm.remember(OWNER, "Lives in Pune")
    second = sm.correct(OWNER, first["id"], "Lives in Mumbai")["fact"]
    third = sm.correct(OWNER, second["id"], "Lives in Bengaluru")["fact"]
    assert len(sm.replaced(OWNER)) == 2
    assert sm.forget(OWNER, third["id"])
    assert sm.everything(OWNER) == [] and sm.replaced(OWNER) == []


# ── Lessons are stored, kept and removed ─────────────────────────────


def _approval(drafted: str, sent: str) -> dict:
    return {
        "kind": "edit",
        "tool": "send_gmail_email",
        "drafted": {"subject": "", "body": drafted},
        "sent": {"subject": "", "body": sent},
        "edit_ratio": pv.edit_ratio(drafted, sent),
        "at": datetime.now(timezone.utc).isoformat(),
    }


EDITS = [
    _approval("Hi Emma,\n\nThe terms are attached.\n\nBest regards,\nSam", "The terms are attached.\n\nS."),
    _approval("Hello Ravi,\n\nThe deck is ready.\n\nBest regards,\nSam", "The deck is ready.\n\nS."),
]


def test_lessons_are_stored_once_sealed_and_proposed(db):
    added = pv.sync_lessons(OWNER, EDITS)
    rules = {lesson["rule"] for lesson in added}
    assert "opening:skip-greeting" in rules
    signoff = next(lesson for lesson in added if lesson["rule"].startswith("signoff:"))
    assert signoff["text"] == "Sign off as “S.”." and signoff["status"] == "proposed" and signoff["evidence"] == 2
    assert signoff["examples"][0] == {"before": "Sam", "after": "S."}
    stored = db.rows("persona_lessons")
    # The owner's words are only ever sealed, the rule name included.
    assert "S." not in str([{k: v for k, v in row.items() if k != "sealed"} for row in stored])
    assert "greeting" not in str([row["sealed"] for row in stored])

    assert pv.sync_lessons(OWNER, EDITS) == []
    assert len(db.rows("persona_lessons")) == len(stored)


def test_a_removed_lesson_stops_shaping_drafts_and_is_not_proposed_again(db, written):
    added = pv.sync_lessons(OWNER, EDITS)
    greeting = next(lesson for lesson in added if lesson["rule"] == "opening:skip-greeting")
    assert "Skip the greeting" in pv.card_from({}, EDITS, pv.stored_lessons(OWNER))

    decided = pv.decide_lesson(OWNER, greeting["id"], "removed")

    assert decided["status"] == "removed" and decided["decided_at"]
    assert "Skip the greeting" not in pv.card_from({}, EDITS, pv.stored_lessons(OWNER))
    assert "S." in pv.card_from({}, EDITS, pv.stored_lessons(OWNER))
    assert pv.sync_lessons(OWNER, EDITS + EDITS) == []
    (receipt,) = written
    assert receipt["what"] == "Stopped using a lesson about how you write" and receipt["decided_by"] == "you"
    assert "greeting" not in receipt["detail"]


def test_a_kept_lesson_stays_after_the_edits_stop_showing_it(db, written):
    added = pv.sync_lessons(OWNER, EDITS)
    greeting = next(lesson for lesson in added if lesson["rule"] == "opening:skip-greeting")
    pv.decide_lesson(OWNER, greeting["id"], "kept")
    assert "Skip the greeting" in pv.card_from({}, [], pv.stored_lessons(OWNER))
    assert written[0]["what"] == "Kept a lesson about how you write"


def test_lessons_change_wording_only(db):
    for lesson in pv.detect_lessons(EDITS * 3):
        assert not any(word in lesson.text.lower() for word in ("tool", "http", "@", "call ", "run "))


def test_another_owners_lesson_cannot_be_decided(db, written):
    added = pv.sync_lessons(OTHER, EDITS)
    assert pv.decide_lesson(OWNER, added[0]["id"], "removed") is None
    with pytest.raises(ValueError):
        pv.decide_lesson(OTHER, added[0]["id"], "deleted")
    assert written == []


def test_an_edited_approval_stores_a_lesson_with_a_receipt(db, written):
    mail = {"user_id": OWNER, "to": "emma@example.com", "subject": "Pilot", "body": "Hi Emma,\n\nAttached.\n\nBest regards,\nSam"}
    pv.record_edit(OWNER, "send_gmail_email", mail, {**mail, "body": "Attached.\n\nS."})
    assert db.rows("persona_lessons") == []
    mail2 = {**mail, "body": "Hello Ravi,\n\nThe deck.\n\nBest regards,\nSam"}
    pv.record_edit(OWNER, "send_gmail_email", mail2, {**mail2, "body": "The deck.\n\nS."})
    assert db.rows("persona_lessons")
    assert {r["what"] for r in written} == {"Learned something about how you write"}
    assert all("S." not in r["detail"] for r in written)


def test_without_the_lessons_table_the_card_still_uses_what_the_edits_show(db):
    db.missing.add("persona_lessons")
    rows = [{**row} for row in EDITS]
    assert pv.learn_lessons(OWNER, rows) == []
    assert pv._stored_or_none(OWNER) == []
    assert "Skip the greeting" in pv.card_from({}, rows, [])


# ── The API ──────────────────────────────────────────────────────────


@pytest.fixture
def client(db, engine, written, monkeypatch):
    app = FastAPI()
    app.include_router(learned.router, prefix="/api/learned")
    app.dependency_overrides[get_current_user] = lambda: {"id": OWNER, "email": "ada@example.test"}
    monkeypatch.setattr(sm, "voice_rows", lambda user_id, limit=200: list(EDITS) if user_id == OWNER else [])
    return TestClient(app)


def test_the_week_brings_lessons_facts_corrections_and_sealing_together(client, db, written):
    pune = sm.remember(OWNER, "Lives in Pune")
    sm.remember(OWNER, "Vegetarian")
    sm.correct(OWNER, pune["id"], "Lives in Bengaluru")
    db.tables["persona_receipts"] = [
        {"user_id": OWNER, "source": "memory:forget:x", "at": receipts.canonical_time(datetime.now(timezone.utc))},
        {"user_id": OWNER, "source": "memory:forget:y", "at": "2020-01-01T00:00:00.000Z"},
    ]

    week = client.get("/api/learned/week").json()

    assert week["available"] and week["lessons_ready"]
    assert {lesson["rule"] for lesson in week["lessons"]} >= {"opening:skip-greeting"}
    assert sorted(fact["fact"] for fact in week["facts"]["new"]) == ["Lives in Bengaluru", "Vegetarian"]
    assert [row["fact"] for row in week["facts"]["corrected"]] == ["Lives in Pune"]
    counts = week["counts"]
    assert counts["facts_forgotten"] == 1 and counts["drafts_edited"] == 2 and counts["facts_corrected"] == 1
    assert counts["lessons_new"] == len(week["lessons"])
    assert week["sealing"] == {"facts": 2, "by_vault": 0, "by_server": 2, "vault_holds_key": False}
    assert {event["kind"] for event in week["timeline"]} == {"lesson", "fact", "correction", "forget", "edit"}


def test_the_week_before_the_lessons_migration_shows_lessons_read_only(client, db):
    db.missing.add("persona_lessons")
    week = client.get("/api/learned/week").json()
    assert week["lessons_ready"] is False
    assert week["lessons"] and all(lesson["id"] is None for lesson in week["lessons"])


def test_keep_and_remove_through_the_api(client):
    week = client.get("/api/learned/week").json()
    lesson_id = week["lessons"][0]["id"]
    assert client.patch(f"/api/learned/lessons/{lesson_id}", json={"status": "kept"}).json()["lesson"]["status"] == "kept"
    assert client.patch(f"/api/learned/lessons/{lesson_id}", json={"status": "gone"}).status_code == 422
    assert client.patch("/api/learned/lessons/00000000-0000-0000-0000-000000000000", json={"status": "kept"}).status_code == 404
    assert client.patch("/api/learned/lessons/not-a-lesson", json={"status": "kept"}).status_code == 422


def test_recent_lists_lessons_just_learned_for_the_toast(client):
    client.get("/api/learned/week")
    recent = client.get("/api/learned/recent?within=60").json()["lessons"]
    assert {lesson["rule"] for lesson in recent} >= {"opening:skip-greeting"}


def test_correct_through_the_api(client):
    pune = sm.remember(OWNER, "Lives in Pune")
    answer = client.post(f"/api/learned/facts/{pune['id']}/correct", json={"fact": "Lives in Bengaluru"})
    assert answer.status_code == 200 and answer.json()["fact"]["fact"] == "Lives in Bengaluru"
    assert client.post(f"/api/learned/facts/{pune['id']}/correct", json={"fact": "Lives in Goa"}).status_code == 404
    assert client.post(f"/api/learned/facts/{pune['id']}/correct", json={"fact": ""}).status_code == 422


def test_the_api_says_memory_is_off_after_a_wipe(client, db, vault):
    fact = sm.remember(OWNER, "Lives in Pune")
    vault.wiped = True
    _drop_cached_vault_keys()
    week = client.get("/api/learned/week").json()
    assert week["available"] is False and week["wiped"] is True
    answer = client.post(f"/api/learned/facts/{fact['id']}/correct", json={"fact": "Lives in Bengaluru"})
    assert answer.status_code == 410 and "wiped" in answer.json()["detail"]


def test_the_api_says_when_the_vault_must_open_a_fact(client, db, vault):
    fact = sm.remember(OWNER, "Lives in Pune")
    vault.up = False
    _drop_cached_vault_keys()
    answer = client.post(f"/api/learned/facts/{fact['id']}/correct", json={"fact": "Lives in Bengaluru"})
    assert answer.status_code == 503 and "vault" in answer.json()["detail"]
