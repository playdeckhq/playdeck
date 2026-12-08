"""
Sealed memory: what a persona remembers about its owner.

Mem0 (open source) decides what is worth remembering from a chat and finds it again later. It keeps its memories
through SealedVectorStore below, in the table persona_memory_vectors, and every payload it stores is encrypted
before it leaves this process:

  - The key is the owner's own. It is a random key that only the sealed vault (services/vault) can open: the vault
    seals it with a key derived inside the vault, and this process holds the opened key for a few minutes at most.
    Rows written before the vault, or while it was down, are sealed with a key derived from MEMORY_SEAL_KEY and the
    owner's id (HKDF-SHA256); each such row moves to the vault-held key the next time it is read with the vault up.
    Every row says which key sealed it, so the owner is told exactly which facts the vault holds. One owner's key
    opens nothing of another's.
  - Each row is AES-256-GCM with the row's owner, collection and id as associated data, so a row copied onto another
    owner or another id no longer opens.
  - The database sees the ciphertext and the embedding, never the words.

A fact keeps the owner's message it came from (sealed with it), so the owner can see why the persona believes it. A
fact the owner corrects is not deleted: it moves to the "superseded" collection, marked with what replaced it and when.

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
import re
import sys
import threading
import time
import types
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from pydantic import BaseModel

import config
from services import vault_client

logger = logging.getLogger(__name__)

# Mem0 reports usage to its makers unless told not to. Nothing about an owner leaves for a third party.
os.environ.setdefault("MEM0_TELEMETRY", "False")

from mem0.vector_stores.base import VectorStoreBase  # noqa: E402

PROVIDER = "playdeck_sealed"
EMBEDDING_MODEL = "@cf/baai/bge-m3"
EMBEDDING_DIMS = 1024
COLLECTION = "memories"
# Facts the owner corrected, kept with what replaced them.
SUPERSEDED = "superseded"
_TABLE = "persona_memory_vectors"
_KEYS_TABLE = "persona_memory_keys"
_NONCE_BYTES = 12
# A row sealed under the owner's vault-held key starts with this. Base64 never contains a colon, so a row sealed before
# the vault (plain base64) can never be taken for one.
_VAULT_MARK = "vault:"
SEALED_BY_VAULT = "vault"
SEALED_BY_SERVER = "server"
# How long an owner's key, once the vault has opened it, is used without asking the vault again. Stopping the vault
# locks the rows it sealed within this time.
_VAULT_KEY_SECONDS = 10 * 60
# After the vault could not give a key, how long new rows are sealed with the server key before it is asked again.
_VAULT_RETRY_SECONDS = 30
_VAULT_KEYS_MAX = 1000
# How much of the owner's message is kept with a fact, and how much of it is shown as the fact's source.
SOURCE_MESSAGE_CHARS = 1000
EXCERPT_CHARS = 220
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


class VaultLocked(SealError):
    """The row was sealed under the owner's vault-held key, and the vault cannot open that key right now."""


class MemoryWiped(VaultLocked):
    """The owner switched their persona off in the vault. Until the vault holds a key for them again, nothing new is
    remembered and nothing kept is opened: the persona carries on without memory."""


def _server_key_set() -> bool:
    return bool((config.MEMORY_SEAL_KEY or "").strip())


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


# Per owner: until when the answer holds, the opened key (None when the vault cannot give it), and whether the vault
# refused because the owner wiped the persona.
_vault_keys: dict[str, tuple[float, bytes | None, bool]] = {}
_vault_keys_lock = threading.Lock()
# Owners whose wipe was already logged, so a wiped persona's every chat turn does not log it again.
_wipes_logged: set[str] = set()


