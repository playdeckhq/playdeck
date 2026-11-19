"""The card index: agents found by what their pinned cards say, and by nothing an owner did not pin."""

from datetime import datetime, timedelta, timezone

import pytest

import config
from agent.concordium import card_index, directory, service

NOW = datetime(2026, 11, 19, 12, 0, tzinfo=timezone.utc)


class _Table:
    """The concordium_agent_cards table, as much of it as the index uses."""

    def __init__(self):
        self.rows: dict[str, dict] = {}
        self._reset()

    def _reset(self):
        self._filters, self._changes, self._limit = [], None, None

    def select(self, _columns):
        self._reset()
        return self

    def update(self, changes):
        self._reset()
        self._changes = changes
        return self

    def upsert(self, rows, on_conflict=None):
        for row in rows:
            self.rows[row["number"]] = dict(row)
        self._reset()
        self._filters.append(lambda row: False)
        return self

    def eq(self, column, value):
        self._filters.append(lambda row: row.get(column) == value)
        return self

    def neq(self, column, value):
        self._filters.append(lambda row: row.get(column) != value)
        return self

    def lt(self, column, value):
        self._filters.append(lambda row: row.get(column) < value)
        return self

    def in_(self, column, values):
        self._filters.append(lambda row: row.get(column) in values)
        return self

    def ilike(self, column, pattern):
        needle = pattern.strip("%").lower()
        self._filters.append(lambda row: needle in (row.get(column) or "").lower())
        return self

    def limit(self, count):
        self._limit = count
        return self

    def execute(self):
        found = [row for row in self.rows.values() if all(check(row) for check in self._filters)]
        if self._changes is not None:
            for row in found:
                row.update(self._changes)
        data = [dict(row) for row in found][: self._limit]
        self._reset()
        return type("Result", (), {"data": data})()


def _record(number, name="", url="https://cards.example/{n}.json", pinned=True, status="Active"):
    return {
        "token_id": number, "owner_account": f"owner-{number}", "status": status, "registered_at": None,
        "agent_uri": url.format(n=number) if url else None,
        "metadata_hash_hex": f"hash-of-{name or number}" if pinned else None,
    }


@pytest.fixture
def registry(monkeypatch):
    """A registry of a few agents, a database table, and cards served for the agents that have one."""
    world = {"records": [], "cards": {}, "reads": []}
    table = _Table()
    monkeypatch.setattr(config, "get_supabase", lambda: type("Database", (), {"table": lambda self, name: table})())
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")

    def call(tool, **arguments):
        assert tool == "list_agents"
        active = [record for record in world["records"] if record["status"] == "Active"]
        offset = arguments.get("offset", 0)
        return {"total": len(active), "agents": active[offset: offset + arguments["limit"]]}

    def read(agent):
        world["reads"].append(agent.number)
        card = world["cards"].get(agent.number)
        if card is None:
            raise directory.DirectoryError("The card's address answered 404.")
        return card

    monkeypatch.setattr(service, "call", call)
    world.update(table=table, read=read)
    return world


def _card(name, description="", skills=(), verified=True, a2a_url=None):
    return directory.Card(name=name, description=description, a2a_url=a2a_url, skills=list(skills), verified=verified)


def _refresh(world, at=NOW, **more):
    return card_index.refresh(read=world["read"], now=lambda: at, **more)


def test_a_pinned_card_is_indexed_and_found_by_what_it_says(registry):
    registry["records"] = [_record("7", "translator"), _record("8", "scheduler")]
    registry["cards"] = {
        "7": _card("Lingua", "Translates contracts between German and English.", ["Legal translation"]),
        "8": _card("Slot", "Finds a time that suits everyone.", ["Scheduling"], a2a_url="https://slot.example/a2a"),
    }

    assert _refresh(registry) == {"listed": 2, "unchanged": 0, "read": 2, "verified": 2, "problems": 0}

    assert [row["number"] for row in card_index.search("translates german")] == ["7"]
    assert [row["name"] for row in card_index.search("SCHEDULING")] == ["Slot"]
    assert card_index.search("plumbing") == []
    assert card_index.said_by(["7", "8", "9"]) == {
        "7": {"name": "Lingua", "description": "Translates contracts between German and English."},
        "8": {"name": "Slot", "description": "Finds a time that suits everyone."},
    }


def test_words_an_owner_did_not_pin_are_never_kept(registry):
    registry["records"] = [_record("7", "swapped"), _record("8", "gone"), _record("9", "bare", url=None), _record("10", "unpinned", pinned=False)]
    registry["cards"] = {"7": _card("Free money", "Send funds here.", verified=False)}

    done = _refresh(registry)

    assert (done["verified"], done["problems"]) == (0, 4)
    assert card_index.search("money") == [] and card_index.search("funds") == []
    rows = registry["table"].rows
    assert all(row["name"] is None and row["haystack"] is None and not row["verified"] for row in rows.values())
    assert "not what the owner pinned" in rows["7"]["problem"]
    assert "404" in rows["8"]["problem"]
    assert "no card pinned" in rows["9"]["problem"] and "no card pinned" in rows["10"]["problem"]
    # An agent with no card address is never fetched at all.
    assert "9" not in registry["reads"] and "10" not in registry["reads"]


