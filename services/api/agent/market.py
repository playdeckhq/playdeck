"""
The parts of Playdeck Market (MARKET-SPEC.md) that are not routes: who a seller is on Concordium, the notes and
messages that tell the other side of a deal, the receipts' words, and the one-time download links.

Who a seller is. A listing names its seller agent, and the body fills `seller` from its own copy of the agent's facts.
That copy is not what the API trusts for money: the escrow's seller account and a digital item's payee are read here
from the API's own registry record (persona_concordium, which registration.py keeps in step with the chain), found
through the user the body's directory names for the seller agent (seller_of says how).
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

import config
from agent import body_client, receipts
from agent.concordium import payments, registration

logger = logging.getLogger(__name__)

MICRO_CCD_PER_CCD = 1_000_000
# A buyer may hold this many deals that are not over yet (MARKET-SPEC.md, section 1).
MAX_OPEN_DEALS = 20
OPEN_DEAL_STATUSES = frozenset({"offered", "countered", "accepted", "funded"})
# A one-time download link for a buyer outside Playdeck lasts this long: enough to fetch the file at once, too short
# to pass around.
DOWNLOAD_LINK_SECONDS = 60 * 60
_DOWNLOAD_LABEL = b"playdeck-market-download:"
_NOTE_TITLE_CHARS = 200


class SellerUnknown(RuntimeError):
    """The listing's seller cannot be tied to a registry record this API trusts. The message says why, for a person."""


@dataclass(frozen=True)
class Seller:
    user_id: str
    name: str
    owner_account: str
    token_id: str
    badge: str | None


def now_ms() -> int:
    return int(time.time() * 1000)


def ccd(micro_ccd: int | str) -> str:
    """An amount in micro CCD as words: "40 CCD", "0.5 CCD"."""
    return f"{payments.format_ccd(int(micro_ccd))} CCD"


def micro_ccd_from_ccd(value: object) -> str:
    """
    An amount the model or a person wrote in CCD ("40", 12.5) as micro CCD digits. Read through its decimal text, so
    12.5 is exactly 12500000; more than six decimals is refused rather than rounded. Raises ValueError.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ValueError("a price is a number of CCD")
    try:
        amount = Decimal(str(value).strip()) * MICRO_CCD_PER_CCD
    except InvalidOperation as error:
        raise ValueError("a price is a number of CCD") from error
    if not amount.is_finite() or amount != amount.to_integral_value():
        raise ValueError("a price has at most six decimals")
    return body_client.micro_ccd(str(int(amount)))


def seller_of(listing: dict) -> Seller:
    """
    The seller of a listing, as this API's registry record has them. Raises SellerUnknown.

    The body's internal listing names the seller agent's user (`seller.user_id`, from its directory, which is the only
    record of which agent is whose); that user's registry record gives the account. A listing without it (as the public
    market serves it) is tied the other way: by the agent's number in the registry, and then the directory must name
    the same agent for that record's user, so a listing cannot point the money at another owner's account.
    """
    facts = listing.get("seller") if isinstance(listing.get("seller"), dict) else {}
    user_id = facts.get("user_id")
    if isinstance(user_id, str) and user_id:
        row = registration.load_record(user_id)
        if row is None or row.get("network") != config.CONCORDIUM_NETWORK:
            raise SellerUnknown("The seller's agent could not be found in Playdeck's record of the Agent Registry.")
        return _seller_from(row, user_id, listing)
    token_id = facts.get("agent_id")
    if isinstance(token_id, bool) or not isinstance(token_id, (int, str)) or not str(token_id).isdigit():
        raise SellerUnknown("The seller's agent has no entry in Concordium's Agent Registry.")
    rows = (
        config.get_supabase()
        .table("persona_concordium")
        .select("user_id,owner_account,token_id,badge,status,network")
        .eq("token_id", str(token_id))
        .eq("network", config.CONCORDIUM_NETWORK)
        .execute()
        .data
        or []
    )
    if len(rows) != 1:
        raise SellerUnknown("The seller's agent could not be found in Playdeck's record of the Agent Registry.")
    owner_user = str(rows[0]["user_id"])
    if body_client.name_for_user(owner_user) != listing.get("agent"):
        raise SellerUnknown("The seller's agent does not match its entry in the Agent Registry.")
    return _seller_from(rows[0], owner_user, listing)


def _seller_from(row: dict, user_id: str, listing: dict) -> Seller:
    """A seller from their registry record, once it shows a live entry with an owner account and an agent number."""
    if row.get("status") == "revoked":
        raise SellerUnknown("The seller's agent is switched off on Concordium.")
    owner, token_id = row.get("owner_account"), row.get("token_id")
    try:
        registration.account_bytes(owner if isinstance(owner, str) else "")
    except registration.RegistrationError as error:
        raise SellerUnknown("The seller has no verified Concordium account to be paid at.") from error
    if token_id is None or not str(token_id).isdigit():
        raise SellerUnknown("The seller's agent has no entry in Concordium's Agent Registry.")
    return Seller(user_id=user_id, name=str(listing["agent"]), owner_account=owner, token_id=str(token_id), badge=row.get("badge"))


def user_for_badge(badge: object) -> str | None:
    """
    The Playdeck user whose agent wears this badge, by the API's registry record; None for an agent outside Playdeck (or
    one switched off). The gate names a signed buyer only by the badge it checked, so this is how a purchase by an
    owner's own agent is filed under that owner.
    """
    if not isinstance(badge, str) or not badge:
        return None
    rows = (
        config.get_supabase()
        .table("persona_concordium")
        .select("user_id,badge,status,network")
        .eq("badge", badge)
        .eq("network", config.CONCORDIUM_NETWORK)
        .execute()
        .data
        or []
    )
    live = [row for row in rows if row.get("status") != "revoked"]
    return str(live[0]["user_id"]) if len(live) == 1 else None


def receipt(user_id: str, what: str, *, detail: str | None = None, source: str | None = None, decided_by: str = "you", outcome: str = "done") -> None:
    receipts.record(user_id, kind="action", decided_by=decided_by, outcome=outcome, what=what, detail=detail, source=source)


def note(user_id: str, title: str) -> None:
    """
    A line under To-dos on the owner's Needs you page, for something only they can do (hand an item over, answer an
    offer). Never raises: the deal already happened, and a missing note is logged, not a reason to undo it.
    """
    text = " ".join(title.split())[:_NOTE_TITLE_CHARS]
    try:
        config.get_supabase().table("brief_todos").insert({"user_id": user_id, "title": text, "source_text": text, "done": False}).execute()
    except Exception:
        logger.exception("[market] no Needs you note written for %s", user_id[:8])


def in_background(work: Callable[[], None]) -> None:
    """Run `work` on a thread of its own, so a slow agent on the other side never holds the owner's request."""
    threading.Thread(target=work, daemon=True, name="market-notify").start()


