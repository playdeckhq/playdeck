"""
The owner's door: who may ask their persona for what.

For reaching the persona at all, and for each ability an outside agent may ask it to use (agent/rules.py), the
owner picks who may ask: anyone; agents with a verified owner; agents whose owner proved a fact (18 or older, EU
resident, EU national); or only agents the owner named. agent/rules.py says what the persona does once asked (ask
me first, alone, never); this says who gets as far as asking.

The gate (packages/gate) enforces the rule for reaching the persona, before anything is passed on, and tells this
API what Concordium proved about the caller. The rules for single abilities are enforced here, from that word.

Verified by Concordium: the caller's badge and owner account, and the facts its owner proved (the gate checks the
proof against a node and names the transaction that anchors it). Asserted by Playdeck: that a peer holds a token
the owner issued, and the list of agents the owner named, which is the owner's own word kept by Playdeck.

Kept in `persona_agents.profile` under the key "door". Only this module writes that key.
"""

from __future__ import annotations

import contextvars
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import config
from agent import rules as owner_rules

logger = logging.getLogger(__name__)

ANYONE = "anyone"
VERIFIED = "verified"
FACTS = "facts"
NAMED = "named"
LEVELS = (ANYONE, VERIFIED, FACTS, NAMED)

# The fact names of packages/gate (OwnerFact) and of x402 issue 4182, with how the app says each.
FACT_WORDS = {"adult": "18 or older", "eu-residence": "EU resident", "eu-nationality": "EU national"}
LEVEL_WORDS = {
    ANYONE: "anyone",
    VERIFIED: "agents with a verified owner",
    FACTS: "agents whose owner proved",
    NAMED: "only agents you named",
}

# Reaching the persona at all. The gate enforces this one; the other kinds are the abilities of agent/rules.py.
REACH = "reach"
KIND_WORDS = {REACH: "talking to your persona", **{ability.key: ability.words for ability in owner_rules.ABILITIES}}
KINDS = tuple(KIND_WORDS)

PROFILE_KEY = "door"
# A proof says "proved on a date". This is how old one may be unless the owner says otherwise: about a quarter.
DEFAULT_MAX_PROOF_AGE_DAYS = 90
# Ten years. Beyond that the limit means nothing, and an identity credential has run out long before.
_LONGEST_PROOF_AGE_DAYS = 3650
_MOST_NAMED = 50
# A badge (Base58Check token address, about 21 characters) or a Concordium account (50 characters), both base58.
_NAME = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{16,64}$")
# Matches an RFC 9530 Content-Digest of SHA-256, as the gate passes it on: sha-256=:<44 characters of base64>:
_CONTENT_DIGEST = re.compile(r"^sha-256=:[A-Za-z0-9+/]{43}=:$")


# The lane the gate names for a caller whose key the holder of an Agent ID stands behind on BNB Chain.
AGENT_ID_LANE = "agent-id"


class NoPersona(Exception):
    """The user has no active persona, so there is no door to set."""


@dataclass(frozen=True)
class Caller:
    """Who is asking, as the gate reported it. Only read from a request the gate passed on with its key."""

    lane: str | None = None
    badge: str | None = None
    owner_account: str | None = None
    facts: tuple[str, ...] = ()
    proved_on: str | None = None
    # The transaction that anchors the owner's proof on Concordium, for the receipt.
    proof: str | None = None
    # Set on the lane "agent-id": the address that holds an Agent ID and stands behind the caller's key, as the
    # gate read it from BNB Chain. It is not a Concordium account, and such a caller has no verified owner there.
    agent_id_owner: str | None = None
    # The Content-Digest of the request body the caller's signature covered, as the gate checked it. It ties a
    # receipt to the exact bytes the badge's key signed; the API never sees the signature itself.
    request_digest: str | None = None
    # True on the badge path, where a turn runs only for a signed message on a connection the owner accepted (or
    # its handshake). False for a verified agent's plain message on the open lane (agent/a2a_open.py).
    on_connection: bool = False

    @property
    def is_verified_stranger(self) -> bool:
        """
        A verified agent whose message was not signed on a connection: nothing acts on its word alone. A caller with
        a badge counts as one whatever lane the headers named, so a missing lane header cannot make it trusted.
        """
        return not self.on_connection and (self.lane == VERIFIED or self.badge is not None)


# The caller of the turn being served, set by the A2A endpoint once the gate key is checked and read where a tool
# is about to run (orchestrator). None: no gate vouched for a caller on this turn, so no rule here applies to it.
current_caller: contextvars.ContextVar[Caller | None] = contextvars.ContextVar("door_current_caller", default=None)


