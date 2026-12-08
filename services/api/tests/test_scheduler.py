"""The meeting scheduler: who a typed name can mean, a day of busy time, and booking with the invites sent."""

from __future__ import annotations

from datetime import date, datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from api import scheduler as routes
from services import scheduler

OWNER = {"id": "owner", "email": "me@acme.com"}
DAY = date(2026, 12, 9)


# ── Fakes ───────────────────────────────────────────────────────────────


class _Query:
    def __init__(self, rows: list[dict]):
        self._rows = rows

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, column, value):
        return _Query([r for r in self._rows if r.get(column) == value])

    def in_(self, column, values):
        return _Query([r for r in self._rows if r.get(column) in set(values)])

    def is_(self, column, value):
        assert value == "null"
        return _Query([r for r in self._rows if r.get(column) is None])

    def limit(self, n):
        return _Query(self._rows[:n])

    def execute(self):
        return SimpleNamespace(data=list(self._rows))


class FakeSupabase:
    def __init__(self, tables: dict[str, list[dict]], emails: dict[str, str] | None = None):
        self.tables = tables
        self.auth = SimpleNamespace(admin=SimpleNamespace(get_user_by_id=self._user))
        self._emails = emails or {}

    def table(self, name):
        return _Query(self.tables.get(name, []))

    def _user(self, user_id):
        return SimpleNamespace(user=SimpleNamespace(email=self._emails.get(user_id)))


class _Request:
    def __init__(self, result=None, error: Exception | None = None):
        self._result, self._error = result, error

    def execute(self):
        if self._error:
            raise self._error
        return self._result


class FakeCalendar:
    """The parts of the Google Calendar client the scheduler uses, with what each was asked."""

    def __init__(self, *, zone="Asia/Kolkata", calendars=None, items=None, insert_error=None):
        self.zone, self.calendars, self.items, self.insert_error = zone, calendars or {}, items or [], insert_error
        self.freebusy_bodies: list[dict] = []
        self.inserted: list[dict] = []
        self.listed: list[dict] = []

    def settings(self):
        return SimpleNamespace(get=lambda setting: _Request({"value": self.zone}))

    def freebusy(self):
        def query(body):
            self.freebusy_bodies.append(body)
            return _Request({"calendars": self.calendars})

        return SimpleNamespace(query=query)

    def events(self):
        def insert(**kwargs):
            self.inserted.append(kwargs)
            if self.insert_error:
                return _Request(error=self.insert_error)
            return _Request({"id": "ev1", "htmlLink": "https://calendar/ev1", "hangoutLink": "https://meet/abc"})

        def list_(**kwargs):
            self.listed.append(kwargs)
            return _Request({"items": self.items})

        return SimpleNamespace(insert=insert, list=list_)


@pytest.fixture(autouse=True)
def _fresh_caches():
    scheduler.clear_caches()
    yield
    scheduler.clear_caches()


def _calendar(monkeypatch, service: FakeCalendar | None = None, state: str = "ok") -> FakeCalendar:
    service = service or FakeCalendar()
    monkeypatch.setattr(scheduler, "calendar_state", lambda _owner_id: state)
    monkeypatch.setattr("mcp.tools.google.calendar._get_service", lambda _user_id: service)
    return service


def _links(monkeypatch, people: list[scheduler.Person]):
    monkeypatch.setattr(scheduler, "linked_people", lambda _owner_id: people)


JILLES_TEAM = scheduler.Person(
    ref="user:u-jilles", name="Jilles Brown", source="team", sub="Design", user_id="u-jilles", team_calendar_group="g1"
)
HARSHIL_CAL = scheduler.Person(ref="email:harshil@x.com", name="Harshil", source="calendar", sub="harshil@x.com", email="harshil@x.com")


# ── Who a name can mean ─────────────────────────────────────────────────


