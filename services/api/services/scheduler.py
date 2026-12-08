"""
The meeting scheduler in the chat composer: who a typed name can mean, a day of busy time for the owner and their
guests, and the booking itself.

Who can be named
----------------
Only people the owner already has a link with, in this order:

1. Playdeck people: members of a team the owner is in, the other side of an accepted agent conversation, and the
   other side of a meeting proposal.
2. The people on the owner's own Google Calendar events of the last 90 days.
3. A full email address typed out.

Nobody else on Playdeck is ever searched. A Playdeck person's email address is not sent to the browser: the browser
holds a reference ("user:<id>"), and the server turns it into an address only to read a calendar or send the invite,
after checking the link again.

Whose busy time is read, and how
--------------------------------
A teammate, in a team where the owner may read calendars, is read with the teammate's own Google sign-in through
freebusy, which carries busy times only and never a title, the same way the team Schedule tab reads it. Everyone
else is asked of Google with the owner's sign-in. Google answers that only for calendars shared with the owner (the
same company, or a public calendar). For the others it answers with an error, and the guest is shown as "Calendar
not shared" and left out of the common free times instead of being counted as free.

All times are minutes since midnight on the owner's wall clock, in the time zone of their Google Calendar, so the
browser never does time-zone arithmetic.
"""

from __future__ import annotations

import logging
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import date as Date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import config
from agent import action_receipts
from services.token_store import SIGN_IN_EXPIRED, list_connected_providers

logger = logging.getLogger(__name__)

# How long the list of people the owner is linked with is kept before it is read again. A lookup runs on every
# pause in typing, and the list changes only when the owner joins a team or a conversation is accepted.
_LINKED_TTL_SECONDS = 60
# The people on the owner's calendar events change slowly, and reading them is one sizeable Google call.
_CONTACTS_TTL_SECONDS = 10 * 60
_CONTACTS_LOOKBACK_DAYS = 90
_CONTACTS_MAX_EVENTS = 250
# A Playdeck person's email address, read from the auth admin API, changes almost never.
_EMAIL_TTL_SECONDS = 30 * 60
_ZONE_TTL_SECONDS = 10 * 60
_MAX_MATCHES = 6
# Google's freebusy takes at most 50 calendars in one call; a meeting is far smaller than that.
MAX_GUESTS = 20
_MIN_DURATION = 15
_MAX_DURATION = 8 * 60
_MAX_TITLE = 200

# A plain email address: something@something.tld, with no spaces. Not a full RFC 5322 check; Google refuses the rest.
EMAIL_PATTERN = re.compile(r"^[^\s@<>(),;:\"]+@[^\s@<>(),;:\"]+\.[A-Za-z]{2,}$")
# Calendars that are rooms, equipment or group addresses, which Google lists as attendees but are no one to invite.
_NOT_A_PERSON = ("resource.calendar.google.com", "group.calendar.google.com", "group.v.calendar.google.com")


class GoogleCalendarUnavailable(Exception):
    """The owner's Google Calendar cannot be used: `state` is "missing", "expired" or "error"."""

    def __init__(self, state: str, message: str):
        super().__init__(message)
        self.state = state


class UnknownGuest(ValueError):
    """A guest reference the owner has no link with, or that names nobody."""


@dataclass
class Person:
    ref: str
    name: str
    source: str  # "team", "network", "calendar" or "email"
    sub: str
    email: str | None = None  # shown in the browser only for calendar contacts and typed addresses
    avatar_url: str | None = None
    user_id: str | None = None
    # A teammate whose calendar the owner may read through the team, with the teammate's own sign-in.
    team_calendar_group: str | None = None

    def public(self) -> dict:
        return {
            "ref": self.ref,
            "name": self.name,
            "source": self.source,
            "sub": self.sub,
            "email": self.email,
            "avatar_url": self.avatar_url,
        }


@dataclass
class _Cached:
    value: object
    until: float


_cache: dict[tuple[str, str], _Cached] = {}
_cache_lock = threading.Lock()


