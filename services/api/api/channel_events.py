"""
Messages to an agent's own channels (BUILD-PLAN-COMPUTER.md, section 4.10).

    POST /internal/agents/channel-events    one message someone wrote to the agent on Telegram, Discord or Slack:
                                            answered at once, the agent's reply goes back through the body
                                            (agent/channel_client.py)

The body sends every message here as a channel event (the contract below) and never waits for
the reply. It decides nothing about who wrote: this API does, from the owner's own linked account in its database,
never from what the message says.

Before anything runs, failing closed at every step (an event that cannot be checked is not run):

- only the body's own key reaches the route (api.guards.agents_body);
- the event has the agreed form, every field checked; the text is the sender's own words, untrusted, and carried, never
  read for orders;
- the owner is at verified or above right now (agent.power.current_level), whatever the body last stored;
- the body's directory names this agent as the owner's own, so the body's key alone can never put words before
  another owner's agent;
- this message, (agent, channel, conversation, message_id), has not been taken before.

Then, after the 202:

- The owner, writing in their own private chat with the agent's bot from the Telegram account they linked to the shared
  bot, gets one owner's turn, as in the app's chat, in a conversation of its own for that chat. Whatever needs their
  yes still asks first, and that yes comes only from the app or a button in their own chat with the shared bot: no
  text in any channel ever decides an approval, and nothing here reads one.
- Everyone else (strangers, other bots, and the owner too in a group, where others read the reply) reaches the public
  door only: an answer from what the owner chose to share on their public card (agent/public_answer.py), with no tools
  at all, so no message can make the agent do anything.

Discord and Slack senders are always strangers, the owner included, until owners can link their accounts there.

The contract (fixed; the body and this API keep to it):

    body -> API   POST /internal/agents/channel-events, the body's API key as bearer, no redirect, 15 s at most
                  {"user_id", "name", "channel": "telegram"|"discord"|"slack", "conversation": chat or thread id,
                   "message_id", "sender_id", "sender_name": at most 64 characters, "sender_is_bot": bool,
                   "text": at most 4000 characters}, every id a string, in its channel's form (_REF_RULES):
                  Telegram chat and message ids; on Discord the interaction id as conversation and message id and the
                  asker's user id; on Slack "<channel id>:<thread ts>", the message's ts and the user id
                  answers at once: 202 {"accepted": true}; 200 {"accepted": true, "duplicate": true} for a message
                  taken before; or 400, 401, 403, 503. The body never waits for the agent's turn.
    API -> body   POST /internal/agents/:name/<channel>/deliver with AGENTS_BODY_KEY (agent/channel_client.py)
                  {"conversation", "text", "reply_to"?} -> 200 {"sent": true} or a refusal
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from collections import OrderedDict, deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Response

from agent import body_client, channel_client, orchestrator, power, public_answer, public_share
from api import public_persona
from api.guards import Caller, agents_body
from services import telegram_store

logger = logging.getLogger(__name__)

internal_router = APIRouter()

_LIVE_LEVELS = (power.VERIFIED, power.FACTS)

# The channel event's limits (the contract below), in characters (code points).
MAX_TEXT_CHARS = 4000
MAX_SENDER_NAME_CHARS = 64

# An agent's name, by the body's own rule (services/agents/src/names.ts, NAME_PATTERN), used with fullmatch: 3 to 30
# characters (the lookahead), made of runs of a-z and 0-9 joined by single hyphens.
_NAME = re.compile(r"(?=.{3,30}\Z)[a-z0-9]+(?:-[a-z0-9]+)*")
# A Telegram conversation, message or sender id, used with fullmatch: letters, digits and "_ . : -", 1 to 128
# characters. Telegram ids are whole numbers (chats in groups are negative); Discord and Slack have their own forms
# below.
_CHANNEL_REF = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
# A Telegram user id, used with fullmatch: a positive whole number with no leading zero. A private chat's id is the
# other person's own user id; a group's is negative, so it never matches.
_TELEGRAM_USER_ID = re.compile(r"[1-9][0-9]{0,15}")
# A Discord id (a snowflake), used with fullmatch: a positive whole number with no leading zero, at most 20 digits. The
# body sends an /ask's interaction id as both conversation and message id, and the asker's user id as the sender.
_DISCORD_ID = re.compile(r"[1-9][0-9]{0,19}")
# A Slack user id (U... or W...), used with fullmatch: capitals and digits.
_SLACK_ID = re.compile(r"[A-Z0-9]{2,32}")
# A Slack message timestamp, used with fullmatch: seconds, a dot, then the message's place within that second.
_SLACK_TS = re.compile(r"[0-9]{1,12}\.[0-9]{1,8}")
# A Slack conversation as the body writes it, used with fullmatch: a channel id, a colon, then the thread's timestamp.
_SLACK_CONVERSATION = re.compile(r"[A-Z0-9]{2,32}:[0-9]{1,12}\.[0-9]{1,8}")
# Each channel's form for the three ids. The reply goes back to exactly this conversation, so an id in any other form
# is not the body's event.
_REF_RULES: dict[str, dict[str, re.Pattern[str]]] = {
    "telegram": {"conversation": _CHANNEL_REF, "message_id": _CHANNEL_REF, "sender_id": _CHANNEL_REF},
    "discord": {"conversation": _DISCORD_ID, "message_id": _DISCORD_ID, "sender_id": _DISCORD_ID},
    "slack": {"conversation": _SLACK_CONVERSATION, "message_id": _SLACK_TS, "sender_id": _SLACK_ID},
}

# A message is claimed here before its checks, so the body's retry of one it is still checking is a duplicate. Kept for
# an hour, longer than the body's retries (30 s and then 2 minutes after the first try). At most this many are kept.
_CLAIM_SECONDS = 3600.0
_MAX_CLAIMS = 20_000

# Public answers cost a model call each and write a receipt on the owner's chain, and anyone can write to a bot. Per
# sender, and per agent across all senders, at most this many in an hour; past that a message gets no answer. The body
# hands on at most 30 a minute per bot. On top of these, a stranger's question is held to the public card's own limits
# (api/public_persona.py): at most MAX_QUESTION characters, and one daily budget per owner shared with the card's Ask
# box, so a bot is never a second, larger door to the same model calls and receipts.
_STRANGER_PER_SENDER_PER_HOUR = 10
_STRANGER_PER_AGENT_PER_HOUR = 120
_HOUR_SECONDS = 3600.0

# What a reader of the channel is told when no answer can be given. Plain words: they are not the owner.
_NOT_TAKING_QUESTIONS = "This agent is not taking questions here."
_COULD_NOT_ANSWER = "I can't answer just now. Try again later."
_OWNER_TURN_FAILED = "I could not finish that just now. Try again in a minute."
_TOO_LONG = f"That is too long for me to answer. Ask in {public_persona.MAX_QUESTION} characters or fewer."
_ANSWERED_ALL_TODAY = "This agent has answered all it can today. Try again tomorrow."
_MANY_THIS_HOUR = "This agent has had a lot of questions this hour. Try again later."

# The conversations of the owner's channel chats, each a fixed id from (owner, channel, chat), so the agent keeps the
# history of one chat and no other: never the app's chats, never another channel's.
_CONVERSATION_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "https://playdeck.co/agent-channel-conversation")


@dataclass(frozen=True)
class ChannelEvent:
    user_id: str
    name: str
    channel: str
    conversation: str
    message_id: str
    sender_id: str
    sender_name: str
    sender_is_bot: bool
    text: str

    @property
    def key(self) -> str:
        """One message, once. Message ids are numbered per chat and per bot, so the agent's name is part of it."""
        return f"{self.name}|{self.channel}|{self.conversation}|{self.message_id}"