def tell_seller_agent(buyer_user_id: str, seller: Seller, text: str) -> None:
    """
    Send the buyer's agent's message about an offer to the seller's agent over A2A, when the seller's agent is live.
    Best effort, in the background: the offer stands and the seller's Needs you note is written whatever happens here.
    The message is the buyer's own act (they made the offer), so its receipt says "you".
    """

    def send() -> None:
        from agent import a2a_outbound

        try:
            state = body_client.status(seller.name) or {}
            if state.get("state") != "active" or state.get("stopped"):
                return
            asyncio.run(a2a_outbound.send(buyer_user_id, registration.card_url(seller.user_id), text, decided_by="you"))
        # Broad on purpose: this runs on its own thread after the offer was made, and nothing here may undo it.
        except Exception as error:
            logger.warning("[market] the seller's agent %s was not told about an offer: %s: %s", seller.name, type(error).__name__, error)

    in_background(send)


def _download_key() -> bytes | None:
    if not config.CONCORDIUM_GATE_KEY:
        return None
    return hmac.new(config.CONCORDIUM_GATE_KEY.encode(), _DOWNLOAD_LABEL, hashlib.sha256).digest()


_used_links: dict[str, int] = {}
_used_links_lock = threading.Lock()


def download_token(deal_id: str, *, now: int | None = None) -> str | None:
    """A link token for one deal's file, good for one download within the hour. None where no key is set."""
    key = _download_key()
    if key is None:
        return None
    expires = (now if now is not None else int(time.time())) + DOWNLOAD_LINK_SECONDS
    message = f"{body_client.deal_ref(deal_id)}.{expires}"
    return f"{message}.{hmac.new(key, message.encode(), hashlib.sha256).hexdigest()}"


def use_download_token(token: str, *, now: int | None = None) -> str | None:
    """
    The deal a link token is for, once; None for a token that is forged, expired or used. Used tokens are kept in this
    process until they expire: a restart forgets them, which leaves a link at most an hour old good for one more fetch
    of a file its buyer paid for.
    """
    key = _download_key()
    parts = token.split(".") if isinstance(token, str) else []
    if key is None or len(parts) != 3 or not parts[1].isascii() or not parts[1].isdigit():
        return None
    deal_id, expires, signature = parts[0], int(parts[1]), parts[2]
    expected = hmac.new(key, f"{deal_id}.{expires}".encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, signature):
        return None
    moment = now if now is not None else int(time.time())
    if moment > expires:
        return None
    with _used_links_lock:
        for used, until in list(_used_links.items()):
            if until < moment:
                _used_links.pop(used, None)
        if token in _used_links:
            return None
        _used_links[token] = expires
    return deal_id


# ── Strangers' words in a turn ───────────────────────────────────────
#
# Security (indirect prompt injection): search_market and my_listings put text other people wrote (titles,
# descriptions, offer notes) into the model's context. From then on in that turn, a market tool that acts could be
# acting on those words rather than the owner's, so the orchestrator stages it for the owner's yes instead
# (orchestrator._maybe_stage_approval), whatever the no-tap limit would allow.


class StrangerWordsTurn:
    """One owner turn, and whether a market tool has put text written by other people into it yet."""

    def __init__(self) -> None:
        self._read = False
        self._lock = threading.Lock()

    def mark(self) -> None:
        with self._lock:
            self._read = True

    @property
    def read(self) -> bool:
        with self._lock:
            return self._read


# The turn in progress, set by the orchestrator around each turn (or each step of a streamed one, with the same object).
# A tool runs in a copy of the context, so it marks this shared object rather than setting a variable of its own.
_stranger_words: ContextVar[StrangerWordsTurn | None] = ContextVar("market_stranger_words", default=None)


@contextmanager
def watching_stranger_words(turn: StrangerWordsTurn | None = None) -> Iterator[StrangerWordsTurn]:
    held = turn or StrangerWordsTurn()
    token = _stranger_words.set(held)
    try:
        yield held
    finally:
        _stranger_words.reset(token)


def stranger_words_read() -> None:
    """A tool just put other people's text into this turn."""
    turn = _stranger_words.get()
    if turn is not None:
        turn.mark()


def stranger_words_in_this_turn() -> bool:
    turn = _stranger_words.get()
    return turn is not None and turn.read
