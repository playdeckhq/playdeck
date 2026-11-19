"""
Memory Layer Client — typed HTTP client for the PLAYDECK assertion graph.

Integrates agent-persona with the memory-layer backend so personas can:
  1. Retrieve relevant user context before building the system prompt.
  2. Ingest conversation turns after each exchange for long-term memory.
  3. Confirm / forget facts on behalf of the user.

All calls are fire-and-forget safe — memory-layer being down never
blocks the persona from responding.
"""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

import config

logger = logging.getLogger(__name__)

# ── Data types ───────────────────────────────────────────────────────


@dataclass
class MemoryAssertion:
    """A single fact the memory layer knows about a user."""

    statement: str          # human-readable assertion
    predicate: str          # e.g. is_working_on, is_interested_in
    object: str             # the object value
    object_type: str        # entity type
    confidence: float       # 0.0–0.97
    relevance: float = 1.0  # cosine similarity to the query topic (if topic-scoped)
    source_system: str = ""       # provenance tag: twitter/linkedin/github/mcp/…
    observed_at: str | None = None  # when the fact was recorded (ISO)
    stale: bool = False           # older context the memory layer returned only because it matched the topic


@dataclass
class MemoryContext:
    """A page of relevant assertions loaded for a prompt."""

    assertions: list[MemoryAssertion] = field(default_factory=list)
    from_cache: bool = False
    error: str | None = None


@dataclass
class IngestResult:
    chunks_inserted: int = 0
    chunks_skipped: int = 0
    error: str | None = None


# ── Helpers ──────────────────────────────────────────────────────────

# Predicates the syncs used to declare that the memory taxonomy has never accepted (memory
# answers 400 and the write was lost). Each maps to the predicate it was meant to be.
LEGACY_PREDICATES: dict[str, str] = {
    "is_interested_in": "is_learning",
    "works_at": "is_affiliated_with",
    "lives_in": "is_located_in",
}


def canonical_predicate(predicate: str) -> str:
    """The taxonomy predicate for a (possibly legacy) one; use when diffing against the graph."""
    return LEGACY_PREDICATES.get(predicate, predicate)



def is_enabled() -> bool:
    """Memory features are enabled when a shared JWT secret is configured.

    Public so every caller (orchestrator, nudge_engine, digital_twin,
    daily_brief, proactive_loop, twin.py, ...) checks the same thing one
    way instead of re-testing ``config.MEMORY_LAYER_JWT_SECRET`` truthiness
    inline everywhere.
    """
    return bool(config.MEMORY_LAYER_JWT_SECRET)


def _make_jwt(user_id: str) -> str:
    """Create a short-lived PLAYDECK JWT for the given user.

    Uses the shared HS256 secret so memory-layer can verify the token.
    """
    try:
        import jwt  # pyjwt — already in requirements via python-jose
    except ImportError:
        import jose.jwt as jwt  # fallback to python-jose

    now = int(time.time())
    payload = {
        "sub": user_id,
        "iss": "playdeck",
        "typ": "access",
        "iat": now,
        "exp": now + 300,  # 5 minutes — enough for a single request
    }
    return jwt.encode(payload, config.MEMORY_LAYER_JWT_SECRET, algorithm="HS256")


def _client() -> httpx.AsyncClient:
    """Return a shared httpx client with the memory-layer base URL."""
    return httpx.AsyncClient(
        base_url=config.MEMORY_LAYER_URL.rstrip("/"),
        timeout=httpx.Timeout(10.0, connect=5.0),
    )


# ── Public API ───────────────────────────────────────────────────────


def _keyword_relevance(topic: str, assertion: MemoryAssertion) -> float:
    """Client-side relevance score for ranking /me/context results.

    /me/context returns the user's facts without server-side semantic
    ranking (the topic-scoped /context/{user_id} endpoint is unavailable
    to the persona JWT — see the memory-layer follow-up), so we rank here:
    token overlap with the topic, object matches weighted above statement
    matches. Zero-match facts fall back to confidence ordering by callers.
    """
    tokens = {t for t in re.split(r"[^a-z0-9]+", (topic or "").lower()) if len(t) > 2}
    if not tokens:
        return 0.0
    object_text = (assertion.object or "").lower()
    statement_text = assertion.statement.lower()
    score = 0.0
    for token in tokens:
        if token in object_text:
            score += 3.0
        if token in statement_text:
            score += 1.0
    return score


