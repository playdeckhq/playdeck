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
seen at the next refresh) and the owner's proofs (owner_proof.py).

Fails closed. A fact that cannot be read counts as not there, so the answer is a lower level, never a higher one.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Literal

from agent.concordium import identity, owner_proof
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


def level_of(user_id: str, *, now: datetime | None = None) -> Level:
    """The level of this user's persona right now. `now` must carry a time zone; tests pass their own."""
    try:
        entry = identity.of_user(user_id)
    except Exception as error:
        # Visitor and not off: off destroys the agent's computer, and a database that is briefly unreachable must
        # never do that. Visitor grants nothing either, and the next read decides again.
        logger.warning("[power] %s: the registry record could not be read, so the level is visitor: %s", user_id[:8], type(error).__name__)
        return VISITOR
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
    Hook for the BNB Chain lane (BUILD-PLAN-COMPUTER.md section 6): True once an Agent ID holder has vouched for this
    persona's own key and the API can read that bind. Nothing binds a persona's key that way yet, so no persona has
    one and this is False for everyone.
    """
    return False


def _facts_hold(user_id: str, entry: OnChainIdentity, now: datetime) -> bool:
    """True when the owner's newest checked adult proof for this entry still carries its agent to level 2."""
    # A proof made for another agent, or by an account that no longer owns this one, may be perfectly valid for that
    # agent or that account. It says nothing about who stands behind this one today, so only matching proofs count.
    try:
        proof = owner_proof.newest_checked_for(
            user_id, network=entry.network, badge=entry.badge, owner_account=entry.owner_account, fact=_LEVEL_FACT
        )
    except Exception as error:
        logger.warning("[power] %s: the owner's proofs could not be read, so the level stays verified: %s", user_id[:8], type(error).__name__)
        return False
    if proof is None:
        return False
    # The query asked for exactly these. Checked again here, so a database answer that is wrong can only ever lower
    # the level, never raise it.
    if proof.get("network") != entry.network or proof.get("badge") != entry.badge or proof.get("owner_account") != entry.owner_account:
        return False
    if _LEVEL_FACT not in (proof.get("proves") or []):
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
