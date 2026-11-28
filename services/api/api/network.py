"""
Network API — who the owner's persona deals with, what it is doing for them, and what it said to other agents.

  GET  /api/network/peers         the personas and services it has been in touch with, newest contact first
  GET  /api/network/steps         working now, next (with the time it happens), done (with its receipt)
  POST /api/network/steps/stop    stop something planned; stopping it leaves a receipt
  GET  /api/network/threads       its conversations with other agents, newest first
  GET  /api/network/threads/{id}  one of those conversations, both sides in time order, read only

Everything here is read from tables that already exist: dm_threads and dm_messages (conversations and intros),
outbound_callbacks (calls to other agents), agent_tasks (meetings), pending_approvals, persona_receipts, and the
last night's report the night job keeps (agent/night_job.py, read through agent/brief_settings.py). A read that
fails is logged and left out, so one table that is missing or slow empties one part of the page, never all of it.

Each peer carries one trust level, the same three lanes the gate answers callers in (agent/agent_peers.py), plus one:

  verified      its owner is verified on Concordium (green)
  peer          the owner gave this agent a key to reach their persona (blue)
  unverified    anyone else (grey)
  switched_off  its owner switched it off on Concordium (red)
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field

import config
from agent import action_receipts, agent_peers, brief_settings, receipts
from api import approvals
from api.auth import get_current_user
from services import meetings as meetings_svc

logger = logging.getLogger(__name__)
router = APIRouter()

# The orbit stays readable up to about this many faces; older contacts drop off the edge.
_PEER_LIMIT = 60
# Enough history to find every peer of an active persona without reading its whole call log.
_CALL_SCAN = 200
_THREAD_LIMIT = 30
_DONE_LIMIT = 20
# A conversation's last line is shown as a one-line preview.
_PREVIEW_CHARS = 160

# Threads the owner shut are not part of their network any more.
_CLOSED_THREADS = ("blocked", "revoked")
# Meetings that are still going to happen, and so can be stopped.
_LIVE_MEETINGS = ("proposed", "countered", "accepted", "scheduled")
# How the call log names a service rather than another person's persona (mcp/tools/playdeck_services.py).
_SERVICE_PREFIX = "zns:svc:"

VERIFIED, PEER, UNVERIFIED, SWITCHED_OFF = "verified", "peer", "unverified", "switched_off"

# How the gateway names the other side of a thread it opened (agent/agent_peers.py): every caller with no credentials
# shares one "public" thread, and an agent off the Playdeck network is named by its A2A endpoint.
_PUBLIC_SIDE = "public"
_ENDPOINT_PREFIX = "a2a:"
_PUBLIC_NAME = "Callers with no credentials"


def trust_of(standing: str, thread_level: str | None, granted: bool) -> str:
    """
    One peer's trust level. `standing` is what its owner's Concordium record or Agent Card says; `thread_level` is the
    level the gate saw on the conversation (dm_threads.trust_level, absent before that column exists); `granted` is
    whether the owner gave this agent a key. A switched-off owner outranks everything: it must not look trusted.
    """
    if standing == SWITCHED_OFF:
        return SWITCHED_OFF
    if standing == VERIFIED or thread_level == VERIFIED:
        return VERIFIED
    if granted or thread_level == PEER:
        return PEER
    return UNVERIFIED


def _sb():
    return config.get_supabase()


def _rows(what: str, query: Callable[[], Any]) -> list[dict]:
    """Run one read. A failure is logged and reads as no rows, so the rest of the page still loads."""
    try:
        return query().execute().data or []
    except Exception as error:
        logger.warning("[network] could not read %s: %s", what, error)
        return []


def _time(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        logger.warning("[network] a row carries a time that is not ISO 8601: %r", value)
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _iso(moment: datetime | None) -> str | None:
    return moment.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if moment else None


def ring_of(last_at: datetime | None, now: datetime) -> str:
    """Which ring of the orbit a peer sits on: in touch in the last day, the last week, or before that."""
    if last_at is None:
        return "earlier"
    age = now - last_at
    if age < timedelta(days=1):
        return "today"
    if age < timedelta(days=7):
        return "week"
    return "earlier"


def _one_line(text: str, limit: int = _PREVIEW_CHARS) -> str:
    line = " ".join((text or "").split())
    return line if len(line) <= limit else line[: limit - 1] + "…"


def _face_of(profile: object) -> str | None:
    if not isinstance(profile, dict):
        return None
    return profile.get("avatar_url") or profile.get("picture") or None


# ── Who is who ───────────────────────────────────────────────────────


def _own_persona(user_id: str) -> dict | None:
    found = _rows(
        "the owner's persona",
        lambda: _sb().table("persona_agents").select("user_id,agent_id,name,profile").eq("user_id", user_id).eq("active", True).limit(1),
    )
    return found[0] if found else None


@dataclass
class _Known:
    """What can be said about one peer from the tables this API owns."""

    name: str | None = None
    face: str | None = None
    user_id: str | None = None
    standing: str = UNVERIFIED
    registry_number: str | None = None


def _standing(status: str | None) -> str:
    """The trust a persona's Concordium record gives it, in the same words as the public card."""
    if status == "pinned":
        return VERIFIED
    if status == "revoked":
        return SWITCHED_OFF
    return UNVERIFIED


