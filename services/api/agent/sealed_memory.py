"""
Sealed memory: what a persona remembers about its owner.

Mem0 (open source) decides what is worth remembering from a chat and finds it again later. It keeps its memories
through SealedVectorStore below, in the table persona_memory_vectors, and every payload it stores is encrypted
before it leaves this process:

  - The key is the owner's own, derived from MEMORY_SEAL_KEY and the owner's id (HKDF-SHA256). One owner's key opens
    nothing of another's.
  - Each row is AES-256-GCM with the row's owner, collection and id as associated data, so a row copied onto another
    owner or another id no longer opens.
  - The database sees the ciphertext and the embedding, never the words.

Every fact the persona remembers or forgets also leaves a receipt in the owner's chain (agent/receipts.py), which is
anchored on Concordium. The receipt names no content, only a SHA-256 of the fact, so the owner can match a fact to its
receipt and nobody reading the receipt learns the fact.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import sys
import threading
import types
import uuid
from datetime import datetime, timezone
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from pydantic import BaseModel

import config

logger = logging.getLogger(__name__)

# Mem0 reports usage to its makers unless told not to. Nothing about an owner leaves for a third party.
os.environ.setdefault("MEM0_TELEMETRY", "False")

from mem0.vector_stores.base import VectorStoreBase  # noqa: E402

PROVIDER = "playdeck_sealed"
EMBEDDING_MODEL = "@cf/baai/bge-m3"
EMBEDDING_DIMS = 1024
COLLECTION = "memories"
_TABLE = "persona_memory_vectors"
_NONCE_BYTES = 12
# The most facts given to the persona with each chat, and the least similarity for one to count as related.
PROMPT_FACTS = 8
PROMPT_THRESHOLD = 0.35


# The owner reads these facts on their Memory page, so they are written to them, not about "the user".
_FACT_STYLE = (
    "Write each fact as a short plain statement about the person, without a subject word such as 'User' or a name: "
    "'Vegetarian', 'Prefers meetings before noon', 'Building Playdeck for the Concordium hackathon'. Keep only "
    "durable facts about the person (preferences, people, work, plans, places), never passing small talk, never "
    "what they asked to have looked up, read or done once, never facts about other companies or topics, and never "
    "passwords, codes, card or account numbers."
)

# Mem0 warns on every start that this store has no keyword search and that spaCy is missing: both are by design.
for _noisy in ("mem0", "mem0.memory.main", "mem0.memory.utils"):
    logging.getLogger(_noisy).setLevel(logging.ERROR)


class SealError(RuntimeError):
    """Sealed memory cannot run: no seal key is set."""


def _master_key() -> bytes:
    raw = (config.MEMORY_SEAL_KEY or "").strip()
    if not raw:
        raise SealError("MEMORY_SEAL_KEY is not set")
    key = base64.b64decode(raw)
    if len(key) < 32:
        raise SealError("MEMORY_SEAL_KEY must be at least 32 bytes, base64")
    return key


def owner_key(user_id: str) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=b"playdeck-sealed-memory-v1", info=user_id.encode()).derive(
        _master_key()
    )


def _associated(user_id: str, collection: str, row_id: str) -> bytes:
    return f"{user_id}|{collection}|{row_id}".encode()


def seal(user_id: str, collection: str, row_id: str, payload: dict) -> str:
    nonce = os.urandom(_NONCE_BYTES)
    plain = json.dumps(payload, separators=(",", ":"), default=str).encode()
    sealed = AESGCM(owner_key(user_id)).encrypt(nonce, plain, _associated(user_id, collection, row_id))
    return base64.b64encode(nonce + sealed).decode()


def unseal(user_id: str, collection: str, row_id: str, sealed: str) -> dict:
    blob = base64.b64decode(sealed)
    plain = AESGCM(owner_key(user_id)).decrypt(
        blob[:_NONCE_BYTES], blob[_NONCE_BYTES:], _associated(user_id, collection, row_id)
    )
    return json.loads(plain)


def fact_digest(fact: str) -> str:
    return hashlib.sha256(fact.strip().encode()).hexdigest()


class _Row(BaseModel):
    """What Mem0 expects back from a vector store."""

    id: str | None
    score: float | None
    payload: dict | None


_OPERATORS = {
    "eq": lambda have, want: have == want,
    "ne": lambda have, want: have != want,
    "in": lambda have, want: have in want,
    "nin": lambda have, want: have not in want,
    "gt": lambda have, want: have is not None and have > want,
    "gte": lambda have, want: have is not None and have >= want,
    "lt": lambda have, want: have is not None and have < want,
    "lte": lambda have, want: have is not None and have <= want,
    "contains": lambda have, want: isinstance(have, str) and str(want) in have,
    "icontains": lambda have, want: isinstance(have, str) and str(want).lower() in have.lower(),
}


def matches(payload: dict, filters: dict | None) -> bool:
    """Mem0's filter language over a decrypted payload: plain values, operator dicts, AND / OR / NOT."""
    for key, want in (filters or {}).items():
        if key in ("AND", "$and"):
            if not all(matches(payload, part) for part in want):
                return False
        elif key in ("OR", "$or"):
            if not any(matches(payload, part) for part in want):
                return False
        elif key in ("NOT", "$not"):
            parts = want if isinstance(want, list) else [want]
            if any(matches(payload, part) for part in parts):
                return False
        elif isinstance(want, dict):
            have = payload.get(key)
            for op, value in want.items():
                test = _OPERATORS.get(op.lstrip("$"))
                if test is None or not test(have, value):
                    return False
        elif want == "*":
            if key not in payload:
                return False
        elif payload.get(key) != want:
            return False
    return True


