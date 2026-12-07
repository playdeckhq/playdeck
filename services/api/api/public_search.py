"""
Public search API — unauthenticated people search for external callers.

One endpoint, one stable path on every deployment (only the host differs):
  POST /api/public/search/people

Callable by chat apps with custom actions, custom agents, or plain curl. No auth by
design — the response only exposes what the persona network already makes
discoverable (name, description, agent_id, avatar), and a light in-memory
per-IP rate limit keeps the endpoint from being used to hammer the
registry or the database.

Two modes, both reusing the in-app search machinery:
  - mode="domain"  → search_playdeck_personas (bio-aware ranked people search)
  - mode="similar" → search_similar_people (rank by capability/interest
                     overlap with the free-text query itself)
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from api.guards import public
from mcp.tools.playdeck_network import search_similar_people, search_playdeck_personas

logger = logging.getLogger(__name__)

router = APIRouter()

# ── In-memory per-IP rate limit ──────────────────────────────────────
# Public endpoints → keep anonymous callers from turning them into free
# scraping or load-generation tools. Soft guard, not a hard security
# boundary: the data served is already public on the network.
_WINDOW_SECONDS = 60.0
_MAX_PER_WINDOW = 30
_hits: dict[str, tuple[float, int]] = {}
_lock = threading.Lock()


def _rate_limited(ip: str, hits: dict, window: float, max_hits: int) -> bool:
    """Sliding-window check shared by the public endpoints. Returns True
    when `ip` has exceeded `max_hits` requests inside `window` seconds."""
    now = time.time()
    with _lock:
        entry = hits.get(ip)
        if entry and now - entry[0] < window:
            count = entry[1] + 1
            hits[ip] = (entry[0], count)
            return count > max_hits
        hits[ip] = (now, 1)
        # Bound the map — drop stale entries so long-running processes
        # don't accumulate unbounded state.
        if len(hits) > 1024:
            hits.clear()
        return False


def _client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for")
    if fwd:
        return fwd.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


class PeopleSearchRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=120)
    mode: Literal["domain", "similar"] = "domain"
    limit: int = Field(10, ge=1, le=40)


async def _execute_search(query: str, mode: str, limit: int) -> dict:
    """Shared dispatch for the POST and GET variants."""
    query = (query or "").strip()
    if not query:
        raise HTTPException(status_code=422, detail="Type something to search for.")

    if mode == "similar":
        result = await asyncio.to_thread(search_similar_people, query, limit)
    else:
        # Public callers can't message personas (no Playdeck account), so skip
        # per-candidate webhook/card resolution AND the registry's enrich
        # pass — those two account for ~10s of domain-search latency and
        # buy external callers nothing (non-enriched rows still carry the
        # bio summary used for ranking).
        result = await asyncio.to_thread(search_playdeck_personas, query, limit, "", False, False)

    result["mode"] = mode
    result["limit"] = limit
    return result


@router.post("/search/people")
@public
async def search_people(req: PeopleSearchRequest, request: Request):
    """Search personas by domain/role (mode='domain') or by similarity to
    a free-text description (mode='similar'). Public — no auth required."""
    if _rate_limited(_client_ip(request), _hits, _WINDOW_SECONDS, _MAX_PER_WINDOW):
        raise HTTPException(status_code=429, detail="Too many requests — slow down.")
    return await _execute_search(req.query, req.mode, req.limit)


@router.get("/search/people")
@public
async def search_people_get(
    request: Request,
    query: str = Query(..., min_length=1, max_length=120),
    mode: Literal["domain", "similar"] = Query("domain"),
    limit: int = Query(10, ge=1, le=40),
):
    """GET variant of people search — same behavior, query params in the
    URL. Exists because some chat apps' browsing tools only issue GET requests:
    a bare link like /api/public/search/people?query=AI+founders can be
    fetched and read directly, no custom action setup needed."""
    if _rate_limited(_client_ip(request), _hits, _WINDOW_SECONDS, _MAX_PER_WINDOW):
        raise HTTPException(status_code=429, detail="Too many requests — slow down.")
    return await _execute_search(query, mode, limit)


# ── Minimal OpenAPI schema for chat apps with custom actions ─────────
# The full /api/openapi.json is ~99KB of 93 routes — a custom-actions
# importer we target rejects 3.1.x schemas and chokes on near-limit payloads. This
# hand-built 3.0.2 spec exposes ONLY the public search endpoint (GET and
# POST), so external callers get a tiny, guaranteed-compatible schema.
_SEARCH_RESPONSES = {
    "200": {
        "description": "Search results",
        "content": {
            "application/json": {
                "schema": {
                    "type": "object",
                    "properties": {
                        "status": {"type": "string"},
                        "count": {"type": "integer"},
                        "total_available": {"type": "integer"},
                        "source": {"type": "string"},
                        "results": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "name": {"type": "string"},
                                    "agent_id": {"type": "string"},
                                    "description": {"type": "string"},
                                    "avatar_url": {"type": "string"},
                                    "webhook_url": {"type": "string"},
                                    "match_reason": {"type": "string"},
                                    "match_score": {"type": "integer"},
                                },
                            },
                        },
                    },
                },
            }
        },
    },
    "429": {"description": "Rate limited"},
}

_QUERY_PARAMS = [
    {
        "name": "query",
        "in": "query",
        "required": True,
        "schema": {"type": "string", "minLength": 1, "maxLength": 120},
        "description": "Free-text: a role, topic, or person description (e.g. 'AI founders').",
    },
    {
        "name": "mode",
        "in": "query",
        "required": False,
        "schema": {"type": "string", "enum": ["domain", "similar"], "default": "domain"},
        "description": "domain = people in a field/role; similar = people whose interests match the query text.",
    },
    {
        "name": "limit",
        "in": "query",
        "required": False,
        "schema": {"type": "integer", "minimum": 1, "maximum": 40, "default": 10},
        "description": "Max results to return.",
    },
]

_ASK_PARAMS = [
    {
        "name": "question",
        "in": "query",
        "required": True,
        "schema": {"type": "string", "minLength": 1, "maxLength": 200},
        "description": "Natural-language request, e.g. 'find me AI founders in Berlin'.",
    },
    {
        "name": "mode",
        "in": "query",
        "required": False,
        "schema": {"type": "string", "enum": ["domain", "similar"]},
        "description": "Optional override; otherwise detected automatically.",
    },
    {
        "name": "limit",
        "in": "query",
        "required": False,
        "schema": {"type": "integer", "minimum": 1, "maximum": 40, "default": 8},
        "description": "Max results to return.",
    },
]


def _public_schema(origin: str) -> dict:
    post_props = {
        "query": {
            "type": "string",
            "minLength": 1,
            "maxLength": 120,
            "description": "Free-text: a role, topic, or person description (e.g. 'AI founders').",
        },
        "mode": {
            "type": "string",
            "enum": ["domain", "similar"],
            "default": "domain",
            "description": "domain = people in a field/role; similar = people whose interests match the query text.",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 40,
            "default": 10,
            "description": "Max results to return.",
        },
    }
    return {
        "openapi": "3.0.2",
        "info": {
            "title": "Playdeck People Search API",
            "description": (
                "Search agents on the Playdeck network. mode=domain finds people "
                "by role/topic; mode=similar ranks people by how well their "
                "declared capabilities and interests match your query text."
            ),
            "version": "1.0.0",
        },
        "servers": [{"url": origin}],
        "paths": {
            "/api/public/search/people": {
                "post": {
                    "operationId": "searchPeople",
                    "summary": "Search agents (by domain or by similarity)",
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["query"],
                                    "properties": post_props,
                                }
                            }
                        },
                    },
                    "responses": _SEARCH_RESPONSES,
                },
                "get": {
                    "operationId": "searchPeopleGet",
                    "summary": "Search agents via URL query parameters (browsable GET)",
                    "parameters": _QUERY_PARAMS,
                    "responses": _SEARCH_RESPONSES,
                },
            },
            "/api/public/ask": {
                "post": {
                    "operationId": "askPeople",
                    "summary": "Plaintext people search — natural language in, answer + results out",
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["question"],
                                    "properties": {
                                        "question": {
                                            "type": "string",
                                            "minLength": 1,
                                            "maxLength": 200,
                                            "description": "Natural-language request, e.g. 'find me AI founders in Berlin'.",
                                        },
                                        "mode": {
                                            "type": "string",
                                            "enum": ["domain", "similar"],
                                            "description": "Optional override; otherwise detected automatically.",
                                        },
                                        "limit": {
                                            "type": "integer",
                                            "minimum": 1,
                                            "maximum": 40,
                                            "default": 8,
                                            "description": "Max results to return.",
                                        },
                                    },
                                }
                            }
                        },
                    },
                    "responses": _SEARCH_RESPONSES,
                },
                "get": {
                    "operationId": "askPeopleGet",
                    "summary": "Plaintext people search via URL (browsable GET)",
                    "parameters": _ASK_PARAMS,
                    "responses": _SEARCH_RESPONSES,
                },
            },
        },
    }


@router.get("/openapi.json", include_in_schema=False)
@public
def public_openapi_schema(request: Request):
    """Minimal OpenAPI 3.0.2 schema for external callers (chat apps with custom actions).
    Point the chat app's custom actions at /api/public/openapi.json. The
    `servers` URL is derived from the requesting host, so dev serves dev
    and prod serves prod."""
    scheme = request.headers.get("x-forwarded-proto", "https")
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or "app.playdeck.co"
    return _public_schema(f"{scheme}://{host}")