def _describe(agent_ids: set[str], urls: dict[str, str]) -> dict[str, _Known]:
    """
    Names, faces and trust for a set of agent ids. Personas on this server are read from persona_agents and their
    owners' Concordium records. Agents elsewhere are matched by the address they were called at against the Agent
    Cards read from Concordium's registry. `urls` maps an agent id to that address.
    """
    known = {agent_id: _Known() for agent_id in agent_ids}
    if not agent_ids:
        return known

    personas = _rows(
        "peer personas",
        lambda: _sb().table("persona_agents").select("user_id,agent_id,name,profile").in_("agent_id", sorted(agent_ids)),
    )
    for row in personas:
        entry = known.get(row.get("agent_id"))
        if entry is not None:
            entry.name, entry.face, entry.user_id = row.get("name") or None, _face_of(row.get("profile")), row.get("user_id")

    owners = {entry.user_id for entry in known.values() if entry.user_id}
    if owners:
        records = _rows(
            "peer owners on Concordium",
            lambda: _sb().table("persona_concordium").select("user_id,status").in_("user_id", sorted(owners)),
        )
        status_of = {row.get("user_id"): row.get("status") for row in records}
        for entry in known.values():
            if entry.user_id:
                entry.standing = _standing(status_of.get(entry.user_id))

    elsewhere = {url: agent_id for agent_id, url in urls.items() if url and not known[agent_id].user_id}
    if elsewhere:
        cards = _rows(
            "Agent Cards of peers",
            lambda: _sb().table("concordium_agent_cards").select("number,name,verified,a2a_url").in_("a2a_url", sorted(elsewhere)),
        )
        for card in cards:
            entry = known.get(elsewhere.get(card.get("a2a_url") or "", ""))
            if entry is None:
                continue
            entry.name = entry.name or card.get("name") or None
            entry.registry_number = card.get("number")
            entry.standing = VERIFIED if card.get("verified") is True else UNVERIFIED
    return known


def _threads_of(agent_id: str, limit: int) -> list[dict]:
    """
    The persona's dm_threads, from either side, newest first. Two plain filters, so no id is spliced into a query
    string. Every column is read so `trust_level` comes along once its migration has run, and is simply absent before.
    """
    started = _rows(
        "threads the persona started",
        lambda: _sb().table("dm_threads").select("*").eq("initiator_id", agent_id).order("updated_at", desc=True).limit(limit),
    )
    received = _rows(
        "threads the persona received",
        lambda: _sb().table("dm_threads").select("*").eq("receiver_id", agent_id).order("updated_at", desc=True).limit(limit),
    )
    merged = {row["id"]: row for row in started + received if row.get("id")}
    return sorted(merged.values(), key=lambda row: row.get("updated_at") or row.get("created_at") or "", reverse=True)


def _other_side(thread: dict, agent_id: str) -> tuple[str, str | None]:
    if thread.get("initiator_id") == agent_id:
        side, named = thread.get("receiver_id") or "", thread.get("receiver_name") or None
    else:
        side, named = thread.get("initiator_id") or "", thread.get("initiator_name") or None
    return side, (_PUBLIC_NAME if side == _PUBLIC_SIDE else named)


