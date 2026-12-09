"""
The market's escrow on Concordium, as the API sees it: the parameters a buyer's wallet sends, and what the chain says
happened (MARKET-SPEC.md, sections 2, 3 and 5).

A commission (custom digital work, MARKET-SPEC.md section 7) is paid into the `playdeck_escrow` contract by the buyer,
from their own wallet. The API never moves
that money: it only builds the parameter the wallet signs, then reads the chain to learn what the buyer (or the seller)
did. The chain is read through the gate (services/gateway), which holds the node connection:

    GET /internal/escrow/deals/<id>   one deal as the contract's `view` returns it
    GET /internal/escrow/tx/<hash>    a transaction's status and the contract events it logged

Nothing the app reports is taken as true. A transaction is believed only once the gate reads it finalized, and the deal
it names is then read again from the contract instance set in ESCROW_CONTRACT, so an event logged by some other
contract that copies this one's shape proves nothing.

Parameters. The contract derives `Serial` for its parameters (concordium-std), so they are written here by hand, in the
same order and form:

    OpenParams { seller: AccountAddress, listing: String, deadline: Timestamp }
        seller     32 bytes, the account address without its version byte and checksum
        listing    u32 little-endian byte length, then the UTF-8 bytes (at most 64 bytes, the contract's limit)
        deadline   u64 little-endian, milliseconds since the Unix epoch
    DeliverParams { id: u64, hash: HashSha2256 }
        id         u64 little-endian
        hash       32 bytes, the SHA-256 of the delivered file's bytes
    reject(id: u64), release(id: u64), claim(id: u64), refund(id: u64)
        id         u64 little-endian

The rules the contract keeps (and the API checks before it builds a call, so a wallet is not asked to sign a call the
contract will refuse): only the seller delivers, before the deadline until the buyer has rejected the deal once and at
any time after, and every delivery replaces the hash and starts a new review; only the buyer rejects, while delivered and before
REVIEW_DAYS have passed since the latest delivery (the deal is then disputed); only the buyer releases, while the money
is held; only the seller claims, while delivered once the review is over, and never on a deal the buyer rejected once
(disputed_once); the seller refunds at any
time while the money is held, the buyer only while nothing was delivered and only from the deadline.

`listing` on chain is the API's deal id ("dl_" and 16 hex digits). That ties one escrow to one deal: two deals of the
same buyer on the same listing can never both claim the same money.
"""

from __future__ import annotations

import logging
import re
import struct
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime

import httpx

import config
from agent.concordium import registration

logger = logging.getLogger(__name__)

CONTRACT_NAME = "playdeck_escrow"
OPEN = f"{CONTRACT_NAME}.open"
# The energy a wallet (or the sponsor) is asked to allow for one call. Measured on testnet: every call ~1,100 to 1,410;
# the sponsor co-signs at most 30,000.
SUGGESTED_ENERGY = 5000
DELIVER = f"{CONTRACT_NAME}.deliver"
REJECT = f"{CONTRACT_NAME}.reject"
RELEASE = f"{CONTRACT_NAME}.release"
CLAIM = f"{CONTRACT_NAME}.claim"
REFUND = f"{CONTRACT_NAME}.refund"
# How long the seller has to deliver before the buyer may take their money back unasked (MARKET-SPEC.md section 7:
# "Deadline default 7 days"). The contract allows up to 60.
DEADLINE_DAYS = 7
DAY_MS = 24 * 60 * 60 * 1000
# Ten minutes: wide enough that prepare and sponsor, sent a second or two apart, almost always land in the same step.
DEADLINE_STEP_MS = 10 * 60 * 1000
# How long the buyer has to look at a delivery before the seller may claim the money unasked (the contract's
# REVIEW_DAYS). Counted from the latest delivery's block time.
REVIEW_DAYS = 3
# The contract's limit on `listing`, in bytes.
MAX_LISTING_BYTES = 64
FUNDED, DELIVERED, DISPUTED, RELEASED, REFUNDED = "funded", "delivered", "disputed", "released", "refunded"
CHAIN_STATES = (FUNDED, DELIVERED, DISPUTED, RELEASED, REFUNDED)
# The states in which the contract holds the money.
HOLDING = (FUNDED, DELIVERED, DISPUTED)
PENDING, FINALIZED, FAILED = "pending", "finalized", "failed"
# The gate reads one value from a node. Longer than this and it is not going to.
_TIMEOUT_SECONDS = 15.0
# A Concordium transaction hash: SHA-256 in lower-case hex (used with fullmatch).
_TRANSACTION = re.compile(r"[0-9a-f]{64}")
# A SHA-256 in lower-case hex, as the gate writes a delivery's hash (used with fullmatch).
_SHA256 = re.compile(r"[0-9a-f]{64}")
# A contract address as ESCROW_CONTRACT holds it: "<index>,<subindex>", both whole numbers (used with fullmatch).
_CONTRACT = re.compile(r"(\d{1,19}),(\d{1,19})")
_U64_MAX = 2**64 - 1


