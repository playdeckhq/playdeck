"""
How much a persona's agent may do. Power follows proof: the more harm a power can do, the stronger the proof that an
accountable adult stands behind it (BUILD-PLAN-COMPUTER.md, sections 2.2 and 4.12). `level_of` is the one place
that decides; every tool with that kind of power asks it, so a schedule or a channel cannot go around it.

  visitor   The owner proved nothing yet. The demo only.
  verified  The persona's entry in Concordium's Agent Registry is Active and owned by a proved account. Later also:
            an Agent ID holder vouched for the persona's key on BNB Chain.
  facts     Verified on Concordium, and the owner proved they are an adult with Concordium Verify and Access: a
            proof the gate checked, made for this persona's badge, by the account that owns the entry today, and
            proved at most 90 days ago. The newest such proof decides; a later proof of other facts does not hide
            it. An Agent ID alone never reaches this level.
  off       The owner revoked the entry on Concordium.

Read from what the API already keeps, and nothing is cached here: the registry record (registration.py brings it
in step with the chain whenever the owner takes a step or refreshes it, so a revoke sent from outside the app is
seen at the next refresh) and the owner's proofs (owner_proof.py). `current_level` is `level_of` for a caller that
acts on the answer at once, such as the agents' body: it first reads the chain again when the record is older than
two minutes, and waits at most 6 seconds for that read.

Fails closed. A fact that cannot be read counts as not there, so the answer is a lower level, never a higher one.
`read_level` and `read_current_level` are the same, except that they raise LevelUnreadable where the others answer
from a read that failed: visitor for a registry record that cannot be read, verified for owner's proofs that cannot be
read. That is for the agents' body, which must tell "could not read" from a level it would store and act on.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from typing import Literal

from agent import agentid_bind
from agent.concordium import identity, owner_proof, registration
from agent.concordium.identity import OnChainIdentity

logger = logging.getLogger(__name__)

Level = Literal["visitor", "verified", "facts", "off"]

VISITOR: Level = "visitor"
VERIFIED: Level = "verified"
FACTS: Level = "facts"
OFF: Level = "off"

# Section 2.2 names "adult" as the fact level 2 rests on. The EU facts matter to single tools (the euro token),
# which ask for them on top of this level; they do not raise the level by themselves.
_LEVEL_FACT = "adult"
# A proof says "proved on a date", not "still true today". After about a quarter it no longer carries the powers
# that can do the most harm: the same 90 days the gate allows a caller's proof (packages/gate/src/verify.ts,
# DEFAULT_MAX_PROOF_AGE_DAYS), so the agent and the agents it calls are held to one rule.
_MAX_PROOF_AGE = timedelta(days=90)
# A revoke sent from outside the app, from the owner's own wallet say, must stop the agent within about two minutes
# (BUILD-PLAN-COMPUTER.md, section 8, stage S3). The body asks for the level before every wake, run and send, so a
# record older than this is read again from the chain before the answer, when the chain answers in time (below).
# Much shorter would read the chain on nearly every ask, and each read is two calls to Concordium's registry service.
_RECORD_FRESH_FOR = timedelta(seconds=120)
# The body gives up on an answer after 15 seconds (services/agents/src/level-source.ts, DEFAULT_TIMEOUT_MS), and then
# refuses every power of level 2. This API's container sleeps when idle and took more than 5 s to answer from asleep
# (services/agents-s0/RESULTS.md, last section), so waking can take a third of that. 6 s of chain read (two registry
# calls in a row) leaves the rest for waking, the database reads around it and the trip from the body.
# tests/test_power.py reads the body's timeout to hold the two together. A read that takes longer carries on without
# the answer: the next ask finds the record fresh, and a revoke it finds is pushed to the body as off at once
# (registration._switch_off_body).
_WAIT_FOR_CHAIN_SECONDS = 6.0
# Each read of the chain is two registry calls in a row, each allowed 25 seconds (service.TIMEOUT_SECONDS). The reads
# run on threads of their own, so a slow registry never holds the thread pool that every plain `def` route runs on
# (main.py), and there is one read per user at a time, so a burst of asks about one agent reads the chain once.
_chain_readers = ThreadPoolExecutor(max_workers=4, thread_name_prefix="power-chain-read")
_reads_in_flight: dict[str, Future] = {}
_reads_in_flight_lock = threading.Lock()


class LevelUnreadable(Exception):
    """A fact the level rests on could not be read, so the level is not known. `level_of` answers visitor for it."""


class _ProofsUnreadable(LevelUnreadable):
    """The owner's proofs could not be read, though the live entry could. `level_of` answers verified for it."""