def _open_or_make_vault_key(user_id: str) -> bytes:
    """The owner's key, opened by the vault. On first use a fresh key is made, sealed by the vault and stored."""
    table = config.get_supabase().table(_KEYS_TABLE)
    rows = table.select("wrapped").eq("user_id", user_id).execute().data
    if not rows:
        wrapped = base64.b64encode(vault_client.memory_seal(user_id, os.urandom(32))).decode()
        # Two first writes for one owner can race. The table keeps the first key and both writers then use it.
        table.upsert({"user_id": user_id, "wrapped": wrapped}, on_conflict="user_id", ignore_duplicates=True).execute()
        rows = table.select("wrapped").eq("user_id", user_id).execute().data
        if not rows:
            raise SealError("the vault-held memory key was not stored")
    key = vault_client.memory_open(user_id, base64.b64decode(rows[0]["wrapped"]))
    if len(key) != 32:
        raise SealError("the vault opened a memory key of the wrong size")
    return key


def _vault_key(user_id: str) -> bytes | None:
    """The owner's vault-held key, or None when this server has no vault or the vault cannot open the key now.

    Raises MemoryWiped when the vault refused because the owner wiped the persona. A wipe is the owner saying
    "forget": unlike a vault that is down, it never falls back to the server key.
    """
    if not vault_client.configured():
        return None
    now = time.monotonic()
    with _vault_keys_lock:
        hit = _vault_keys.get(user_id)
    if hit and hit[0] > now:
        if hit[2]:
            raise MemoryWiped("the owner switched this agent off in the vault")
        return hit[1]
    key: bytes | None = None
    wiped = False
    try:
        key = _open_or_make_vault_key(user_id)
    except vault_client.VaultWiped:
        wiped = True
        if user_id not in _wipes_logged:
            _wipes_logged.add(user_id)
            logger.warning("[sealed-memory] user %s wiped their persona in the vault; memory is off for it", user_id)
            # The wipe route deletes the key too; this catches a wipe that reached the vault some other way.
            forget_vault_key(user_id)
    except vault_client.VaultUnavailable as error:
        logger.warning("[sealed-memory] the vault cannot open user %s's memory key now: %s", user_id, error)
    except Exception:
        # Most often the key table is not there yet (its migration has not run). Memory keeps to the server key.
        logger.exception("[sealed-memory] getting user %s's vault-held memory key failed", user_id)
    if key is not None:
        _wipes_logged.discard(user_id)
    with _vault_keys_lock:
        if len(_vault_keys) >= _VAULT_KEYS_MAX:
            _vault_keys.clear()
        _vault_keys[user_id] = (now + (_VAULT_KEY_SECONDS if key else _VAULT_RETRY_SECONDS), key, wiped)
    if wiped:
        raise MemoryWiped("the owner switched this agent off in the vault")
    return key


def forget_vault_key(user_id: str) -> bool:
    """Delete the owner's vault-sealed memory key, after a wipe. A wipe forgets for good: should the vault ever open
    this persona's keys again, nothing sealed before the wipe can be opened, because the key it sealed is gone.
    Returns False (logged) when the database did not take the delete; the next touch of memory tries again."""
    with _vault_keys_lock:
        _vault_keys.pop(user_id, None)
    try:
        config.get_supabase().table(_KEYS_TABLE).delete().eq("user_id", user_id).execute()
    except Exception:
        logger.exception("[sealed-memory] deleting user %s's memory key after a wipe failed", user_id)
        return False
    return True


def vault_holds_key(user_id: str) -> bool:
    """Whether new memory for this owner is being sealed under their vault-held key right now."""
    try:
        return _vault_key(user_id) is not None
    except MemoryWiped:
        return False


def memory_wiped(user_id: str) -> bool:
    """Whether the owner wiped their persona in the vault, so memory is off for it."""
    try:
        _vault_key(user_id)
    except MemoryWiped:
        return True
    return False


def sealed_by(sealed: str) -> str:
    return SEALED_BY_VAULT if sealed.startswith(_VAULT_MARK) else SEALED_BY_SERVER