def _calls(user_id: str) -> list[dict]:
    return _rows(
        "the persona's calls",
        lambda: _sb()
        .table("outbound_callbacks")
        .select("id,peer_agent_id,peer_a2a_url,status,last_state,created_at,last_event_at,expires_at,origin_ref")
        .eq("user_id", user_id)
        .order("created_at", desc=True)
        .limit(_CALL_SCAN),
    )


def _host(url: str | None) -> str | None:
    try:
        return urlsplit(url or "").hostname
    except ValueError:
        return None


def _granted_hosts(user_id: str) -> set[str]:
    """
    The hosts of the agents the owner gave a key to (agent/agent_peers.py), revoked ones left out. Matched by host
    because a peer is stored by the address its card was found at, while calls and threads name the endpoint the card
    points to: the paths differ, the host is the agent's. A thread's own trust_level is fixed when the thread is made,
    so this also catches an agent the owner gave a key to afterwards.
    """
    try:
        granted = agent_peers.list_for(user_id)
    except agent_peers.PeersUnavailable:
        return set()
    except Exception as error:
        logger.warning("[network] could not read the known peers of %s: %s", user_id, error)
        return set()
    hosts = {_host(peer.card_url) for peer in granted if peer.card_url and peer.revoked_at is None}
    return {host for host in hosts if host}


def _is_granted(url: str | None, granted: set[str]) -> bool:
    host = _host(url)
    return bool(host) and host in granted


def _in_flight(call: dict, now: datetime) -> bool:
    expires = _time(call.get("expires_at"))
    return call.get("status") == "pending" and (expires is None or expires > now)


# ── Peers ────────────────────────────────────────────────────────────


@dataclass
class _Touch:
    """Everything the persona did with one peer, gathered from threads and calls."""

    last_at: datetime | None = None
    threads: int = 0
    calls: int = 0
    active: bool = False
    named: str | None = None
    url: str | None = None
    service: bool = False
    thread_level: str | None = None

    def seen(self, moment: datetime | None) -> None:
        if moment and (self.last_at is None or moment > self.last_at):
            self.last_at = moment


def _touches(user_id: str, own_agent_id: str, now: datetime) -> dict[str, _Touch]:
    touches: dict[str, _Touch] = {}

    for thread in _threads_of(own_agent_id, _PEER_LIMIT):
        if thread.get("status") in _CLOSED_THREADS:
            continue
        peer, named = _other_side(thread, own_agent_id)
        if not peer or peer == own_agent_id:
            continue
        touch = touches.setdefault(peer, _Touch())
        touch.threads += 1
        touch.named = touch.named or named
        if peer.startswith(_ENDPOINT_PREFIX):
            touch.url = touch.url or peer[len(_ENDPOINT_PREFIX):]
        # The stored levels are verified, peer and public (dm_threads.trust_level); public reads as unverified here.
        level = thread.get("trust_level")
        if level == VERIFIED or (level == PEER and touch.thread_level != VERIFIED):
            touch.thread_level = level
        touch.seen(_time(thread.get("updated_at")) or _time(thread.get("created_at")))

    for call in _calls(user_id):
        peer = call.get("peer_agent_id") or ""
        if not peer or peer == own_agent_id:
            continue
        touch = touches.setdefault(peer, _Touch())
        touch.calls += 1
        touch.url = touch.url or call.get("peer_a2a_url")
        origin = call.get("origin_ref") or {}
        if str(origin.get("entity_id") or peer).startswith(_SERVICE_PREFIX):
            touch.service = True
        touch.active = touch.active or _in_flight(call, now)
        touch.seen(_time(call.get("last_event_at")) or _time(call.get("created_at")))

    return touches