class EscrowError(RuntimeError):
    """The chain could not be read through the gate, or did not answer in the agreed form."""


class EscrowOff(EscrowError):
    """No escrow instance is set here (ESCROW_CONTRACT), or no gate to read it through."""


@dataclass(frozen=True)
class ChainDeal:
    """One deal as the contract keeps it."""

    id: int
    buyer: str
    seller: str
    amount_micro_ccd: int
    listing: str
    deadline_ms: int
    state: str
    # The block time of the latest delivery and its file's SHA-256 (hex), or None while nothing is delivered.
    delivered_at_ms: int | None = None
    delivery: str | None = None
    # The buyer rejected a delivery at least once; never cleared. From then on the seller cannot claim (only the buyer's
    # release pays them), and may deliver again after the deadline. None when the gate's answer does not say.
    disputed_once: bool | None = None


@dataclass(frozen=True)
class Transaction:
    status: str
    events: list[dict]


def contract() -> tuple[int, int]:
    """The escrow instance's address. Raises EscrowOff when none is set, or the setting is not an address."""
    match = _CONTRACT.fullmatch(config.ESCROW_CONTRACT)
    if match is None:
        raise EscrowOff("Paying into escrow is not switched on here yet.")
    return int(match.group(1)), int(match.group(2))


def contract_text() -> str:
    index, subindex = contract()
    return f"{index},{subindex}"


def transaction_ref(transaction: object) -> str:
    """A transaction hash in the one form the chain writes it. Raises ValueError for anything else."""
    if not isinstance(transaction, str) or not _TRANSACTION.fullmatch(transaction.strip().lower()):
        raise ValueError("not a transaction hash")
    return transaction.strip().lower()


def open_parameter(seller: str, listing: str, deadline_ms: int) -> bytes:
    """The bytes of OpenParams, as the contract's derived Serial reads them (see the module's docstring)."""
    account = registration.account_bytes(seller)
    text = listing.encode("utf-8")
    if not text or len(text) > MAX_LISTING_BYTES:
        raise ValueError(f"the listing is 1 to {MAX_LISTING_BYTES} bytes")
    if isinstance(deadline_ms, bool) or not isinstance(deadline_ms, int) or not 0 < deadline_ms <= _U64_MAX:
        raise ValueError("the deadline is a moment in milliseconds")
    return account + struct.pack("<I", len(text)) + text + struct.pack("<Q", deadline_ms)


def id_parameter(escrow_id: int) -> bytes:
    """The bytes of a deal's id, as release and refund take it: a u64, little-endian."""
    if isinstance(escrow_id, bool) or not isinstance(escrow_id, int) or not 0 <= escrow_id <= _U64_MAX:
        raise ValueError("an escrow id is a whole number")
    return struct.pack("<Q", escrow_id)


