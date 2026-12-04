"""
The owner's agent console: making their agent and running its computer from the app (BUILD-PLAN-COMPUTER.md,
section 4.12).

    GET  /api/agent                  the owner's level, and their agent when they have one
    POST /api/agent                  make the owner's agent under the name they chose
    GET  /api/agent/computer         what the agent's computer is doing, and its last commands
    POST /api/agent/computer/mode    how much of the internet the computer may reach: off, packages or open
    POST /api/agent/computer/save    save the computer's /workspace now
    POST /api/agent/computer/stop    put the computer to sleep after a save; the agent stays active
    POST /api/agent/computer/run     run one command the owner typed on the computer
    GET  /api/agent/computer/files   list one folder under /workspace
    GET  /api/agent/computer/file    read one text file under /workspace

The owner's "Stop now" and "Resume" for the whole agent are in api/agent_body.py, under the same prefix.

Every route acts on the signed-in owner's own agent, which the body's directory names; none takes an agent's name from
the request, except the name being chosen at create. The level comes from agent/power.py alone. Input is checked here
before the body is asked, and each refusal is answered in plain words (agent_body.ask_body). A receipt is written only
for a change the body confirmed.

The last three routes are the app's desktop using the computer without a chat turn. Each hands the request to the
agent's own tool (mcp/tools/computer.py), which refuses on the owner's level, Stop now, off, the daily cap and the path
just as it does in a chat turn, and writes the receipt; none of that is repeated here. They answer 200 with the tool's
result even when it is a refusal, because the desktop already reads that same object from the chat stream.
"""

from __future__ import annotations

import logging
import re
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException

from agent import body_client, power, receipts
from api.agent_body import ask_body, own_agent_name, require_body
from api.auth import get_current_user
from mcp.tools import computer as computer_tools

logger = logging.getLogger(__name__)

router = APIRouter()

# An agent's name, by the body's own rule (services/agents/src/names.ts, NAME_PATTERN), used with fullmatch: 3 to 30
# characters (the lookahead), made of runs of a-z and 0-9 joined by single hyphens, so no hyphen at either end and no
# "--". The same pattern body_client checks before it sends a name; tests/test_agent_console.py holds the two together.
_NAME = re.compile(r"(?=.{3,30}\Z)[a-z0-9]+(?:-[a-z0-9]+)*")

_LIVE_STATES = ("active", "stopped")
_CAP_KINDS = ("computer_seconds", "outbound_requests", "mail_sent")
_CAP_FIELDS = ("used", "cap", "remaining")
_COMPUTER_STOP_STATES = ("stopping", "not_running")
# What the console shows of the agent's last commands. The body keeps 200 and gives at most 100 at a time.
_SESSIONS_SHOWN = 20

# The words a receipt's detail is shown with, after "You" (the app's receipts page).
_MODE_WORDS = {
    "off": "turned its internet off",
    "packages": "let it download packages only",
    # Not "the whole internet": services/agents/src/network.ts refuses some hosts in every mode.
    "open": "opened the public internet to it",
}

_VERIFY_FIRST = "Verify yourself as the owner first."
_REVOKED = "Your agent's entry on Concordium is revoked, so no agent can be made for it."
_NAME_RULE = (
    "A name is 3 to 30 characters: lower-case letters, digits and single hyphens, with no hyphen at either end."
)
_NAME_RESERVED = "That name is kept for the service. Pick another one."
_NAME_TAKEN = "That name is taken. Pick another one."
_INVITE_ONLY = "Agents with their own computer are invite-only for now."
_HAS_AGENT = "You already have an agent."
_NOT_MADE = "Your agent could not be made just now. Try again in a minute."
_SETTING_UP = "Your agent is still being set up. Try again in a minute."
_MODE_RULE = "Internet access is one of off, packages or open."
_OPEN_NEEDS_FACTS = "The open internet needs proof on Concordium that you are an adult."
_OPEN_NOT_CONFIRMED = (
    "Your proof that you are an adult could not be confirmed on Concordium just now. If you have proved it, try again "
    "in a minute."
)
_ASLEEP = "Your agent's computer is asleep, so there is nothing new to save."
_COMMAND_RUNNING = "A command is still running on your agent's computer. Save again when it ends."
_COMMAND_RULE = "Give the command to run as text."
_TIME_LIMIT_RULE = f"The time limit is a whole number of seconds, from 1 to {body_client.MAX_TIMEOUT_SEC}."

