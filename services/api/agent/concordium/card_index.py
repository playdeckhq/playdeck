"""
The card index: the API's own copy of what agents on Concordium say about themselves, so that
an agent can be found by it.

Concordium's Agent Registry can be searched by an agent's number and by its card's address,
and by nothing a card says. This module walks the registry, reads each agent's card from the
address its owner pinned (with the directory's fetch, written for hostile addresses), and
keeps the card's name, description and skills in the table `concordium_agent_cards`.

Only a card whose bytes hash to the value pinned on chain has its words kept. A card that
cannot be read, or is not the pinned one, gets a row with the reason and no words, so a search
never returns something an owner did not put their name to. The index is a way to find an
agent, never a reason to trust one: before a persona calls an agent, the directory reads the
chain and the card again.

    python -m agent.concordium.card_index      walk the whole registry once, now
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import re
from datetime import datetime, timezone

import config
from agent.concordium import directory, service

logger = logging.getLogger(__name__)

# How many agents the registry is asked for at a time, and how many cards are read at once.
_PAGE = 50
_READERS = 8
# A search uses at most this many words. More would only ever narrow it to nothing.
_MAX_TERMS = 5
# How many matches are weighed before the best are returned.
_MAX_MATCHES = 100
# What an indexed agent's status becomes once the registry no longer lists it as active.
UNLISTED = "Unlisted"

# Matches one word of a search: letters and digits of any script, with no punctuation and no
# underscore. What it leaves out is also what has a special meaning in a database pattern.
_WORD = re.compile(r"[^\W_]+")


def _table():
    return config.get_supabase().table("concordium_agent_cards")


def _stamp(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat()


def _row(agent: directory.Agent, checked_at: str, read) -> dict:
    """One row of the index for this agent: its card's words if the card is the pinned one, else why not."""
    row = {
        "network": config.CONCORDIUM_NETWORK,
        "number": agent.number,
        "owner_account": agent.owner_account,
        "card_url": agent.card_url,
        "card_hash": agent.card_hash,
        "status": agent.status,
        "verified": False,
        "name": None,
        "description": None,
        "skills": None,
        "a2a_url": None,
        "haystack": None,
        "problem": None,
        "checked_at": checked_at,
    }
    if not agent.card_url or not agent.card_hash:
        row["problem"] = "The agent has no card pinned on chain."
        return row
    try:
        card = read(agent)
    except directory.DirectoryError as error:
        row["problem"] = str(error)
        return row
    if card is None or not card.verified:
        row["problem"] = "What is at the card's address is not what the owner pinned on chain."
        return row
    row.update(
        verified=True,
        name=card.name,
        description=card.description,
        skills=card.skills,
        a2a_url=card.a2a_url,
        haystack=" ".join([card.name, card.description, *card.skills]).lower(),
    )
    return row


def refresh(read=directory.read_card, now=None, max_agents: int | None = None) -> dict:
    """
    Walk the registry's active agents and bring the index up to date. Returns what it did.

    A card is immutable for a given hash, so an agent whose pinned hash has not changed since
    its card was read and verified is not read again. Agents the registry no longer lists as
    active are marked, so they drop out of searches. `max_agents` stops the walk early, and
    then nothing is marked: a partial walk says nothing about the agents it did not reach.
    """
    clock = now or (lambda: datetime.now(timezone.utc))
    started = _stamp(clock())
    network = config.CONCORDIUM_NETWORK
    known = {
        row["number"]: row["card_hash"]
        for row in (_table().select("number,card_hash,verified").eq("network", network).eq("verified", True).execute().data or [])
    }
    total = int(service.call("list_agents", limit=1, status="Active", network=network).get("total") or 0)
    wanted = total if max_agents is None else min(total, max_agents)
    done = {"listed": 0, "unchanged": 0, "read": 0, "verified": 0, "problems": 0}

    with concurrent.futures.ThreadPoolExecutor(max_workers=_READERS) as readers:
        for offset in range(0, wanted, _PAGE):
            page = service.call("list_agents", limit=min(_PAGE, wanted - offset), offset=offset, status="Active", network=network)
            agents = [directory.agent_from_record(record) for record in page.get("agents") or []]
            done["listed"] += len(agents)
            checked_at = _stamp(clock())

            unchanged = [agent.number for agent in agents if agent.card_hash and known.get(agent.number) == agent.card_hash]
            if unchanged:
                _table().update({"status": "Active", "checked_at": checked_at}).eq("network", network).in_("number", unchanged).execute()
                done["unchanged"] += len(unchanged)

            to_read = [agent for agent in agents if agent.number not in unchanged]
            rows = list(readers.map(lambda agent: _row(agent, checked_at, read), to_read))
            if rows:
                _table().upsert(rows, on_conflict="network,number").execute()
            done["read"] += len(rows)
            done["verified"] += sum(1 for row in rows if row["verified"])
            done["problems"] += sum(1 for row in rows if not row["verified"])

    if max_agents is None:
        # Whatever the walk did not touch is no longer among the registry's active agents.
        _table().update({"status": UNLISTED}).eq("network", network).lt("checked_at", started).neq("status", UNLISTED).execute()
    logger.info("[card-index] %s", done)
    return done