def deliver_parameter(escrow_id: int, sha256_hex: str) -> bytes:
    """The bytes of DeliverParams: the deal's id, then the file's SHA-256 as 32 raw bytes."""
    return id_parameter(escrow_id) + bytes.fromhex(sha256_ref(sha256_hex))


def sha256_ref(value: object) -> str:
    """A SHA-256 in the one form the gate writes it (64 lower-case hex). Raises ValueError for anything else."""
    if not isinstance(value, str) or not _SHA256.fullmatch(value.strip().lower()):
        raise ValueError("not a SHA-256")
    return value.strip().lower()


def deadline_from(now_ms: int) -> int:
    """
    DEADLINE_DAYS from now, rounded up to the next DEADLINE_STEP_MS. prepare and sponsor each build the open call in
    their own request, a moment apart, and the wallet takes the co-signed call only if its parameter is byte for byte
    the prepared one, so both must arrive at the same deadline. Rounding up never gives the seller less than their week.
    """
    exact = now_ms + DEADLINE_DAYS * DAY_MS
    return -(-exact // DEADLINE_STEP_MS) * DEADLINE_STEP_MS


def _gate() -> str:
    base = config.CONCORDIUM_GATEWAY_URL.rstrip("/")
    if not base or not config.CONCORDIUM_GATE_KEY:
        raise EscrowOff("This server has no gate to read the escrow through.")
    return base


def _get(path: str, asked: str) -> httpx.Response:
    try:
        return httpx.get(
            f"{_gate()}{path}",
            headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY},
            timeout=_TIMEOUT_SECONDS,
            follow_redirects=False,
        )
    except httpx.HTTPError as error:
        raise EscrowError(f"The gate could not be reached to {asked} ({type(error).__name__}).") from error


def read_deal(escrow_id: int) -> ChainDeal | None:
    """One deal as the escrow contract holds it, or None when it holds none by that id."""
    id_parameter(escrow_id)
    asked = "read an escrow deal"
    response = _get(f"/internal/escrow/deals/{escrow_id}", asked)
    if response.status_code == 404:
        return None
    body = _json(response, asked)
    deal = _chain_deal(body)
    if deal is None or deal.id != escrow_id:
        raise EscrowError("The gate's answer about an escrow deal is not in the form this API reads.")
    return deal


def read_transaction(transaction: str) -> Transaction:
    """Where a transaction stands on chain, and the escrow events it logged once finalized."""
    ref = transaction_ref(transaction)
    asked = "read a transaction"
    response = _get(f"/internal/escrow/tx/{ref}", asked)
    if response.status_code == 404:
        # Not seen by the node yet: a transaction just sent from a wallet can take a moment to reach it.
        return Transaction(PENDING, [])
    body = _json(response, asked)
    status, events = body.get("status"), body.get("events", [])
    if status not in (PENDING, FINALIZED, FAILED) or not isinstance(events, list):
        raise EscrowError("The gate's answer about a transaction is not in the form this API reads.")
    return Transaction(status, [event for event in events if isinstance(event, dict)])


def wait_for(
    transaction: str, *, attempts: int = 10, pause_seconds: float = 2.0, sleep: Callable[[float], None] = time.sleep
) -> Transaction:
    """
    Read a transaction until it is finalized or failed, at most `attempts` times. A block on Concordium is final in a
    few seconds; one still pending after that is answered as pending, and the app asks again.
    """
    for attempt in range(attempts):
        found = read_transaction(transaction)
        if found.status != PENDING:
            return found
        if attempt + 1 < attempts:
            sleep(pause_seconds)
    return Transaction(PENDING, [])


def event_ids(events: list[dict], name: str) -> list[int]:
    """
    The deal ids of the escrow events called `name` ("Opened", "Delivered", "Released" or "Refunded") among a
    transaction's events. An event that names another contract is left out. Only the id is taken from an event:
    everything else about the deal is read from the contract itself (read_deal).
    """
    return [found for found, _event in _events_named(events, name)]