def _world() -> FakeSupabase:
    return FakeSupabase(
        {
            "persona_group_members": [
                {"group_id": "g1", "user_id": "owner", "role": "member", "permissions": None},
                {"group_id": "g1", "user_id": "u-jilles"},
                {"group_id": "g2", "user_id": "u-stranger-team"},
                {"group_id": "g3", "user_id": "owner", "role": "member", "permissions": None},
                {"group_id": "g3", "user_id": "u-old-teammate"},
            ],
            "persona_groups": [
                {"id": "g1", "name": "Design"},
                {"id": "g2", "name": "Elsewhere"},
                {"id": "g3", "name": "Old team", "archived_at": "2026-11-01T00:00:00+00:00"},
            ],
            "persona_agents": [
                {"user_id": "owner", "agent_id": "a-owner", "name": "Me"},
                {"user_id": "u-jilles", "agent_id": "a-jilles", "name": "Jilles Brown", "profile": {"avatar_url": "https://p/j.png"}},
                {"user_id": "u-harshil", "agent_id": "a-harshil", "name": "Harshil"},
                {"user_id": "u-jill-stranger", "agent_id": "a-stranger", "name": "Jill Stranger"},
                {"user_id": "u-stranger-team", "agent_id": "a-st", "name": "Jill Other"},
            ],
            "dm_threads": [
                {"initiator_id": "a-owner", "receiver_id": "a-harshil", "status": "accepted"},
                {"initiator_id": "a-stranger", "receiver_id": "a-owner", "status": "pending"},
            ],
            "agent_tasks": [],
        }
    )


def test_linked_people_are_teammates_in_live_teams_only(monkeypatch):
    monkeypatch.setattr(scheduler.config, "get_supabase", _world)

    people = scheduler.linked_people("owner")

    # Not Harshil, met in an accepted conversation: he never shared an address, and booking would put it on the
    # invite. Not the member of an archived team either.
    assert [(p.ref, p.source) for p in people] == [("user:u-jilles", "team")]
    assert people[0].sub == "Design" and people[0].avatar_url == "https://p/j.png"
    # The owner may read calendars in that team by default, so the teammate is read through the team.
    assert people[0].team_calendar_group == "g1"


def test_a_name_never_reaches_someone_the_owner_has_no_link_with(monkeypatch):
    monkeypatch.setattr(scheduler.config, "get_supabase", _world)
    _calendar(monkeypatch)

    found = scheduler.find_people(OWNER, "jil")["people"]

    assert [p["ref"] for p in found] == ["user:u-jilles"]
    # A Playdeck person's address stays on the server.
    assert found[0]["email"] is None


def test_calendar_contacts_come_after_playdeck_people_and_skip_rooms_and_the_owner(monkeypatch):
    _links(monkeypatch, [JILLES_TEAM])
    service = _calendar(
        monkeypatch,
        FakeCalendar(
            items=[
                {"attendees": [{"email": "jilles@cloudflare.com", "displayName": "Jilles C"}, {"email": "me@acme.com"}]},
                {"attendees": [{"email": "jill.room@resource.calendar.google.com"}, {"email": "jilles@cloudflare.com"}]},
                {"organizer": {"email": "jill.k@acme.com"}},
            ]
        ),
    )

    found = scheduler.find_people(OWNER, "Jil")["people"]

    assert [p["ref"] for p in found] == ["user:u-jilles", "email:jilles@cloudflare.com", "email:jill.k@acme.com"]
    assert found[1]["email"] == "jilles@cloudflare.com" and found[2]["name"] == "Jill K"
    assert service.listed and service.listed[0]["singleEvents"] is True
    # The second lookup within the cache window reads Google once only.
    scheduler.find_people(OWNER, "jill")
    assert len(service.listed) == 1


def test_a_typed_address_is_offered_when_nobody_matches(monkeypatch):
    _links(monkeypatch, [])
    _calendar(monkeypatch)

    found = scheduler.find_people(OWNER, "sam@example.org")["people"]

    assert found == [
        {"ref": "email:sam@example.org", "name": "Sam", "source": "email", "sub": "sam@example.org", "email": "sam@example.org", "avatar_url": None}
    ]