def _cached(kind: str, key: str, ttl: float, load):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get((kind, key))
        if hit and hit.until > now:
            return hit.value
    value = load()
    with _cache_lock:
        _cache[(kind, key)] = _Cached(value, now + ttl)
    return value


def clear_caches() -> None:
    with _cache_lock:
        _cache.clear()


def _sb():
    return config.get_supabase()


def _name_from_email(email: str) -> str:
    local = email.split("@", 1)[0]
    words = [w for w in re.split(r"[._\-+]+", local) if w]
    return " ".join(w[:1].upper() + w[1:] for w in words) or email


def _avatar_of(profile: dict | None) -> str | None:
    profile = profile or {}
    picture = profile.get("avatar_url") or profile.get("picture")
    return picture if isinstance(picture, str) and picture else None


# ── People the owner is linked with ─────────────────────────────────────


def _team_people(owner_id: str) -> list[Person]:
    from api.groups import _normalize_group_permissions

    sb = _sb()
    mine = sb.table("persona_group_members").select("group_id,role,permissions").eq("user_id", owner_id).execute().data or []
    if not mine:
        return []
    may_read = {
        row["group_id"]
        for row in mine
        if _normalize_group_permissions(row.get("permissions"), row.get("role")).get("can_query_calendar")
    }
    group_ids = sorted({row["group_id"] for row in mine})
    groups = sb.table("persona_groups").select("id,name").in_("id", group_ids).execute().data or []
    group_name = {g["id"]: g.get("name") or "your team" for g in groups}
    members = sb.table("persona_group_members").select("group_id,user_id").in_("group_id", group_ids).execute().data or []

    first_group: dict[str, str] = {}
    readable_group: dict[str, str] = {}
    for m in members:
        uid = m.get("user_id")
        if not uid or uid == owner_id:
            continue
        first_group.setdefault(uid, m["group_id"])
        if m["group_id"] in may_read:
            readable_group.setdefault(uid, m["group_id"])
    if not first_group:
        return []

    agents = _agents_by_user(sorted(first_group))
    return [
        Person(
            ref=f"user:{uid}",
            name=(agents.get(uid) or {}).get("name") or "Someone",
            source="team",
            sub=group_name.get(first_group[uid], "Your team"),
            avatar_url=_avatar_of((agents.get(uid) or {}).get("profile")),
            user_id=uid,
            team_calendar_group=readable_group.get(uid),
        )
        for uid in first_group
    ]


def _agents_by_user(user_ids: list[str]) -> dict[str, dict]:
    if not user_ids:
        return {}
    rows = _sb().table("persona_agents").select("user_id,agent_id,name,profile").in_("user_id", user_ids).execute().data or []
    return {r["user_id"]: r for r in rows}


def _network_people(owner_id: str) -> list[Person]:
    """The other side of each accepted agent conversation, and of each meeting proposal, that is on Playdeck."""
    sb = _sb()
    own = sb.table("persona_agents").select("agent_id").eq("user_id", owner_id).limit(1).execute().data or []
    other_agents: set[str] = set()
    if own:
        agent_id = own[0]["agent_id"]
        started = sb.table("dm_threads").select("receiver_id").eq("initiator_id", agent_id).eq("status", "accepted").execute().data or []
        received = sb.table("dm_threads").select("initiator_id").eq("receiver_id", agent_id).eq("status", "accepted").execute().data or []
        other_agents |= {r["receiver_id"] for r in started if r.get("receiver_id")}
        other_agents |= {r["initiator_id"] for r in received if r.get("initiator_id")}

    other_users: set[str] = set()
    if other_agents:
        rows = sb.table("persona_agents").select("user_id").in_("agent_id", sorted(other_agents)).execute().data or []
        other_users |= {r["user_id"] for r in rows if r.get("user_id")}
    proposed = sb.table("agent_tasks").select("recipient_user_id").eq("initiator_user_id", owner_id).execute().data or []
    asked = sb.table("agent_tasks").select("initiator_user_id").eq("recipient_user_id", owner_id).execute().data or []
    other_users |= {r["recipient_user_id"] for r in proposed if r.get("recipient_user_id")}
    other_users |= {r["initiator_user_id"] for r in asked if r.get("initiator_user_id")}
    other_users.discard(owner_id)

    agents = _agents_by_user(sorted(other_users))
    return [
        Person(
            ref=f"user:{uid}",
            name=agents[uid].get("name") or "Someone",
            source="network",
            sub="On Playdeck",
            avatar_url=_avatar_of(agents[uid].get("profile")),
            user_id=uid,
        )
        for uid in sorted(other_users)
        # Someone whose agent is gone has no name to show and nothing to be found by.
        if uid in agents
    ]