def seal(user_id: str, collection: str, row_id: str, payload: dict) -> str:
    """Seal under the owner's vault-held key when the vault can open it, else under the server key, so a stopped
    vault never stops the persona remembering. Such a row moves to the vault-held key when next read."""
    nonce = os.urandom(_NONCE_BYTES)
    # Which key sealed a row is read from the row itself, never trusted from what is inside it.
    plain = json.dumps({k: v for k, v in payload.items() if k != "sealed_by"}, separators=(",", ":"), default=str)
    associated = _associated(user_id, collection, row_id)
    vault_key = _vault_key(user_id)
    if vault_key is not None:
        sealed = AESGCM(vault_key).encrypt(nonce, plain.encode(), associated)
        return _VAULT_MARK + base64.b64encode(nonce + sealed).decode()
    sealed = AESGCM(owner_key(user_id)).encrypt(nonce, plain.encode(), associated)
    return base64.b64encode(nonce + sealed).decode()


def unseal(user_id: str, collection: str, row_id: str, sealed: str) -> dict:
    """Open one row. Raises VaultLocked while the vault cannot open the owner's key, MemoryWiped after a wipe (rows
    still on the server key included: the persona keeps nothing it can read once the owner switched it off)."""
    vault_key = _vault_key(user_id)
    if sealed.startswith(_VAULT_MARK):
        if vault_key is None:
            raise VaultLocked("this row is sealed by the vault, which cannot open it right now")
        key = vault_key
        blob = base64.b64decode(sealed[len(_VAULT_MARK):])
    else:
        key = owner_key(user_id)
        blob = base64.b64decode(sealed)
    plain = AESGCM(key).decrypt(blob[:_NONCE_BYTES], blob[_NONCE_BYTES:], _associated(user_id, collection, row_id))
    return json.loads(plain)


# One worker: moving rows to the vault-held key is a one-time background chore and must not crowd out requests.
_resealer = ThreadPoolExecutor(max_workers=1, thread_name_prefix="memory-reseal")
_resealing: set[str] = set()
_resealing_lock = threading.Lock()


def _reseal(user_id: str, collection: str, row_id: str, old: str, payload: dict) -> None:
    try:
        new = seal(user_id, collection, row_id, payload)
        if sealed_by(new) != SEALED_BY_VAULT:
            return
        table = config.get_supabase().table(_TABLE)
        rows = table.select("sealed,updated_at").eq("id", row_id).eq("collection", collection).execute().data
        # Only if the row is as it was read: a write since then (Mem0 updating the fact) wins over this move. The
        # check is on updated_at, not on the ciphertext, which for a long draft is too big to put in a request's URL.
        if not rows or rows[0]["sealed"] != old:
            return
        (
            table.update({"sealed": new})
            .eq("id", row_id).eq("collection", collection).eq("updated_at", rows[0]["updated_at"]).execute()
        )
    except Exception:
        logger.exception("[sealed-memory] moving row %s of user %s to the vault-held key failed", row_id, user_id)
    finally:
        with _resealing_lock:
            _resealing.discard(row_id)


def _reseal_later(user_id: str, collection: str, row_id: str, old: str, payload: dict) -> None:
    """Queue a row sealed with the server key to be sealed again with the vault-held key, when the vault is up."""
    if not vault_holds_key(user_id):
        return
    with _resealing_lock:
        if row_id in _resealing:
            return
        _resealing.add(row_id)
    _resealer.submit(_reseal, user_id, collection, row_id, old, payload)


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

    def _open(self, owner: str, row_id: str, sealed: str) -> dict:
        """The row's payload, with `sealed_by` saying which key sealed it. A row still on the server key is queued to
        move to the vault-held key; this read reports it as it is now."""
        payload = unseal(owner, self.collection_name, row_id, sealed)
        by = sealed_by(sealed)
        if by == SEALED_BY_SERVER:
            _reseal_later(owner, self.collection_name, row_id, sealed, payload)
        return {**payload, "sealed_by": by}

    def _open_all(self, owner: str, rows: list[dict]) -> list[tuple[dict, dict]]:
        """Each row with its opened payload. Rows the vault cannot open right now are left out, never dropped."""
        opened, locked, dead = [], 0, 0
        for row in rows:
            try:
                opened.append((row, self._open(owner, str(row["id"]), row["sealed"])))
            except MemoryWiped:
                # Memory is off for this owner: nothing opens, and the wipe was logged once already.
                return []
            except VaultLocked:
                locked += 1
            except InvalidTag:
                # Sealed under a key a wipe deleted (forget_vault_key): it can never open again, by design.
                dead += 1
        if locked:
            logger.warning("[sealed-memory] %d row(s) of user %s wait for the vault to open them", locked, owner)
        if dead:
            logger.warning("[sealed-memory] %d row(s) of user %s were sealed before a wipe and stay closed", dead, owner)
        return opened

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
        results = [
            _Row(id=str(row["id"]), score=max(0.0, float(row["similarity"])), payload=payload)
            for row, payload in self._open_all(owner, found)
            if matches(payload, filters)
        ]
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
        return _Row(id=str(rows[0]["id"]), score=None, payload=self._open(rows[0]["user_id"], str(rows[0]["id"]), rows[0]["sealed"]))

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
        return [[
            _Row(id=str(row["id"]), score=None, payload=payload)
            for row, payload in self._open_all(owner, rows)
            if matches(payload, filters)
        ]]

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
            if not _server_key_set() and not vault_client.configured():
                raise SealError("neither MEMORY_SEAL_KEY nor a vault is set")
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
    return bool((_server_key_set() or vault_client.configured()) and config.CUSTOM_LLM_BASE_URL)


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


