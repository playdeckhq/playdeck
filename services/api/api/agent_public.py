"""
What an agent's public page shows (BUILD-PLAN-COMPUTER.md, section 4.5), for the agents' body to render.

    GET /internal/agents/public?user_id=   who answers for the agent, and what Concordium says about it

Only the body asks, with its own key (api.guards.agents_body). The page is public, so every value here is already
public somewhere: account addresses, transaction and receipt hashes, times, and links where each check can be repeated
without this server. Never a receipt's words, the owner's memory, a token, an email or the owner's sign-in identity.

Where each part comes from:

  badge, owner, last_anchor   the Verify page's own owner and receipts checks (api/public_verify.py), run here
  facts                       the owner_proofs table: the newest proved row of each fact made on this network for this
                              badge by the account that owns the entry, the same rows agent/power.py counts
  wallet                      the agentWallet of the Agent Registry entry (agent/concordium/sellers.py), and the
                              agent's own account as its vault holds it, so "its own account" is said only when checked
  price                       agent/concordium/pricing.py, only when a call really costs something
  spending                    the owner's live budgets (agent/budgets.py): per unit, the most one payment may be
                              without the owner's passkey, and nothing else of them: never what was spent, whom a
                              budget pays, its name or its history

Two kinds of reads. This API's database (the registry record, the proofs, whether a price is set, the budgets) is read for every
answer. Everything outside it (Concordium's registry service, the gate, the vault) is read by one read per agent that
every answer about that agent shares, kept for a minute, on threads of its own, a few at a time and a few dozen a
minute in all. An answer waits for that read at most 6 s. A read that takes longer finishes for the next answer, and
this one names what it could not wait for in "unread" while the database parts still answer.

Each part fails on its own: one that could not be read is named in "unread" and the others still answer, so the page
says which check could not be read instead of failing whole. Every value is checked before it goes out, and one that
does not have the shape it must have is left out.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import TypeVar

from fastapi import APIRouter, Depends, HTTPException, Response
from postgrest.exceptions import APIError

import config
from agent import budgets
from agent.concordium import owner_proof, pricing, registration, sellers, tokens
from api import public_verify
from api.guards import Caller, agents_body
from api.public_search import _rate_limited
from services import vault_client

logger = logging.getLogger(__name__)

internal_router = APIRouter()

T = TypeVar("T")

# Each pattern below is used with fullmatch, so a trailing newline (which "$" lets through) never passes.
# A Concordium transaction hash, and a receipt's hash: SHA-256 in lower-case hex, exactly 64 characters.
_HEX_HASH = re.compile(r"[0-9a-f]{64}")
# A badge is a CIS-2 token address in base58: the digits and letters without 0, O, I and l (as pricing._BADGE).
_BADGE = re.compile(r"[1-9A-HJ-NP-Za-km-z]{10,60}")
# An agent's number in the Agent Registry (its token id): decimal digits only.
_AGENT_ID = re.compile(r"[0-9]{1,20}")
# A Concordium account address in base58check is 50 characters. Anything far longer is refused before it is decoded,
# so a stored value of any size cannot make the decoding slow.
_MAX_ACCOUNT_LENGTH = 60

# The same explorer as api/public_verify.py and the app (apps/app/src/lib/explorer.ts): one page per account.
_ACCOUNT_EXPLORER = "https://ccdexplorer.io/{network}/account/{account}"

# api/public_verify.py tells a revoked entry from the other failed owner checks only by its words, which it keeps
# in one place. The tests run its real check against a revoked entry, so a change there cannot hide a revoke.
_REVOKED_EVIDENCE = public_verify.REVOKED_EVIDENCE

# What the page reads of a proved row: what agent/power.py checks, and the two transactions it links to.
_PROOF_COLUMNS = "network, badge, owner_account, proves, proved_at, record_tx, pin_tx"
# What the page reads of a budget: its unit, its no-tap limit, and what says whether it is live. Nothing else of it is
# public, so nothing else is read.
_BUDGET_COLUMNS = "asset, ask_above_micro_ccd, status, ends_at"

# What is read from outside this API is kept this long per agent, the same minute as the Verify page's own answer
# (public_verify._CACHE_SECONDS). With the page's own max-age on top, a revoke shows within about two minutes.
_OUTSIDE_KEPT_SECONDS = 60.0
# Beyond this many agents the kept reads start over, so the map cannot grow without bound.
_OUTSIDE_KEPT_LIMIT = 512
# The body gives up on this route after 15 s (services/agents/src/level-source.ts, DEFAULT_TIMEOUT_MS), and this API's
# container took more than 5 s to answer from asleep. 6 s for the outside, what agent/power.py allows the chain for the
# same reason, leaves the rest for waking, the database reads and the trip.
_WAIT_FOR_OUTSIDE_SECONDS = 6.0
# Reads of the outside under way at once, for every agent together. Past this an answer starts no other: it names the
# checks unread. A slow registry service then holds these few threads, never the thread pool the API's routes share.
_MAX_READS_IN_FLIGHT = 4
# Each read runs three things side by side (the owner check then the wallet and price, the receipts check, the vault),
# so the pool has a thread for every one of them and no read waits behind another.
_THREADS_PER_READ = 3
# New reads a minute, for every agent together. The Verify page allows each address 12 a minute (public_verify); here
# every view comes through the body, from one address, so one budget covers them all.
_MAX_FRESH_READS_PER_MINUTE = 60
_FRESH_READS_WINDOW_SECONDS = 60.0
_FRESH_READS_KEY = "agent-page"


@dataclass(frozen=True)
class _Payment:
    """The registry's agentWallet and the price. A part that was not read is marked so, never taken for "none"."""

    wallet: str | None = None
    wallet_read: bool = False
    price: pricing.Price | None = None
    price_read: bool = False
    checked_at: str | None = None