def _owner_of(filters: dict | None) -> str:
    owner = (filters or {}).get("user_id")
    if not isinstance(owner, str) or not owner:
        # Every read is for one owner. A read without one would have to open every owner's rows.
        raise ValueError("sealed memory is read one owner at a time: filters need a user_id")
    return owner


class SealedVectorStore(VectorStoreBase):
    """Mem0's vector store on persona_memory_vectors, with every payload sealed to its owner."""

    def __init__(self, collection_name: str = COLLECTION, embedding_model_dims: int = EMBEDDING_DIMS, **_ignored):
        self.collection_name = collection_name
        self.embedding_model_dims = embedding_model_dims

    def _table(self):
        return config.get_supabase().table(_TABLE)

    def _open(self, row: dict) -> dict:
        return unseal(row["user_id"], self.collection_name, row["id"], row["sealed"])

    def create_col(self, name=None, vector_size=None, distance=None):
        return None

    def insert(self, vectors, payloads=None, ids=None):
        rows = []
        for vector, payload, row_id in zip(vectors, payloads or [{}] * len(vectors), ids or []):
            owner = _owner_of(payload)
            rows.append({
                "id": row_id,
                "collection": self.collection_name,
                "user_id": owner,
                "embedding": list(vector),
                "sealed": seal(owner, self.collection_name, row_id, payload),
            })
        if rows:
            self._table().upsert(rows).execute()

    def search(self, query, vectors, top_k=5, filters=None):
        owner = _owner_of(filters)
        found = config.get_supabase().rpc("match_persona_memory", {
            "query_embedding": list(vectors),
            "match_user": owner,
            "match_collection": self.collection_name,
            # Filters beyond the owner are applied after opening the rows, so ask for more than needed.
            "match_count": max(int(top_k) * 3, int(top_k)),
        }).execute().data or []
        results = []
        for row in found:
            payload = unseal(owner, self.collection_name, row["id"], row["sealed"])
            if matches(payload, filters):
                results.append(_Row(id=str(row["id"]), score=max(0.0, float(row["similarity"])), payload=payload))
        return results[: int(top_k)]

    def delete(self, vector_id):
        self._table().delete().eq("id", vector_id).eq("collection", self.collection_name).execute()

    def update(self, vector_id, vector=None, payload=None):
        rows = self._table().select("id,user_id").eq("id", vector_id).eq("collection", self.collection_name).execute().data
        if not rows:
            return
        change: dict[str, Any] = {"updated_at": datetime.now(timezone.utc).isoformat()}
        if vector is not None:
            change["embedding"] = list(vector)
        if payload is not None:
            change["sealed"] = seal(rows[0]["user_id"], self.collection_name, vector_id, payload)
        self._table().update(change).eq("id", vector_id).eq("collection", self.collection_name).execute()

    def get(self, vector_id):
        rows = self._table().select("id,user_id,sealed").eq("id", vector_id).eq("collection", self.collection_name).execute().data
        if not rows:
            return None
        return _Row(id=str(rows[0]["id"]), score=None, payload=self._open(rows[0]))

    def list_cols(self):
        return [COLLECTION]

    def delete_col(self):
        return None

    def col_info(self):
        return {"name": self.collection_name, "dims": self.embedding_model_dims}

    def list(self, filters=None, top_k=None):
        owner = _owner_of(filters)
        query = self._table().select("id,user_id,sealed").eq("user_id", owner).eq("collection", self.collection_name)
        rows = query.order("created_at", desc=True).limit(int(top_k or 100)).execute().data or []
        opened = [_Row(id=str(row["id"]), score=None, payload=self._open(row)) for row in rows]
        return [[row for row in opened if matches(row.payload or {}, filters)]]

    def reset(self):
        return None