# Splits text after a sentence's closing mark or at a line break.
_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+|\n+")
# A word for matching a fact to the sentence it came from: letters and digits, three or more.
_WORD = re.compile(r"[^\W_]{3,}")


def _words(text: str) -> set[str]:
    return set(_WORD.findall(text.lower()))


def excerpt(message: str, fact: str) -> str:
    """The part of the owner's message a fact came from: the whole message when short, else its sentence sharing
    the most words with the fact."""
    flat = " ".join(message.split())
    if len(flat) <= EXCERPT_CHARS:
        return flat
    sentences = [" ".join(part.split()) for part in _SENTENCE_BREAK.split(message) if part.strip()]
    wanted = _words(fact)
    best = max(sentences, key=lambda sentence: len(_words(sentence) & wanted))
    return best if len(best) <= EXCERPT_CHARS else best[:EXCERPT_CHARS].rstrip() + "…"


def _as_fact(row: dict) -> dict:
    fact = row.get("memory") or ""
    meta = row.get("metadata") or {}
    return {
        "id": row.get("id"),
        "fact": fact,
        "sha256": fact_digest(fact),
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
        "score": row.get("score"),
        "source": meta.get("source", "chat"),
        "predicate": meta.get("predicate", ""),
        "value": meta.get("value", ""),
        "source_excerpt": excerpt(meta.get("source_message") or "", fact) or None,
        "conversation_id": meta.get("conversation_id") or None,
        "message_id": meta.get("message_id") or None,
        "corrects": meta.get("corrects") or None,
        "sealed_by": meta.get("sealed_by", SEALED_BY_SERVER),
    }


def _message_id_of(user_id: str, conversation_id: str | None, text: str) -> str:
    """The id of the owner's chat message these words were, so a fact can point back to it. "" when not found."""
    if not conversation_id:
        return ""
    try:
        rows = (
            config.get_supabase().table("chat_messages").select("id,content")
            .eq("user_id", user_id).eq("conversation_id", conversation_id).eq("role", "user")
            .order("created_at", desc=True).limit(5).execute().data
            or []
        )
    except Exception as error:
        logger.warning("[sealed-memory] finding the source message failed for user %s: %s", user_id, error)
        return ""
    wanted = text.strip()
    return next((str(row["id"]) for row in rows if (row.get("content") or "").strip() == wanted), "")