async def get_context(
    user_id: str,
    topic: str,
    k: int | None = None,
    min_confidence: float | None = None,
) -> MemoryContext:
    """Fetch topic-relevant assertions from the user's memory graph.

    Reads GET /me/context (the combined context packet) with the topic, and uses the
    memory layer's own ranking when it returns one (facts carry a `section`, or a
    `relevance`). Older memory deploys ignore the topic and return an unranked slice;
    for those we fall back to ranking client-side with `_keyword_relevance`. The
    semantic /context/{user_id} endpoint rejects the persona JWT ("can only query your
    own context"), which is why this goes through /me/context.

    Args:
        user_id: The Supabase user UUID (same in both agent-persona and memory-layer).
        topic: Natural-language query used for client-side relevance ranking.
        k: Max assertions to return (default from config).
        min_confidence: Minimum confidence threshold (default from config).

    Returns:
        MemoryContext with assertions sorted by relevance (highest first).
        On error, returns empty context with error set — callers should
        degrade gracefully.
    """
    if not is_enabled():
        return MemoryContext()

    if k is None:
        k = config.MEMORY_LAYER_MAX_CONTEXT_ASSERTIONS
    if min_confidence is None:
        min_confidence = config.MEMORY_LAYER_MIN_CONFIDENCE

    token = _make_jwt(user_id)
    params: dict[str, Any] = {"k": min(k * 3, 50)}
    if (topic or "").strip():
        params["topic"] = topic.strip()[:500]

    try:
        async with _client() as client:
            resp = await client.get(
                "/me/context",
                params=params,
                headers={"Authorization": f"Bearer {token}"},
            )
            if resp.status_code == 403:
                # Not "no account" — the token/path mapping failed. Loud
                # enough to spot in prod logs, but never fatal for chat.
                logger.warning(
                    "[memory] /me/context 403 for %s: %s",
                    user_id, resp.text[:200],
                )
                return MemoryContext(error="forbidden")
            resp.raise_for_status()

            raw: list[dict[str, Any]] = resp.json().get("assertions", [])
            kept = [item for item in raw if float(item.get("confidence", 0)) >= min_confidence]
            assertions = [
                MemoryAssertion(
                    statement=item.get("statement", ""),
                    predicate=item.get("predicate", "unknown"),
                    object=item.get("object") or "",
                    object_type=item.get("object_type") or "unknown",
                    confidence=float(item.get("confidence", 0.0)),
                    relevance=float(item["relevance"]) if item.get("relevance") is not None else 0.0,
                    source_system=item.get("source_system") or "",
                    observed_at=item.get("observed_at"),
                    stale=bool(item.get("stale")),
                )
                for item in kept
            ]
            if any("section" in item for item in kept):
                # Ranked by the memory layer (relevance x confidence x freshness): keep its order.
                pass
            elif any(item.get("relevance") is not None for item in kept):
                # Topic-scoped but unranked by freshness: closest facts first.
                assertions.sort(key=lambda a: (a.relevance, a.confidence), reverse=True)
            else:
                # Older memory deploy: no topic support, so rank here.
                for a in assertions:
                    a.relevance = _keyword_relevance(topic, a)
                assertions.sort(key=lambda a: (a.relevance, a.confidence), reverse=True)
            assertions = assertions[:k]

            logger.debug(
                "[memory] loaded %d assertions for %s (topic=%r, confidence≥%.1f)",
                len(assertions), user_id, topic[:60], min_confidence,
            )
            return MemoryContext(assertions=assertions)

    except httpx.TimeoutException:
        logger.warning("[memory] /me/context timed out for %s", user_id)
        return MemoryContext(error="timeout")
    except httpx.HTTPStatusError as exc:
        logger.warning("[memory] /me/context HTTP %s for %s", exc.response.status_code, user_id)
        return MemoryContext(error=f"http_{exc.response.status_code}")
    except Exception as exc:
        logger.warning("[memory] /me/context failed for %s: %s", user_id, exc)
        return MemoryContext(error=str(exc)[:120])