# What mcp/tools/computer.py adds to a result's output for the model alone: the flag and the warning that printed text
# is not an instruction. The owner typed the command and reads the output themselves, so the desktop is not sent them.
_MODEL_ONLY_OUTPUT_FIELDS = ("untrusted", "note")

# The body's reasons (services/agents/README.md, "Internal contract: API to body" and "The computer routes") that each
# route can meet, beyond the ones every owner route shares (agent_body.ask_body). "user_has_agent" is answered in
# _create, since its words name the agent the owner already has.
_CREATE_REFUSALS = {
    "name_invalid": (400, _NAME_RULE),
    "name_reserved": (400, _NAME_RESERVED),
    "level_refused": (403, _VERIFY_FIRST),
    "not_invited": (403, _INVITE_ONLY),
    "name_taken": (409, _NAME_TAKEN),
}
# Reading changes nothing, so a half-made agent is not answered with "nothing changed".
_READ_REFUSALS = {"not_ready": (409, _SETTING_UP)}
# The body answers "level" only to "open", and only after this API's own check found the owner at facts. Its re-check
# drops to a lower level when the chain cannot be read in time (power.current_level, and levels.ts levelFor), as well as
# when the proof is really gone, so the owner is not told they lack a proof they may well hold.
_MODE_REFUSALS = {"mode_invalid": (400, _MODE_RULE), "level": (403, _OPEN_NOT_CONFIRMED)}
_SAVE_REFUSALS = {
    "level": (403, _VERIFY_FIRST),
    "not_running": (409, _ASLEEP),
    "command_running": (409, _COMMAND_RUNNING),
}


@router.get("")
def read_agent(user: dict = Depends(get_current_user)) -> dict:
    """The owner's level, and their agent with today's allowances, or null when they have none."""
    user_id = user["id"]
    level = power.level_of(user_id)
    if not body_client.configured():
        return {"configured": False, "level": level, "agent": None}
    agent = ask_body(
        lambda: _agent_view(body_client.status_for_user(user_id), level), user_id, "describe their agent"
    )
    return {"configured": True, "level": level, "agent": agent}


@router.post("", status_code=201)
def create_agent(payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """Make the owner's agent under the name they chose. Only a verified owner may have one, and only one at a time."""
    user_id = user["id"]
    require_body()
    level = power.level_of(user_id)
    if level == power.OFF:
        raise HTTPException(status_code=410, detail=_REVOKED)
    if level not in (power.VERIFIED, power.FACTS):
        raise HTTPException(status_code=403, detail=_VERIFY_FIRST)
    name = _field(payload, "name")
    # A name that breaks the rule is never repeated back: it is the owner's own text, and the rule says enough.
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise HTTPException(status_code=400, detail=_NAME_RULE)
    answer = ask_body(
        lambda: _create(user_id, name, level),
        user_id,
        "make their agent",
        refusals=_CREATE_REFUSALS,
        unreachable=_NOT_MADE,
    )
    # The body never gives a name twice, so the source is this create's alone: two sent at once leave one receipt.
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Named your agent",
        detail=f"chose the name {name}",
        source=f"agent-named:{name}",
    )
    state = answer.get("state")
    made_level = answer.get("level")
    return {
        "name": name,
        # The body answers a create with "active" and the level it was sent; those stand in for an answer without them.
        "state": state if state in ("creating", *_LIVE_STATES) else "active",
        "level": made_level if made_level in body_client.LEVELS else level,
    }