def linked_people(owner_id: str) -> list[Person]:
    """Teammates first, then the rest of the owner's Playdeck links; each person once."""

    def load() -> list[Person]:
        seen: set[str] = set()
        out: list[Person] = []
        for person in _team_people(owner_id) + _network_people(owner_id):
            if person.ref in seen:
                continue
            seen.add(person.ref)
            out.append(person)
        return out

    return _cached("linked", owner_id, _LINKED_TTL_SECONDS, load)


def email_of_user(user_id: str) -> str | None:
    def load() -> str | None:
        try:
            found = _sb().auth.admin.get_user_by_id(user_id)
        except Exception as error:
            logger.warning("[scheduler] no email for user %s: %s", user_id, type(error).__name__)
            return None
        email = getattr(getattr(found, "user", None), "email", None)
        return email if isinstance(email, str) and email else None

    return _cached("email", user_id, _EMAIL_TTL_SECONDS, load)


# ── The owner's Google Calendar ─────────────────────────────────────────


def calendar_state(owner_id: str) -> str:
    """"ok" when Google is connected with Calendar and the sign-in still works, else "missing" or "expired"."""
    rows = [r for r in list_connected_providers(owner_id) if r.get("provider") == "google"]
    if not rows:
        return "missing"
    if (rows[0].get("raw_data") or {}).get(SIGN_IN_EXPIRED):
        return "expired"
    if "calendar" not in (rows[0].get("scopes") or ""):
        return "missing"
    return "ok"


def _calendar_service(owner_id: str):
    state = calendar_state(owner_id)
    if state != "ok":
        raise GoogleCalendarUnavailable(state, "Google Calendar is not connected." if state == "missing" else "Sign in to Google again.")
    from mcp.tools.google.calendar import _get_service

    try:
        return _get_service(owner_id)
    except ValueError as error:
        raise GoogleCalendarUnavailable("missing", str(error)) from error


def _google_call(request):
    """Run one Google request; a sign-in that no longer works becomes GoogleCalendarUnavailable("expired")."""
    try:
        return request.execute()
    except ValueError as error:
        # mcp/tools/google/common.py raises ValueError when the stored sign-in cannot be refreshed, and marks it.
        raise GoogleCalendarUnavailable("expired", str(error)) from error


def owner_zone(owner_id: str, service, fallback: str) -> str:
    """The time zone set on the owner's Google Calendar; the browser's zone when that cannot be read."""

    def load() -> str | None:
        try:
            answer = _google_call(service.settings().get(setting="timezone"))
        except GoogleCalendarUnavailable:
            raise
        except Exception as error:
            logger.warning("[scheduler] could not read the calendar time zone of %s: %s", owner_id, type(error).__name__)
            return None
        value = (answer or {}).get("value")
        return value if isinstance(value, str) and value else None

    zone = _cached("zone", owner_id, _ZONE_TTL_SECONDS, load)
    return zone if isinstance(zone, str) and _valid_zone(zone) else safe_zone(fallback)


def _valid_zone(name: str) -> bool:
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return False
    return True


def safe_zone(name: str | None) -> str:
    return name if name and _valid_zone(name) else "UTC"