async def list_assertions(user_id: str) -> list[MemoryAssertion]:
    """Fetch the user's full active assertion graph — every current fact,
    unranked (no topic filter, no confidence cutoff).

    Distinct from `get_context`: that's a topic-scoped, ranked slice for
    prompt injection; this is "everything", for surfaces like a settings
    page where the user wants to see (and confirm/forget) the whole graph.
    """
    if not is_enabled():
        return []

    token = _make_jwt(user_id)
    try:
        async with _client() as client:
            resp = await client.get(
                "/me/graph",
                headers={"Authorization": f"Bearer {token}"},
            )
            resp.raise_for_status()
            raw: list[dict[str, Any]] = resp.json()
            return [
                MemoryAssertion(
                    statement=item.get("statement", ""),
                    predicate=item.get("predicate", "unknown"),
                    object=item.get("object") or "",
                    object_type=item.get("object_type") or "unknown",
                    confidence=float(item.get("confidence", 0.0)),
                    relevance=1.0,
                    source_system=item.get("source_system") or "",
                    observed_at=item.get("observed_at"),
                )
                for item in raw
            ]
    except Exception as exc:
        logger.warning("[memory] /me/graph failed for %s: %s", user_id, exc)
        return []


async def ingest_turns(
    user_id: str,
    turns: list[dict[str, Any]],
    conversation_id: str | None = None,
    source_system: str = "agent-persona",
) -> IngestResult:
    """Persist conversation turns to the memory layer for async extraction.

    Only `role="user"` turns are processed by the memory pipeline (assistant
    turns are dropped server-side). This is fire-and-forget — errors are
    logged but never raised.

    Args:
        user_id: The Supabase user UUID.
        turns: List of dicts with `role` and `content` keys.
        conversation_id: Optional conversation identifier for grouping.
        source_system: Label for the originating system.
    """
    if not is_enabled():
        return IngestResult()
    if not turns:
        return IngestResult()

    token = _make_jwt(user_id)

    try:
        async with _client() as client:
            resp = await client.post(
                "/ingest",
                json={
                    "conversation_id": conversation_id,
                    "source_system": source_system,
                    "turns": turns,
                },
                headers={"Authorization": f"Bearer {token}"},
            )
            resp.raise_for_status()
            data = resp.json()
            result = IngestResult(
                chunks_inserted=data.get("chunks_inserted", 0),
                chunks_skipped=data.get("chunks_skipped", 0),
            )
            logger.debug(
                "[memory] ingested %d turns for %s: %d inserted, %d skipped",
                len(turns), user_id, result.chunks_inserted, result.chunks_skipped,
            )
            return result

    except Exception as exc:
        logger.debug("[memory] /ingest failed for %s: %s", user_id, exc)
        return IngestResult(error=str(exc)[:120])


async def confirm_by_ref(user_id: str, predicate: str, obj: str) -> bool:
    """Confirm a fact by its exact (predicate, object) pair — the shape the
    memory-layer's FactRef actually requires (assertions have no stable id).
    Use this directly when the caller already has the exact pair (e.g. a
    settings UI listing real assertions); use `confirm_fact` when only a
    loose natural-language description is available."""
    if not is_enabled():
        return False

    token = _make_jwt(user_id)
    try:
        async with _client() as client:
            resp = await client.post(
                "/me/confirm",
                json={"predicate": predicate, "object": obj},
                headers={"Authorization": f"Bearer {token}"},
            )
            resp.raise_for_status()
            return True
    except Exception as exc:
        logger.debug("[memory] /confirm failed for %s: %s", user_id, exc)
        return False


class MemoryEraseError(RuntimeError):
    """The memory service was asked to erase a user and did not confirm that it had."""