@router.get("/computer")
def read_computer(user: dict = Depends(get_current_user)) -> dict:
    """What the owner's agent's computer is doing and its last commands, by hash only. Never wakes the computer."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    status = ask_body(
        lambda: body_client.computer_status(name), user_id, "describe the computer", refusals=_READ_REFUSALS
    )
    commands = ask_body(
        lambda: _commands(body_client.sessions(name, _SESSIONS_SHOWN)),
        user_id,
        "list the computer's last commands",
        refusals=_READ_REFUSALS,
    )
    return {"status": status, "sessions": commands}


@router.post("/computer/mode")
def set_computer_mode(payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """Set how much of the internet the owner's agent's computer may reach. The open internet needs level facts."""
    user_id = user["id"]
    require_body()
    mode = _field(payload, "mode")
    if not isinstance(mode, str) or mode not in body_client.NETWORK_MODES:
        raise HTTPException(status_code=400, detail=_MODE_RULE)
    # The body re-checks the level with this API before it opens anything; asking first spares the owner a round trip
    # that can only end in the same refusal.
    if mode == "open" and power.level_of(user_id) != power.FACTS:
        raise HTTPException(status_code=403, detail=_OPEN_NEEDS_FACTS)
    name = own_agent_name(user_id)
    ask_body(
        lambda: body_client.set_mode(name, mode), user_id, "set the computer's internet access", refusals=_MODE_REFUSALS
    )
    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Set your agent's internet access",
        detail=_MODE_WORDS[mode],
    )
    return {"name": name, "mode": mode}


@router.post("/computer/save")
def save_computer(user: dict = Depends(get_current_user)) -> dict:
    """Save the computer's /workspace now. Never wakes it: an asleep computer has nothing new to save."""
    user_id = user["id"]
    name = own_agent_name(user_id)
    saved = ask_body(
        lambda: _saved(body_client.computer_save(name)), user_id, "save the computer", refusals=_SAVE_REFUSALS
    )
    return {"saved": saved}


@router.post("/computer/stop")
def stop_computer(user: dict = Depends(get_current_user)) -> dict:
    """
    Put the computer to sleep: the body saves /workspace, then stops it. The agent stays active and its next command
    starts the computer again. Not the owner's "Stop now", which stops the whole agent.
    """
    user_id = user["id"]
    name = own_agent_name(user_id)
    computer = ask_body(lambda: _computer_stopping(body_client.computer_stop(name)), user_id, "stop the computer")
    return {"computer": computer}


@router.post("/computer/run")
def run_computer_command(payload: Any = Body(default=None), user: dict = Depends(get_current_user)) -> dict:
    """
    Run one bash command the owner typed on their agent's computer. Answers 200 with the tool's own result, a refusal
    ({status: "error", error, error_message}) included, without the note and the flag written for the model.
    """
    cmd = _field(payload, "cmd")
    if not isinstance(cmd, str) or not cmd.strip():
        raise HTTPException(status_code=422, detail=_COMMAND_RULE)
    return _for_owner(computer_tools.run_command(cmd, _time_limit(payload), user_id=user["id"]))


@router.get("/computer/files")
def list_computer_files(path: str = computer_tools.WORKSPACE, user: dict = Depends(get_current_user)) -> dict:
    """
    List one folder under /workspace on the owner's agent's computer; /workspace itself when no path is given. Answers
    200 with the tool's own result and the path it listed, or its refusal, without the note and the flag written for
    the model.
    """
    return _for_owner(computer_tools.list_files(path, user_id=user["id"]))


@router.get("/computer/file")
def read_computer_file(path: str = "", user: dict = Depends(get_current_user)) -> dict:
    """
    Read one text file under /workspace on the owner's agent's computer. Answers 200 with the tool's own result and the
    path it read, or its refusal, without the note and the flag written for the model.
    """
    # A request without a path goes to the tool like any path it refuses, so the desktop reads one kind of answer.
    return _for_owner(computer_tools.read_file(path, user_id=user["id"]))


def _create(user_id: str, name: str, level: str) -> dict:
    """The body's create, with the answers that mean something else at create turned into what they mean."""
    try:
        return body_client.create_agent(user_id, name, level)
    except body_client.NoAgent as error:
        # The create route takes no agent's name in its path, so an empty 404 means the body does not know the route.
        raise body_client.BodyUnavailable("The agents' body did not know the create route.") from error
    except body_client.BodyRefused as error:
        if error.code != "user_has_agent":
            raise
        logger.info(
            "[agent_console] %s: the body refused to make their agent: %s %s", user_id[:8], error.status, error.code
        )
        raise HTTPException(status_code=409, detail=_has_agent(error.answer)) from error
    except body_client.BodyUnavailable:
        # The body can finish a create after this API stopped waiting for it. Then the agent is live and the owner
        # must not be told it failed, nor be left without the receipt for naming it.
        made = _made_after_all(user_id, name)
        if made is None:
            raise
        return made