def _calendar_contacts(owner: dict) -> list[Person]:
    """The people on the owner's events of the last 90 days and the next 30, most frequent first."""

    def load() -> list[Person]:
        service = _calendar_service(owner["id"])
        now = datetime.now(timezone.utc)
        answer = _google_call(
            service.events().list(
                calendarId="primary",
                timeMin=(now - timedelta(days=_CONTACTS_LOOKBACK_DAYS)).isoformat(),
                timeMax=(now + timedelta(days=30)).isoformat(),
                singleEvents=True,
                maxResults=_CONTACTS_MAX_EVENTS,
                fields="items(attendees(email,displayName,self,resource),organizer(email,displayName,self))",
            )
        )
        own_email = (owner.get("email") or "").lower()
        counts: dict[str, int] = {}
        names: dict[str, str] = {}
        for event in (answer or {}).get("items") or []:
            people = list(event.get("attendees") or [])
            if event.get("organizer"):
                people.append(event["organizer"])
            for p in people:
                email = (p.get("email") or "").strip().lower()
                if not email or p.get("self") or p.get("resource") or email == own_email:
                    continue
                if email.endswith(_NOT_A_PERSON):
                    continue
                counts[email] = counts.get(email, 0) + 1
                if p.get("displayName") and email not in names:
                    names[email] = p["displayName"]
        ranked = sorted(counts, key=lambda e: (-counts[e], e))
        return [
            Person(ref=f"email:{e}", name=names.get(e) or _name_from_email(e), source="calendar", sub=e, email=e)
            for e in ranked
        ]

    return _cached("contacts", owner["id"], _CONTACTS_TTL_SECONDS, load)


# ── Finding people ──────────────────────────────────────────────────────


def _matches(person: Person, query: str) -> bool:
    name = person.name.lower()
    if name.startswith(query) or any(word.startswith(query) for word in name.split()):
        return True
    # Only an address the owner already sees (their own calendar's) is matched on; a Playdeck person's address
    # is never sent to the browser, so it is not searched either.
    return bool(person.email) and person.source in ("calendar", "email") and person.email.startswith(query)


def find_people(owner: dict, query: str) -> dict:
    """
    People the owner can mean by `query`, best first. An empty query gives the owner's first few links, for the
    examples shown before anything is typed. `calendar` says whether the calendar contacts could be searched.
    """
    q = " ".join(query.lower().split())
    found: list[Person] = []
    linked = linked_people(owner["id"])
    found += [p for p in linked if not q or _matches(p, q)]

    calendar = "ok"
    if q:
        try:
            found += [p for p in _calendar_contacts(owner) if _matches(p, q)]
        except GoogleCalendarUnavailable as unavailable:
            calendar = unavailable.state
        except Exception as error:
            logger.warning("[scheduler] calendar contacts unreadable for %s: %s", owner["id"], type(error).__name__)
            calendar = "error"
        if EMAIL_PATTERN.match(q) and not any(p.email == q for p in found):
            found.append(Person(ref=f"email:{q}", name=_name_from_email(q), source="email", sub=q, email=q))

    seen: set[str] = set()
    unique: list[Person] = []
    for person in found:
        if person.ref not in seen:
            seen.add(person.ref)
            unique.append(person)
    return {"people": [p.public() for p in unique[:_MAX_MATCHES]], "calendar": calendar}


def resolve_guests(owner: dict, refs: list[str]) -> list[Person]:
    """
    Each reference as the person it names, checked against the owner's links again. The browser sends the
    references, so one it made up (another user's id) is refused here rather than trusted.
    """
    if len(refs) > MAX_GUESTS:
        raise UnknownGuest(f"A meeting can have at most {MAX_GUESTS} guests.")
    linked = {p.ref: p for p in linked_people(owner["id"])}
    out: list[Person] = []
    for ref in refs:
        if ref in linked:
            out.append(linked[ref])
            continue
        if ref.startswith("email:"):
            email = ref.removeprefix("email:").strip().lower()
            if not EMAIL_PATTERN.match(email):
                raise UnknownGuest(f"“{email}” is not an email address.")
            out.append(Person(ref=f"email:{email}", name=_name_from_email(email), source="email", sub=email, email=email))
            continue
        raise UnknownGuest("One of the guests is not someone you are linked with.")
    return out


# ── A day of busy time ──────────────────────────────────────────────────


