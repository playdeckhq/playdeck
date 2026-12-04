"""The night job: in the owner's night window it prepares the day and never sends, books or pays; the morning brief
opens with what it prepared. Nothing here reaches a real service: Gmail, the calendar, memory and the database are
all stand-ins."""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timezone
from fnmatch import fnmatchcase
from zoneinfo import ZoneInfo

import pytest

from agent import brief_settings, daily_brief, inbox_drafts, night_job, proactive_loop, receipts
from agent import rules as owner_rules
from mcp.tools.google import calendar, gmail

USER = "user-1"
KOLKATA = ZoneInfo("Asia/Kolkata")
NIGHT = dict(brief_settings.DEFAULT_NIGHT)


def _at(hour: int, minute: int = 0, day: int = 22) -> datetime:
    return datetime(2026, 11, day, hour, minute, tzinfo=KOLKATA)


# ── The window ────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("moment", "due"),
    [(_at(0, 59), False), (_at(1, 0), True), (_at(3, 30), True), (_at(4, 59), True), (_at(5, 0), False), (_at(14), False)],
)
def test_the_default_window_is_one_to_five_local(moment, due):
    assert night_job.is_due(moment, NIGHT, 0.0) is due


def test_it_runs_once_a_night():
    ran_at = _at(1, 5).timestamp()
    assert not night_job.is_due(_at(3, 0), NIGHT, ran_at)
    assert night_job.is_due(_at(1, 5, day=23), NIGHT, ran_at)


def test_a_window_across_midnight_prepares_the_day_after_it_opened():
    late = {"on": True, "start": 23, "end": 3}
    start = night_job.window_start(_at(2, 0, day=22), late)
    assert start == _at(23, 0, day=21)
    assert night_job.morning_of(start, late) == date(2026, 11, 22)
    assert night_job.window_start(_at(3, 0, day=22), late) is None
    assert night_job.morning_of(night_job.window_start(_at(1, 30), NIGHT), NIGHT) == date(2026, 11, 22)


# ── The owner's setting ───────────────────────────────────────────────


class _Query:
    def __init__(self, store: dict, table: str):
        self._store, self._table, self._patch = store, table, None

    def select(self, *_columns):
        return self

    def update(self, patch):
        self._patch = patch
        return self

    def eq(self, *_pair):
        return self

    def limit(self, _count):
        return self

    def execute(self):
        rows = self._store.setdefault(self._table, [])
        if self._patch is not None:
            for row in rows:
                row.update(self._patch)
        return type("Result", (), {"data": [dict(row) for row in rows]})()


@pytest.fixture
def store(monkeypatch):
    data = {"persona_agents": [{"user_id": USER, "active": True, "profile": {"timezone": "Asia/Kolkata"}}]}
    monkeypatch.setattr(brief_settings.config, "get_supabase", lambda: type("Db", (), {"table": lambda _s, n: _Query(data, n)})())
    return data


@pytest.mark.parametrize(
    "stored",
    [None, "off", {"on": "yes"}, {"start": 3, "end": 3}, {"start": 24, "end": 5}, {"start": True, "end": 4}],
)
def test_a_damaged_night_window_reads_as_the_default(stored):
    assert brief_settings.clean_night(stored) == brief_settings.DEFAULT_NIGHT


def test_the_owner_can_move_the_window(store):
    assert brief_settings.load_night(USER) == {"on": True, "start": 1, "end": 5}
    assert brief_settings.save_night(USER, {"on": True, "start": 0, "end": 4}) == {"on": True, "start": 0, "end": 4}
    assert brief_settings.load_night(USER) == {"on": True, "start": 0, "end": 4}


def test_saving_the_schedule_from_the_app_keeps_the_night_window_and_report(store):
    brief_settings.save_night(USER, {"on": False, "start": 2, "end": 6})
    brief_settings.save_night_report(USER, {"for_day": "2026-11-22", "drafts": []})

    schedule = brief_settings.save(USER, brief_settings.defaults())

    assert schedule == brief_settings.defaults()
    assert brief_settings.load(USER) == brief_settings.defaults()
    assert brief_settings.load_night(USER) == {"on": False, "start": 2, "end": 6}
    assert brief_settings.load_night_report(USER) == {"for_day": "2026-11-22", "drafts": []}
    assert store["persona_agents"][0]["profile"]["timezone"] == "Asia/Kolkata"