class SealedStoreConfig(BaseModel):
    collection_name: str = COLLECTION
    embedding_model_dims: int = EMBEDDING_DIMS


def _register_provider() -> None:
    """Teach Mem0 the name of this store. Mem0 2.x has a fixed list of stores and no hook for a new one."""
    from mem0.utils.factory import VectorStoreFactory
    from mem0.vector_stores.configs import VectorStoreConfig

    module_name = f"mem0.configs.vector_stores.{PROVIDER}"
    if module_name not in sys.modules:
        module = types.ModuleType(module_name)
        module.SealedStoreConfig = SealedStoreConfig
        sys.modules[module_name] = module
    VectorStoreConfig.__private_attributes__["_provider_configs"].default[PROVIDER] = "SealedStoreConfig"
    VectorStoreFactory.provider_to_class[PROVIDER] = f"{__name__}.SealedVectorStore"


_memory = None
_memory_lock = threading.Lock()


def _model_client():
    from openai import OpenAI

    # The model endpoint sits behind a bot filter that turns away the SDK's default User-Agent (see OpenAIProvider).
    return OpenAI(
        base_url=config.CUSTOM_LLM_BASE_URL,
        api_key=config.CUSTOM_LLM_API_KEY or "dummy-key",
        default_headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) width/1920"},
        timeout=60.0,
        max_retries=1,
    )


def engine():
    """The one Mem0 instance, made on first use."""
    global _memory
    if _memory is not None:
        return _memory
    with _memory_lock:
        if _memory is None:
            _master_key()
            _register_provider()
            from mem0 import Memory
            from mem0.configs.base import MemoryConfig

            memory = Memory(MemoryConfig(
                llm={"provider": "openai", "config": {
                    "model": config.CUSTOM_LLM_MODEL,
                    "api_key": config.CUSTOM_LLM_API_KEY or "dummy-key",
                    "openai_base_url": config.CUSTOM_LLM_BASE_URL,
                    "temperature": 0.1,
                    "max_tokens": 4000,
                }},
                embedder={"provider": "openai", "config": {
                    "model": EMBEDDING_MODEL,
                    "api_key": config.CUSTOM_LLM_API_KEY or "dummy-key",
                    "openai_base_url": config.CUSTOM_LLM_BASE_URL,
                    "embedding_dims": EMBEDDING_DIMS,
                }},
                vector_store={"provider": PROVIDER, "config": {"collection_name": COLLECTION}},
                # Mem0's change history would hold every fact in plain text on disk. In memory it lives as long as
                # the process and never reaches storage.
                history_db_path=":memory:",
                custom_instructions=_FACT_STYLE,
            ))
            client = _model_client()
            memory.llm.client = client
            memory.embedding_model.client = client
            # bge-m3 has one size; the endpoint refuses a `dimensions` argument.
            memory.embedding_model._pass_dimensions_to_api = False
            _memory = memory
    return _memory


