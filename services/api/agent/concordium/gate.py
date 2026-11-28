"""
The API's half of the gate in front of a persona's agent endpoints.

Other agents reach a persona through the gateway (services/gateway). The gateway checks that
the caller is an agent with an accountable owner on Concordium, then hands the request on with
a shared key and the caller's verified identity. This module refuses agent requests that did
not come that way, and reads who the gateway says is calling.

With CONCORDIUM_GATE_KEY empty there is no gate and the endpoints stay open, as on a
developer's machine. Set it wherever the API can be reached from outside.
"""

from __future__ import annotations

import hmac
import logging
import threading
import time
from dataclasses import dataclass
from urllib.parse import unquote

import httpx
from fastapi import HTTPException, Request

import config

logger = logging.getLogger(__name__)

# The gateway reads a local file to answer. Longer than this and it is not going to.
_GATEWAY_TIMEOUT_SECONDS = 10.0
# To check a wallet signature the gateway asks a Concordium node for the account's keys, which
# takes a second or two. This leaves room for a slow node.
_CHAIN_TIMEOUT_SECONDS = 20.0


class GateUnavailable(RuntimeError):
    """The gateway could not be asked, or did not answer as expected."""


class BadWalletSignature(ValueError):
    """What was sent as a wallet's signature is not one."""


@dataclass(frozen=True)
class VerifiedAgent:
    """A caller the gateway has checked."""

    badge: str
    # The agent's number in Concordium's Agent Registry.
    number: str
    # The Concordium account accountable for the agent.
    owner_account: str
    # The key that signed the request, as "<chain id>:<address>".
    key: str


def caller(request: Request) -> VerifiedAgent | None:
    """
    Who the gateway verified, or None when no gate is configured.

    Raises 401 for a request that did not come through the gate.
    """
    expected = config.CONCORDIUM_GATE_KEY
    if not expected:
        return None

    given = request.headers.get("X-Gate-Key", "")
    # Compared in constant time, so the answer's timing says nothing about the key.
    if not hmac.compare_digest(given.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="Agents reach this persona through its gate.")

    badge = request.headers.get("X-Verified-Agent-Badge", "")
    owner = request.headers.get("X-Verified-Agent-Owner", "")
    if not badge or not owner:
        # The gateway names the caller on every request it lets through. The right key with no
        # caller means a gateway that is set up wrong, and nobody to hold accountable.
        raise HTTPException(status_code=502, detail="The gate did not say who is calling.")
    return VerifiedAgent(
        badge=badge,
        number=request.headers.get("X-Verified-Agent-Number", ""),
        owner_account=owner,
        key=request.headers.get("X-Verified-Agent-Key", ""),
    )


# How the gateway names the door a caller came through (services/gateway/src/app.ts, CallerLane).
LANE_VERIFIED = "verified"
LANE_PEER = "peer"
LANE_PUBLIC = "public"
# A caller whose key the holder of an Agent ID stands behind on BNB Chain. The gateway read that; nothing about
# such a caller is verified on Concordium.
LANE_AGENT_ID = "agent-id"


@dataclass(frozen=True)
class Inbound:
    """Who is calling a persona's A2A endpoint, and through which door the gateway let them in."""

    lane: str
    # Set on the verified lane: the agent and its accountable owner on Concordium.
    agent: VerifiedAgent | None = None
    # Set on the peer lane: the peer the owner issued the caller's token to.
    peer_id: str | None = None
    peer_name: str | None = None