def _made_after_all(user_id: str, name: str) -> dict | None:
    """The owner's agent when it is live under this very name, or None. One read of the body, never a second create."""
    try:
        found = body_client.status_for_user(user_id)
    except (body_client.BodyRefused, body_client.BodyUnavailable) as error:
        logger.warning(
            "[agent_console] %s: could not check whether their agent was made after all: %s",
            user_id[:8],
            type(error).__name__,
        )
        return None
    # A half-made agent ("creating") is not made: the app offers to finish it, which sends this create again.
    if found is None or found.get("name") != name or found.get("state") not in _LIVE_STATES:
        return None
    logger.info("[agent_console] %s: their agent was made after the create stopped waiting", user_id[:8])
    return found


def _has_agent(answer: dict) -> str:
    """The refusal of a second agent, naming the first when the body named it with something that can be a name."""
    name = answer.get("name")
    if isinstance(name, str) and _NAME.fullmatch(name):
        return f"You already have an agent: {name}."
    return _HAS_AGENT


def _agent_view(found: dict | None, level: str) -> dict | None:
    """The owner's agent as the console shows it, from the body's by-user answer. None when they have no live agent."""
    if found is None:
        return None
    name = found.get("name")
    state = found.get("state")
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise body_client.BodyUnavailable("The agents' body named the user's agent with what cannot be a name.")
    # A body that switched itself off answers "off" until its directory row is marked so; either way it is not live.
    if state == "off":
        return None
    # A half-made agent has no body set up yet, so the body tells only its name and state.
    if state == "creating":
        return {"name": name, "state": state, "level": level, "stopped": False, "caps": None}
    body_level = found.get("level")
    if state not in _LIVE_STATES or body_level not in body_client.LEVELS:
        raise body_client.BodyUnavailable("The agents' body described the user's agent in a form not agreed.")
    caps = _caps(found.get("caps"))
    return {"name": name, "state": state, "level": body_level, "stopped": state == "stopped", "caps": caps}


def _caps(caps: object) -> dict | None:
    """Today's three allowances, each with used, cap and remaining as whole numbers, or None when any is missing."""
    if not isinstance(caps, dict):
        return _caps_unreadable()
    shown: dict[str, dict[str, int]] = {}
    for kind in _CAP_KINDS:
        entry = caps.get(kind)
        if not isinstance(entry, dict):
            return _caps_unreadable()
        numbers = {field: entry.get(field) for field in _CAP_FIELDS}
        # bool is an int to Python, so a count must be told apart from true and false explicitly.
        if not all(isinstance(value, int) and not isinstance(value, bool) for value in numbers.values()):
            return _caps_unreadable()
        shown[kind] = numbers
    return shown


def _caps_unreadable() -> None:
    # The agent is still worth showing without its allowances; a page that cannot open over them helps nobody.
    logger.warning("[agent_console] the body's caps were not in the agreed form, so none are shown")
    return None


def _commands(answer: dict) -> list:
    commands = answer.get("commands")
    if not isinstance(commands, list):
        raise body_client.BodyUnavailable("The agents' body listed the last commands in a form not agreed.")
    return commands


def _saved(answer: dict) -> dict:
    saved = answer.get("saved")
    if not isinstance(saved, dict):
        raise body_client.BodyUnavailable("The agents' body answered a save without saying what it saved.")
    return saved


def _computer_stopping(answer: dict) -> str:
    computer = answer.get("computer")
    if computer not in _COMPUTER_STOP_STATES:
        raise body_client.BodyUnavailable("The agents' body answered a computer stop in a form not agreed.")
    return computer


def _time_limit(payload: Any) -> int:
    """The time limit the request asked for, or the tool's own when it asked for none. The tool checks its range."""
    timeout_sec = _field(payload, "timeout_sec")
    if timeout_sec is None:
        return body_client.DEFAULT_TIMEOUT_SEC
    # bool is an int to Python, so a number of seconds must be told apart from true and false explicitly.
    if isinstance(timeout_sec, bool) or not isinstance(timeout_sec, int):
        raise HTTPException(status_code=422, detail=_TIME_LIMIT_RULE)
    return timeout_sec


def _for_owner(result: dict) -> dict:
    """A computer tool's result as the owner's desktop gets it: the same, less what its output carries for the model."""
    output = result.get("output")
    if not isinstance(output, dict):
        return result
    shown = {field: value for field, value in output.items() if field not in _MODEL_ONLY_OUTPUT_FIELDS}
    return {**result, "output": shown}


def _field(payload: Any, key: str) -> Any:
    """One field of a JSON object the request carried, or None when it carried no object."""
    return payload.get(key) if isinstance(payload, dict) else None