# ── One night's work ──────────────────────────────────────────────────


class _ReceiptSources:
    """The owner's receipts as the night job reads them: the sources that match one pattern."""

    def __init__(self, state: dict):
        self._state, self._pattern = state, ""

    def table(self, name):
        assert name == "persona_receipts"
        return self

    def select(self, columns):
        assert columns == "source"
        return self

    def eq(self, column, value):
        assert (column, value) == ("user_id", USER)
        return self

    def like(self, column, pattern):
        assert column == "source"
        self._pattern = pattern
        return self

    def execute(self):
        if self._state["receipts_down"]:
            raise ConnectionError("database down")
        # In SQL's LIKE a % stands for any run of characters, as * does for fnmatch.
        sources = [row["source"] for row in self._state["receipts"]]
        found = [{"source": source} for source in sources if fnmatchcase(source, self._pattern.replace("%", "*"))]
        return type("Result", (), {"data": found})()


@pytest.fixture
def night(monkeypatch):
    """Last night's world: two emails waiting, three events on the day after, a few memories, nothing sent."""
    state: dict = {
        "receipts": [], "reports": [], "drafted": [], "calendar_asked": {}, "mail_rule": owner_rules.ASK,
        "receipts_down": False, "follow_ups_asked": [],
        "promises": [{"id": "m9", "fact": "Told Ana the deck would be sent by Monday"}],
    }

    async def draft_replies(user_id, max_threads):
        state["drafted"].append(max_threads)
        return {"success": True, "failed": [], "drafts": [
            {"thread_id": "t1", "to": "Dana Park <dana@example.com>", "subject": "Re: Pilot_terms", "draft_id": "d1",
             "blanks": ["[time that works]"]},
            {"thread_id": "t2", "to": "lee@example.com", "subject": "Re: Invoice", "draft_id": "d2", "blanks": []},
        ]}

    def list_events(**kwargs):
        state["calendar_asked"] = kwargs
        return {"success": True, "events": [
            {"id": "e1", "summary": "Pilot review", "start": "2026-11-22T04:30:00Z", "end": "2026-11-22T05:00:00Z"},
            {"id": "e2", "summary": "Company holiday", "start": "2026-11-22", "end": "2026-11-23"},
            {"id": "e3", "summary": "Dentist", "start": "2026-11-22T10:00:00Z", "end": "2026-11-22T11:00:00Z"},
        ]}

    async def recall(user_id, query, limit, threshold=0.1):
        if query == night_job.FOLLOW_UP_QUERY:
            state["follow_ups_asked"].append(limit)
            return state["promises"][:limit]
        return [{"id": "m1", "fact": "Clara is the cofounder of Lumen"}] if query == "Pilot review" else []

    def search_emails(user_id, query, max_results):
        found = "Pilot" in query
        return {"success": True, "messages": [{"id": "x", "threadId": "t1", "snippet": "Can we settle terms?"}] if found else []}

    def never(*_args, **_kwargs):
        pytest.fail("the night job tried to send something")

    monkeypatch.setattr(inbox_drafts, "draft_replies", draft_replies)
    monkeypatch.setattr(calendar, "list_events", list_events)
    monkeypatch.setattr(daily_brief, "_recall", recall)
    monkeypatch.setattr(gmail, "search_emails", search_emails)
    monkeypatch.setattr(gmail, "send_email", never)
    monkeypatch.setattr(calendar, "create_event", never)
    monkeypatch.setattr(owner_rules, "mode_for_tool", lambda _user, _tool: state["mail_rule"])
    monkeypatch.setattr(receipts, "record", lambda user_id, **fields: state["receipts"].append(fields))
    monkeypatch.setattr(night_job.config, "get_supabase", lambda: _ReceiptSources(state))
    monkeypatch.setattr(brief_settings, "save_night_report", lambda user_id, report: state["reports"].append(report))
    return state


def _run(time_zone: str = "Asia/Kolkata", day: int = 22) -> dict | None:
    return asyncio.run(night_job.run(USER, time_zone, _at(1, 0, day=day), NIGHT))