def inbound(request: Request) -> Inbound | None:
    """
    Which door the gateway let this caller through, or None when no gate is configured.

    A caller the gateway names no lane for is read as it always was: an agent with a badge. So
    a gateway from before the open lanes keeps working, and anything short of the gate key and
    a named lane is held to the badge.

    Raises 401 for a request that did not come through the gate.
    """
    lane = request.headers.get("X-Caller-Lane", "")
    if lane not in (LANE_PEER, LANE_PUBLIC, LANE_AGENT_ID):
        verified = caller(request)
        return None if verified is None else Inbound(lane=LANE_VERIFIED, agent=verified)

    expected = config.CONCORDIUM_GATE_KEY
    if not expected:
        # With no gateway in front, nobody vouches for a lane header. The caller of this function
        # decides the lane itself from what the request carries.
        return None
    given = request.headers.get("X-Gate-Key", "")
    if not hmac.compare_digest(given.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="Agents reach this persona through its gate.")
    # An Agent ID caller is answered as a public caller is: from what the owner made public. What more it may ask
    # is the owner's door to say (agent/door.py), which reads the caller's own headers.
    if lane in (LANE_PUBLIC, LANE_AGENT_ID):
        return Inbound(lane=LANE_PUBLIC)

    peer_id = request.headers.get("X-Verified-Peer-Id", "")
    if not peer_id:
        raise HTTPException(status_code=502, detail="The gate did not say which peer is calling.")
    return Inbound(
        lane=LANE_PEER,
        peer_id=peer_id,
        peer_name=unquote(request.headers.get("X-Verified-Peer-Name", "")) or None,
    )


def from_gateway(request: Request) -> bool:
    """True when the request carries the gate key. Only the gateway holds it."""
    expected = config.CONCORDIUM_GATE_KEY
    return bool(expected) and hmac.compare_digest(request.headers.get("X-Gate-Key", "").encode(), expected.encode())


@dataclass(frozen=True)
class GateRecord:
    """What the gateway's record holds about one owner."""

    # The newest agent calls to the owner's persona: who called, whether they were let through,
    # and the Concordium transaction that anchors the record up to that line.
    calls: list[dict]
    # The owner's own receipts that the record vouches for: receipt hash -> the transaction that
    # anchors it, or None while the next anchor is still to come.
    witnessed: dict[str, str | None]


def _gateway() -> str | None:
    """Where the gateway is, or None when this API runs without one."""
    base = config.CONCORDIUM_GATEWAY_URL.rstrip("/")
    return base if base and config.CONCORDIUM_GATE_KEY else None


# The hosted gateway sleeps after 30 minutes without a request and takes about ten seconds to wake.
# One nudge every ten minutes while someone has the app open keeps it awake for them.
_WAKE_EVERY_SECONDS = 600.0
_WAKE_TIMEOUT_SECONDS = 20.0
_last_wake = 0.0
_wake_lock = threading.Lock()


def wake() -> None:
    """
    Start the gateway waking without waiting for it, so the owner's receipts are ready by the
    time they open them. Does nothing without a gateway, or when one was nudged recently.
    """
    global _last_wake
    base = _gateway()
    if base is None:
        return
    with _wake_lock:
        now = time.monotonic()
        if now - _last_wake < _WAKE_EVERY_SECONDS:
            return
        _last_wake = now
    threading.Thread(target=_nudge, args=(base,), daemon=True).start()


def _nudge(base: str) -> None:
    try:
        httpx.get(f"{base}/health", timeout=_WAKE_TIMEOUT_SECONDS)
    except httpx.HTTPError as error:
        logger.info("[gate] the gateway did not answer a wake-up: %s", type(error).__name__)


def record_of(user_id: str) -> GateRecord | None:
    """
    The gateway's record for this user. None when this API has no gateway in front of it, so
    there is nothing to show.
    """
    base = _gateway()
    if base is None:
        return None
    try:
        response = httpx.get(
            f"{base}/internal/calls/{user_id}",
            headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY},
            timeout=_GATEWAY_TIMEOUT_SECONDS,
        )
    except httpx.HTTPError as error:
        raise GateUnavailable(f"The gate could not be reached ({type(error).__name__}).") from error
    if response.status_code != 200:
        raise GateUnavailable(f"The gate answered {response.status_code} when asked for its record.")
    body = response.json()
    calls, witnessed = body.get("calls"), body.get("witnessed", [])
    if not isinstance(calls, list) or not isinstance(witnessed, list):
        raise GateUnavailable("The gate's record is not in the form this API reads.")
    return GateRecord(
        calls=calls,
        witnessed={line["digest"]: line.get("anchoredIn") for line in witnessed if isinstance(line, dict) and "digest" in line},
    )