def current_level(user_id: str, *, now: datetime | None = None) -> Level:
    """
    `level_of`, after bringing a registry record older than two minutes in step with the chain.

    When it could not be brought in step within 6 seconds the answer is at most verified: the facts the stored
    record leads to may already be undone on chain, so the powers of level 2 wait until the chain has been read.
    Off stays off.
    """
    return _in_step_level(level_of, user_id, now)


def read_current_level(user_id: str, *, now: datetime | None = None) -> Level:
    """
    `current_level` for the agents' body (api/agent_body.py): raises LevelUnreadable where `current_level` answers
    visitor because the registry record could not be read, or verified because the owner's proofs could not be. Given
    either, the body would store it as the owner's level and act on it on a database blip: a level below facts moves
    an open computer back to packages, and nothing moves it back when the next read says facts again. Told the read
    failed, it keeps the level it stored and refuses the powers of level 2 (services/agents/src/levels.ts, levelFor).
    """
    return _in_step_level(read_level, user_id, now)


def _in_step_level(read: Callable[..., Level], user_id: str, now: datetime | None) -> Level:
    moment = now or datetime.now(timezone.utc)
    in_step = _bring_in_step(user_id, moment)
    level = read(user_id, now=moment)
    return VERIFIED if level == FACTS and not in_step else level


def _bring_in_step(user_id: str, now: datetime) -> bool:
    """True when the registry record is fresh, or there is none, or it was read again from the chain in time."""
    try:
        record = registration.load_record(user_id)
    except Exception as error:
        logger.warning("[power] %s: the registry record could not be read to tell its age: %s", user_id[:8], type(error).__name__)
        return False
    # The owner never started on Concordium, so there is no entry whose revoke could be missed.
    if record is None:
        return True
    updated_at = _moment(record.get("updated_at"))
    # A time ahead of now is not taken as fresh: a record dated in the future would otherwise never be read again.
    if updated_at is not None and timedelta(0) <= now - updated_at <= _RECORD_FRESH_FOR:
        return True
    try:
        read = _chain_read_for(user_id)
    # The pool takes no new work once the process is shutting down.
    except RuntimeError as error:
        logger.warning("[power] %s: the chain could not be read, so the level is at most verified: %s", user_id[:8], error)
        return False
    finished, _ = wait([read], timeout=_WAIT_FOR_CHAIN_SECONDS)
    if not finished:
        logger.warning(
            "[power] %s: the chain did not answer within %.1f s, so the level is at most verified until it does",
            user_id[:8],
            _WAIT_FOR_CHAIN_SECONDS,
        )
        return False
    # A failed read was logged where it ran (_read_chain), which is also where a read nobody waits for any more ends.
    return read.exception() is None


def _chain_read_for(user_id: str) -> Future:
    """The read of this user's entry on chain that is under way, or a new one."""
    with _reads_in_flight_lock:
        running = _reads_in_flight.get(user_id)
        if running is not None:
            return running
        read = _chain_readers.submit(_read_chain, user_id)
        _reads_in_flight[user_id] = read
    # Added outside the lock: on a read that has already finished the callback runs at once, here, and takes the lock.
    read.add_done_callback(lambda finished: _forget_read(user_id, finished))
    return read


def _read_chain(user_id: str) -> None:
    try:
        registration.refresh(user_id)
    except Exception as error:
        logger.warning("[power] %s: the chain could not be read, so the level is at most verified: %s", user_id[:8], type(error).__name__)
        raise


def _forget_read(user_id: str, finished: Future) -> None:
    with _reads_in_flight_lock:
        if _reads_in_flight.get(user_id) is finished:
            del _reads_in_flight[user_id]