def test_people_lookup_still_finds_playdeck_people_without_google(monkeypatch):
    _links(monkeypatch, [JILLES_TEAM])
    _calendar(monkeypatch, state="missing")

    answer = routes.people(q="jil", user=OWNER)

    assert [p["ref"] for p in answer["people"]] == ["user:u-jilles"]
    assert answer["calendar"] == "missing"


# ── A day of busy time ──────────────────────────────────────────────────


def test_day_is_in_minutes_of_the_owners_calendar_zone(monkeypatch):
    _links(monkeypatch, [])
    service = _calendar(
        monkeypatch,
        FakeCalendar(
            zone="Asia/Kolkata",
            calendars={"primary": {"busy": [
                # 12:30-14:15 in Kolkata (UTC+5:30), and one that ran over from the night before.
                {"start": "2026-12-09T07:00:00Z", "end": "2026-12-09T08:45:00Z"},
                {"start": "2026-12-08T17:00:00Z", "end": "2026-12-08T19:00:00Z"},
            ]}},
        ),
    )

    view = routes.day(date="2026-12-09", guests=[], tz="UTC", user=OWNER)

    assert view["time_zone"] == "Asia/Kolkata"
    assert view["owner"]["busy"] == [{"start_min": 0, "end_min": 30}, {"start_min": 750, "end_min": 855}]
    body = service.freebusy_bodies[0]
    assert body["timeMin"] == "2026-12-08T18:30:00+00:00" and body["items"] == [{"id": "primary"}]


def test_a_guest_whose_calendar_is_not_shared_is_marked_and_not_called_free(monkeypatch):
    _links(monkeypatch, [])
    _calendar(
        monkeypatch,
        FakeCalendar(calendars={
            "primary": {"busy": []},
            "a@acme.com": {"busy": [{"start": "2026-12-09T04:30:00Z", "end": "2026-12-09T05:00:00Z"}]},
            "b@else.com": {"errors": [{"domain": "global", "reason": "notFound"}], "busy": []},
        }),
    )

    view = scheduler.day_view(OWNER, DAY, ["email:a@acme.com", "email:b@else.com"], "UTC")

    assert view["guests"] == [
        {"ref": "email:a@acme.com", "status": "ok", "busy": [{"start_min": 600, "end_min": 630}]},
        {"ref": "email:b@else.com", "status": "not_shared", "busy": []},
    ]


def test_a_teammate_is_read_with_their_own_sign_in_and_the_read_is_logged(monkeypatch):
    _links(monkeypatch, [JILLES_TEAM, HARSHIL_CAL])
    service = _calendar(monkeypatch, FakeCalendar(calendars={"primary": {"busy": []}, "harshil@x.com": {"busy": []}}))
    monkeypatch.setattr(scheduler, "email_of_user", lambda uid: {"u-harshil": "harshil@x.com"}.get(uid))
    from agent.group_calendar import BusyBlock

    asked: list[str] = []

    def member_freebusy(user_id, start, end):
        asked.append(user_id)
        return True, [BusyBlock(datetime(2026, 12, 9, 5, 30, tzinfo=timezone.utc), datetime(2026, 12, 9, 6, 30, tzinfo=timezone.utc))], None

    logged: list[dict] = []
    monkeypatch.setattr("agent.group_calendar._fetch_one_member_freebusy", member_freebusy)
    monkeypatch.setattr("api.groups._log_audit_event", lambda _sb, **kw: logged.append(kw))
    monkeypatch.setattr(scheduler, "_sb", lambda: None)

    view = scheduler.day_view(OWNER, DAY, ["user:u-jilles", "email:harshil@x.com"], "UTC")

    assert asked == ["u-jilles"]
    # A contact from the owner's calendar is asked of Google with the owner's sign-in, by address.
    assert {"id": "harshil@x.com"} in service.freebusy_bodies[0]["items"]
    assert view["guests"][0] == {"ref": "user:u-jilles", "status": "ok", "busy": [{"start_min": 660, "end_min": 720}]}
    assert view["guests"][1]["status"] == "ok"
    assert logged == [{
        "group_id": "g1", "affected_user_id": "u-jilles", "actor_user_id": "owner", "kind": "calendar_queried",
        "metadata": {"window_start": "2026-12-09T00:00:00+05:30", "window_end": "2026-12-10T00:00:00+05:30", "via": "scheduler"},
    }]