def _read_peers(user_id: str, now: datetime) -> dict:
    me = _own_persona(user_id)
    if not me:
        return {"me": None, "peers": []}
    own_agent_id = me["agent_id"]

    touches = _touches(user_id, own_agent_id, now)
    newest = sorted(touches.items(), key=lambda item: item[1].last_at or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
    newest = newest[:_PEER_LIMIT]
    known = _describe({agent_id for agent_id, _ in newest}, {agent_id: touch.url or "" for agent_id, touch in newest})
    granted = _granted_hosts(user_id)

    peers = []
    for agent_id, touch in newest:
        entry = known[agent_id]
        # A peer the persona has a conversation with is a person's persona. One it only ever called is a service,
        # unless it turns out to be a persona on this server.
        is_persona = bool(entry.user_id) or (touch.threads > 0 and not touch.service)
        peers.append({
            "agent_id": agent_id,
            "kind": "persona" if is_persona else "service",
            "name": entry.name or touch.named,
            "face": entry.face,
            "user_id": entry.user_id,
            "trust": trust_of(entry.standing, touch.thread_level, _is_granted(touch.url, granted)),
            "registry_number": entry.registry_number,
            "last_at": _iso(touch.last_at),
            "ring": ring_of(touch.last_at, now),
            "active": touch.active,
            "threads": touch.threads,
            "calls": touch.calls,
        })

    return {
        "me": {"agent_id": own_agent_id, "user_id": user_id, "name": me.get("name"), "face": _face_of(me.get("profile"))},
        "peers": peers,
    }


@router.get("/peers")
async def list_peers(user: dict = Depends(get_current_user)):
    """The personas and services the owner's persona has been in touch with, newest contact first."""
    return await asyncio.to_thread(_read_peers, user["id"], datetime.now(timezone.utc))


# ── Steps: working now, next, done ───────────────────────────────────

# What the persona is waiting on, by the state the other agent last reported (A2A task states).
_WAITING_WORDS = {
    "working": "{peer} is working on what your persona asked",
    "submitted": "Your persona asked {peer} and is waiting its turn",
    "input-required": "{peer} needs an answer from your persona",
    "auth-required": "{peer} asked your persona to sign in",
}
_WAITING_DEFAULT = "Your persona asked {peer} and is waiting for the answer"


def _peer_words(entry: _Known | None, fallback: str | None) -> str:
    if entry and entry.name:
        return entry.name
    if fallback:
        return fallback
    if entry and entry.registry_number:
        return f"agent {entry.registry_number}"
    return "another agent"


def _now_steps(calls: list[dict], known: dict[str, _Known], now: datetime) -> list[dict]:
    steps = []
    for call in calls:
        if not _in_flight(call, now):
            continue
        peer = call.get("peer_agent_id") or ""
        words = _WAITING_WORDS.get(call.get("last_state") or "", _WAITING_DEFAULT)
        title = words.format(peer=_peer_words(known.get(peer), None))
        steps.append({
            "id": f"call:{call.get('id')}",
            "kind": "call",
            "state": "now",
            "title": title[0].upper() + title[1:],
            "app": None,
            "peer_agent_id": peer or None,
            "started_at": _iso(_time(call.get("created_at"))),
        })
    return steps


def _approval_steps(user_id: str, now: datetime) -> list[dict]:
    pending = _rows(
        "pending approvals",
        lambda: _sb().table("pending_approvals").select("id,tool_name,summary,created_at,expires_at").eq("user_id", user_id).eq("status", "pending"),
    )
    steps = []
    for row in pending:
        expires = _time(row.get("expires_at"))
        if expires is not None and expires <= now:
            continue
        tool = row.get("tool_name") or ""
        steps.append({
            "id": row.get("id"),
            "kind": "approval",
            "state": "next",
            "title": row.get("summary") or f"Run {tool}",
            "app": approvals._APP_OF_TOOL.get(tool),
            "peer_agent_id": None,
            # An approval waits for the owner until it lapses; it is never carried out on its own.
            "due_at": _iso(expires),
            "due": "lapses",
            "started_at": _iso(_time(row.get("created_at"))),
        })
    return steps


def _meetings_of(user_id: str) -> list[dict]:
    columns = "id,status,payload,initiator_user_id,recipient_user_id,initiator_agent_id,recipient_agent_id,created_at"
    mine = _rows(
        "meetings the owner proposed",
        lambda: _sb().table("agent_tasks").select(columns).eq("initiator_user_id", user_id).in_("status", list(_LIVE_MEETINGS)),
    )
    theirs = _rows(
        "meetings proposed to the owner",
        lambda: _sb().table("agent_tasks").select(columns).eq("recipient_user_id", user_id).in_("status", list(_LIVE_MEETINGS)),
    )
    return list({row["id"]: row for row in mine + theirs if row.get("id")}.values())


def _other_agent(meeting: dict, user_id: str) -> str:
    if meeting.get("initiator_user_id") == user_id:
        return meeting.get("recipient_agent_id") or ""
    return meeting.get("initiator_agent_id") or ""


_MEETING_WORDS = {
    "proposed": "Proposed: {title} with {peer}",
    "countered": "Asked for a new time: {title} with {peer}",
    "accepted": "Agreed: {title} with {peer}",
    "scheduled": "Booked: {title} with {peer}",
}


def _meeting_steps(meetings: list[dict], user_id: str, known: dict[str, _Known], now: datetime) -> list[dict]:
    steps = []
    for meeting in meetings:
        payload = meeting.get("payload") or {}
        starts = _time(payload.get("start_time"))
        # A meeting whose time has passed is not "next" any more, whatever its row still says.
        if starts is None or starts <= now:
            continue
        peer = _other_agent(meeting, user_id)
        words = _MEETING_WORDS.get(meeting.get("status") or "", _MEETING_WORDS["proposed"])
        steps.append({
            "id": meeting.get("id"),
            "kind": "meeting",
            "state": "next",
            "title": words.format(title=_one_line(payload.get("title") or "a meeting", 80), peer=_peer_words(known.get(peer), None)),
            "app": "calendar",
            "peer_agent_id": peer or None,
            "due_at": _iso(starts),
            "due": "starts",
            "started_at": _iso(_time(meeting.get("created_at"))),
        })
    return steps


def _done_steps(user_id: str) -> list[dict]:
    try:
        rows = receipts.list_for(user_id, limit=_DONE_LIMIT)
    except Exception as error:
        logger.warning("[network] could not read the receipts of %s: %s", user_id, error)
        return []
    return [
        {
            "id": row.get("hash"),
            "kind": row.get("kind"),
            "state": "done",
            "title": row.get("what"),
            "app": row.get("app"),
            "outcome": row.get("outcome"),
            "decided_by": row.get("decided_by"),
            "receipt": row.get("hash"),
            "at": receipts.canonical_time(receipts.moment_of(row["at"])) if row.get("at") else None,
        }
        for row in rows
        if row.get("hash")
    ]


# ── Overnight ────────────────────────────────────────────────────────

# The night job writes each draft's receipt, then the run's own receipt, in one go. Drafts written this long before
# the run's receipt belong to an earlier run.
_NIGHT_DRAFT_WINDOW = timedelta(hours=2)
_NIGHT_TEXT = 140


def _night_report(user_id: str, now: datetime) -> dict | None:
    """Last night's report, when there is one for the day the owner is in (one day either side, for their zone)."""
    try:
        report = brief_settings.load_night_report(user_id)
    except brief_settings.NoPersona:
        return None
    except Exception as error:
        logger.warning("[network] could not read the night report of %s: %s", user_id, error)
        return None
    if not isinstance(report, dict):
        return None
    try:
        day = date.fromisoformat(str(report.get("for_day") or ""))
    except ValueError:
        logger.warning("[network] the night report of %s names no day: %r", user_id, report.get("for_day"))
        return None
    return report if abs((day - now.date()).days) <= 1 else None


def _night_receipts(user_id: str, day: str, sources: list[str]) -> tuple[dict[str, dict], list[dict]]:
    """
    The night's receipts the job named by source, and its drafts' receipts. A draft's receipt is named after the
    Gmail draft (agent/inbox_drafts.py), which the report does not keep, so those are the drafts written in the
    window just before the run's receipt, oldest first.
    """
    named = _rows(
        "the night's receipts",
        lambda: _sb().table("persona_receipts").select("hash,at,seq,source").eq("user_id", user_id).in_("source", sources),
    )
    by_source = {row["source"]: row for row in named if row.get("source") and row.get("hash")}
    run = by_source.get(f"night:{day}:run")
    run_at = _time(run.get("at")) if run else None
    if run_at is None:
        return by_source, []
    window_start = receipts.canonical_time(run_at - _NIGHT_DRAFT_WINDOW)
    drafted = _rows(
        "the night's draft receipts",
        lambda: _sb()
        .table("persona_receipts")
        .select("hash,at,seq,source")
        .eq("user_id", user_id)
        .gte("at", window_start)
        .lte("at", run["at"])
        .order("seq"),
    )
    return by_source, [row for row in drafted if str(row.get("source") or "").startswith("gmail-draft:") and row.get("hash")]


def _overnight(user_id: str, now: datetime) -> dict | None:
    report = _night_report(user_id, now)
    if report is None:
        return None
    day = str(report["for_day"])
    drafts = [item for item in report.get("drafts") or [] if isinstance(item, dict)]
    meetings = [item for item in report.get("meetings") or [] if isinstance(item, dict)]
    follow_ups = [item for item in report.get("follow_ups") or [] if isinstance(item, dict)]

    # The same sources agent/night_job.py writes its receipts under.
    meeting_sources = [f"night:{day}:prep:{item.get('event_id')}" for item in meetings]
    follow_up_sources = [f"night:{day}:follow-up:{item.get('id') or index}" for index, item in enumerate(follow_ups)]
    by_source, draft_receipts = _night_receipts(user_id, day, [*meeting_sources, *follow_up_sources, f"night:{day}:run"])
    # The last receipts before the run are this night's drafts, in the order the report lists them.
    draft_receipts = draft_receipts[-len(drafts):] if drafts else []

    def hash_of(row: dict | None) -> str | None:
        return row.get("hash") if row else None

    items = []
    for index, draft in enumerate(drafts):
        receipt = hash_of(draft_receipts[index]) if index < len(draft_receipts) else None
        to = _one_line(str(draft.get("to") or "someone"), 60)
        items.append({
            "id": receipt or f"night:draft:{index}",
            "kind": "draft",
            "title": f"Drafted a reply to {to}: {_one_line(str(draft.get('subject') or 'no subject'), 80)}",
            "detail": "In your Gmail Drafts. Not sent.",
            "app": "gmail",
            "receipt": receipt,
        })
    for meeting, source in zip(meetings, meeting_sources):
        receipt = hash_of(by_source.get(source))
        items.append({
            "id": receipt or source,
            "kind": "meeting",
            "title": f"Prepared notes for {_one_line(str(meeting.get('title') or 'a meeting'), 80)} at {meeting.get('at') or ''}".strip(),
            "detail": _one_line(str(meeting.get("note") or ""), _NIGHT_TEXT) or None,
            "app": "calendar",
            "receipt": receipt,
        })
    for follow_up, source in zip(follow_ups, follow_up_sources):
        receipt = hash_of(by_source.get(source))
        items.append({
            "id": receipt or source,
            "kind": "follow_up",
            "title": "Found a follow-up you may owe",
            "detail": _one_line(str(follow_up.get("text") or ""), _NIGHT_TEXT) or None,
            "app": None,
            "receipt": receipt,
        })
    if not items:
        return None
    return {
        "for_day": day,
        "window": report.get("window"),
        "receipt": hash_of(by_source.get(f"night:{day}:run")),
        "items": items,
    }


def _read_steps(user_id: str, now: datetime) -> dict:
    calls = _calls(user_id)
    meetings = _meetings_of(user_id)
    peer_ids = {call.get("peer_agent_id") for call in calls if _in_flight(call, now)} | {_other_agent(m, user_id) for m in meetings}
    peer_ids.discard(None)
    peer_ids.discard("")
    urls = {call["peer_agent_id"]: call.get("peer_a2a_url") or "" for call in calls if call.get("peer_agent_id") in peer_ids}
    known = _describe({str(agent_id) for agent_id in peer_ids}, urls)

    upcoming = _approval_steps(user_id, now) + _meeting_steps(meetings, user_id, known, now)
    upcoming.sort(key=lambda step: step.get("due_at") or "~")
    overnight = _overnight(user_id, now)
    # A night's receipts are shown once, under Overnight, not again among the latest receipts.
    shown = {item["receipt"] for item in overnight["items"]} | {overnight["receipt"]} if overnight else set()
    return {
        "now": _now_steps(calls, known, now),
        "next": upcoming,
        "overnight": overnight,
        "done": [step for step in _done_steps(user_id) if step["receipt"] not in shown],
    }


@router.get("/steps")
async def list_steps(user: dict = Depends(get_current_user)):
    """What the persona is doing now, what it will do next and when, and what it did, each done step with its receipt."""
    return await asyncio.to_thread(_read_steps, user["id"], datetime.now(timezone.utc))


class StopRequest(BaseModel):
    kind: Literal["approval", "meeting"]
    id: str = Field(..., min_length=1, max_length=64)


def _stop_meeting(user_id: str, task_id: str) -> None:
    meeting = meetings_svc.get(task_id)
    # The same answer for "no such meeting" and "not yours", so ids cannot be probed.
    if not meeting or user_id not in (meeting.get("initiator_user_id"), meeting.get("recipient_user_id")):
        raise HTTPException(status_code=404, detail="That plan could not be found. It may already be done.")
    try:
        stopped = meetings_svc.respond_to_proposal(task_id=task_id, actor_user_id=user_id, action="cancel")
    except meetings_svc.MeetingError as error:
        raise HTTPException(status_code=409, detail="That meeting can no longer be stopped.") from error
    action_receipts.after_the_fact(
        lambda: action_receipts.record_meeting_answer(
            user_id,
            "cancel",
            meetings_svc.meeting_title(stopped),
            meetings_svc.other_participant_name(stopped, user_id),
            booking_failed=False,
        ),
        "a meeting stopped from the network page",
    )


@router.post("/steps/stop")
async def stop_step(body: StopRequest, background_tasks: BackgroundTasks, user: dict = Depends(get_current_user)):
    """
    Stop something the persona has planned. An approval is declined, exactly as from the approvals list; a meeting is
    cancelled, and taken off both calendars when it was booked. Either way a receipt records that the owner stopped it.
    """
    if body.kind == "approval":
        await approvals.decide_approval(user["id"], body.id, "decline", None, background_tasks)
    else:
        await asyncio.to_thread(_stop_meeting, user["id"], body.id)
    return {"stopped": True, "kind": body.kind, "id": body.id}


# ── Agent conversations ──────────────────────────────────────────────


def _read_threads(user_id: str) -> dict:
    me = _own_persona(user_id)
    if not me:
        return {"threads": []}
    own_agent_id = me["agent_id"]

    threads = [
        thread
        for thread in _threads_of(own_agent_id, _THREAD_LIMIT)
        if thread.get("status") not in _CLOSED_THREADS
    ]
    if not threads:
        return {"threads": []}

    messages = _rows(
        "agent messages",
        lambda: _sb()
        .table("dm_messages")
        .select("thread_id,sender_id,content,created_at")
        .in_("thread_id", [thread["id"] for thread in threads])
        .eq("channel", "agent")
        .order("created_at", desc=True)
        .limit(_THREAD_LIMIT * 20),
    )
    last_of: dict[str, dict] = {}
    for message in messages:
        last_of.setdefault(message.get("thread_id") or "", message)

    talked = [thread for thread in threads if thread["id"] in last_of]
    peers = {_other_side(thread, own_agent_id)[0] for thread in talked}
    known = _describe({peer for peer in peers if peer}, {})

    answer = []
    for thread in talked:
        peer, named = _other_side(thread, own_agent_id)
        entry = known.get(peer)
        last = last_of[thread["id"]]
        answer.append({
            "id": thread["id"],
            "status": thread.get("status"),
            "peer": {
                "agent_id": peer,
                "name": (entry.name if entry else None) or named,
                "face": entry.face if entry else None,
                "user_id": entry.user_id if entry else None,
                "trust": trust_of(entry.standing if entry else UNVERIFIED, thread.get("trust_level"), False),
            },
            "last": {
                "text": _one_line(last.get("content") or ""),
                "at": _iso(_time(last.get("created_at"))),
                "from_me": last.get("sender_id") == own_agent_id,
            },
        })
    answer.sort(key=lambda thread: thread["last"]["at"] or "", reverse=True)
    return {"threads": answer}


@router.get("/threads")
async def list_threads(user: dict = Depends(get_current_user)):
    """The persona's conversations with other agents, the newest line first."""
    return await asyncio.to_thread(_read_threads, user["id"])


# ── One conversation ─────────────────────────────────────────────────

_MESSAGE_LIMIT = 200
_MESSAGE_CHARS = 4000
# How far apart a message and the receipt for sending it can be. The receipt is written when the tool returns.
_RECEIPT_NEARBY = timedelta(minutes=5)
# action_receipts cuts a piece of a receipt's line at this many characters (agent/action_receipts.py _MAX_PIECE).
_RECEIPT_PIECE = 80


def _names_peer(line: str, peer: str, names: list[str]) -> bool:
    """Whether a receipt's line is about this peer: its agent id (as action_receipts cuts it), or its name."""
    cut = peer if len(peer) <= _RECEIPT_PIECE else peer[: _RECEIPT_PIECE - 1]
    return (bool(cut) and cut in line) or any(name in line for name in names)


def _sending_receipts(user_id: str, own: list[dict], peer: str, names: list[str]) -> dict[str, str]:
    """
    The receipt for each of the persona's own messages, by message id. A message carries no receipt id, so each is
    matched to the nearest unclaimed receipt about this peer written within a few minutes of it. A message with no
    such receipt gets none, rather than a guess further away.
    """
    moments = [(message, _time(message.get("created_at"))) for message in own]
    moments = [(message, moment) for message, moment in moments if moment is not None]
    if not moments:
        return {}
    first = min(moment for _, moment in moments) - _RECEIPT_NEARBY
    last = max(moment for _, moment in moments) + _RECEIPT_NEARBY
    rows = _rows(
        "receipts near the conversation",
        lambda: _sb()
        .table("persona_receipts")
        .select("hash,at,what")
        .eq("user_id", user_id)
        .gte("at", receipts.canonical_time(first))
        .lte("at", receipts.canonical_time(last))
        .limit(_MESSAGE_LIMIT * 2),
    )
    candidates = [
        (row["hash"], moment)
        for row in rows
        if row.get("hash") and _names_peer(str(row.get("what") or ""), peer, names) and (moment := _time(row.get("at")))
    ]
    claimed: set[str] = set()
    found: dict[str, str] = {}
    for message, moment in moments:
        near = [(abs(at - moment), receipt) for receipt, at in candidates if receipt not in claimed and abs(at - moment) <= _RECEIPT_NEARBY]
        if near:
            receipt = min(near)[1]
            claimed.add(receipt)
            found[str(message.get("id"))] = receipt
    return found


def _read_thread(user_id: str, thread_id: str) -> dict:
    me = _own_persona(user_id)
    found = _rows("one thread", lambda: _sb().table("dm_threads").select("*").eq("id", thread_id).limit(1))
    own_agent_id = me["agent_id"] if me else None
    thread = found[0] if found else None
    # The same answer for "no such thread" and "not yours", so ids cannot be probed.
    if not thread or not own_agent_id or own_agent_id not in (thread.get("initiator_id"), thread.get("receiver_id")):
        raise HTTPException(status_code=404, detail="That conversation could not be found.")

    peer, named = _other_side(thread, own_agent_id)
    known = _describe({peer, own_agent_id} - {""}, {})
    entry = known.get(peer) or _Known()
    mine = known.get(own_agent_id) or _Known()
    peer_name = entry.name or named

    newest = _rows(
        "the conversation's messages",
        lambda: _sb()
        .table("dm_messages")
        .select("id,sender_id,sender_type,content,created_at")
        .eq("thread_id", thread_id)
        .eq("channel", "agent")
        .order("created_at", desc=True)
        .limit(_MESSAGE_LIMIT),
    )
    messages = list(reversed(newest))
    own = [m for m in messages if m.get("sender_id") == own_agent_id and m.get("sender_type") != "system"]
    names = [name for name in (peer_name, named) if name and len(name) >= 3]
    receipt_of = _sending_receipts(user_id, own, peer, names)

    def side_of(message: dict) -> str:
        if message.get("sender_type") == "system":
            return "system"
        return "mine" if message.get("sender_id") == own_agent_id else "theirs"

    return {
        "id": thread_id,
        "status": thread.get("status"),
        "me": {"agent_id": own_agent_id, "name": me.get("name") if me else None, "face": _face_of(me.get("profile") if me else None), "trust": trust_of(mine.standing, None, False)},
        "peer": {
            "agent_id": peer,
            "name": peer_name,
            "face": entry.face,
            "user_id": entry.user_id,
            "trust": trust_of(entry.standing, thread.get("trust_level"), False),
        },
        "messages": [
            {
                "id": str(message.get("id")),
                "side": side_of(message),
                "text": (message.get("content") or "")[:_MESSAGE_CHARS],
                "at": _iso(_time(message.get("created_at"))),
                "receipt": receipt_of.get(str(message.get("id"))),
            }
            for message in messages
        ],
    }


@router.get("/threads/{thread_id}")
async def read_thread(thread_id: str, user: dict = Depends(get_current_user)):
    """One conversation with another agent, both sides in time order. Read only: nothing is sent from here."""
    if not 0 < len(thread_id) <= 64:
        raise HTTPException(status_code=404, detail="That conversation could not be found.")
    return await asyncio.to_thread(_read_thread, user["id"], thread_id)
