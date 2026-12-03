"""
The owner's rules for what their persona may do when someone else's agent asks it to.

Every act that binds the owner (a meeting proposed, an event written, a mail sent, a post made,
money paid) belongs to one ability. For each ability the owner picks an answer: ask me first, do
it alone, or never. Until they pick, the answer is ask me first, which is what the persona did
before these rules existed.

The rules cover requests from other agents only. What the owner asks for in their own chat is
done as asked: there the persona acts on the owner's own word.

They are kept in `persona_agents.profile` under the key "rules". Only this module writes that
key, so a change always goes through `save`, and the caller writes its receipt.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

import config

logger = logging.getLogger(__name__)

ASK = "ask"
ALONE = "alone"
NEVER = "never"

# Where the rules sit inside the persona's profile JSON.
PROFILE_KEY = "rules"


@dataclass(frozen=True)
class Ability:
    key: str
    # How a receipt names the ability, to follow "Set a rule:" or "your rule for".
    words: str
    tools: frozenset[str]
    # The answers the owner may pick, safest first.
    modes: tuple[str, ...]


# Of what acts in the owner's own accounts, only a meeting proposal may be left to the persona: it
# is an offer the other side still has to accept, and the owner can cancel it. Writing to the
# calendar, sending mail, posting in the owner's name and paying cannot be taken back, so for
# those the choice is to be asked or to switch the ability off.
#
# The last three act through the persona's own body: its computer, its own mail address and the
# remote browser (BUILD-PLAN-COMPUTER.md, section 4.12). They start at ask first like every
# ability (see defaults): a command changes a machine, and mail from the persona's address or a
# page driven in the browser acts where the owner does not see it, so none of it happens on
# another agent's word until the owner says so. A command and the browser may be left to the
# persona once the owner chooses. Mail may not: a mail the persona received could otherwise talk
# it into sending data out (section 4.6). What level of proof each needs is agent/power.py's to
# decide, not a rule's. The mail and browser tools come with the body, under these names.
#
# The computer's file tools (mcp/tools/computer.py) are commands on that computer and follow the
# same rule, reading included: a file read or a folder listed for another agent hands it whatever
# the owner, a program or a download left in /workspace, which is the same disclosure as `cat` in
# a command. So they ask first like a command, and are done alone only when the owner left
# commands to the persona.
ABILITIES: tuple[Ability, ...] = (
    Ability("meetings", "proposing meetings", frozenset({"propose_meeting", "propose_group_meeting"}), (ASK, ALONE, NEVER)),
    Ability("calendar", "changing your calendar", frozenset({"create_calendar_event", "delete_calendar_event"}), (ASK, NEVER)),
    Ability("mail", "sending mail", frozenset({"send_gmail_email"}), (ASK, NEVER)),
    Ability(
        "posts",
        "posting and messaging on social apps",
        frozenset({"post_tweet", "send_twitter_dm", "post_to_linkedin", "send_linkedin_dm"}),
        (ASK, NEVER),
    ),
    Ability("payments", "paying other agents", frozenset({"buy_from_agent_service"}), (ASK, NEVER)),
    Ability(
        "run_command",
        "running commands on your agent's computer",
        frozenset({"run_command", "read_file", "write_file", "list_files"}),
        (ASK, ALONE, NEVER),
    ),
    Ability("send_as_agent", "sending mail from your agent's own address", frozenset({"send_agent_mail"}), (ASK, NEVER)),
    Ability("use_browser", "using your agent's remote browser", frozenset({"use_browser"}), (ASK, ALONE, NEVER)),
)

_BY_KEY = {ability.key: ability for ability in ABILITIES}
_BY_TOOL = {tool: ability for ability in ABILITIES for tool in ability.tools}

MODE_WORDS = {ASK: "asks you first", ALONE: "does it alone", NEVER: "never"}


class NoPersona(Exception):
    """The user has no active persona to keep rules for."""


def covered_tools() -> frozenset[str]:
    return frozenset(_BY_TOOL)


def ability_for_tool(tool_name: str) -> Ability | None:
    return _BY_TOOL.get(tool_name)


def defaults() -> dict[str, str]:
    return {ability.key: ASK for ability in ABILITIES}


def clean(stored) -> dict[str, str]:
    """
    The rules as they apply, from whatever is in the database. Anything missing, unknown or not
    allowed for its ability reads as ask first, so damaged data can never let an act through
    without the owner.
    """
    rules = defaults()
    if not isinstance(stored, dict):
        return rules
    for ability in ABILITIES:
        mode = stored.get(ability.key)
        if isinstance(mode, str) and mode in ability.modes:
            rules[ability.key] = mode
    return rules


def checked(wanted: dict) -> dict[str, str]:
    """What the owner asked to save, or ValueError naming the first thing that is not a rule."""
    result: dict[str, str] = {}
    for key, mode in wanted.items():
        ability = _BY_KEY.get(key)
        if ability is None:
            raise ValueError(f"there is no rule called {key!r}")
        if mode not in ability.modes:
            raise ValueError(f"the rule for {ability.words} cannot be {mode!r}")
        result[key] = mode
    return result


def _profile(user_id: str) -> dict:
    found = (
        config.get_supabase()
        .table("persona_agents")
        .select("profile")
        .eq("user_id", user_id)
        .eq("active", True)
        .limit(1)
        .execute()
    )
    if not found.data:
        raise NoPersona(user_id)
    profile = found.data[0].get("profile")
    return profile if isinstance(profile, dict) else {}


def load(user_id: str) -> dict[str, str]:
    """The owner's rules. Raises NoPersona when there is no persona to have rules."""
    return clean(_profile(user_id).get(PROFILE_KEY))


def save(user_id: str, wanted: dict) -> tuple[dict[str, str], dict[str, str]]:
    """
    Change the rules named in `wanted` and leave the others as they are.
    Returns the rules before and after, so the caller can write a receipt for each change.
    """
    changes = checked(wanted)
    profile = _profile(user_id)
    before = clean(profile.get(PROFILE_KEY))
    after = {**before, **changes}
    if after != before:
        config.get_supabase().table("persona_agents").update({"profile": {**profile, PROFILE_KEY: after}}).eq(
            "user_id", user_id
        ).eq("active", True).execute()
    return before, after


def mode_for_tool(user_id: str, tool_name: str) -> str | None:
    """
    The owner's answer for one tool, or None for a tool no rule covers.

    When the rules cannot be read the answer is ask first: the owner then decides the one case in
    front of them, which is never worse than what any rule of theirs would have allowed.
    """
    ability = _BY_TOOL.get(tool_name)
    if ability is None:
        return None
    try:
        return load(user_id)[ability.key]
    except Exception:
        logger.exception("[rules] could not read the rules of %s, asking the owner instead", user_id)
        return ASK