class _Claims:
    """The messages this process has taken on. An event loop runs one thing at a time, so no lock is needed."""

    def __init__(self) -> None:
        self._held: OrderedDict[str, float] = OrderedDict()

    def take(self, key: str, now: float) -> bool:
        while self._held and (next(iter(self._held.values())) <= now or len(self._held) >= _MAX_CLAIMS):
            self._held.popitem(last=False)
        if key in self._held:
            return False
        self._held[key] = now + _CLAIM_SECONDS
        return True

    def release(self, key: str) -> None:
        self._held.pop(key, None)


class _HourlyLimit:
    """At most `limit` uses per key in any hour. Keys with no use in the last hour are forgotten."""

    def __init__(self, limit: int) -> None:
        self._limit = limit
        self._uses: dict[str, deque[float]] = {}

    def allows(self, key: str, now: float) -> bool:
        uses = self._uses.setdefault(key, deque())
        while uses and uses[0] <= now - _HOUR_SECONDS:
            uses.popleft()
        if len(uses) >= self._limit:
            return False
        uses.append(now)
        return True

    def forget_idle(self, now: float) -> None:
        for key in [key for key, uses in self._uses.items() if not uses or uses[-1] <= now - _HOUR_SECONDS]:
            del self._uses[key]


@dataclass
class _Turns:
    lock: asyncio.Lock
    users: int = 0


