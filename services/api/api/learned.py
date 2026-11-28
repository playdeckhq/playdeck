"""
Learned API: what the persona learned from its owner, and the owner's say over it.

  GET   /api/learned/week                      the last days in one view: lessons, facts, corrections, sealing
  GET   /api/learned/recent?within=            lessons first stored in the last seconds (the toast after an edit)
  PATCH /api/learned/lessons/{lesson_id}       keep or remove one lesson about how the owner writes
  POST  /api/learned/facts/{memory_id}/correct replace one fact with the owner's wording, keeping the old one as replaced

Lessons come from agent/persona_voice.py, facts from agent/sealed_memory.py. Every change leaves a receipt that names
no content, only a SHA-256 of it. Lessons change how the persona words things; nothing here can give it a tool.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

import config
from agent import persona_voice, receipts, sealed_memory
from api.auth import get_current_user

logger = logging.getLogger(__name__)
router = APIRouter()

WEEK_DAYS = 7
_WIPED = "Memory is off for your persona since you wiped it in the vault."
# Postgres' and PostgREST's codes for a table that does not exist: the lessons migration has not run.
_MISSING_TABLE = {"42P01", "PGRST205"}


class LessonDecision(BaseModel):
    status: str = Field(pattern="^(kept|removed)$")


class Correction(BaseModel):
    fact: str = Field(min_length=1, max_length=280)


def _ready() -> None:
    if not sealed_memory.available():
        raise HTTPException(status_code=503, detail="Sealed memory is not set up on this server.")


def _missing_table(error: Exception) -> bool:
    return getattr(error, "code", None) in _MISSING_TABLE


def _moment(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _since(value: object, start: datetime) -> bool:
    moment = _moment(value)
    return moment is not None and moment >= start


def _lessons(user_id: str, rows: list[dict]) -> tuple[bool, list[dict]]:
    """Whether lessons can be stored here, and the owner's lessons. New habits in `rows` are stored first."""
    persona_voice.learn_lessons(user_id, rows)
    try:
        return True, persona_voice.stored_lessons(user_id)
    except Exception as error:
        if not _missing_table(error):
            raise
        # Before the migration: show what the edits teach today, read-only, as the card uses them.
        return False, [
            {
                "id": None,
                "rule": lesson.rule,
                "status": "proposed",
                "text": lesson.text,
                "examples": [{"before": before, "after": after} for before, after in lesson.examples],
                "evidence": lesson.evidence,
                "first_seen": None,
                "last_seen": None,
                "decided_at": None,
                "sealed_by": None,
            }
            for lesson in persona_voice.detect_lessons(rows)
        ]


def _forgotten_since(user_id: str, start: datetime) -> list[str]:
    """When each fact forgotten since `start` was forgotten, from the owner's receipts."""
    try:
        rows = (
            config.get_supabase().table("persona_receipts").select("at")
            .eq("user_id", user_id).like("source", "memory:forget:%")
            .gte("at", receipts.canonical_time(start)).execute().data
            or []
        )
    except Exception as error:
        logger.warning("[learned] counting forgotten facts failed for user %s: %s", user_id, error)
        return []
    return [str(row["at"]) for row in rows]