async def erase_user(user_id: str) -> bool:
    """Erase everything the memory service holds about this user.

    True when the service confirmed it. False when this API runs without a memory service, so
    there was nothing to erase. Raises MemoryEraseError when the service was asked and did not
    confirm: every other call in this file fails quietly, but a quiet failure here would leave
    what a persona remembered behind after its owner deleted the account.
    """
    if not is_enabled():
        return False
    try:
        async with _client() as client:
            response = await client.delete("/me", headers={"Authorization": f"Bearer {_make_jwt(user_id)}"})
    except httpx.HTTPError as error:
        raise MemoryEraseError(f"The memory service could not be reached ({type(error).__name__}).") from error
    if response.status_code != 200:
        raise MemoryEraseError(f"The memory service answered {response.status_code} when asked to erase a user.")
    return True


async def forget_by_ref(user_id: str, predicate: str, obj: str) -> bool:
    """Forget a fact by its exact (predicate, object) pair. See `confirm_by_ref`."""
    if not is_enabled():
        return False

    token = _make_jwt(user_id)
    try:
        async with _client() as client:
            resp = await client.post(
                "/me/forget",
                json={"predicate": predicate, "object": obj},
                headers={"Authorization": f"Bearer {token}"},
            )
            resp.raise_for_status()
            return True
    except Exception as exc:
        logger.debug("[memory] /forget failed for %s: %s", user_id, exc)
        return False


async def declare_fact(
    user_id: str,
    predicate: str,
    value: str,
    source_system: str = "user_confirmed",
) -> bool:
    """Write a user-authored PRIVATE memory fact directly (structured predicate/value).

    Distinct from ingest_turns (which runs async extraction) — this is an
    explicit, high-confidence declaration for the editable memory surface.
    `source_system` tags provenance (twitter/linkedin/github/mcp/…);
    defaults to user_confirmed for hand-declared facts.
    """
    if not is_enabled():
        return False
    predicate = canonical_predicate(predicate)
    token = _make_jwt(user_id)
    try:
        async with _client() as client:
            resp = await client.post(
                "/me/memory/declare",
                json={
                    "predicate": predicate,
                    "value": value,
                    "source_system": source_system,
                },
                headers={"Authorization": f"Bearer {token}"},
            )
            resp.raise_for_status()
            return True
    except Exception as exc:
        # A rejected declaration used to vanish at debug level (an out-of-taxonomy predicate
        # is a 400), which is how the Twitter and LinkedIn syncs lost their facts unseen.
        logger.warning(
            "[memory] /me/memory/declare failed for %s (%s=%r): %s", user_id, predicate, value, exc)
        return False


async def _find_fact_ref(user_id: str, fact_statement: str) -> tuple[str, str] | None:
    """Resolve a loose natural-language fact description to the
    (predicate, object) pair the API needs, by matching it against the
    user's current graph. Returns None when nothing matches."""
    needle = (fact_statement or "").strip().lower()
    if not needle:
        return None
    assertions = await list_assertions(user_id)
    if not assertions:
        return None
    for a in assertions:
        if needle in a.statement.lower() or a.statement.lower() in needle:
            return (a.predicate, a.object)
    for a in assertions:
        if a.object and (needle in a.object.lower() or a.object.lower() in needle):
            return (a.predicate, a.object)
    return None


async def confirm_fact(user_id: str, fact_statement: str) -> bool:
    """Boost confidence on a fact the user has explicitly confirmed, given a
    loose natural-language description of it (see `_find_fact_ref`)."""
    ref = await _find_fact_ref(user_id, fact_statement)
    if not ref:
        logger.debug("[memory] /confirm: no assertion matched %r for %s", fact_statement, user_id)
        return False
    return await confirm_by_ref(user_id, *ref)


async def forget_fact(user_id: str, fact_statement: str) -> bool:
    """Decay a fact the user wants forgotten, given a loose natural-language
    description of it (see `_find_fact_ref`)."""
    ref = await _find_fact_ref(user_id, fact_statement)
    if not ref:
        logger.debug("[memory] /forget: no assertion matched %r for %s", fact_statement, user_id)
        return False
    return await forget_by_ref(user_id, *ref)