def test_a_teammate_without_a_calendar_is_shown_as_such(monkeypatch):
    _links(monkeypatch, [JILLES_TEAM])
    _calendar(monkeypatch, FakeCalendar(calendars={"primary": {"busy": []}}))
    monkeypatch.setattr("agent.group_calendar._fetch_one_member_freebusy", lambda *_a: (False, [], "no_calendar"))

    view = scheduler.day_view(OWNER, DAY, ["user:u-jilles"], "UTC")

    assert view["guests"] == [{"ref": "user:u-jilles", "status": "no_calendar", "busy": []}]


def test_a_made_up_guest_is_refused(monkeypatch):
    _links(monkeypatch, [JILLES_TEAM])
    _calendar(monkeypatch)

    with pytest.raises(HTTPException) as caught:
        routes.day(date="2026-12-09", guests=["user:u-somebody-else"], tz="UTC", user=OWNER)

    assert caught.value.status_code == 400


@pytest.mark.parametrize(("state", "code"), [("missing", "google_not_connected"), ("expired", "google_sign_in_expired")])
def test_an_unusable_google_calendar_says_which_way(monkeypatch, state, code):
    _links(monkeypatch, [])
    _calendar(monkeypatch, state=state)

    with pytest.raises(HTTPException) as caught:
        routes.day(date="2026-12-09", guests=[], tz="UTC", user=OWNER)

    assert caught.value.status_code == 409 and caught.value.detail["code"] == code


def test_a_sign_in_that_fails_mid_call_reads_as_expired(monkeypatch):
    _links(monkeypatch, [])
    service = FakeCalendar()
    service.freebusy = lambda: SimpleNamespace(query=lambda body: _Request(error=ValueError("Google token has expired or been revoked.")))
    _calendar(monkeypatch, service)

    with pytest.raises(HTTPException) as caught:
        routes.day(date="2026-12-09", guests=[], tz="UTC", user=OWNER)

    assert caught.value.detail["code"] == "google_sign_in_expired"


def test_now_is_given_only_for_today(monkeypatch):
    _links(monkeypatch, [])
    _calendar(monkeypatch, FakeCalendar(zone="UTC", calendars={"primary": {"busy": []}}))
    noon = datetime(2026, 12, 9, 12, 5, tzinfo=timezone.utc)

    assert scheduler.day_view(OWNER, DAY, [], "UTC", now=noon)["now_min"] == 725
    assert scheduler.day_view(OWNER, date(2026, 12, 10), [], "UTC", now=noon)["now_min"] is None
    assert scheduler.day_view(OWNER, date(2026, 12, 8), [], "UTC", now=noon)["now_min"] == 1440


# ── Booking ─────────────────────────────────────────────────────────────


def _receipts(monkeypatch) -> list[dict]:
    written: list[dict] = []
    monkeypatch.setattr("agent.receipts.record", lambda user_id, **fields: written.append({"user_id": user_id, **fields}))
    return written


def _book(**overrides):
    body = {
        "title": "Meeting with Jilles & Harshil",
        "date": "2026-12-09",
        "start_min": 11 * 60,
        "duration_min": 45,
        "guests": ["user:u-jilles", "email:harshil@cloudflare.com"],
        "video": True,
        "tz": "UTC",
        **overrides,
    }
    return routes.book(routes.BookBody(**body), user=OWNER)