def test_a_night_drafts_replies_preps_meetings_and_lists_follow_ups(night):
    report = _run()

    assert night["drafted"] == [night_job.NIGHT_DRAFTS]
    assert report["for_day"] == "2026-11-22"
    assert report["window"] == "01:00–05:00"
    assert report["drafts"] == [
        {"to": "Dana Park", "subject": "Re: Pilot_terms", "thread_id": "t1", "blanks": 1},
        {"to": "lee@example.com", "subject": "Re: Invoice", "thread_id": "t2", "blanks": 0},
    ]
    # The all-day holiday is no meeting, and nothing is known about the dentist, so only one meeting is prepared.
    assert report["meetings"] == [{
        "event_id": "e1", "title": "Pilot review", "at": "10:00",
        "note": "Clara is the cofounder of Lumen · Last mail: Can we settle terms?",
    }]
    assert report["follow_ups"] == [{"id": "m9", "text": "Told Ana the deck would be sent by Monday"}]
    assert night["reports"] == [report]
    assert night["calendar_asked"]["time_min"] == "2026-11-22T00:00:00+05:30"
    assert night["calendar_asked"]["time_max"] == "2026-11-23T00:00:00+05:30"


def test_every_prepared_item_has_a_receipt_and_the_run_has_one_too(night):
    _run()

    sources = [row["source"] for row in night["receipts"]]
    assert sources == ["night:2026-11-22:prep:e1", "night:2026-11-22:follow-up:m9", "night:2026-11-22:run"]
    assert all(row["decided_by"] == "rule" and row["outcome"] == "done" for row in night["receipts"])
    assert night["receipts"][-1]["what"] == "Worked overnight: 2 replies drafted, 1 meetings prepared, 1 follow-ups found"
    assert "nothing was sent, booked or paid" in night["receipts"][-1]["detail"]
    # What the follow-up says stays out of the receipt chain.
    assert "deck" not in night["receipts"][1]["what"] + night["receipts"][1]["detail"]


def test_an_owner_who_switched_mail_off_gets_no_drafts(night):
    night["mail_rule"] = owner_rules.NEVER
    report = _run()
    assert night["drafted"] == []
    assert report["drafts"] == []
    assert report["meetings"]


def test_a_part_that_fails_leaves_the_others_to_run(night, monkeypatch):
    async def broken(*_args):
        raise ConnectionError("gmail down")

    monkeypatch.setattr(inbox_drafts, "draft_replies", broken)
    report = _run()
    assert report["drafts"] == []
    assert report["meetings"] and report["follow_ups"]


def test_a_night_with_nothing_to_prepare_keeps_no_report_and_no_receipt(night, monkeypatch):
    async def nothing(*_args, **_kwargs):
        return []

    monkeypatch.setattr(inbox_drafts, "draft_replies", lambda *_a: asyncio.sleep(0, {"success": False, "error": "no Gmail"}))
    monkeypatch.setattr(calendar, "list_events", lambda **_kwargs: {"success": False, "error": "no calendar"})
    monkeypatch.setattr(daily_brief, "_recall", nothing)

    assert _run() is None
    assert night["reports"] == [] and night["receipts"] == []


# ── A follow-up is told once ──────────────────────────────────────────


def _only_follow_ups(monkeypatch) -> None:
    """An owner with no mail and no calendar: the night can find follow-ups and nothing else."""
    monkeypatch.setattr(inbox_drafts, "draft_replies", lambda *_a: asyncio.sleep(0, {"success": False, "error": "no Gmail"}))
    monkeypatch.setattr(calendar, "list_events", lambda **_kwargs: {"success": False, "error": "no calendar"})


def test_a_follow_up_is_told_on_one_night_and_not_again_on_the_next(night, monkeypatch):
    # given a promise in memory, which memory names again every time it is asked
    _only_follow_ups(monkeypatch)
    first = _run(day=22)
    assert first["follow_ups"] == [{"id": "m9", "text": "Told Ana the deck would be sent by Monday"}]

    # when the next two nights ask the same question
    second, third = _run(day=23), _run(day=24)

    # then the owner is told nothing again: no report, no receipt, no "Worked overnight" line
    assert second is None and third is None
    assert [row["source"] for row in night["receipts"]] == ["night:2026-11-22:follow-up:m9", "night:2026-11-22:run"]
    assert night["reports"] == [first]