@dataclass(frozen=True)
class _Outside:
    """One read of everything the page needs from outside this API's database."""

    checked_at: str
    owner_check: dict
    receipts_check: dict
    payment: _Payment
    # The agent's own account as its vault holds it. None when the vault cannot say, as while it is stopped.
    agent_account: str | None


_outside_readers = ThreadPoolExecutor(max_workers=_MAX_READS_IN_FLIGHT * _THREADS_PER_READ, thread_name_prefix="agent-page-read")
# Both maps are touched only on the event loop (the route, the read itself and its done callback), so they need no lock.
_reads_in_flight: dict[str, asyncio.Task[_Outside]] = {}
_kept: dict[str, tuple[float, _Outside]] = {}
# Fresh reads started in the current window, for _rate_limited (which keeps its own lock).
_fresh_reads: dict[str, tuple[float, int]] = {}


@internal_router.get("/public")
async def agent_public(response: Response, user_id: str = "", caller: Caller = Depends(agents_body)) -> dict:
    """
    The public facts for one user's agent. A user with nothing on Concordium gets the same shape with "registered"
    false, never an error: the page still renders and says so.
    """
    try:
        # The form the database and the body's directory keep a user id in (as api/agent_body.py's level route).
        canonical = str(uuid.UUID(user_id))
    except ValueError:
        raise HTTPException(status_code=400, detail="user_id must be a user's id.")
    answer = await public_facts(canonical)
    # The body caches the page it renders. A copy kept anywhere between the two would only make a revoke show later.
    response.headers["Cache-Control"] = "no-store"
    return answer


async def public_facts(user_id: str) -> dict:
    outside = await _outside_for(user_id)
    return await asyncio.to_thread(_assemble, user_id, outside)


# ── The outside: one shared read per agent ───────────────────────────


async def _outside_for(user_id: str) -> _Outside | None:
    """
    The outside as read within the last minute, waited for at most _WAIT_FOR_OUTSIDE_SECONDS. None when it is not there
    in time or no read could be started: the answer then names what it lacks.
    """
    kept = _kept.get(user_id)
    if kept is not None and time.monotonic() - kept[0] < _OUTSIDE_KEPT_SECONDS:
        return kept[1]
    read = _read_for(user_id)
    if read is None:
        return None
    # asyncio.wait, unlike wait_for, leaves the read running when the time is up (or this answer is cancelled), so it
    # still finishes and is kept for the next view.
    done, _ = await asyncio.wait({read}, timeout=_WAIT_FOR_OUTSIDE_SECONDS)
    if not done:
        logger.warning("[agent_public] the outside was not read within %.1f s for %s", _WAIT_FOR_OUTSIDE_SECONDS, user_id[:8])
        return None
    # A read that failed was logged where it ended (_forget_read).
    if read.cancelled() or read.exception() is not None:
        return None
    return read.result()


