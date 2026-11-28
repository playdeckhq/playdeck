"""
Take everything with you: one file with what the persona keeps about its owner.

    GET /api/account/export   a JSON download, playdeck-export-YYYY-MM-DD.json

On top of what "Download my data" already gives (api/persona.py export_account: the card, the
brief, chats, LinkedIn, contacts), it holds the sealed memory opened with the owner's own key,
the persona's picture of how the owner writes, every receipt with its hash and its Concordium
anchor, the apps connected and when, the to-dos, and whether Telegram is linked.

Connections are read by provider and date alone. No OAuth token is ever selected, so none can
end up in the file. Each export leaves a receipt.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Response
from postgrest.exceptions import APIError

import config
from agent import persona_voice, receipts, sealed_memory
from agent.concordium import gate
from api import persona as persona_api
from api import receipts as receipts_api
from api.auth import get_current_user
from services import telegram_store

logger = logging.getLogger(__name__)

router = APIRouter()

# Sealed memory is read in one go, so the limit only has to be above what any owner keeps.
MEMORY_LIMIT = 10_000
# PostgREST hands back at most this many rows per request, so receipts are read a page at a time.
PAGE_ROWS = 1000


def _memory(user_id: str) -> dict:
    if not sealed_memory.available():
        return {"available": False, "facts": []}
    return {"available": True, "facts": sealed_memory.everything(user_id, limit=MEMORY_LIMIT)}


def _own_receipts(user_id: str) -> list[dict]:
    """Every receipt on the owner's chain, oldest first."""
    rows: list[dict] = []
    while True:
        page = (
            receipts._table()
            .select("*")
            .eq("user_id", user_id)
            .order("seq")
            .range(len(rows), len(rows) + PAGE_ROWS - 1)
            .execute()
            .data
            or []
        )
        rows.extend(page)
        if len(page) < PAGE_ROWS:
            return rows


def _receipts(user_id: str) -> dict:
    try:
        record = gate.record_of(user_id)
    except gate.GateUnavailable as error:
        # The receipts themselves are in this database and go in the file. Only which anchor
        # covers each one is the gateway's to say, so those are left empty and the file says so.
        logger.warning("[export] the gate did not answer for %s: %s", user_id, error)
        record = None
    witnessed = record.witnessed if record else {}
    return {
        # False when there is no gateway or it did not answer: every "anchor" below is then empty.
        "anchors_read": record is not None,
        "own": [receipts_api._from_row(row, witnessed) for row in _own_receipts(user_id)],
        "calls_to_your_persona": [receipts_api._from_call(call) for call in (record.calls if record else [])],
    }


def _connections(user_id: str) -> list[dict]:
    rows = (
        config.get_supabase()
        .table("api_tokens")
        .select("provider, created_at")
        .eq("user_id", user_id)
        .order("created_at")
        .execute()
        .data
        or []
    )
    return [{"provider": row.get("provider"), "connected_at": row.get("created_at")} for row in rows]


def _todos(user_id: str) -> list[dict]:
    try:
        return (
            config.get_supabase()
            .table("brief_todos")
            .select("*")
            .eq("user_id", user_id)
            .order("created_at")
            .execute()
            .data
            or []
        )
    except APIError as error:
        # PGRST205: a server set up before to-dos existed has no table for them, so there are none.
        if getattr(error, "code", None) == "PGRST205":
            return []
        raise


def _gather(user: dict) -> dict:
    user_id = user["id"]
    bundle = persona_api.export_account(user_id, user)
    # Replaced by `connections` below, which also says when each app was connected.
    bundle.pop("connected_providers", None)
    return {
        **bundle,
        "exported_at": receipts.canonical_time(datetime.now(timezone.utc)),
        "memory": _memory(user_id),
        "receipts": _receipts(user_id),
        "connections": _connections(user_id),
        "telegram_linked": telegram_store.get_chat_id_for_user(user_id) is not None,
        "todos": _todos(user_id),
    }


@router.get("/export")
async def export_everything(user: dict = Depends(get_current_user)):
    user_id = user["id"]
    try:
        bundle = await asyncio.to_thread(_gather, user)
        card, stats = await persona_voice.overview(user_id)
    except Exception as error:
        logger.exception("[export] gathering the data of %s failed", user_id)
        raise HTTPException(
            status_code=500, detail="Your data could not be gathered, so nothing was downloaded. Try again in a minute."
        ) from error
    bundle["voice"] = {"card": card, "stats": stats}

    await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Exported your data",
        # The app shows an action's detail after the word "You".
        detail="downloaded everything your persona keeps as one file",
    )

    filename = f"playdeck-export-{datetime.now(timezone.utc).date().isoformat()}.json"
    return Response(
        content=json.dumps(bundle, ensure_ascii=False, indent=2, default=str),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            # The file holds the owner's opened memory: no shared cache may keep a copy.
            "Cache-Control": "no-store",
        },
    )