def witness(user_id: str, digest: str) -> bool:
    """
    Have the gateway add the hash of one of this user's receipts to its record, so the next
    anchor on Concordium covers it. Asking twice for the same hash is harmless.

    False when this API has no gateway, so nothing vouches for the receipt.
    """
    base = _gateway()
    if base is None:
        return False
    try:
        response = httpx.post(
            f"{base}/internal/witness",
            headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY},
            json={"subject": user_id, "digest": digest},
            timeout=_GATEWAY_TIMEOUT_SECONDS,
        )
    except httpx.HTTPError as error:
        raise GateUnavailable(f"The gate could not be reached ({type(error).__name__}).") from error
    if response.status_code != 200:
        raise GateUnavailable(f"The gate answered {response.status_code} when asked to vouch for a receipt.")
    return True


def check(user_id: str, receipt_hash: str) -> dict | None:
    """
    Have the gateway check one of this user's receipts against Concordium: that its record still
    leads to the hash anchored after the receipt, and that the anchoring transaction carries it.

    None when this API has no gateway. Otherwise the gateway's answer: {"found": False},
    {"found": True, "anchored": False}, or with "inRecord", "onChain" and "transaction".
    """
    base = _gateway()
    if base is None:
        return None
    try:
        response = httpx.get(
            f"{base}/internal/check/{user_id}/{receipt_hash}",
            headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY},
            # Reading a transaction back from a node takes longer than reading a file.
            timeout=_GATEWAY_TIMEOUT_SECONDS * 2,
        )
    except httpx.HTTPError as error:
        raise GateUnavailable(f"The gate could not be reached ({type(error).__name__}).") from error
    if response.status_code != 200:
        raise GateUnavailable(f"The gate answered {response.status_code} when asked to check a receipt.")
    return response.json()


@dataclass(frozen=True)
class WalletSignature:
    """What the gateway found when it checked a message against an account's keys on chain."""

    valid: bool
    # The account's own address as the chain has it. Set when the signature holds.
    account: str | None = None
    # Why it does not hold, in the gateway's word for it. Set when it does not.
    reason: str | None = None


def check_wallet_signature(account: str, message: str, signature: dict) -> WalletSignature | None:
    """
    Have the gateway check that this Concordium account signed this message, against the keys the
    chain holds for the account. This is what signing in with a wallet rests on.

    None when this API has no gateway, so there is nothing to check a signature with.
    """
    base = _gateway()
    if base is None:
        return None
    try:
        response = httpx.post(
            f"{base}/internal/wallet-signature",
            headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY},
            json={"account": account, "message": message, "signature": signature},
            timeout=_CHAIN_TIMEOUT_SECONDS,
        )
    except httpx.HTTPError as error:
        raise GateUnavailable(f"The gate could not be reached ({type(error).__name__}).") from error
    if response.status_code == 400:
        raise BadWalletSignature("The gate does not read that as a signature.")
    if response.status_code != 200:
        raise GateUnavailable(f"The gate answered {response.status_code} when asked to check a signature.")
    body = response.json()
    if not isinstance(body, dict) or not isinstance(body.get("valid"), bool):
        raise GateUnavailable("The gate's answer about a signature is not in the form this API reads.")
    if not body["valid"]:
        return WalletSignature(valid=False, reason=str(body.get("reason") or ""))
    checked = body.get("account")
    if not isinstance(checked, str) or not checked:
        # A yes with no account says nothing about who signed, so it is not taken as a yes.
        raise GateUnavailable("The gate said a signature holds without saying whose it is.")
    return WalletSignature(valid=True, account=checked)