def available() -> bool:
    return bool((config.MEMORY_SEAL_KEY or "").strip() and config.CUSTOM_LLM_BASE_URL)


def _receipt(user_id: str, memory_id: str, fact: str, remembered: bool, decided_by: str) -> None:
    from agent import receipts

    digest = fact_digest(fact)
    receipts.record(
        user_id,
        kind="action",
        decided_by=decided_by,
        outcome="done",
        what="Remembered something new about you" if remembered else "Forgot something about you",
        detail=f"sealed fact sha256:{digest}",
        app="memory",
        source=f"memory:{'add' if remembered else 'forget'}:{memory_id}",
    )


def _facts(result: Any) -> list[dict]:
    rows = result.get("results", []) if isinstance(result, dict) else (result or [])
    return [row for row in rows if isinstance(row, dict) and row.get("memory")]


def _as_fact(row: dict) -> dict:
    fact = row.get("memory") or ""
    return {
        "id": row.get("id"),
        "fact": fact,
        "sha256": fact_digest(fact),
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
        "score": row.get("score"),
        "source": (row.get("metadata") or {}).get("source", "chat"),
        "predicate": (row.get("metadata") or {}).get("predicate", ""),
        "value": (row.get("metadata") or {}).get("value", ""),
    }


def remember_chat(user_id: str, user_message: str, reply: str, conversation_id: str | None) -> list[dict]:
    """Let Mem0 pick what is worth keeping from one exchange. Returns the facts it added.

    Only the owner's own words go in: given the reply too, Mem0 kept what the persona found on the web as facts
    about the owner (21 Nov: a page it summarised became three "facts").
    """
    added = _facts(engine().add(
        [{"role": "user", "content": user_message}],
        user_id=user_id,
        metadata={"source": "chat", "conversation_id": conversation_id or ""},
    ))
    for row in added:
        if row.get("event", "ADD") == "ADD":
            _receipt(user_id, row["id"], row["memory"], remembered=True, decided_by="rule")
    return [_as_fact(row) for row in added]


def remember(user_id: str, fact: str) -> dict | None:
    """Keep exactly what the owner asked to keep."""
    fact = " ".join(fact.split())[:280]
    if not fact:
        return None
    added = _facts(engine().add(fact, user_id=user_id, infer=False, metadata={"source": "you"}))
    for row in added:
        _receipt(user_id, row["id"], row["memory"], remembered=True, decided_by="you")
    return _as_fact(added[0]) if added else None


_APP_NAMES = {"github": "GitHub", "linkedin": "LinkedIn", "twitter": "X"}


def learn(user_id: str, fact: str, source: str, predicate: str = "", value: str = "") -> dict | None:
    """Keep one fact read from a connected app, as it is. No receipt per fact: learned_from writes one per sync."""
    fact = " ".join(fact.split())[:280]
    if not fact:
        return None
    added = _facts(engine().add(
        fact, user_id=user_id, infer=False, metadata={"source": source, "predicate": predicate, "value": value},
    ))
    return _as_fact(added[0]) if added else None


def learn_summary(user_id: str, summary: str, source: str) -> list[dict]:
    """Let Mem0 pick what is new in an app's summary of the owner, next to what it already knows."""
    added = _facts(engine().add(summary, user_id=user_id, metadata={"source": source}))
    return [_as_fact(row) for row in added]


def learned_from(user_id: str, source: str, count: int) -> None:
    """One receipt for everything one sync of an app taught the persona."""
    if count <= 0:
        return
    from agent import receipts

    name = _APP_NAMES.get(source, source.capitalize())
    receipts.record(
        user_id,
        kind="action",
        decided_by="rule",
        outcome="done",
        what=f"Learned {count} thing{'s' if count != 1 else ''} about you from {name}",
        detail="sealed in memory",
        app="memory",
    )


