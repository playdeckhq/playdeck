import asyncio

from agent import sealed_memory, sealed_memory_bridge as bridge


def test_structured_facts_read_as_sentences():
    assert bridge.sentence("works_at", "Playdeck") == "Works at Playdeck"
    assert bridge.sentence("is_interested_in", "zero-knowledge proofs") == "Interested in zero-knowledge proofs"
    assert bridge.sentence("speaks", "Hindi") == "Speaks: Hindi"


def test_a_sync_keeps_facts_and_writes_one_receipt(monkeypatch):
    kept, receipts = [], []
    monkeypatch.setattr(sealed_memory, "available", lambda: True)
    monkeypatch.setattr(sealed_memory, "learn", lambda u, fact, src, p, v: kept.append((fact, p, v)) or {"fact": fact})
    monkeypatch.setattr(sealed_memory, "learn_summary", lambda u, text, src, conversation_id=None: [{"fact": "Ships weekly"}])
    monkeypatch.setattr(sealed_memory, "learned_from", lambda u, src, n: receipts.append((src, n)))
    assert asyncio.run(bridge.declare_fact("u1", "has_skill", "Rust", source_system="github"))
    assert asyncio.run(bridge.declare_fact("u1", "is_building", "Playdeck", source_system="github"))
    asyncio.run(bridge.ingest_turns("u1", [{"role": "user", "content": "Summary"}], source_system="github"))
    assert kept == [("Skilled in Rust", "has_skill", "Rust"), ("Building Playdeck", "is_building", "Playdeck")]
    assert receipts == [("github", 3)]


def test_without_a_seal_key_syncs_keep_nothing(monkeypatch):
    monkeypatch.setattr(sealed_memory, "available", lambda: False)
    assert asyncio.run(bridge.declare_fact("u1", "has_skill", "Rust")) is False
    assert asyncio.run(bridge.ingest_turns("u1", [{"role": "user", "content": "x"}])) == []


def test_known_facts_come_back_as_assertions(monkeypatch):
    monkeypatch.setattr(sealed_memory, "everything", lambda u, n: [
        {"fact": "Works at Playdeck", "predicate": "works_at", "value": "Playdeck"},
        {"fact": "Vegetarian", "predicate": "", "value": ""},
    ])
    found = asyncio.run(bridge.list_assertions("u1"))
    assert [(a.predicate, a.object) for a in found] == [("is_affiliated_with", "Playdeck")]