def test_a_new_follow_up_is_found_behind_the_ones_already_told(night, monkeypatch):
    # given five promises, best match first, of which a night tells three
    _only_follow_ups(monkeypatch)
    night["promises"] = [{"id": f"m{number}", "fact": f"Promised Ana document {number}"} for number in range(1, 6)]
    assert [item["id"] for item in _run(day=22)["follow_ups"]] == ["m1", "m2", "m3"]

    # when the next night comes
    second = _run(day=23)

    # then memory is asked for enough to see past the three told, and only the new two are listed
    assert night["follow_ups_asked"] == [night_job.MAX_FOLLOW_UPS, night_job.MAX_FOLLOW_UPS + 3]
    assert [item["id"] for item in second["follow_ups"]] == ["m4", "m5"]
    assert night["receipts"][-1]["what"] == "Worked overnight: 0 replies drafted, 0 meetings prepared, 2 follow-ups found"


def test_a_night_that_cannot_read_what_was_told_lists_no_follow_ups(night, caplog):
    # given the receipts cannot be read
    night["receipts_down"] = True

    report = _run()

    # then the rest of the night's work stands, and no follow-up is listed that may have been told before
    assert report["drafts"] and report["meetings"]
    assert report["follow_ups"] == []
    assert night["follow_ups_asked"] == []
    assert "follow-ups failed" in caplog.text


def test_a_follow_up_memory_gave_no_id_is_still_listed(night):
    night["promises"] = [{"id": None, "fact": "Owes Lee a reply about the invoice"}]
    assert _run()["follow_ups"] == [{"id": None, "text": "Owes Lee a reply about the invoice"}]
    assert "night:2026-11-22:follow-up:0" in [row["source"] for row in night["receipts"]]


# ── The morning report ────────────────────────────────────────────────


def test_the_report_lists_what_was_prepared_with_links(night, monkeypatch):
    monkeypatch.setattr(night_job.config, "FRONTEND_URL", "https://app.example.com/")
    section = night_job.while_you_slept(_run(), date(2026, 11, 22))

    lines = section.split("\n")
    assert lines[0] == "### While you slept"
    assert lines[1] == "Worked 01:00–05:00. Nothing was sent, booked or paid."
    assert f"- Drafted 2 replies in your Gmail ([open drafts]({night_job.GMAIL_DRAFTS_URL}))" in lines
    # Names and subjects come from other people's mail, so Markdown in them is taken out.
    assert "  - Dana Park: Re: Pilot terms ([open](https://mail.google.com/mail/u/0/#all/t1)), 1 blank to fill" in lines
    assert "- Prepared notes for 1 meeting today ([calendar](https://calendar.google.com/calendar/r/day/2026/11/22))" in lines
    assert "  - 10:00 Pilot review: Clara is the cofounder of Lumen · Last mail: Can we settle terms?" in lines
    assert "  - Told Ana the deck would be sent by Monday" in lines
    assert lines[-1] == "Every item has a receipt: [receipts](https://app.example.com/dashboard/receipts)"


def test_a_report_for_another_day_or_an_empty_one_is_not_shown():
    report = {"for_day": "2026-11-21", "window": "01:00–05:00", "drafts": [{"to": "A", "subject": "B", "thread_id": "t", "blanks": 0}]}
    assert night_job.while_you_slept(report, date(2026, 11, 22)) is None
    assert night_job.while_you_slept({**report, "for_day": "2026-11-22", "drafts": []}, date(2026, 11, 22)) is None
    assert night_job.while_you_slept(None, date(2026, 11, 22)) is None


def test_reading_the_report_never_stops_the_brief(monkeypatch):
    def broken(_user):
        raise ConnectionError("database down")

    monkeypatch.setattr(brief_settings, "load_night_report", broken)
    assert asyncio.run(night_job.section_for(USER, "Asia/Kolkata")) is None