def events_for(events: list[dict], name: str, escrow_id: int) -> list[dict]:
    """This contract's events called `name` for one escrow deal, as the gate wrote them."""
    return [event for found, event in _events_named(events, name) if found == escrow_id]


def delivered_hashes(events: list[dict], escrow_id: int) -> list[str]:
    """The file hashes the `Delivered` events of this deal logged, in the gate's lower-case hex; malformed ones left out."""
    hashes = []
    for found, event in _events_named(events, "Delivered"):
        try:
            if found == escrow_id:
                hashes.append(sha256_ref(event.get("hash")))
        except ValueError:
            continue
    return hashes


def _events_named(events: list[dict], name: str) -> list[tuple[int, dict]]:
    ours = contract_text()
    named = []
    for event in events:
        if str(event.get("type") or event.get("tag") or event.get("event") or "").lower() != name.lower():
            continue
        address = event.get("contract")
        if address is not None and _address_text(address) != ours:
            continue
        found = _whole(event.get("id"))
        if found is not None:
            named.append((found, event))
    return named


def explorer_link(transaction: str) -> str:
    return f"https://ccdexplorer.io/{config.CONCORDIUM_NETWORK}/transaction/{transaction}"


def _address_text(address: object) -> str:
    if isinstance(address, dict):
        return f"{address.get('index')},{address.get('subindex')}"
    return str(address).replace(" ", "").strip("<>")


def _chain_deal(body: dict) -> ChainDeal | None:
    escrow_id, amount, deadline = _whole(body.get("id")), _whole(body.get("amount_micro_ccd")), _moment(body.get("deadline"))
    buyer, seller, listing = body.get("buyer"), body.get("seller"), body.get("listing")
    state = str(body.get("state") or "").lower()
    if escrow_id is None or amount is None or deadline is None or state not in CHAIN_STATES:
        return None
    if not all(isinstance(value, str) and value for value in (buyer, seller, listing)):
        return None
    delivered_at = None if body.get("delivered_at") is None else _moment(body.get("delivered_at"))
    try:
        delivery = None if body.get("delivery") is None else sha256_ref(body.get("delivery"))
    except ValueError:
        return None
    # A delivered (or disputed) deal has both its time and its hash; a deal never delivered has neither.
    if state in (DELIVERED, DISPUTED) and (delivered_at is None or delivery is None):
        return None
    if (body.get("delivered_at") is None) != (body.get("delivery") is None) or (body.get("delivered_at") is not None and delivered_at is None):
        return None
    disputed_once = body.get("disputed_once")
    if disputed_once is not None and not isinstance(disputed_once, bool):
        return None
    # A deal disputed now has been disputed once, whatever else the answer says.
    if state == DISPUTED and disputed_once is False:
        return None
    return ChainDeal(escrow_id, buyer, seller, amount, listing, deadline, state, delivered_at, delivery, disputed_once)


def _whole(value: object) -> int | None:
    """A whole number the gate wrote as a JSON number or as digits (a u64 does not fit a JSON number in every reader)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, str) and value.isascii() and value.isdigit():
        return int(value)
    return None


def _moment(value: object) -> int | None:
    """A Timestamp as milliseconds: the gate may write it as a number of ms or as RFC 3339 text (its JSON schema form)."""
    whole = _whole(value)
    if whole is not None:
        return whole
    if not isinstance(value, str):
        return None
    try:
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    # A moment with no zone would be read in this server's own zone: not the chain's moment.
    return int(moment.timestamp() * 1000) if moment.tzinfo is not None else None


def _json(response: httpx.Response, asked: str) -> dict:
    if response.status_code != 200:
        raise EscrowError(f"The gate answered {response.status_code} when asked to {asked}.")
    try:
        body = response.json()
    except ValueError as error:
        raise EscrowError(f"The gate did not answer in JSON when asked to {asked}.") from error
    if not isinstance(body, dict):
        raise EscrowError(f"The gate answered with something other than an object when asked to {asked}.")
    return body