def recall(user_id: str, query: str, limit: int = 10, threshold: float = 0.1) -> list[dict]:
    result = engine().search(query, filters={"user_id": user_id}, top_k=limit, threshold=threshold)
    return [_as_fact(row) for row in _facts(result)]


def everything(user_id: str, limit: int = 200) -> list[dict]:
    return [_as_fact(row) for row in _facts(engine().get_all(filters={"user_id": user_id}, top_k=limit))]


def forget(user_id: str, memory_id: str) -> bool:
    """Forget one fact, if it is this owner's. The store only ever opens rows with their own owner's key."""
    row = engine().get(memory_id)
    if not row or row.get("user_id") != user_id:
        return False
    engine().delete(memory_id)
    _receipt(user_id, memory_id, row.get("memory") or "", remembered=False, decided_by="you")
    return True


def forget_matching(user_id: str, description: str) -> list[str]:
    """Forget the facts closest to what the owner described, when they say "forget that I ..."."""
    gone = []
    for fact in recall(user_id, description, limit=3, threshold=0.6):
        if fact["id"] and forget(user_id, fact["id"]):
            gone.append(fact["fact"])
    return gone


def prompt_section(user_id: str, message: str) -> str:
    """The facts that bear on this message, as a section of the persona's prompt."""
    facts = recall(user_id, message, limit=PROMPT_FACTS, threshold=PROMPT_THRESHOLD)
    if not facts:
        return ""
    lines = "\n".join(f"- {fact['fact']}" for fact in facts)
    return (
        "## What you remember about your principal\n"
        "From your sealed memory of earlier chats. Use it where it helps; do not recite it.\n"
        f"{lines}\n"
    )


# The owner's own messages and their edits to the persona's drafts (agent/persona_voice.py). Same table and seal as
# the facts, in a collection of their own so they never show up as facts on the Memory page.
VOICE = "voice"
_embed_client = None


def embed(text: str, timeout: float = 10.0) -> list[float]:
    global _embed_client
    if _embed_client is None:
        _embed_client = _model_client()
    response = _embed_client.with_options(timeout=timeout, max_retries=0).embeddings.create(
        model=EMBEDDING_MODEL, input=text
    )
    return list(response.data[0].embedding)


def keep_voice(user_id: str, text: str, payload: dict) -> str:
    """Seal one row into the owner's voice collection, found again by the meaning of `text`. Returns its id."""
    row_id = str(uuid.uuid4())
    SealedVectorStore(collection_name=VOICE).insert([embed(text)], [{**payload, "user_id": user_id}], [row_id])
    return row_id


def voice_rows(user_id: str, limit: int = 200) -> list[dict]:
    """The owner's voice rows, opened, newest first."""
    listed = SealedVectorStore(collection_name=VOICE).list(filters={"user_id": user_id}, top_k=limit)[0]
    return [row.payload or {} for row in listed]


def voice_like(user_id: str, query: str, limit: int = 3, timeout: float = 10.0) -> list[dict]:
    """The owner's voice rows closest in meaning to `query`, each with its similarity as `score`."""
    found = SealedVectorStore(collection_name=VOICE).search(
        query, embed(query, timeout), top_k=limit, filters={"user_id": user_id}
    )
    return [{**(row.payload or {}), "score": row.score} for row in found]


async def remember_chat_later(user_id: str, user_message: str, reply: str, conversation_id: str | None) -> None:
    """After a reply is sent: keep what is worth keeping. A failure here never reaches the owner's chat."""
    if not available() or not user_message.strip() or not reply.strip():
        return
    try:
        await asyncio.to_thread(remember_chat, user_id, user_message, reply, conversation_id)
    except Exception:
        logger.exception("[sealed-memory] remembering a chat failed for user %s", user_id)


async def prompt_section_for(user_id: str, message: str) -> str:
    if not available():
        return ""
    try:
        return await asyncio.to_thread(prompt_section, user_id, message)
    except Exception:
        logger.exception("[sealed-memory] recall for the prompt failed for user %s", user_id)
        return ""