def _read_for(user_id: str) -> asyncio.Task[_Outside] | None:
    """The read of this agent's outside that is under way, or a new one. None past either cap."""
    loop = asyncio.get_running_loop()
    running = _reads_in_flight.get(user_id)
    # A read begun on another event loop cannot be awaited on this one. The API runs one loop; only tests run several.
    if running is not None and running.get_loop() is loop:
        return running
    if len(_reads_in_flight) >= _MAX_READS_IN_FLIGHT:
        logger.warning("[agent_public] %d reads are under way, so none is started for %s", len(_reads_in_flight), user_id[:8])
        return None
    if _rate_limited(_FRESH_READS_KEY, _fresh_reads, _FRESH_READS_WINDOW_SECONDS, _MAX_FRESH_READS_PER_MINUTE):
        logger.warning("[agent_public] %d fresh reads this minute, so none is started for %s", _MAX_FRESH_READS_PER_MINUTE, user_id[:8])
        return None
    read = loop.create_task(_read_outside(user_id))
    _reads_in_flight[user_id] = read
    read.add_done_callback(lambda finished: _forget_read(user_id, finished))
    return read


def _forget_read(user_id: str, finished: asyncio.Task[_Outside]) -> None:
    if _reads_in_flight.get(user_id) is finished:
        del _reads_in_flight[user_id]
    # Cancelled only when the event loop shuts down, which is no fault.
    if finished.cancelled():
        return
    error = finished.exception()
    if error is not None:
        logger.error("[agent_public] the outside could not be read for %s", user_id[:8], exc_info=error)


async def _read_outside(user_id: str) -> _Outside:
    loop = asyncio.get_running_loop()

    async def owner_then_payment() -> tuple[dict, _Payment]:
        # The owner check says whether the entry can be paid at all, so the wallet and price are asked after it.
        owner = await loop.run_in_executor(_outside_readers, _run_check, "owner", user_id)
        return owner, await loop.run_in_executor(_outside_readers, _read_payment, user_id, owner)

    (owner, payment), receipts, agent_account = await asyncio.gather(
        owner_then_payment(),
        loop.run_in_executor(_outside_readers, _run_check, "receipts", user_id),
        loop.run_in_executor(_outside_readers, _read_agent_account, user_id),
    )
    outside = _Outside(checked_at=_now(), owner_check=owner, receipts_check=receipts, payment=payment, agent_account=agent_account)
    # Kept here, never in public_verify's cache: the Verify page answers only for active personas and shows all five of
    # its checks, and this read makes two of them.
    if len(_kept) >= _OUTSIDE_KEPT_LIMIT:
        _kept.clear()
    _kept[user_id] = (time.monotonic(), outside)
    return outside


def _run_check(check_id: str, user_id: str) -> dict:
    """One of the Verify page's checks, taken from its own table so both pages check the same way. Never raises (_run)."""
    check = dict(public_verify._CHECKS)[check_id]
    return public_verify._run(check_id, check, user_id)


def _read_payment(user_id: str, owner_check: dict) -> _Payment:
    """The registry's agentWallet and the price, for an entry that can be paid. Each fails on its own."""
    _, record = _record(user_id)
    badge = _badge(record, owner_check, config.CONCORDIUM_NETWORK)
    # pricing.price_of returns no price for a revoked or unregistered agent either; asking would read the registry for
    # nothing.
    if badge is None or badge["status"] == "revoked":
        return _Payment()
    failed: list[str] = []
    agent_id = badge["agent_id"]
    wallet = None if agent_id is None else _part("wallet", user_id, failed, lambda: sellers.registered_wallet(agent_id), None)
    price = _part("price", user_id, failed, lambda: pricing.price_of(user_id), None)
    return _Payment(
        wallet=wallet,
        wallet_read=agent_id is not None and "wallet" not in failed,
        price=price,
        price_read="price" not in failed,
        checked_at=_now(),
    )


