"""
Ask my persona: anyone may ask an owner's persona a question from its public card, and it answers only from what
the owner chose to share.

    GET  /api/sharing/                          the owner's choice, and the card's words for each field
    PUT  /api/sharing/                          change the choice; a change leaves a receipt
    GET  /api/public/persona/{user_id}/ask      200 when the persona takes questions, 404 otherwise
    POST /api/public/persona/{user_id}/ask      {question} -> {answer, sources, verified_owner}

The public routes answer 404 both for an owner who has questions off and for an address with no persona, so a
stranger cannot tell the two apart.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import deque

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from agent import public_answer, public_share, receipts
from api.auth import get_current_user
from api.guards import public
from api.public_search import _client_ip

logger = logging.getLogger(__name__)

sharing_router = APIRouter()
public_router = APIRouter()

MAX_QUESTION = 500

_NOT_TAKING_QUESTIONS = "This persona is not taking questions."


class _SlidingWindow:
    """At most `limit` hits per key inside any `seconds`-long stretch. In memory, so per process."""

    def __init__(self, limit: int, seconds: float, max_keys: int = 10_000):
        self.limit, self.seconds, self.max_keys = limit, seconds, max_keys
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def allow(self, key: str, now: float | None = None) -> bool:
        """Count one hit for `key` and say whether it is within the limit. A refused hit is not counted."""
        now = time.monotonic() if now is None else now
        with self._lock:
            hits = self._hits.setdefault(key, deque())
            while hits and now - hits[0] >= self.seconds:
                hits.popleft()
            if len(hits) >= self.limit:
                return False
            hits.append(now)
            if len(self._hits) > self.max_keys:
                self._forget_idle(now)
            return True

    def _forget_idle(self, now: float) -> None:
        # Keeps a long-running process from growing a key for every address that ever asked.
        for key in [k for k, hits in self._hits.items() if not hits or now - hits[-1] >= self.seconds]:
            del self._hits[key]

    def clear(self) -> None:
        with self._lock:
            self._hits.clear()


# Every question costs a model call and writes a receipt on the owner's chain.
# Per address: 10 in 10 minutes is room for a curious visitor's follow-ups, not for a script.
_per_address = _SlidingWindow(limit=10, seconds=10 * 60)
# Per persona: 200 a day caps what one owner's card can spend, and how many receipts land on their chain, even
# when many addresses ask at once (a card shared widely, or a script rotating addresses).
_per_persona = _SlidingWindow(limit=200, seconds=24 * 60 * 60)


class SharingBody(BaseModel):
    enabled: bool
    fields: list[str] = Field(default_factory=list, max_length=len(public_share.FIELDS))
    fact_ids: list[str] = Field(default_factory=list, max_length=public_share.MAX_FACTS)
    note: str = Field(default="", max_length=public_share.MAX_NOTE)


class AskBody(BaseModel):
    question: str = Field(min_length=1, max_length=MAX_QUESTION)


def _choice_payload(user_id: str, choice: dict, card: dict[str, str]) -> dict:
    return {**choice, "user_id": user_id, "card": card}


@sharing_router.get("/")
async def read_sharing(user: dict = Depends(get_current_user)):
    try:
        choice, card = await asyncio.to_thread(public_share.load, user["id"])
    except public_share.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")
    return _choice_payload(user["id"], choice, card)


def _change_words(before: dict, after: dict) -> str:
    if after["enabled"] != before["enabled"]:
        return "Let anyone ask your persona" if after["enabled"] else "Stopped letting anyone ask your persona"
    return "Changed what anyone may ask your persona about"


def _shared_words(choice: dict) -> str:
    facts = len(choice["fact_ids"])
    parts = [f"{len(choice['fields'])} card field{'s' if len(choice['fields']) != 1 else ''}",
             f"{facts} fact{'s' if facts != 1 else ''}"]
    if choice["note"]:
        parts.append("a note")
    return "shares " + ", ".join(parts)


@sharing_router.put("/")
async def change_sharing(body: SharingBody, user: dict = Depends(get_current_user)):
    try:
        before, after = await asyncio.to_thread(public_share.save, user["id"], body.model_dump())
        _, card = await asyncio.to_thread(public_share.load, user["id"])
    except public_share.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error))
    if after != before:
        await asyncio.to_thread(
            receipts.record,
            user["id"],
            kind="permission",
            decided_by="you",
            outcome="done",
            what=_change_words(before, after),
            detail=_shared_words(after),
        )
    return _choice_payload(user["id"], after, card)


def _verified_owner(user_id: str) -> bool:
    """The same reading the public card gives: a Concordium registration that is complete and not switched off."""
    from agent.concordium import registration

    try:
        record = registration.load_record(user_id)
    except Exception as error:
        logger.warning("[public-persona] could not read the Concordium record of %s: %s", user_id, error)
        return False
    return (record or {}).get("status") == "pinned"


async def _open_or_404(user_id: str) -> tuple[dict, dict]:
    opened = await asyncio.to_thread(public_share.open_persona, user_id)
    if opened is None:
        raise HTTPException(status_code=404, detail=_NOT_TAKING_QUESTIONS)
    return opened


@public_router.get("/persona/{user_id}/ask")
@public
async def persona_takes_questions(user_id: str):
    """Whether the card should show the question box. Says nothing about what is shared."""
    await _open_or_404(user_id)
    return {"open": True}


@public_router.post("/persona/{user_id}/ask")
@public
async def ask_persona(user_id: str, body: AskBody, request: Request):
    """A stranger's question, answered only from what the owner shared. Public, rate limited."""
    question = " ".join(body.question.split())
    if not question:
        raise HTTPException(status_code=422, detail="Write a question first.")
    # The address is checked before the database is read, so a flood from one address costs no lookups.
    if not _per_address.allow(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Too many questions. Wait a few minutes and try again.")
    row, choice = await _open_or_404(user_id)
    owner_id = row["user_id"]
    if not _per_persona.allow(owner_id):
        raise HTTPException(status_code=429, detail="This persona has answered all it can today. Try again tomorrow.")
    try:
        answered = await asyncio.to_thread(public_answer.answer, row, choice, question)
    except public_answer.AnswerUnavailable as error:
        logger.warning("[public-persona] no answer for %s: %s", owner_id, error)
        raise HTTPException(status_code=503, detail="Your question did not go through. Try again in a minute.")
    verified = await asyncio.to_thread(_verified_owner, owner_id)
    return {**answered, "verified_owner": verified}
