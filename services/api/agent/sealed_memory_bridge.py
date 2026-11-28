"""
The memory calls the GitHub, LinkedIn and X syncs make, answered by sealed memory (agent/sealed_memory.py).

The syncs were written against an older memory service with structured facts (predicate, value). The same calls land
here: a structured fact becomes a plain sentence, kept with its predicate and value so the next sync can tell what is
already known. The syncs call declare_fact for each fact, then ingest_turns once with a summary when anything was new;
that summary call also writes the one receipt for the sync. Facts picked from the summary keep it as their source, so
the owner can see the line of their profile each one came from.
"""

from __future__ import annotations

import asyncio
from collections import defaultdict
from dataclasses import dataclass

from agent import sealed_memory

# How the syncs' predicates read as a sentence about the owner.
_PHRASES = {
    "has_skill": "Skilled in {}",
    "is_working_on": "Working on {}",
    "is_building": "Building {}",
    "is_learning": "Interested in {}",
    "is_interested_in": "Interested in {}",
    "works_at": "Works at {}",
    "has_role": "Works as {}",
    "is_studying_at": "Studied at {}",
    "lives_in": "Lives in {}",
    "is_located_in": "Based in {}",
    "is_affiliated_with": "Affiliated with {}",
    "uses_tool": "Uses {}",
    "built": "Built {}",
}

# Older predicates some syncs still emit, and the one each stands for, so a re-sync does not keep a fact twice.
_LEGACY_PREDICATES = {
    "is_interested_in": "is_learning",
    "works_at": "is_affiliated_with",
    "lives_in": "is_located_in",
}

# Facts declared since the last summary, per owner and app, for that sync's receipt.
_pending: dict[tuple[str, str], int] = defaultdict(int)


@dataclass
class Assertion:
    predicate: str
    object: str


def is_enabled() -> bool:
    return sealed_memory.available()


def canonical_predicate(predicate: str) -> str:
    return _LEGACY_PREDICATES.get(predicate, predicate)


def sentence(predicate: str, value: str) -> str:
    phrase = _PHRASES.get(predicate) or _PHRASES.get(canonical_predicate(predicate))
    return (phrase or predicate.replace("_", " ").capitalize() + ": {}").format(value)


async def list_assertions(user_id: str) -> list[Assertion]:
    facts = await asyncio.to_thread(sealed_memory.everything, user_id, 500)
    return [Assertion(predicate=canonical_predicate(f["predicate"]), object=f["value"]) for f in facts if f["predicate"]]


async def declare_fact(user_id: str, predicate: str, value: str, source_system: str = "chat") -> bool:
    # The GitHub sync calls this without asking is_enabled first; with no seal key it keeps nothing.
    if not sealed_memory.available():
        return False
    try:
        kept = await asyncio.to_thread(
            sealed_memory.learn, user_id, sentence(predicate, value), source_system, canonical_predicate(predicate), value
        )
    except sealed_memory.MemoryWiped:
        # The owner wiped the persona in the vault: syncs keep nothing until memory is back. Logged once there.
        return False
    if kept:
        _pending[(user_id, source_system)] += 1
    return kept is not None


async def ingest_turns(user_id: str, turns: list[dict], conversation_id: str | None = None, source_system: str = "chat"):
    if not sealed_memory.available():
        return []
    if await asyncio.to_thread(sealed_memory.memory_wiped, user_id):
        _pending.pop((user_id, source_system), None)
        return []
    text = "\n".join(turn.get("content") or "" for turn in turns if turn.get("role") == "user").strip()
    added = (
        await asyncio.to_thread(sealed_memory.learn_summary, user_id, text, source_system, conversation_id)
        if text
        else []
    )
    count = _pending.pop((user_id, source_system), 0) + len(added)
    await asyncio.to_thread(sealed_memory.learned_from, user_id, source_system, count)
    return added
