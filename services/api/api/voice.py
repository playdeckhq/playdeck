"""
Voice API: the owner's view of how their persona writes for them (agent/persona_voice.py).

  GET /api/voice/   the style card the persona follows, and how often the owner approved a draft as written
"""

from __future__ import annotations

from fastapi import APIRouter, Depends

from agent import persona_voice
from api.auth import get_current_user

router = APIRouter()


@router.get("/")
async def my_voice(user: dict = Depends(get_current_user)):
    card, stats = await persona_voice.overview(user["id"])
    return {"card": card, "stats": stats}