_claims = _Claims()
_per_sender = _HourlyLimit(_STRANGER_PER_SENDER_PER_HOUR)
_per_agent = _HourlyLimit(_STRANGER_PER_AGENT_PER_HOUR)
# One owner's turn at a time per chat, so two messages sent quickly are answered in order and the chat's history is
# never written by two turns at once. Entries go when nobody waits on them.
_chat_turns: dict[str, _Turns] = {}


@internal_router.post("/channel-events", status_code=202)
async def channel_event(
    response: Response,
    background: BackgroundTasks,
    payload: Any = Body(default=None),
    caller: Caller = Depends(agents_body),
) -> dict:
    """One message to the agent's channel. 202 when it is taken and its turn set going, 200 when taken before."""
    event = read_event(payload)
    if not _claims.take(event.key, time.monotonic()):
        response.status_code = 200
        return {"accepted": True, "duplicate": True}
    try:
        await _check(event)
    except BaseException:
        # Not taken after all: the body's retry is judged afresh.
        _claims.release(event.key)
        raise
    background.add_task(handle_event, event)
    logger.info("[channel_events] %s: %s message accepted", event.user_id[:8], event.channel)
    return {"accepted": True}


def read_event(payload: Any) -> ChannelEvent:
    """The event in the one form the body sends it, or a 400 that names the field but never repeats its value."""
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="The event must be a JSON object.")
    user_id = payload.get("user_id")
    # The body stores a user id in the lower-case form the database keeps; any other form is not its event.
    if not isinstance(user_id, str) or not _is_uuid(user_id):
        raise _bad("user_id")
    name = payload.get("name")
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise _bad("name")
    channel = payload.get("channel")
    if channel not in channel_client.CHANNELS or channel not in _REF_RULES:
        raise _bad("channel")
    refs = {key: payload.get(key) for key in ("conversation", "message_id", "sender_id")}
    for key, value in refs.items():
        if not isinstance(value, str) or not _REF_RULES[channel][key].fullmatch(value):
            raise _bad(key)
    sender_name = payload.get("sender_name")
    if not isinstance(sender_name, str) or len(sender_name) > MAX_SENDER_NAME_CHARS or "\x00" in sender_name:
        raise _bad("sender_name")
    sender_is_bot = payload.get("sender_is_bot")
    if not isinstance(sender_is_bot, bool):
        raise _bad("sender_is_bot")
    text = payload.get("text")
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT_CHARS or "\x00" in text:
        raise _bad("text")
    return ChannelEvent(
        user_id=user_id,
        name=name,
        channel=channel,
        conversation=refs["conversation"],
        message_id=refs["message_id"],
        sender_id=refs["sender_id"],
        sender_name=sender_name,
        sender_is_bot=sender_is_bot,
        text=text,
    )