def _read_agent_account(user_id: str) -> str | None:
    """The account the agent's vault holds for it, or None when the vault cannot say."""
    try:
        return _account(vault_client.wallet_address(user_id))
    # The vault is stopped between demos, so this is the usual answer rather than a fault. The page then never calls
    # the wallet the agent's own.
    except vault_client.VaultUnavailable as error:
        logger.info("[agent_public] the vault did not say which account is the agent's for %s: %s", user_id[:8], error)
        return None
    # Broad for the same reason as _part.
    except Exception:
        logger.exception("[agent_public] the vault's answer could not be read for %s", user_id[:8])
        return None


# ── The answer ───────────────────────────────────────────────────────


def _assemble(user_id: str, outside: _Outside | None) -> dict:
    network = config.CONCORDIUM_NETWORK
    unread: list[str] = []
    if outside is None:
        unread.append("checks")
    record_ok, record = _record(user_id)
    owner_check = outside.owner_check if outside is not None else None
    badge = _badge(record, owner_check, network)
    if badge is None and not record_ok:
        # The owner check reads the same record, so it cannot say either: "not registered" would be a guess.
        unread.append("badge")
    elif badge is not None and badge["status"] == "unread":
        unread.append("owner")

    owner = _owner(owner_check, network)
    # The account that owns the entry: as the chain says now, else as the API last read it (as agent/power.py does).
    owner_account = owner["account"] if owner else _account((record or {}).get("owner_account"))
    facts = _facts_part(user_id, badge, owner_account, network, unread)
    wallet = _wallet_part(badge, owner_account, outside, network, unread)
    price = _price_part(user_id, badge, outside, network, unread)
    spending = _spending_part(user_id, badge, unread)
    return {
        "user_id": user_id,
        "network": network,
        "registered": badge is not None,
        "badge": badge,
        "owner": owner,
        "facts": facts,
        "wallet": wallet,
        "last_anchor": _last_anchor(outside.receipts_check if outside is not None else None, network),
        "price": price,
        "spending": spending,
        "unread": unread,
        # When the chain checks above were made: up to a minute ago, since every view of the agent shares one read.
        "checked_at": outside.checked_at if outside is not None else None,
    }


def _record(user_id: str) -> tuple[bool, dict | None]:
    """The API's registry record, and whether it could be read at all (None alone also means "nothing on chain")."""
    try:
        return True, registration.load_record(user_id)
    # Broad for the same reason as _part. The owner check then stands in for the record where it can.
    except Exception:
        logger.exception("[agent_public] the registry record could not be read for %s", user_id[:8])
        return False, None


def _part(name: str, user_id: str, unread: list[str], read: Callable[[], T], empty: T) -> T:
    """One part of the answer. A part that fails is logged and named in `unread`, so the others still answer."""
    try:
        return read()
    # Broad on purpose: the database, the registry service and the network each fail in their own ways, and none of
    # them may take the rest of the page down. The page says this part could not be read.
    except Exception:
        logger.exception("[agent_public] %s could not be read for %s", name, user_id[:8])
        unread.append(name)
        return empty


def _check(verification: dict | None, check_id: str) -> dict | None:
    checks = (verification or {}).get("checks") or []
    return next((check for check in checks if isinstance(check, dict) and check.get("id") == check_id), None)


def _details(check: dict | None) -> dict:
    details = (check or {}).get("details")
    return details if isinstance(details, dict) else {}


# ── Values, each checked before it goes out ──────────────────────────


def _account(value: object) -> str | None:
    """A Concordium account address with a correct checksum, or None."""
    if not isinstance(value, str) or len(value) > _MAX_ACCOUNT_LENGTH:
        return None
    try:
        registration.account_bytes(value)
    except registration.RegistrationError:
        return None
    return value


def _hex_hash(value: object) -> str | None:
    return value if isinstance(value, str) and _HEX_HASH.fullmatch(value) else None