def test_booking_invites_every_guest_with_a_meet_link_and_writes_the_receipt(monkeypatch):
    _links(monkeypatch, [JILLES_TEAM])
    monkeypatch.setattr(scheduler, "email_of_user", lambda uid: "jilles@acme.com")
    service = _calendar(monkeypatch, FakeCalendar(zone="Asia/Kolkata"))
    written = _receipts(monkeypatch)

    answer = _book()

    call = service.inserted[0]
    assert call["sendUpdates"] == "all" and call["conferenceDataVersion"] == 1
    assert call["body"]["attendees"] == [{"email": "jilles@acme.com"}, {"email": "harshil@cloudflare.com"}]
    assert call["body"]["start"] == {"dateTime": "2026-12-09T11:00:00+05:30", "timeZone": "Asia/Kolkata"}
    assert call["body"]["end"]["dateTime"] == "2026-12-09T11:45:00+05:30"
    assert call["body"]["conferenceData"]["createRequest"]["conferenceSolutionKey"] == {"type": "hangoutsMeet"}
    assert answer["link"] == "https://calendar/ev1" and answer["meet_link"] == "https://meet/abc" and answer["guests"] == 2
    assert written == [{
        "user_id": "owner", "kind": "action", "decided_by": "you", "outcome": "done",
        "what": "Put “Meeting with Jilles & Harshil” on your calendar, inviting 2 guests",
        "detail": "did this in the app", "app": "calendar",
    }]


def test_booking_without_video_asks_for_no_meet_link(monkeypatch):
    _links(monkeypatch, [])
    service = _calendar(monkeypatch)
    _receipts(monkeypatch)

    _book(guests=[], video=False)

    assert "conferenceData" not in service.inserted[0]["body"] and service.inserted[0]["conferenceDataVersion"] == 0


def test_a_failed_booking_is_a_failed_receipt_and_an_error(monkeypatch):
    _links(monkeypatch, [])
    _calendar(monkeypatch, FakeCalendar(insert_error=RuntimeError("backend error")))
    written = _receipts(monkeypatch)

    with pytest.raises(HTTPException) as caught:
        _book(guests=[])

    assert caught.value.status_code == 409 and caught.value.detail["code"] == "google_failed"
    assert written[0]["outcome"] == "failed"


def test_booking_with_an_expired_sign_in_asks_to_sign_in_again_and_writes_nothing(monkeypatch):
    _links(monkeypatch, [])
    _calendar(monkeypatch, state="expired")
    written = _receipts(monkeypatch)

    with pytest.raises(HTTPException) as caught:
        _book(guests=[])

    assert caught.value.detail["code"] == "google_sign_in_expired"
    assert written == []


def test_booking_refuses_a_guest_with_no_link(monkeypatch):
    _links(monkeypatch, [])
    service = _calendar(monkeypatch)

    with pytest.raises(HTTPException) as caught:
        _book(guests=["user:u-stranger"])

    assert caught.value.status_code == 400 and service.inserted == []


def test_the_scheduler_routes_are_signed_in_only():
    from api.auth import get_current_user

    for route in routes.router.routes:
        assert any(dep.call is get_current_user for dep in route.dependant.dependencies), route.path


def test_the_owners_row_holds_events_free_busy_leaves_out_but_not_declined_or_all_day_ones(monkeypatch):
    _links(monkeypatch, [])
    service = _calendar(
        monkeypatch,
        FakeCalendar(
            calendars={"primary": {"busy": []}},
            items=[
                # Not answered yet: Google's free/busy calls this free, the owner's calendar shows it.
                {"start": {"dateTime": "2026-12-09T12:00:00+05:30"}, "end": {"dateTime": "2026-12-09T13:00:00+05:30"},
                 "attendees": [{"email": "me@x.com", "self": True, "responseStatus": "needsAction"}]},
                {"start": {"dateTime": "2026-12-09T15:00:00+05:30"}, "end": {"dateTime": "2026-12-09T16:00:00+05:30"},
                 "attendees": [{"email": "me@x.com", "self": True, "responseStatus": "declined"}]},
                {"start": {"date": "2026-12-09"}, "end": {"date": "2026-12-10"}},
                {"status": "cancelled", "start": {"dateTime": "2026-12-09T10:00:00+05:30"}, "end": {"dateTime": "2026-12-09T11:00:00+05:30"}},
            ],
        ),
    )

    view = scheduler.day_view(OWNER, DAY, [], "UTC")

    assert view["owner"]["busy"] == [{"start_min": 720, "end_min": 780}]
    assert service.listed[-1]["calendarId"] == "primary" and service.listed[-1]["singleEvents"] is True
