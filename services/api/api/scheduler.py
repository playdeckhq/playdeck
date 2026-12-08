"""
Routes of the meeting scheduler in the chat box. What they do and who they can see is described in
services/scheduler.py.

A Google Calendar that cannot be used is answered with 409 and a detail object, {"code": ..., "message": ...}, so the
card can tell "connect Google" from "sign in to Google again" without reading words.
"""

from __future__ import annotations

import logging
from datetime import date as Date

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from api.auth import get_current_user
from services import scheduler

logger = logging.getLogger(__name__)

router = APIRouter()

_CODES = {"missing": "google_not_connected", "expired": "google_sign_in_expired", "error": "google_failed"}


def _unavailable(error: scheduler.GoogleCalendarUnavailable) -> HTTPException:
    return HTTPException(status_code=409, detail={"code": _CODES.get(error.state, "google_failed"), "message": str(error)})


def _day(value: str) -> Date:
    try:
        return Date.fromisoformat(value)
    except ValueError:
        raise HTTPException(status_code=400, detail="The day has to be written as YYYY-MM-DD.") from None


@router.get("/people")
def people(q: str = Query(default="", max_length=120), user: dict = Depends(get_current_user)):
    """People a typed name can mean, among those the owner is linked with. Empty `q`: the owner's first few links."""
    return scheduler.find_people(user, q)


@router.get("/day")
def day(
    date: str = Query(..., description="The day, YYYY-MM-DD, on the owner's calendar"),
    guests: list[str] = Query(default=[], description="Guest references from /people, repeated"),
    tz: str = Query(default="UTC", max_length=64, description="The browser's zone, used when the calendar's is unreadable"),
    user: dict = Depends(get_current_user),
):
    """Busy time on that day for the owner and each guest, in minutes since the owner's midnight."""
    try:
        return scheduler.day_view(user, _day(date), guests, tz)
    except scheduler.UnknownGuest as error:
        raise HTTPException(status_code=400, detail=str(error)) from None
    except scheduler.GoogleCalendarUnavailable as error:
        raise _unavailable(error) from None


class BookBody(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    date: str
    start_min: int = Field(ge=0, lt=24 * 60)
    duration_min: int = Field(ge=15, le=8 * 60)
    guests: list[str] = Field(default_factory=list, max_length=scheduler.MAX_GUESTS)
    video: bool = True
    tz: str = Field(default="UTC", max_length=64)


@router.post("/book")
def book(body: BookBody, user: dict = Depends(get_current_user)):
    """Put the meeting on the owner's Google Calendar and invite the guests; writes the owner's receipt."""
    try:
        return scheduler.book(
            user,
            title=body.title,
            day=_day(body.date),
            start_min=body.start_min,
            duration_min=body.duration_min,
            refs=body.guests,
            video=body.video,
            fallback_zone=body.tz,
        )
    except scheduler.GoogleCalendarUnavailable as error:
        raise _unavailable(error) from None
    except ValueError as error:
        # UnknownGuest is a ValueError too: a guest the owner has no link with, or a time that is not on the day.
        raise HTTPException(status_code=400, detail=str(error)) from None