def _moment(value: object) -> str | None:
    """A stored time as UTC ISO 8601, or None when it is not a time with its zone."""
    if not isinstance(value, str):
        return None
    try:
        moment = datetime.fromisoformat(value)
    except ValueError:
        return None
    if moment.tzinfo is None:
        return None
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _account_link(account: str, network: str) -> dict:
    return {"account": account, "url": _ACCOUNT_EXPLORER.format(network=network, account=account)}


def _transaction_link(transaction: str, network: str) -> dict:
    return {"transaction": transaction, "url": public_verify.explorer_url(transaction, network)}


# ── The parts ────────────────────────────────────────────────────────


def _badge(record: dict | None, owner_check: dict | None, network: str) -> dict | None:
    """The agent's badge and what Concordium says of it, or None when the agent is not registered."""
    details = _details(owner_check)
    raw = (record or {}).get("badge") or details.get("badge")
    badge = raw if isinstance(raw, str) and _BADGE.fullmatch(raw) else None
    if badge is None:
        return None
    # As the chain says it, else as the API last read it.
    agent_id = next((str(value) for value in (details.get("agent_id"), (record or {}).get("token_id")) if value is not None and _AGENT_ID.fullmatch(str(value))), None)
    status = (owner_check or {}).get("status")
    revoked_on_chain = status == public_verify.FAIL and (owner_check or {}).get("evidence") == _REVOKED_EVIDENCE
    # A revoke is final on chain, and the record says revoked only after reading it there (registration._sync).
    if (record or {}).get("status") == "revoked" or revoked_on_chain:
        state = "revoked"
    elif status == public_verify.PASS:
        state = "active"
    elif status == public_verify.FAIL:
        # The owner check also fails when Concordium's badge check passed and only the Key Registry binding names
        # another owner. That is Playdeck's comparison, not Concordium's verdict on the badge, so it is told apart.
        state = "key_not_bound" if details.get("badge_valid") is True else "not_valid"
    else:
        state = "unread"
    registry = config.CONCORDIUM_REGISTRY_SERVICE.rstrip("/")
    return {
        "address": badge,
        "agent_id": agent_id,
        "status": state,
        # Concordium's own badge check, which anyone can run without this server.
        "check_url": f"{registry}/v1/check-badge/{badge}?network={network}",
    }


def _owner(owner_check: dict | None, network: str) -> dict | None:
    """The account that owns the agent's entry on chain, and whether Concordium's check of it passed."""
    account = _account(_details(owner_check).get("owner_account"))
    if account is None:
        return None
    return {**_account_link(account, network), "verified": (owner_check or {}).get("status") == public_verify.PASS}


def _facts_part(user_id: str, badge: dict | None, owner_account: str | None, network: str, unread: list[str]) -> list[dict]:
    if badge is None:
        return []
    if owner_account is None:
        # Without the owner's account no proof can be matched to the entry, and showing any would be a guess.
        unread.append("facts")
        return []
    return _part("facts", user_id, unread, lambda: _facts(user_id, badge["address"], owner_account, network), [])


def _facts(user_id: str, badge: str, owner_account: str, network: str) -> list[dict]:
    """
    The newest checked proof of each fact, made on this network for this badge by this owner account: the rows
    agent/power.py counts, so the page and the agent's level read the same proofs. A proof made for another agent, or
    by an account that does not own this one, says nothing about who stands behind it.
    """
    shown = []
    for fact in owner_proof.FACTS:
        row = _newest_proof(user_id, fact, network=network, badge=badge, owner_account=owner_account)
        proved = None if row is None else _proved_fact(fact, row, network=network, badge=badge, owner_account=owner_account)
        if proved is not None:
            shown.append(proved)
    return shown


