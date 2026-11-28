"""
The owner's schedule of briefs, read and changed from the app.

    GET  /api/briefs/       the schedule as it applies, whether Telegram is linked, and the owner's time zone
    PUT  /api/briefs/       replace the schedule
    POST /api/briefs/test   write a morning brief now and send it to the owner's own Telegram
    GET  /api/briefs/night  the hours the persona works overnight
    PUT  /api/briefs/night  change those hours
"""

from __future__ import annotations

import asyncio
import logging
import time

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, StrictBool, StrictInt

from agent import brief_settings, daily_brief, night_job, receipts
from api.auth import get_current_user
from services import telegram_store

logger = logging.getLogger(__name__)

router = APIRouter()

# Writing a brief reads the calendar and searches memory, so a button pressed again and again is
# held to one brief a minute per owner.
TEST_COOLDOWN_SECONDS = 60
_last_test_at: dict[str, float] = {}


class KindBody(BaseModel):
    on: StrictBool
    hour: StrictInt = Field(ge=0, le=23)


class ScheduleBody(BaseModel):
    paused: StrictBool
    morning: KindBody
    nudges: KindBody
    evening: KindBody


def _time_zone(user_id: str) -> str | None:
    from agent.persona_manager import get_persona_status

    profile = get_persona_status(user_id).get("profile")
    return profile.get("timezone") if isinstance(profile, dict) else None


def _payload(user_id: str, schedule: dict) -> dict:
    return {
        **schedule,
        "telegram_linked": telegram_store.get_chat_id_for_user(user_id) is not None,
        # The hours are hours of this zone. None until the owner has chatted in the app, and until
        # then the loop sends nothing (agent/proactive_loop.py _get_active_users).
        "time_zone": _time_zone(user_id),
    }


def _read(user_id: str) -> dict:
    return _payload(user_id, brief_settings.load(user_id))


def _write(user_id: str, wanted: dict) -> dict:
    return _payload(user_id, brief_settings.save(user_id, wanted))


@router.get("/")
async def read_schedule(user: dict = Depends(get_current_user)):
    try:
        return await asyncio.to_thread(_read, user["id"])
    except brief_settings.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")


@router.put("/")
async def change_schedule(body: ScheduleBody, user: dict = Depends(get_current_user)):
    try:
        return await asyncio.to_thread(_write, user["id"], body.model_dump())
    except brief_settings.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")


class NightBody(BaseModel):
    on: StrictBool
    start: StrictInt = Field(ge=0, le=23)
    end: StrictInt = Field(ge=0, le=23)


@router.get("/night")
async def read_night(user: dict = Depends(get_current_user)):
    try:
        return await asyncio.to_thread(brief_settings.load_night, user["id"])
    except brief_settings.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")


@router.put("/night")
async def change_night(body: NightBody, user: dict = Depends(get_current_user)):
    if body.start == body.end:
        raise HTTPException(status_code=422, detail="The night has to start and end at different hours.")
    try:
        return await asyncio.to_thread(brief_settings.save_night, user["id"], body.model_dump())
    except brief_settings.NoPersona:
        raise HTTPException(status_code=404, detail="No active persona.")


def _nothing_today(time_zone: str | None) -> str:
    """What a test brief says on a day with nothing in it, so the owner still sees one arrive."""
    day = daily_brief._local_now(time_zone).strftime("%A, %B %d")
    return f"**Morning brief for {day}**\n\nNothing on your calendar and nothing waiting for you."


@router.post("/test")
async def send_test_brief(user: dict = Depends(get_current_user)):
    user_id = user["id"]
    chat_id = await asyncio.to_thread(telegram_store.get_chat_id_for_user, user_id)
    if chat_id is None:
        raise HTTPException(status_code=409, detail="Link Telegram first.")

    now = time.monotonic()
    if now - _last_test_at.get(user_id, float("-inf")) < TEST_COOLDOWN_SECONDS:
        raise HTTPException(status_code=429, detail="A brief is already on its way. Wait a minute before asking for another.")
    _last_test_at[user_id] = now

    try:
        time_zone = await asyncio.to_thread(_time_zone, user_id)
        # The same opening as the scheduled brief, so the owner sees what last night prepared for today.
        opening = await night_job.section_for(user_id, time_zone)
        brief = await daily_brief.generate_morning_brief(user_id, time_zone, opening=opening) or _nothing_today(time_zone)
    except Exception as error:
        logger.exception("[briefs] writing the test brief for %s failed", user_id)
        _last_test_at.pop(user_id, None)
        raise HTTPException(status_code=500, detail="Your brief could not be written. Try again in a minute.") from error
    try:
        # Sent straight to Telegram, not through push_brief_to_user: the owner asked for it on
        # Telegram, so a failure is told to them instead of turning into a chat message.
        await daily_brief._send_telegram_message(chat_id, brief)
    except Exception as error:
        logger.warning("[briefs] the test brief for %s did not reach Telegram: %s", user_id, error)
        _last_test_at.pop(user_id, None)
        raise HTTPException(status_code=502, detail="Telegram did not take the brief. Try again in a minute.") from error

    await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Sent you a morning brief on Telegram",
        # The app shows an action's detail after the word "You".
        detail="asked for it from your schedule of briefs",
        app="telegram",
    )
    return {"sent": True}