def terms_of(query: str) -> list[str]:
    """The words a search looks for: lower case, two characters or more, at most five of them."""
    return [word for word in _WORD.findall(query.lower()) if len(word) >= 2][:_MAX_TERMS]


def search(query: str, limit: int = 20) -> list[dict]:
    """
    Active agents whose pinned card mentions every word of `query`, in its name, description or
    skills. A match in the name comes first, then the newer agent.
    """
    terms = terms_of(query)
    if not terms:
        return []
    found = (
        _table()
        .select("number,owner_account,card_url,card_hash,status,name,description,skills,a2a_url")
        .eq("network", config.CONCORDIUM_NETWORK)
        .eq("verified", True)
        .eq("status", "Active")
    )
    for term in terms:
        found = found.ilike("haystack", f"%{term}%")
    rows = found.limit(_MAX_MATCHES).execute().data or []

    def named_so(row: dict) -> bool:
        name = (row.get("name") or "").lower()
        return all(term in name for term in terms)

    rows.sort(key=lambda row: (not named_so(row), -int(row["number"])))
    return rows[: max(1, limit)]


def said_by(numbers: list[str]) -> dict[str, dict]:
    """For each of these agents whose pinned card is in the index: its name and description, by number."""
    if not numbers:
        return {}
    rows = (
        _table()
        .select("number,name,description")
        .eq("network", config.CONCORDIUM_NETWORK)
        .eq("verified", True)
        .in_("number", numbers)
        .execute()
        .data
        or []
    )
    return {row["number"]: {"name": row.get("name"), "description": row.get("description")} for row in rows}


# ── Keeping the index fresh ───────────────────────────────────────────

# The first walk waits this long after the API starts, so starting is never slowed by it.
_FIRST_WALK_AFTER_SECONDS = 60

_loop: asyncio.Task | None = None


def hours_between_walks() -> float:
    """The setting, as a number. 0 when it is unset, zero or not a number: then nothing runs by itself."""
    try:
        return max(0.0, float(config.CONCORDIUM_CARD_INDEX_HOURS))
    except ValueError:
        return 0.0


async def _keep_fresh(every_seconds: float) -> None:
    await asyncio.sleep(_FIRST_WALK_AFTER_SECONDS)
    while True:
        try:
            await asyncio.to_thread(refresh)
        except Exception:
            # A walk that fails is tried again at the next turn. The index keeps what it had.
            logger.exception("[card-index] the walk failed")
        await asyncio.sleep(every_seconds)


def start() -> bool:
    """Start walking the registry at the pace the settings ask for. False when they ask for none."""
    global _loop
    hours = hours_between_walks()
    if hours <= 0 or (_loop is not None and not _loop.done()):
        return False
    _loop = asyncio.create_task(_keep_fresh(hours * 3600))
    return True


async def stop() -> None:
    global _loop
    if _loop is None:
        return
    _loop.cancel()
    try:
        await _loop
    except asyncio.CancelledError:
        # Cancelling is how the loop is meant to end.
        logger.debug("[card-index] stopped")
    _loop = None


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    print(refresh())