def test_the_morning_brief_opens_with_while_you_slept(monkeypatch):
    async def nothing(*_args, **_kwargs):
        return []

    async def no_memory(_user_id):
        return None

    async def section(user_id, time_zone):
        return "### While you slept\n- Drafted 1 reply in your Gmail"

    pushed: list[str] = []

    async def push(user_id, brief, kind="morning"):
        pushed.append(brief)
        return True

    monkeypatch.setattr(daily_brief, "_fetch_today_events", nothing)
    monkeypatch.setattr(daily_brief, "_get_memory_snapshot", no_memory)
    monkeypatch.setattr(daily_brief, "_get_pending_actions", nothing)
    monkeypatch.setattr(daily_brief, "_get_todos", nothing)
    monkeypatch.setattr(night_job, "section_for", section)
    monkeypatch.setattr(proactive_loop, "push_brief_to_user", push)

    asyncio.run(proactive_loop.ProactiveAgent()._run_morning_brief(USER, "Asia/Kolkata"))

    (brief,) = pushed
    heading, blank, opening = brief.split("\n")[:3]
    assert heading.startswith("**Morning brief for")
    assert (blank, opening) == ("", "### While you slept")


# ── The loop ──────────────────────────────────────────────────────────


@pytest.fixture
def loop(monkeypatch):
    state: dict = {"night": dict(NIGHT), "schedule": brief_settings.defaults(), "runs": [], "stored": {}}

    def load_night(user_id):
        if state["night"] is None:
            raise brief_settings.NoPersona(user_id)
        return state["night"]

    def load(user_id):
        return state["schedule"]

    async def last_sent(user_id, name):
        return state["stored"].get(name, 0.0)

    async def keep_sent(user_id, name, ts):
        state["stored"][name] = ts

    async def run(user_id, time_zone, start, night):
        state["runs"].append(start)

    monkeypatch.setattr(brief_settings, "load_night", load_night)
    monkeypatch.setattr(brief_settings, "load", load)
    monkeypatch.setattr(proactive_loop, "_get_last_sent", last_sent)
    monkeypatch.setattr(proactive_loop, "_set_last_sent", keep_sent)
    monkeypatch.setattr(proactive_loop, "_last_sent", {})
    monkeypatch.setattr(night_job, "run", run)

    def check(moment: datetime) -> int:
        before = len(state["runs"])
        asyncio.run(proactive_loop.ProactiveAgent()._check_night(USER, "Asia/Kolkata", now=moment.astimezone(timezone.utc)))
        return len(state["runs"]) - before

    state["check"] = check
    return state


def test_the_loop_runs_the_night_job_once_in_the_window(loop, monkeypatch):
    assert loop["check"](_at(0, 30)) == 0
    assert loop["check"](_at(1, 5)) == 1
    assert loop["runs"] == [_at(1, 0)]
    assert loop["check"](_at(2, 5)) == 0
    # A restart empties the in-memory cache; the stored time still holds.
    monkeypatch.setattr(proactive_loop, "_last_sent", {})
    assert loop["check"](_at(3, 5)) == 0
    assert loop["stored"][proactive_loop.NIGHT_LAST_RUN_NAME] > 0
    assert loop["check"](_at(1, 5, day=23)) == 1


def test_the_loop_skips_a_night_switched_off_paused_or_without_a_persona(loop):
    loop["night"] = {**NIGHT, "on": False}
    assert loop["check"](_at(1, 5)) == 0
    loop["night"] = dict(NIGHT)
    loop["schedule"] = {**brief_settings.defaults(), "paused": True}
    assert loop["check"](_at(1, 5)) == 0
    loop["night"] = None
    assert loop["check"](_at(1, 5)) == 0


def test_a_full_scan_checks_the_night_even_when_the_briefs_check_fails(loop, monkeypatch):
    async def owners():
        return [(USER, "Asia/Kolkata")]

    async def broken(self, user_id, time_zone, now=None):
        raise RuntimeError("brief check crashed")

    nights: list[str] = []

    async def check_night(self, user_id, time_zone, now=None):
        nights.append(user_id)

    monkeypatch.setattr(proactive_loop, "_get_active_users", owners)
    monkeypatch.setattr(proactive_loop.ProactiveAgent, "_check_user", broken)
    monkeypatch.setattr(proactive_loop.ProactiveAgent, "_check_night", check_night)
    asyncio.run(proactive_loop.ProactiveAgent()._full_scan())
    assert nights == [USER]