@dataclass
class _Day:
    zone: ZoneInfo
    start: datetime
    end: datetime

    @classmethod
    def of(cls, day: Date, zone_name: str) -> "_Day":
        zone = ZoneInfo(zone_name)
        start = datetime(day.year, day.month, day.day, tzinfo=zone)
        following = day + timedelta(days=1)
        return cls(zone, start, datetime(following.year, following.month, following.day, tzinfo=zone))

    def minutes(self, moment: datetime) -> int:
        # Both sides carry the same zone, so the difference is wall-clock minutes, which is what the timeline draws.
        local = moment.astimezone(self.zone)
        return int((local - self.start).total_seconds() // 60)

    def at(self, minute: int) -> datetime:
        return self.start + timedelta(minutes=minute)


def _parse_utc(value: str) -> datetime:
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _blocks(raw: list[dict], day: _Day) -> list[dict]:
    """Google's busy ranges as minutes of the day, cut to the day and merged where they touch."""
    spans: list[tuple[int, int]] = []
    for b in raw:
        try:
            start = max(0, day.minutes(_parse_utc(b["start"])))
            end = min(day.minutes(day.end), day.minutes(_parse_utc(b["end"])))
        except (KeyError, TypeError, ValueError):
            continue
        if end > start:
            spans.append((start, end))
    merged: list[list[int]] = []
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return [{"start_min": s, "end_min": e} for s, e in merged]


@dataclass
class _GuestBusy:
    status: str  # "ok", "not_shared" or "no_calendar"
    busy: list[dict] = field(default_factory=list)


def _team_busy(owner_id: str, person: Person, day: _Day) -> _GuestBusy:
    from agent.group_calendar import _fetch_one_member_freebusy

    has_calendar, blocks, _error = _fetch_one_member_freebusy(person.user_id or "", day.start, day.end)
    if not has_calendar:
        return _GuestBusy("no_calendar")
    _note_team_read(owner_id, person, day)
    return _GuestBusy("ok", _blocks([b.to_dict() for b in blocks], day))


def _note_team_read(owner_id: str, person: Person, day: _Day) -> None:
    """The teammate's audit trail shows that the owner read their busy times, as it does for the Schedule tab."""
    from api.groups import _log_audit_event

    _log_audit_event(
        _sb(),
        group_id=person.team_calendar_group or "",
        affected_user_id=person.user_id or "",
        actor_user_id=owner_id,
        kind="calendar_queried",
        metadata={"window_start": day.start.isoformat(), "window_end": day.end.isoformat(), "via": "scheduler"},
    )


def _owner_freebusy(service, day: _Day, emails: list[str]) -> dict:
    body = {
        "timeMin": day.start.astimezone(timezone.utc).isoformat(),
        "timeMax": day.end.astimezone(timezone.utc).isoformat(),
        "items": [{"id": "primary"}] + [{"id": e} for e in emails],
    }
    return (_google_call(service.freebusy().query(body=body)) or {}).get("calendars") or {}


def _email_busy(calendars: dict, email: str | None, day: _Day) -> _GuestBusy:
    found = calendars.get(email or "")
    # Google answers a calendar that is not shared with the owner with an error on that calendar (notFound), not
    # with an empty list. Without the error it is a calendar Google could read, even if the day is free.
    if not email or found is None or found.get("errors"):
        return _GuestBusy("not_shared")
    return _GuestBusy("ok", _blocks(found.get("busy") or [], day))


def day_view(owner: dict, day: Date, refs: list[str], fallback_zone: str, now: datetime | None = None) -> dict:
    """
    Busy time for the owner and each guest on one day of the owner's calendar. Only busy ranges come back, never
    what the time is taken by.
    """
    guests = resolve_guests(owner, refs)
    service = _calendar_service(owner["id"])
    zone = owner_zone(owner["id"], service, fallback_zone)
    span = _Day.of(day, zone)

    by_owner = [g for g in guests if not g.team_calendar_group]
    emails = {g.ref: (g.email or (email_of_user(g.user_id) if g.user_id else None)) for g in by_owner}
    calendars = _owner_freebusy(service, span, sorted({e for e in emails.values() if e}))
    owner_cal = calendars.get("primary") or {}
    if owner_cal.get("errors"):
        raise GoogleCalendarUnavailable("error", "Your calendar could not be read.")

    busy: dict[str, _GuestBusy] = {g.ref: _email_busy(calendars, emails[g.ref], span) for g in by_owner}
    teammates = [g for g in guests if g.team_calendar_group]
    if teammates:
        with ThreadPoolExecutor(max_workers=min(8, len(teammates))) as pool:
            for g, result in zip(teammates, pool.map(lambda g: _team_busy(owner["id"], g, span), teammates)):
                busy[g.ref] = result

    moment = (now or datetime.now(timezone.utc)).astimezone(span.zone)
    if moment.date() == day:
        now_min: int | None = span.minutes(moment)
    elif moment.date() > day:
        now_min = 24 * 60
    else:
        now_min = None

    return {
        "date": day.isoformat(),
        "time_zone": zone,
        "now_min": now_min,
        "owner": {"busy": _blocks(owner_cal.get("busy") or [], span)},
        "guests": [{"ref": g.ref, "status": busy[g.ref].status, "busy": busy[g.ref].busy} for g in guests],
    }


# ── Booking ─────────────────────────────────────────────────────────────


def _clean_title(title: str) -> str:
    line = " ".join(title.split())
    if not line:
        raise ValueError("The meeting needs a title.")
    return line[:_MAX_TITLE]


def book(
    owner: dict,
    *,
    title: str,
    day: Date,
    start_min: int,
    duration_min: int,
    refs: list[str],
    video: bool,
    fallback_zone: str,
) -> dict:
    """
    Put the meeting on the owner's calendar and have Google send each guest the invite. The owner's own click on
    Book is the decision, so there is no further question, and a time that overlaps something is booked as asked:
    the card has already shown the clash.
    """
    summary = _clean_title(title)
    if not 0 <= start_min < 24 * 60:
        raise ValueError("The start time is not on that day.")
    if not _MIN_DURATION <= duration_min <= _MAX_DURATION:
        raise ValueError(f"A meeting lasts between {_MIN_DURATION} minutes and {_MAX_DURATION // 60} hours.")
    guests = resolve_guests(owner, refs)
    emails: list[str] = []
    for g in guests:
        email = g.email or (email_of_user(g.user_id) if g.user_id else None)
        if not email:
            raise UnknownGuest(f"There is no email address to invite {g.name} with.")
        if email.lower() not in (e.lower() for e in emails):
            emails.append(email)

    service = _calendar_service(owner["id"])
    zone = owner_zone(owner["id"], service, fallback_zone)
    span = _Day.of(day, zone)
    start = span.at(start_min)
    end = start + timedelta(minutes=duration_min)

    body: dict = {
        "summary": summary,
        "start": {"dateTime": start.isoformat(), "timeZone": zone},
        "end": {"dateTime": end.isoformat(), "timeZone": zone},
        "attendees": [{"email": e} for e in emails],
        "guestsCanSeeOtherGuests": True,
    }
    if video:
        body["conferenceData"] = {
            "createRequest": {"requestId": uuid.uuid4().hex, "conferenceSolutionKey": {"type": "hangoutsMeet"}}
        }
    try:
        # sendUpdates="all" is what makes Google email the invites; conferenceDataVersion=1 is what lets the
        # request carry a Meet link at all.
        event = _google_call(
            service.events().insert(calendarId="primary", body=body, sendUpdates="all", conferenceDataVersion=1 if video else 0)
        )
    except GoogleCalendarUnavailable:
        raise
    except Exception as error:
        logger.warning("[scheduler] booking failed for %s: %s", owner["id"], type(error).__name__)
        action_receipts.record_event_booked(owner["id"], summary, len(emails), failed=True)
        raise GoogleCalendarUnavailable("error", "Google did not take the meeting. Try again.") from error

    action_receipts.record_event_booked(owner["id"], summary, len(emails), failed=False)
    return {
        "event_id": event.get("id"),
        "link": event.get("htmlLink"),
        "meet_link": event.get("hangoutLink"),
        "start": start.isoformat(),
        "end": end.isoformat(),
        "time_zone": zone,
        "guests": len(emails),
    }
