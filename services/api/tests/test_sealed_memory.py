import base64
import os

import pytest

import config
from agent import sealed_memory as sm


@pytest.fixture(autouse=True)
def _seal_key(monkeypatch):
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", base64.b64encode(os.urandom(32)).decode())


OWNER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"


def test_a_sealed_payload_opens_only_for_its_owner_collection_and_row():
    sealed = sm.seal(OWNER, "memories", "row-1", {"data": "Prefers mornings", "user_id": OWNER})
    assert "Prefers" not in base64.b64decode(sealed).decode("latin-1")
    assert sm.unseal(OWNER, "memories", "row-1", sealed)["data"] == "Prefers mornings"
    for owner, collection, row in ((OTHER, "memories", "row-1"), (OWNER, "entities", "row-1"), (OWNER, "memories", "row-2")):
        with pytest.raises(Exception):
            sm.unseal(owner, collection, row, sealed)


def test_owner_keys_differ_and_need_a_seal_key(monkeypatch):
    assert sm.owner_key(OWNER) != sm.owner_key(OTHER)
    monkeypatch.setattr(config, "MEMORY_SEAL_KEY", "")
    with pytest.raises(sm.SealError):
        sm.owner_key(OWNER)
    assert not sm.available()


def test_filters_follow_mem0s_language():
    payload = {"user_id": OWNER, "source": "chat", "n": 3}
    assert sm.matches(payload, {"user_id": OWNER})
    assert not sm.matches(payload, {"user_id": OTHER})
    assert sm.matches(payload, {"n": {"gte": 3}, "source": {"in": ["chat", "you"]}})
    assert sm.matches(payload, {"OR": [{"source": "you"}, {"n": 3}]})
    assert not sm.matches(payload, {"NOT": [{"source": "chat"}]})
    assert sm.matches(payload, {"source": "*"}) and not sm.matches(payload, {"missing": "*"})


class _Query:
    def __init__(self, db, name):
        self.db, self.name, self.where, self.op, self.rows = db, name, [], "select", None

    def select(self, *_):
        self.op = "select"
        return self

    def eq(self, key, value):
        self.where.append((key, value))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_):
        return self

    def upsert(self, rows):
        self.op, self.rows = "upsert", rows
        return self

    def update(self, change):
        self.op, self.rows = "update", change
        return self

    def delete(self):
        self.op = "delete"
        return self

    def _hits(self):
        return [r for r in self.db.rows if all(r.get(k) == v for k, v in self.where)]

    def execute(self):
        if self.op == "upsert":
            for row in self.rows:
                self.db.rows = [r for r in self.db.rows if r["id"] != row["id"]] + [dict(row)]
            return type("R", (), {"data": self.rows})
        if self.op == "update":
            for row in self._hits():
                row.update(self.rows)
            return type("R", (), {"data": []})
        if self.op == "delete":
            self.db.rows = [r for r in self.db.rows if r not in self._hits()]
            return type("R", (), {"data": []})
        return type("R", (), {"data": [dict(r) for r in self._hits()]})


class _Db:
    def __init__(self):
        self.rows = []
        self.calls = []

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, args):
        self.calls.append((name, args))
        hits = [r for r in self.rows if r["user_id"] == args["match_user"] and r["collection"] == args["match_collection"]]
        data = [{"id": r["id"], "sealed": r["sealed"], "similarity": 0.9} for r in hits]
        return type("Q", (), {"execute": lambda self: type("R", (), {"data": data})})()


@pytest.fixture
def db(monkeypatch):
    fake = _Db()
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    return fake


def test_store_keeps_only_ciphertext_and_reads_one_owner_at_a_time(db):
    store = sm.SealedVectorStore()
    store.insert([[0.1] * 4], [{"data": "Allergic to peanuts", "user_id": OWNER}], ["m1"])
    store.insert([[0.2] * 4], [{"data": "Lives in Lisbon", "user_id": OTHER}], ["m2"])
    assert all("peanuts" not in row["sealed"] for row in db.rows)
    found = store.search("food", [0.1] * 4, top_k=5, filters={"user_id": OWNER})
    assert [row.payload["data"] for row in found] == ["Allergic to peanuts"]
    assert db.calls[0][1]["match_user"] == OWNER
    with pytest.raises(ValueError):
        store.search("food", [0.1] * 4, filters={})
    listed = store.list(filters={"user_id": OTHER})[0]
    assert [row.payload["data"] for row in listed] == ["Lives in Lisbon"]


def test_store_update_reseals_and_delete_removes(db):
    store = sm.SealedVectorStore()
    store.insert([[0.1] * 4], [{"data": "Old", "user_id": OWNER}], ["m1"])
    store.update("m1", payload={"data": "New", "user_id": OWNER})
    assert store.get("m1").payload["data"] == "New"
    store.delete("m1")
    assert store.get("m1") is None


def test_mem0_accepts_the_sealed_store(monkeypatch):
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setattr(sm, "_memory", None)
    memory = sm.engine()
    assert isinstance(memory.vector_store, sm.SealedVectorStore)
    assert memory.embedding_model._pass_dimensions_to_api is False
    monkeypatch.setattr(sm, "_memory", None)


def test_forgetting_another_owners_fact_does_nothing(monkeypatch):
    deleted = []

    class _Engine:
        def get(self, memory_id):
            return {"id": memory_id, "memory": "x", "user_id": OTHER}

        def delete(self, memory_id):
            deleted.append(memory_id)

    monkeypatch.setattr(sm, "engine", lambda: _Engine())
    assert sm.forget(OWNER, "m1") is False
    assert deleted == []


def test_receipts_name_no_content(monkeypatch):
    written = []
    from agent import receipts

    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: written.append(fields))
    sm._receipt(OWNER, "m1", "Allergic to peanuts", remembered=True, decided_by="you")
    assert "peanuts" not in str(written)
    assert written[0]["detail"] == "sealed fact sha256:" + sm.fact_digest("Allergic to peanuts")