def remember_chat(user_id: str, user_message: str, reply: str, conversation_id: str | None) -> list[dict]:
    """Let Mem0 pick what is worth keeping from one exchange. Returns the facts it added.

    Only the owner's own words go in: given the reply too, Mem0 kept what the persona found on the web as facts
    about the owner (21 Nov: a page it summarised became three "facts"). The message is kept with each fact, sealed
    like the fact, so the owner can see where it came from.
    """
    added = _facts(engine().add(
        [{"role": "user", "content": user_message}],
        user_id=user_id,
        metadata={
            "source": "chat",
            "conversation_id": conversation_id or "",
            "message_id": _message_id_of(user_id, conversation_id, user_message),
            "source_message": user_message[:SOURCE_MESSAGE_CHARS],
        },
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


def learn_summary(user_id: str, summary: str, source: str, conversation_id: str | None = None) -> list[dict]:
    """Let Mem0 pick what is new in an app's summary of the owner, next to what it already knows."""
    metadata = {"source": source, "source_message": summary[:SOURCE_MESSAGE_CHARS]}
    if conversation_id:
        metadata["conversation_id"] = conversation_id
    added = _facts(engine().add(summary, user_id=user_id, metadata=metadata))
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
    """Forget one fact, if it is this owner's, and the earlier versions it replaced. The store only ever opens rows
    with their own owner's key."""
    row = engine().get(memory_id)
    if not row or row.get("user_id") != user_id:
        return False
    engine().delete(memory_id)
    _receipt(user_id, memory_id, row.get("memory") or "", remembered=False, decided_by="you")
    _forget_earlier_versions(user_id, memory_id)
    return True


def _superseded_store() -> SealedVectorStore:
    return SealedVectorStore(collection_name=SUPERSEDED)


def _forget_earlier_versions(user_id: str, memory_id: str) -> None:
    """A forgotten fact takes the versions it replaced with it: forgetting must not leave the older words behind."""
    try:
        listed = _superseded_store().list(filters={"user_id": user_id}, top_k=500)[0]
    except Exception:
        logger.exception("[sealed-memory] reading replaced facts failed for user %s", user_id)
        return
    by_replacement: dict[str, list[_Row]] = {}
    for row in listed:
        by_replacement.setdefault(str((row.payload or {}).get("superseded_by") or ""), []).append(row)
    pending = [memory_id]
    while pending:
        for row in by_replacement.pop(pending.pop(), []):
            _superseded_store().delete(row.id)
            pending.append(str((row.payload or {}).get("was_id") or ""))


def _retire(user_id: str, memory_id: str, replaced_by: str, replaced_with: str) -> str:
    """Copy a fact into the superseded collection, marked with what replaced it and when. Returns the copy's id."""
    rows = (
        config.get_supabase().table(_TABLE).select("id,user_id,embedding,sealed")
        .eq("id", memory_id).eq("collection", COLLECTION).execute().data
    )
    if not rows or rows[0]["user_id"] != user_id:
        raise SealError("the fact to replace is no longer there")
    payload = unseal(user_id, COLLECTION, memory_id, rows[0]["sealed"])
    copy_id = str(uuid.uuid4())
    payload.update({
        "was_id": memory_id,
        "superseded_by": replaced_by,
        "replaced_with": replaced_with,
        "valid_to": datetime.now(timezone.utc).isoformat(),
    })
    config.get_supabase().table(_TABLE).insert({
        "id": copy_id,
        "collection": SUPERSEDED,
        "user_id": user_id,
        "embedding": rows[0]["embedding"],
        "sealed": seal(user_id, SUPERSEDED, copy_id, payload),
    }).execute()
    return copy_id


def correct(user_id: str, memory_id: str, fact: str) -> dict | None:
    """Replace one of the owner's facts with their own wording. None when the fact is not this owner's.

    The old fact is not deleted but kept, marked with what replaced it and when (the bi-temporal model of Zep's
    Graphiti), so the owner can see what the persona believed before. All or nothing: if any step fails, the old fact
    stays as it was and no new one is left behind.
    """
    fact = " ".join(fact.split())[:280]
    if not fact:
        raise ValueError("a correction needs words")
    old = engine().get(memory_id)
    if not old or old.get("user_id") != user_id:
        return None
    old_text = old.get("memory") or ""
    added = _facts(engine().add(fact, user_id=user_id, infer=False, metadata={"source": "you", "corrects": memory_id}))
    if not added:
        raise SealError("the corrected fact was not kept")
    new_id = added[0]["id"]
    copy_id = None
    try:
        copy_id = _retire(user_id, memory_id, new_id, fact)
        engine().delete(memory_id)
    except Exception:
        engine().delete(new_id)
        if copy_id:
            _superseded_store().delete(copy_id)
        raise
    from agent import receipts

    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Corrected something it knew about you",
        detail=f"sealed fact sha256:{fact_digest(old_text)} replaced by sha256:{fact_digest(fact)}",
        app="memory",
        source=f"memory:correct:{memory_id}",
    )
    kept = engine().get(new_id)
    return {
        "fact": _as_fact(kept) if kept else {"id": new_id, "fact": fact, "sha256": fact_digest(fact)},
        "replaced": {"id": memory_id, "fact": old_text, "sha256": fact_digest(old_text)},
    }


def replaced(user_id: str, limit: int = 200) -> list[dict]:
    """Facts the owner corrected, newest correction first, each with what replaced it."""
    listed = _superseded_store().list(filters={"user_id": user_id}, top_k=limit)[0]
    rows = []
    for row in listed:
        payload = row.payload or {}
        old = str(payload.get("data") or "")
        rows.append({
            "id": row.id,
            "fact": old,
            "sha256": fact_digest(old),
            "replaced_with": payload.get("replaced_with") or "",
            "replaced_by": payload.get("superseded_by") or None,
            "valid_from": payload.get("created_at"),
            "valid_to": payload.get("valid_to"),
            "source": payload.get("source", "chat"),
            "source_excerpt": excerpt(str(payload.get("source_message") or ""), old) or None,
            "sealed_by": payload.get("sealed_by", SEALED_BY_SERVER),
        })
    return sorted(rows, key=lambda r: str(r["valid_to"] or ""), reverse=True)


def seal_counts(user_id: str) -> dict:
    """How the owner's facts are sealed right now: how many under the vault-held key, how many still under the
    server key. Read from the rows themselves, without opening any."""
    rows = (
        config.get_supabase().table(_TABLE).select("sealed")
        .eq("user_id", user_id).eq("collection", COLLECTION).execute().data
        or []
    )
    by_vault = sum(1 for row in rows if sealed_by(row["sealed"]) == SEALED_BY_VAULT)
    return {"facts": len(rows), "by_vault": by_vault, "by_server": len(rows) - by_vault}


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


# Security: remember_chat files a turn's request as the owner's own words, so a request that carries someone else's words
# (a workflow run's mail or web-link input, api/agent_events.py) would come back in later turns as facts about the owner.
# Such a turn runs inside kept_out(); the task that remembers is made inside the turn, so it carries this flag with it.
_kept_out: ContextVar[bool] = ContextVar("sealed_memory_kept_out", default=False)


@contextmanager
def kept_out() -> Iterator[None]:
    """No turn that ends within this block is remembered."""
    token = _kept_out.set(True)
    try:
        yield
    finally:
        _kept_out.reset(token)


async def remember_chat_later(user_id: str, user_message: str, reply: str, conversation_id: str | None) -> None:
    """After a reply is sent: keep what is worth keeping. A failure here never reaches the owner's chat."""
    if _kept_out.get() or not available() or not user_message.strip() or not reply.strip():
        return
    try:
        # Asked first, so a wiped persona does not spend a model call picking facts it may not keep.
        if await asyncio.to_thread(memory_wiped, user_id):
            return
        await asyncio.to_thread(remember_chat, user_id, user_message, reply, conversation_id)
    except MemoryWiped:
        # Refused by design, and already logged once by _vault_key.
        return
    except Exception:
        logger.exception("[sealed-memory] remembering a chat failed for user %s", user_id)


async def prompt_section_for(user_id: str, message: str) -> str:
    if not available():
        return ""
    try:
        if await asyncio.to_thread(memory_wiped, user_id):
            return ""
        return await asyncio.to_thread(prompt_section, user_id, message)
    except Exception:
        logger.exception("[sealed-memory] recall for the prompt failed for user %s", user_id)
        return ""
