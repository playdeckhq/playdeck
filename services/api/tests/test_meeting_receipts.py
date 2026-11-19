"""Meetings the owner handles by hand in the app leave receipts, for them and for the other side."""

import asyncio

import pytest

from agent import action_receipts
from api import meetings as meetings_api
from api.guards import Caller
from services import meetings as meetings_svc

ALEX, JORDAN = "u-alex", "u-jordan"
ROW = {"id": "task-1", "thread_id": "t1", "initiator_user_id": JORDAN, "recipient_user_id": ALEX, "status": "scheduled", "payload": {"title": "Pilot intro"}}
NAMES = {ALEX: "Alex Morgan", JORDAN: "Jordan Reed"}


@pytest.fixture
def written(monkeypatch):
    rows: list[tuple] = []
    monkeypatch.setattr(action_receipts, "record_meeting_proposed", lambda *args, **kw: rows.append(("proposed", *args)))
    monkeypatch.setattr(action_receipts, "record_meeting_answer", lambda *args, **kw: rows.append(("answer", *args, kw.get("booking_failed"))))
    monkeypatch.setattr(action_receipts, "record_meeting_booked", lambda *args, **kw: rows.append(("booked", *args)))
    monkeypatch.setattr(meetings_svc, "_participant_name", lambda user_id: NAMES[user_id])
    return rows


def test_proposing_in_the_app_is_written_down_for_the_proposer(written, monkeypatch):
    monkeypatch.setattr(meetings_svc, "create_proposal", lambda **kw: {**ROW, "initiator_user_id": ALEX, "recipient_user_id": JORDAN, "status": "proposed"})

    async def participant(*_args):
        return None

    monkeypatch.setattr(meetings_api, "assert_thread_participant", participant)
    request = meetings_api.ProposalCreate(thread_id="t1", actor_user_id=ALEX, payload={"title": "Pilot intro", "start_time": "2026-11-26T15:00:00Z", "end_time": "2026-11-26T15:30:00Z"})

    asyncio.run(meetings_api.create_meeting(request, caller=Caller(user_id=ALEX)))

    assert written == [("proposed", ALEX, "Pilot intro", "Jordan Reed")]


@pytest.mark.parametrize(("status", "failed"), [("scheduled", False), ("book_failed", True)])
def test_answering_in_the_app_is_written_down_for_the_one_who_answered(written, monkeypatch, status, failed):
    monkeypatch.setattr(meetings_svc, "respond_to_proposal", lambda **kw: {**ROW, "status": status})
    request = meetings_api.ProposalRespond(actor_user_id=ALEX, action="accept")

    asyncio.run(meetings_api.respond_to_meeting_route("task-1", request, caller=Caller(user_id=ALEX)))

    assert written == [("answer", ALEX, "accept", "Pilot intro", "Jordan Reed", failed)]


def test_the_other_side_is_told_when_their_proposal_lands_on_their_calendar(written):
    assert meetings_svc.other_participant(ROW, ALEX) == JORDAN
    assert meetings_svc.other_participant(ROW, JORDAN) == ALEX
    assert meetings_svc.other_participant_name(ROW, ALEX) == "Jordan Reed"
    assert meetings_svc.meeting_title(ROW) == "Pilot intro"
    assert meetings_svc.meeting_title({"payload": None}) is None