def _bad(field: str) -> HTTPException:
    return HTTPException(status_code=400, detail=f"The event's {field} is not in the agreed form.")


def _is_uuid(value: str) -> bool:
    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


async def _check(event: ChannelEvent) -> None:
    """Every check before a message is taken, off the event loop. Raises when it may not run."""
    try:
        level = await asyncio.to_thread(power.current_level, event.user_id)
    except Exception as error:
        logger.warning("[channel_events] %s: the level could not be read: %s", event.user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="The owner's level could not be read, so nothing ran.") from error
    if level not in _LIVE_LEVELS:
        logger.info("[channel_events] %s: refused at level %s", event.user_id[:8], level)
        raise HTTPException(status_code=403, detail="The owner is not verified, so nothing ran.")
    if not await asyncio.to_thread(_is_the_owners_agent, event):
        logger.warning("[channel_events] %s: the agent named is not the owner's", event.user_id[:8])
        raise HTTPException(status_code=403, detail="That is not the owner's agent, so nothing ran.")


def _is_the_owners_agent(event: ChannelEvent) -> bool:
    try:
        return body_client.name_for_user(event.user_id) == event.name
    except body_client.NoAgent:
        return False
    except (body_client.BodyRefused, body_client.BodyUnavailable) as error:
        logger.warning("[channel_events] %s: the body could not name the agent: %s", event.user_id[:8], type(error).__name__)
        raise HTTPException(status_code=503, detail="The agent could not be checked, so nothing ran.") from error


# ── The turn ─────────────────────────────────────────────────────────


async def handle_event(event: ChannelEvent) -> None:
    """The owner's turn or the public door, then the reply into the same conversation. Never raises."""
    try:
        is_owner = await asyncio.to_thread(sender_is_owner, event)
        if is_owner:
            await _owner_turn(event)
        else:
            await _public_turn(event)
    except Exception:
        logger.exception("[channel_events] %s: a %s message was not answered", event.user_id[:8], event.channel)


def sender_is_owner(event: ChannelEvent) -> bool:
    """
    Whether the owner wrote this, in their own private chat with the agent's bot. Decided only from the Telegram
    account the owner linked to the shared bot, which Telegram itself names as the sender: never from the text, the
    sender's name, or anything else the sender controls. Anything that cannot be read is a stranger.
    """
    if event.channel != "telegram" or event.sender_is_bot:
        return False
    # A private chat's id is the sender's own id. In a group the reply is read by others, so the owner is a stranger there.
    if event.conversation != event.sender_id or not _TELEGRAM_USER_ID.fullmatch(event.sender_id):
        return False
    linked = telegram_store.get_chat_id_for_user(event.user_id)
    return linked is not None and str(linked) == event.sender_id


async def _owner_turn(event: ChannelEvent) -> None:
    async with _one_turn_at_a_time(f"{event.user_id}|{event.channel}|{event.conversation}"):
        try:
            outcome = await orchestrator.handle_user_message(
                event.user_id,
                event.text,
                conversation_id=conversation_id(event),
                # The owner's own turn, as in the app's chat: their rules apply, and what speaks for them or needs
                # their yes is staged for approval in the app and the shared bot, never decided here.
                is_external=False,
                time_zone=await asyncio.to_thread(_time_zone, event.user_id),
                # Not "web": the reply holds the answer itself, with no cards, as on Telegram.
                surface="telegram",
            )
            reply = str(outcome.get("reply") or "")
        except Exception:
            logger.exception("[channel_events] %s: the owner's %s turn failed", event.user_id[:8], event.channel)
            reply = _OWNER_TURN_FAILED
    await _deliver(event, reply)