@router.get("/week")
def week(days: int = Query(default=WEEK_DAYS, ge=1, le=31), user: dict = Depends(get_current_user)):
    user_id = user["id"]
    until = datetime.now(timezone.utc)
    start = until - timedelta(days=days)
    if not sealed_memory.available():
        return {"available": False, "wiped": False, "since": start.isoformat(), "until": until.isoformat()}
    if sealed_memory.memory_wiped(user_id):
        return {"available": False, "wiped": True, "since": start.isoformat(), "until": until.isoformat()}

    voice = sealed_memory.voice_rows(user_id)
    lessons_ready, lessons = _lessons(user_id, voice)
    facts = sealed_memory.everything(user_id, limit=500)
    new_facts = [fact for fact in facts if _since(fact.get("created_at"), start)]
    corrected = [row for row in sealed_memory.replaced(user_id) if _since(row.get("valid_to"), start)]
    forgotten = _forgotten_since(user_id, start)
    edits = [
        row for row in voice
        if row.get("kind") == "edit" and float(row.get("edit_ratio") or 0.0) > 0.0 and _since(row.get("at"), start)
    ]
    new_lessons = [lesson for lesson in lessons if _since(lesson["first_seen"], start)]
    kept = [lesson for lesson in lessons if lesson["status"] == "kept" and _since(lesson["decided_at"], start)]

    timeline = (
        [{"at": lesson["first_seen"], "kind": "lesson"} for lesson in new_lessons]
        + [{"at": fact["created_at"], "kind": "fact"} for fact in new_facts]
        + [{"at": row["valid_to"], "kind": "correction"} for row in corrected]
        + [{"at": at, "kind": "forget"} for at in forgotten]
        + [{"at": row["at"], "kind": "edit"} for row in edits]
    )
    return {
        "available": True,
        "since": start.isoformat(),
        "until": until.isoformat(),
        "lessons_ready": lessons_ready,
        "lessons": lessons,
        "facts": {"new": new_facts, "corrected": corrected},
        "counts": {
            "lessons_new": len(new_lessons),
            "lessons_kept": len(kept),
            "facts_new": len(new_facts),
            "facts_corrected": len(corrected),
            "facts_forgotten": len(forgotten),
            "drafts_edited": len(edits),
        },
        "timeline": sorted(timeline, key=lambda event: str(event["at"])),
        "sealing": {**sealed_memory.seal_counts(user_id), "vault_holds_key": sealed_memory.vault_holds_key(user_id)},
    }


@router.get("/recent")
def recent(within: int = Query(default=120, ge=10, le=600), user: dict = Depends(get_current_user)):
    """Lessons first stored in the last `within` seconds, by this server's clock, so the app's clock never matters."""
    if not sealed_memory.available():
        return {"lessons": []}
    start = datetime.now(timezone.utc) - timedelta(seconds=within)
    try:
        lessons = persona_voice.stored_lessons(user["id"])
    except Exception as error:
        if not _missing_table(error):
            raise
        return {"lessons": []}
    return {"lessons": [l for l in lessons if l["status"] == "proposed" and _since(l["first_seen"], start)]}


@router.patch("/lessons/{lesson_id}")
def decide_lesson(lesson_id: UUID, body: LessonDecision, user: dict = Depends(get_current_user)):
    _ready()
    try:
        lesson = persona_voice.decide_lesson(user["id"], str(lesson_id), body.status)
    except sealed_memory.MemoryWiped as error:
        raise HTTPException(status_code=410, detail=_WIPED) from error
    except sealed_memory.VaultLocked as error:
        raise HTTPException(status_code=503, detail="This lesson is sealed by the vault, which is not running right now.") from error
    except Exception as error:
        if _missing_table(error):
            raise HTTPException(status_code=503, detail="Lessons are not set up on this server yet.") from error
        raise
    if lesson is None:
        raise HTTPException(status_code=404, detail="No such lesson.")
    return {"lesson": lesson}


@router.post("/facts/{memory_id}/correct")
def correct_fact(memory_id: str, body: Correction, user: dict = Depends(get_current_user)):
    _ready()
    try:
        result = sealed_memory.correct(user["id"], memory_id, body.fact)
    except sealed_memory.MemoryWiped as error:
        raise HTTPException(status_code=410, detail=_WIPED) from error
    except sealed_memory.VaultLocked as error:
        raise HTTPException(status_code=503, detail="This fact is sealed by the vault, which is not running right now.") from error
    except ValueError as error:
        raise HTTPException(status_code=400, detail="A correction needs words.") from error
    if result is None:
        raise HTTPException(status_code=404, detail="No such fact in your memory.")
    return result