def _newest_proof(user_id: str, fact: str, *, network: str, badge: str, owner_account: str) -> dict | None:
    """
    owner_proof.newest_checked_for's own query, with the two transactions the page links to. Filtered in the database,
    so no number of newer pending rows, or rows for another badge, can push a proved one out of sight.
    """
    try:
        result = (
            owner_proof._table()
            .select(_PROOF_COLUMNS)
            .eq("user_id", user_id)
            .eq("status", "proved")
            .eq("network", network)
            .eq("badge", badge)
            .eq("owner_account", owner_account)
            .contains("proves", [fact])
            # Postgres puts nulls first in a descending order. A row with no proved_at says nothing about its age, so
            # it must not stand in front of one that does.
            .order("proved_at", desc=True, nullsfirst=False)
            .limit(1)
            .execute()
        )
    except APIError as error:
        # Before the owner_proofs table exists nothing is proved, as owner_proof itself answers.
        if owner_proof._missing(error):
            return None
        raise
    return result.data[0] if result.data else None


def _proved_fact(fact: str, row: dict, *, network: str, badge: str, owner_account: str) -> dict | None:
    # The query asked for exactly these. Checked again, as agent/power.py does, so a wrong database answer can only
    # leave a fact out, never show one.
    if row.get("network") != network or row.get("badge") != badge or row.get("owner_account") != owner_account:
        return None
    if fact not in (row.get("proves") or []):
        return None
    proved_at, anchor = _moment(row.get("proved_at")), _hex_hash(row.get("record_tx"))
    if proved_at is None or anchor is None:
        return None
    pin = _hex_hash(row.get("pin_tx"))
    return {
        "fact": fact,
        "proved_at": proved_at,
        "anchor": _transaction_link(anchor, network),
        "pin": _transaction_link(pin, network) if pin else None,
    }


def _wallet_part(badge: dict | None, owner_account: str | None, outside: _Outside | None, network: str, unread: list[str]) -> dict | None:
    if badge is None or badge["status"] == "revoked" or badge["agent_id"] is None:
        return None
    if outside is None or not outside.payment.wallet_read:
        unread.append("wallet")
        return None
    account = _account(outside.payment.wallet)
    # None while the entry is not active on chain, or a value without an account's shape: nothing to show either way.
    if account is None:
        return None
    return {
        **_account_link(account, network),
        "whose": _whose(account, owner_account, outside.agent_account),
        "checked_at": outside.payment.checked_at,
    }


def _whose(account: str, owner_account: str | None, agent_account: str | None) -> str | None:
    """
    Whose account the agent is paid at. CIS-8004 lets the owner name any account that signs for it, so an account other
    than the owner's is called the agent's own only when it is the one the agent's vault holds (agent_wallet.py moves
    it there). "other" says only that it is not the owner's. None when neither can be told.
    """
    if owner_account is not None and account == owner_account:
        return "owner"
    if agent_account is not None and account == agent_account:
        return "agent"
    return "other" if owner_account is not None else None


def _may_charge(badge: dict | None) -> bool:
    # pricing.price_of returns no price for a revoked or unregistered agent either.
    return badge is not None and badge["status"] != "revoked"


def _price_part(user_id: str, badge: dict | None, outside: _Outside | None, network: str, unread: list[str]) -> dict | None:
    # Whether the agent is registered could not be read, so neither can whether a call costs anything: a paid agent
    # must never look free. Whether a price is set lives in the same record that could not be read, so it is not asked.
    if badge is None and "badge" in unread:
        unread.append("price")
        return None
    if not _may_charge(badge):
        return None
    # Whether the owner set a price is in this database, so a free agent is never shown as "could not be read".
    if not _part("price", user_id, unread, lambda: pricing.asks_price(user_id), False):
        return None
    if outside is None or not outside.payment.price_read:
        unread.append("price")
        return None
    return _price(outside.payment.price, network, outside.payment.checked_at)


def _price(price: pricing.Price | None, network: str, checked_at: str | None) -> dict | None:
    """What a call through the door costs and whom it pays, only when the door really asks for a payment."""
    if price is None:
        return None
    pay_to = _account(price.pay_to)
    amounts = [
        # Digits, never a number: a browser reads a JSON number as a float, and money is never a float.
        {"unit": unit, "amount": str(amount)}
        for unit, amount in price.amounts()
        if 1 <= amount <= pricing.MAX_PRICE_MICRO_CCD
    ]
    if pay_to is None or not amounts:
        return None
    return {"amounts": amounts, "pay_to": _account_link(pay_to, network), "checked_at": checked_at}