async def _public_turn(event: ChannelEvent) -> None:
    """The public door: an answer from the owner's public card only, with no tools, so nothing can be done."""
    now = time.monotonic()
    _per_sender.forget_idle(now)
    _per_agent.forget_idle(now)
    sender_key = f"{event.name}|{event.channel}|{event.sender_id}"
    if not _per_sender.allows(sender_key, now) or not _per_agent.allows(event.name, now):
        logger.info("[channel_events] %s: a %s message past the hourly limit got no answer", event.user_id[:8], event.channel)
        # A Discord asker watches a deferred answer that stays loading until it is edited, for up to 15 minutes; on the
        # other channels silence costs nothing and sends nobody a line to trade back and forth.
        if event.channel == "discord":
            await _tell_person(event, _MANY_THIS_HOUR)
        return
    opened = await asyncio.to_thread(public_share.open_persona, event.user_id)
    if opened is None:
        await _tell_person(event, _NOT_TAKING_QUESTIONS)
        return
    row, choice = opened
    # The question as the card's Ask box reads it (api/public_persona.py, ask_persona): whitespace runs made one space.
    question = " ".join(event.text.split())
    if len(question) > public_persona.MAX_QUESTION:
        await _tell_person(event, _TOO_LONG)
        return
    # The card's own daily budget per owner, read at call time so the card and every channel count in one window.
    if not public_persona._per_persona.allow(row["user_id"]):
        logger.info("[channel_events] %s: a %s message past the daily limit got no answer", event.user_id[:8], event.channel)
        await _tell_person(event, _ANSWERED_ALL_TODAY)
        return
    try:
        answered = await asyncio.to_thread(public_answer.answer, row, choice, question)
    except public_answer.AnswerUnavailable as error:
        logger.warning("[channel_events] %s: no public answer: %s", event.user_id[:8], type(error).__name__)
        await _deliver(event, _COULD_NOT_ANSWER)
        return
    await _deliver(event, str(answered.get("answer") or public_answer.REFUSAL))


async def _tell_person(event: ChannelEvent, words: str) -> None:
    """Why no answer came, told to a person only: a bot is not told, so two bots never trade such lines back and forth."""
    if not event.sender_is_bot:
        await _deliver(event, words)


async def _deliver(event: ChannelEvent, reply: str) -> None:
    if not reply.strip():
        return
    try:
        await asyncio.to_thread(
            channel_client.deliver, event.name, event.channel, event.conversation, reply, event.message_id
        )
    except (body_client.NoAgent, body_client.BodyRefused, body_client.BodyUnavailable, ValueError) as error:
        # The reply is lost to the sender; the owner's own turn is still in their history, and its acts in receipts.
        code = getattr(error, "code", type(error).__name__)
        logger.warning("[channel_events] %s: the %s reply was not delivered: %s", event.user_id[:8], event.channel, code)


def conversation_id(event: ChannelEvent) -> str:
    return str(uuid.uuid5(_CONVERSATION_NAMESPACE, f"{event.user_id}|{event.channel}|{event.conversation}"))


@asynccontextmanager
async def _one_turn_at_a_time(key: str) -> AsyncIterator[None]:
    entry = _chat_turns.get(key)
    if entry is None:
        entry = _chat_turns[key] = _Turns(asyncio.Lock())
    entry.users += 1
    try:
        async with entry.lock:
            yield
    finally:
        entry.users -= 1
        if entry.users == 0:
            _chat_turns.pop(key, None)


def _time_zone(user_id: str) -> str | None:
    """The owner's time zone, for reading dates in the reply; the turn runs in UTC without one."""
    from agent.persona_manager import get_persona_status

    try:
        profile = get_persona_status(user_id).get("profile")
    except Exception as error:
        logger.warning("[channel_events] %s: no time zone read: %s", user_id[:8], type(error).__name__)
        return None
    zone = profile.get("timezone") if isinstance(profile, dict) else None
    return zone if isinstance(zone, str) and zone else None