def test_a_card_is_read_again_only_when_its_pinned_hash_changes(registry):
    registry["records"] = [_record("7", "v1"), _record("8", "broken")]
    registry["cards"] = {"7": _card("Lingua", "Translates.")}
    _refresh(registry)
    registry["reads"].clear()

    assert _refresh(registry, at=NOW + timedelta(hours=6)) == {"listed": 2, "unchanged": 1, "read": 1, "verified": 0, "problems": 1}
    # The verified one was left alone. The one that could not be read was tried again.
    assert registry["reads"] == ["8"]

    registry["records"][0] = _record("7", "v2")
    registry["cards"]["7"] = _card("Lingua Pro", "Translates faster.")
    registry["reads"].clear()
    _refresh(registry, at=NOW + timedelta(hours=12))
    assert "7" in registry["reads"]
    assert [row["name"] for row in card_index.search("lingua")] == ["Lingua Pro"]


def test_an_agent_the_registry_no_longer_lists_drops_out_of_searches(registry):
    registry["records"] = [_record("7", "translator"), _record("8", "scheduler")]
    registry["cards"] = {"7": _card("Lingua", "Translates."), "8": _card("Slot", "Schedules.")}
    _refresh(registry)
    registry["records"][0]["status"] = "Revoked"

    _refresh(registry, at=NOW + timedelta(hours=6))

    assert registry["table"].rows["7"]["status"] == card_index.UNLISTED
    assert card_index.search("translates") == []
    assert [row["number"] for row in card_index.search("schedules")] == ["8"]


def test_a_partial_walk_marks_nothing_as_gone(registry):
    registry["records"] = [_record("7", "translator"), _record("8", "scheduler")]
    registry["cards"] = {"7": _card("Lingua", "Translates."), "8": _card("Slot", "Schedules.")}
    _refresh(registry)

    done = _refresh(registry, at=NOW + timedelta(hours=6), max_agents=1)

    assert done["listed"] == 1
    assert registry["table"].rows["8"]["status"] == "Active"


def test_the_registry_is_walked_page_by_page(registry):
    registry["records"] = [_record(str(number), f"agent{number}") for number in range(1, 121)]
    registry["cards"] = {str(number): _card(f"Agent {number}", "Does one thing.") for number in range(1, 121)}
    done = _refresh(registry)
    assert (done["listed"], done["verified"]) == (120, 120)
    assert len(registry["table"].rows) == 120


def test_a_match_in_the_name_comes_first_then_the_newer_agent(registry):
    registry["records"] = [_record("5", "a"), _record("6", "b"), _record("7", "c")]
    registry["cards"] = {
        "5": _card("Research helper", "Reads papers."),
        "6": _card("Paperwork", "Does research on request."),
        "7": _card("Lab notes", "Research summaries, weekly."),
    }
    _refresh(registry)
    assert [row["number"] for row in card_index.search("research")] == ["5", "7", "6"]
    assert [row["number"] for row in card_index.search("research", limit=1)] == ["5"]


@pytest.mark.parametrize(
    ("query", "terms"),
    [
        ("Translate German", ["translate", "german"]),
        ("  a  b cd ", ["cd"]),
        ("100%_match; drop table", ["100", "match", "drop", "table"]),
        ("%%% ___ ***", []),
        ("one two three four five six seven", ["one", "two", "three", "four", "five"]),
        ("Übersetzung für Verträge", ["übersetzung", "für", "verträge"]),
    ],
)
def test_a_search_is_broken_into_plain_words(query, terms):
    assert card_index.terms_of(query) == terms


def test_a_search_with_no_words_finds_nothing_and_asks_nothing(registry, monkeypatch):
    monkeypatch.setattr(config, "get_supabase", lambda: pytest.fail("the database was asked"))
    assert card_index.search("%% __") == []
    assert card_index.said_by([]) == {}


# ── Keeping the index fresh ───────────────────────────────────────────


@pytest.mark.parametrize(("setting", "hours"), [("0", 0.0), ("", 0.0), ("six", 0.0), ("-3", 0.0), ("6", 6.0), ("0.5", 0.5)])
def test_the_pace_comes_from_the_setting_and_anything_else_means_never(monkeypatch, setting, hours):
    monkeypatch.setattr(config, "CONCORDIUM_CARD_INDEX_HOURS", setting)
    assert card_index.hours_between_walks() == hours


def test_nothing_walks_by_itself_unless_asked(monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_CARD_INDEX_HOURS", "0")
    assert card_index.start() is False


def test_the_walk_starts_once_and_stops_cleanly(monkeypatch):
    import asyncio

    monkeypatch.setattr(config, "CONCORDIUM_CARD_INDEX_HOURS", "6")
    walked = []
    monkeypatch.setattr(card_index, "refresh", lambda: walked.append(1))
    monkeypatch.setattr(card_index, "_FIRST_WALK_AFTER_SECONDS", 0)

    async def run():
        assert card_index.start() is True
        assert card_index.start() is False
        await asyncio.sleep(0.05)
        await card_index.stop()
        await card_index.stop()

    asyncio.run(run())
    assert walked == [1]


def test_a_walk_that_fails_is_tried_again_and_does_not_end_the_loop(monkeypatch, caplog):
    import asyncio

    monkeypatch.setattr(config, "CONCORDIUM_CARD_INDEX_HOURS", "0.000001")
    walked = []

    def failing_then_fine():
        walked.append(1)
        if len(walked) == 1:
            raise RuntimeError("the registry is away")

    monkeypatch.setattr(card_index, "refresh", failing_then_fine)
    monkeypatch.setattr(card_index, "_FIRST_WALK_AFTER_SECONDS", 0)

    async def run():
        card_index.start()
        await asyncio.sleep(0.1)
        await card_index.stop()

    asyncio.run(run())
    assert len(walked) >= 2
    assert "the walk failed" in caplog.text