def caller_from_headers(headers, *, on_connection: bool = False) -> Caller:
    """
    The caller as the gate's headers name it. The caller of this function must already have checked the gate key
    (agent/concordium/gate.py does): without that these headers are anyone's to write.
    """
    facts = tuple(fact for fact in (headers.get("X-Verified-Owner-Facts") or "").split(",") if fact in FACT_WORDS)
    digest = headers.get("X-Verified-Request-Digest") or ""
    return Caller(
        lane=headers.get("X-Caller-Lane") or None,
        badge=headers.get("X-Verified-Agent-Badge") or None,
        owner_account=headers.get("X-Verified-Agent-Owner") or None,
        facts=facts,
        proved_on=headers.get("X-Verified-Owner-Proved-On") or None,
        proof=headers.get("X-Verified-Owner-Proof") or None,
        agent_id_owner=headers.get("X-Agent-Id-Owner") or None,
        request_digest=digest if _CONTENT_DIGEST.match(digest) else None,
        on_connection=on_connection,
    )


def _rule(stored) -> dict | None:
    """One kind's rule as stored, or None when it is unset or not a rule this build knows."""
    if not isinstance(stored, dict) or stored.get("level") not in LEVELS:
        return None
    facts = [fact for fact in FACT_WORDS if fact in (stored.get("facts") or [])] if stored["level"] == FACTS else []
    if stored["level"] == FACTS and not facts:
        return None
    return {"level": stored["level"], "facts": facts}


def clean(stored) -> dict:
    """The door as it applies: every kind present (None where the owner set nothing), whatever was stored."""
    stored = stored if isinstance(stored, dict) else {}
    kinds = stored.get("kinds") if isinstance(stored.get("kinds"), dict) else {}
    named = [name for name in stored.get("named") or [] if isinstance(name, str) and _NAME.match(name)]
    age = stored.get("max_proof_age_days")
    return {
        "kinds": {kind: _rule(kinds.get(kind)) for kind in KINDS},
        "named": named[:_MOST_NAMED],
        "max_proof_age_days": age if isinstance(age, int) and 1 <= age <= _LONGEST_PROOF_AGE_DAYS else DEFAULT_MAX_PROOF_AGE_DAYS,
        # Off unless the owner switched it on: anything but a stored true is a no.
        "agent_id": stored.get("agent_id") is True,
    }


def checked(wanted: dict) -> dict:
    """The changes the owner asked for, or ValueError saying which one is not a choice."""
    changes: dict = {}
    kinds = wanted.get("kinds") or {}
    if not isinstance(kinds, dict):
        raise ValueError("kinds is a map from a kind of request to its rule")
    for kind, rule in kinds.items():
        if kind not in KINDS:
            raise ValueError(f"unknown kind of request: {kind}")
        if rule is None:
            changes.setdefault("kinds", {})[kind] = None
            continue
        if not isinstance(rule, dict) or rule.get("level") not in LEVELS:
            raise ValueError(f"the rule for {kind} needs a level, one of {list(LEVELS)}")
        facts = rule.get("facts") or []
        if not isinstance(facts, list) or any(fact not in FACT_WORDS for fact in facts):
            raise ValueError(f"the facts for {kind} must be among {list(FACT_WORDS)}")
        if rule["level"] == FACTS and not facts:
            raise ValueError(f"choose at least one fact for {kind}")
        changes.setdefault("kinds", {})[kind] = {"level": rule["level"], "facts": [fact for fact in FACT_WORDS if fact in facts] if rule["level"] == FACTS else []}
    if wanted.get("named") is not None:
        named = wanted["named"]
        if not isinstance(named, list) or len(named) > _MOST_NAMED or any(not isinstance(name, str) or not _NAME.match(name) for name in named):
            raise ValueError(f"named is a list of at most {_MOST_NAMED} badges or Concordium accounts")
        changes["named"] = list(dict.fromkeys(named))
    if wanted.get("max_proof_age_days") is not None:
        age = wanted["max_proof_age_days"]
        if not isinstance(age, int) or isinstance(age, bool) or not 1 <= age <= _LONGEST_PROOF_AGE_DAYS:
            raise ValueError(f"max_proof_age_days is a whole number of days from 1 to {_LONGEST_PROOF_AGE_DAYS}")
        changes["max_proof_age_days"] = age
    if wanted.get("agent_id") is not None:
        if not isinstance(wanted["agent_id"], bool):
            raise ValueError("agent_id is true or false")
        changes["agent_id"] = wanted["agent_id"]
    return changes