def level_of(user_id: str, *, now: datetime | None = None) -> Level:
    """The level of this user's persona right now. `now` must carry a time zone; tests pass their own."""
    try:
        return read_level(user_id, now=now)
    except _ProofsUnreadable as error:
        # The live entry was read, so verified holds; only the proof that would lift it to facts is unknown.
        logger.warning("[power] %s: the owner's proofs could not be read, so the level stays verified: %s", user_id[:8], error)
        return VERIFIED
    except LevelUnreadable as error:
        # Visitor and not off: off destroys the agent's computer, and a database that is briefly unreachable must
        # never do that. Visitor grants nothing either, and the next read decides again.
        logger.warning("[power] %s: the registry record could not be read, so the level is visitor: %s", user_id[:8], error)
        return VISITOR


def read_level(user_id: str, *, now: datetime | None = None) -> Level:
    """
    `level_of`, raising LevelUnreadable where `level_of` answers visitor because the registry record could not be
    read, or verified because the owner's proofs could not be.
    """
    try:
        entry = identity.of_user(user_id)
    except Exception as error:
        raise LevelUnreadable(type(error).__name__) from error
    if entry is None:
        return VERIFIED if _has_agent_id_bind(user_id) else VISITOR
    if entry.revoked:
        return OFF
    # The entry's owner is the account the chain says the persona's key is bound to. Binding it took a transaction
    # that account signed, so the chain itself is the proof that the owner holds it (the same rule as
    # outside_agents.proven_accounts).
    return FACTS if _facts_hold(user_id, entry, now or datetime.now(timezone.utc)) else VERIFIED


def _has_agent_id_bind(user_id: str) -> bool:
    """
    The BNB Chain lane (BUILD-PLAN-COMPUTER.md section 6): True while an Agent ID holder vouches for this persona's own
    key on the ledger. False while the lane is off (no ledger address set) or the chain cannot be read, since
    agentid_bind.is_bound fails closed.
    """
    return agentid_bind.is_bound(user_id)


def owner_proved(user_id: str, fact: str, *, now: datetime | None = None) -> bool:
    """
    True while this user's live registry entry has a fresh checked proof by its owner of `fact` (one of
    owner_proof.FACTS), held to the same match and age rules as the adult proof behind level 2. False for no entry, a
    revoked one, or a read that failed: whatever asks this (an EU-only listing on the market) is closed until it holds.
    """
    if fact not in owner_proof.FACTS:
        raise ValueError(f"not a fact an owner proves: {fact}")
    try:
        entry = identity.of_user(user_id)
        if entry is None or entry.revoked:
            return False
        return _facts_hold(user_id, entry, now or datetime.now(timezone.utc), fact=fact)
    except Exception as error:
        logger.warning("[power] %s: the owner's %s proof could not be read, so it does not hold: %s", user_id[:8], fact, type(error).__name__)
        return False


def _facts_hold(user_id: str, entry: OnChainIdentity, now: datetime, *, fact: str = _LEVEL_FACT) -> bool:
    """
    True when the owner's newest checked proof of `fact` (the adult proof, unless told) for this entry is still fresh;
    the adult one carries its agent to level 2. Raises _ProofsUnreadable when the proofs cannot be read, so each
    caller decides what that means.
    """
    # A proof made for another agent, or by an account that no longer owns this one, may be perfectly valid for that
    # agent or that account. It says nothing about who stands behind this one today, so only matching proofs count.
    try:
        proof = owner_proof.newest_checked_for(
            user_id, network=entry.network, badge=entry.badge, owner_account=entry.owner_account, fact=fact
        )
    # A missing table is already None there (nobody proved anything yet), so this is a read that really failed.
    except Exception as error:
        raise _ProofsUnreadable(type(error).__name__) from error
    if proof is None:
        return False
    # The query asked for exactly these. Checked again here, so a database answer that is wrong can only ever lower
    # the level, never raise it.
    if proof.get("network") != entry.network or proof.get("badge") != entry.badge or proof.get("owner_account") != entry.owner_account:
        return False
    if fact not in (proof.get("proves") or []):
        return False
    proved_at = _moment(proof.get("proved_at"))
    return proved_at is not None and now - proved_at <= _MAX_PROOF_AGE


def _moment(value: object) -> datetime | None:
    """A stored time with its zone, or None when it is not one: an age that cannot be told is not taken as fresh."""
    if not isinstance(value, str):
        return None
    try:
        moment = datetime.fromisoformat(value)
    except ValueError:
        return None
    return moment if moment.tzinfo is not None else None