def _spending_part(user_id: str, badge: dict | None, unread: list[str]) -> list[dict]:
    # Whether the agent is registered could not be read, so neither can whether it pays: an agent whose limit could
    # not be read must never look like one without a budget. Its budgets are not shown either, since it may be revoked.
    if badge is None and "badge" in unread:
        unread.append("spending")
        return []
    # A revoked or unregistered agent pays nothing (paying needs level 2, agent/power.py), so it has no limit to show.
    if not _may_charge(badge):
        return []
    return _part("spending", user_id, unread, lambda: _spending(user_id), [])


def _spending(user_id: str) -> list[dict]:
    """
    Per unit the owner has a live budget in, the most one payment may be without the owner's passkey: the highest
    no-tap limit of those budgets, the limit agent/budgets.push_no_tap_limit gives the vault, which refuses a bigger
    payment without the passkey whatever this API says. "0" when every payment waits for it. A unit with no live budget
    is left out, since nothing is paid in it at all; no live budget at all is an empty list.

    A live row whose limit or end cannot be read fails the whole part rather than being left out: leaving it out could
    show a lower limit than the real one, and a limit shown too low is a promise the agent does not keep.
    """
    try:
        rows = budgets._table("persona_budgets").select(_BUDGET_COLUMNS).eq("user_id", user_id).eq("status", "active").execute().data or []
    except APIError as error:
        # Before the budgets table exists nobody has a budget, as agent/budgets.py itself answers.
        if budgets._missing(error):
            return []
        raise
    now = _now()
    limits: dict[str, int] = {}
    for row in rows:
        # The query asked for live budgets only. Checked again, so a wrong database answer cannot add a limit.
        if row.get("status") != "active":
            continue
        ends_at = _moment(row.get("ends_at"))
        if ends_at is None:
            raise ValueError("a live budget's end is not a time")
        # Both are UTC written the same fixed-width way, so they compare as text. An ended budget pays nothing.
        if ends_at <= now:
            continue
        no_tap = row.get("ask_above_micro_ccd")
        # bool is an int in Python, and True is no amount.
        if isinstance(no_tap, bool) or not isinstance(no_tap, int) or not 0 <= no_tap <= budgets.MAX_CAP_MICRO_CCD:
            raise ValueError("a live budget's no-tap limit is not an amount")
        unit = budgets.unit_of_row(row)
        limits[unit] = max(limits.get(unit, 0), no_tap)
    # Digits, never a number, as for the price.
    return [{"unit": unit, "per_payment": str(limits[unit])} for unit in tokens.DECIMALS if unit in limits]


def _receipt_verdict(receipts_check: dict) -> str:
    """
    What the receipts check found, told apart in public_verify._receipt_failure's own order, so the page says "does not
    match its anchor" only when the anchoring transaction really does not carry the receipt.
    """
    if receipts_check.get("status") == public_verify.PASS:
        return "matches"
    details = _details(receipts_check)
    if details.get("on_chain") is False:
        return "not_on_chain"
    if details.get("in_record") is False:
        return "record_differs"
    if details.get("own_chain") is False:
        return "chain_broken"
    return "not_matched"


def _last_anchor(receipts_check: dict | None, network: str) -> dict | None:
    """The newest anchored receipt, by its hash and its transaction only. What it says stays with its owner."""
    if receipts_check is None or receipts_check.get("status") not in (public_verify.PASS, public_verify.FAIL):
        return None
    details = _details(receipts_check)
    receipt_hash, transaction = _hex_hash(details.get("hash")), _hex_hash(details.get("transaction"))
    if receipt_hash is None or transaction is None:
        return None
    # What the transaction itself holds: the record's head and its line count when the anchor was made. The receipt
    # is covered by that head through the hash chain; both are None when the gateway did not say them.
    head, count = _hex_hash(details.get("anchored_head")), details.get("anchored_count")
    return {
        "hash": receipt_hash,
        "at": _moment(details.get("at")),
        **_transaction_link(transaction, network),
        "head": head,
        "count": count if head is not None and type(count) is int and count > 0 else None,
        "verdict": _receipt_verdict(receipts_check),
    }