def _profile(user_id: str) -> dict:
    found = config.get_supabase().table("persona_agents").select("profile").eq("user_id", user_id).eq("active", True).limit(1).execute()
    if not found.data:
        raise NoPersona(user_id)
    profile = found.data[0].get("profile")
    return profile if isinstance(profile, dict) else {}


def load(user_id: str) -> dict:
    """The owner's door. Raises NoPersona when there is no persona to have one."""
    return clean(_profile(user_id).get(PROFILE_KEY))


def save(user_id: str, wanted: dict) -> tuple[dict, dict]:
    """Change what `wanted` names and leave the rest. Returns the door before and after, for the receipts."""
    changes = checked(wanted)
    profile = _profile(user_id)
    before = clean(profile.get(PROFILE_KEY))
    after = {**before, **{key: value for key, value in changes.items() if key != "kinds"}, "kinds": {**before["kinds"], **changes.get("kinds", {})}}
    if after != before:
        config.get_supabase().table("persona_agents").update({"profile": {**profile, PROFILE_KEY: after}}).eq("user_id", user_id).eq("active", True).execute()
    return before, after


def words_for(rule: dict | None) -> str:
    """A rule as a receipt or the app says it."""
    if rule is None:
        return "no rule"
    if rule["level"] == FACTS:
        return f"{LEVEL_WORDS[FACTS]}: {', '.join(FACT_WORDS[fact] for fact in rule['facts'])}"
    return LEVEL_WORDS[rule["level"]]


def reach_rule(user_id: str) -> dict:
    """The rule for reaching the persona, in the shape the gate reads. Level None: the owner set none."""
    door = load(user_id)
    rule = door["kinds"][REACH]
    if rule is None:
        return {"level": None}
    reach = {"level": rule["level"], "facts": rule["facts"], "named": door["named"] if rule["level"] == NAMED else [], "max_proof_age_days": door["max_proof_age_days"]}
    # Named only when it is on, so a gate from before this choice reads the rule exactly as it did.
    return {**reach, "agent_id": True} if door["agent_id"] else reach


def allows(rule: dict | None, caller: Caller, *, named: list[str], max_proof_age_days: int, agent_id: bool = False, now: datetime | None = None) -> tuple[bool, str]:
    """
    Whether this caller may ask under this rule, and if not, what is missing, in words for the caller.
    The same answers as packages/gate/src/verify.ts gives at the door, so the two never disagree.
    """
    if rule is None or rule["level"] == ANYONE:
        return True, ""
    verified = caller.lane == "verified" and bool(caller.badge)
    if rule["level"] == NAMED:
        if caller.lane == "peer" or (verified and (caller.badge in named or caller.owner_account in named)):
            return True, ""
        return False, "The owner takes this only from agents they named."
    # The owner chose to also take agents an Agent ID holder stands behind (the gate read that from BNB Chain).
    # Such a caller has no verified owner on Concordium and proved none of the facts; the app says so where the
    # owner makes this choice. It never opens the named level: an address on another chain is not a name here.
    if agent_id and caller.lane == AGENT_ID_LANE and caller.agent_id_owner:
        return True, ""
    if not verified:
        return False, "The owner takes this only from agents with a verified owner on Concordium."
    if rule["level"] == VERIFIED:
        return True, ""
    wanted = ", ".join(FACT_WORDS[fact] for fact in rule["facts"])
    missing = [fact for fact in rule["facts"] if fact not in caller.facts]
    if missing:
        return False, f"The owner takes this only from agents whose owner proved: {wanted}. Not proved: {', '.join(FACT_WORDS[fact] for fact in missing)}."
    try:
        proved = datetime.fromisoformat((caller.proved_on or "").replace("Z", "+00:00"))
    except ValueError:
        return False, f"The owner takes this only from agents whose owner proved: {wanted}."
    if (now or datetime.now(timezone.utc)) - proved > timedelta(days=max_proof_age_days):
        return False, f"The proof was made on {proved.date().isoformat()}. The owner takes proofs made in the last {max_proof_age_days} days."
    return True, ""


def may_use(user_id: str, tool_name: str, caller: Caller) -> tuple[bool, str]:
    """
    Whether an outside caller may ask for the ability a tool belongs to. A tool no rule covers is not this
    module's to refuse. When the door cannot be read the answer is no: the owner may have closed it.
    """
    ability = owner_rules.ability_for_tool(tool_name)
    if ability is None:
        return True, ""
    try:
        door = load(user_id)
    except Exception:
        logger.exception("[door] could not read the door of %s, so the request is not taken", user_id)
        return False, "The owner's rules could not be read just now. Try again later."
    return allows(door["kinds"][ability.key], caller, named=door["named"], max_proof_age_days=door["max_proof_age_days"], agent_id=door["agent_id"])
