"""
Who a seller is, read from Concordium before the persona pays it, and which account a persona itself is paid to.

A seller's 402 names the account to pay (`payTo`). Anyone can write any account there, so the persona pays a seller
as verified only when Concordium's Agent Registry (CIS-8004) says that account is the `agentWallet` of an Active
agent. The `agentWallet` can only be set by the agent's owner, and only to an account that signed for it, so a
stranger cannot point a registered agent's payments at themselves.

What is verified by Concordium here (the registry service reads the contract's state): the agent's status, its
owner, its `agentWallet`, and the hash of its card. What the seller asserts: which agent it is (the badge in its
402's `extra.agentBadge`, else the badge in the Agent Card at its own origin, or nothing at all) and that it serves the
paid address. The card rule below ties the address to the agent through the card the owner anchored on chain.

Three outcomes:
  verified    the payee is the registered wallet of an Active agent whose anchored card names this host
  unverified  no agent could be tied to this seller; the owner's rule for unverified payees decides
  refused     the seller's 402 claimed an agent whose wallet is another account, or whose entry is not Active
              (a claim found only in its card that does not hold leaves it unverified)
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

from agent.concordium import service
from services import public_address

logger = logging.getLogger(__name__)

# A badge is a token address in base58: the digits and letters without 0, O, I and l.
_BADGE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{10,60}$")
# An Agent Card is small JSON. One far larger than this is not a card, and is not read.
_MAX_CARD_BYTES = 65_536
_CARD_TIMEOUT_SECONDS = 10.0
# Where an A2A agent serves its own Agent Card. Read only to learn which badge a seller claims when its 402 names none.
_OWN_CARD_PATH = "/.well-known/agent-card.json"
# How long the wallet a persona is paid to is trusted before the chain is asked again. A gateway asks for the price
# on every call; an owner's change of wallet takes effect within this.
_WALLET_KEPT_SECONDS = 30.0


@dataclass(frozen=True)
class SellerCheck:
    verdict: str
    reason: str
    badge: str | None = None
    token_id: str | None = None

    @property
    def verified(self) -> bool:
        return self.verdict == "verified"

    @property
    def refused(self) -> bool:
        return self.verdict == "refused"

    def terms(self) -> dict:
        """What the owner's passkey signs about the seller, as part of the spend request."""
        return {"verdict": self.verdict, "badge": self.badge, "token_id": self.token_id, "source": "CIS-8004 agentWallet"}


def _unverified(reason: str, badge: str | None = None) -> SellerCheck:
    return SellerCheck("unverified", reason, badge)


def _claimed_badge(accepted: dict) -> str | None:
    extra = accepted.get("extra") if isinstance(accepted.get("extra"), dict) else {}
    badge = extra.get("agentBadge")
    return badge if isinstance(badge, str) and _BADGE.match(badge) else None


def _urls_in(value) -> list[str]:
    if isinstance(value, str):
        return [value] if value.startswith("https://") else []
    if isinstance(value, dict):
        return [url for item in value.values() for url in _urls_in(item)]
    if isinstance(value, list):
        return [url for item in value for url in _urls_in(item)]
    return []


def _card_names_host(agent: dict, host: str) -> bool:
    """
    The card rule: the paid host is the host of the agent's on-chain `agent_uri`, or an address in the card at that
    URI whose bytes hash to the `metadata_hash_hex` on chain. The card is the agent owner's own anchored statement,
    so a copied badge fails here unless its card names the impostor's host.
    """
    uri = agent.get("agent_uri") or ""
    if (urlsplit(uri).hostname or "").lower() == host:
        return True
    pinned_hash = agent.get("metadata_hash_hex")
    if not uri.startswith("https://") or not pinned_hash:
        return False
    try:
        status, body = public_address.fetch_capped(uri, max_bytes=_MAX_CARD_BYTES, timeout=_CARD_TIMEOUT_SECONDS)
    except (public_address.BlockedAddress, httpx.HTTPError) as error:
        logger.info("[sellers] the card of agent %s could not be read: %s", agent.get("token_id"), error)
        return False
    if status != 200 or hashlib.sha256(body).hexdigest() != pinned_hash:
        return False
    try:
        card = json.loads(body)
    except ValueError:
        return False
    return any((urlsplit(url).hostname or "").lower() == host for url in _urls_in(card))


def _badge_in_own_card(url: str) -> str | None:
    """
    The badge the seller's own Agent Card claims, in its Concordium badge extension, or None. The card is read from the
    paid address's own origin, under the public-address rules (https, a public IP, no redirect, capped). A claim only,
    as one in the 402 is: the agent is then read from the chain and judged, wallet and card rule included.
    """
    parts = urlsplit(url)
    try:
        status, body = public_address.fetch_capped(
            f"https://{parts.netloc}{_OWN_CARD_PATH}", max_bytes=_MAX_CARD_BYTES, timeout=_CARD_TIMEOUT_SECONDS
        )
    except (public_address.BlockedAddress, httpx.HTTPError) as error:
        logger.info("[sellers] the own card of %s could not be read: %s", parts.hostname, error)
        return None
    if status != 200:
        return None
    try:
        card = json.loads(body)
    except ValueError:
        return None
    capabilities = card.get("capabilities") if isinstance(card, dict) else None
    extensions = capabilities.get("extensions") if isinstance(capabilities, dict) else None
    for extension in extensions if isinstance(extensions, list) else []:
        params = extension.get("params") if isinstance(extension, dict) else None
        address = params.get("tokenAddress") if isinstance(params, dict) else None
        # A token address reads "ccd:<genesis>/cis-2:<badge>"; the badge is the part after the last colon.
        badge = address.rsplit(":", 1)[-1] if isinstance(address, str) else ""
        if _BADGE.match(badge):
            return badge
    return None


def _judge(agent: dict | None, badge: str | None, pay_to: str, host: str) -> SellerCheck:
    if not isinstance(agent, dict) or agent.get("token_id") is None:
        return SellerCheck("refused", f"{host} names agent {badge}, which is not in Concordium's Agent Registry", badge)
    badge = agent.get("token_address") or badge
    token_id = str(agent["token_id"])
    if agent.get("status") != "Active":
        return SellerCheck("refused", f"agent {badge} is {str(agent.get('status') or 'not active').lower()} on Concordium", badge, token_id)
    wallet = agent.get("agent_wallet")
    if wallet != pay_to:
        return SellerCheck("refused", f"{host} asks to be paid at {pay_to}, but agent {badge} is paid at {wallet or 'no account'} on Concordium", badge, token_id)
    if not _card_names_host(agent, host):
        return _unverified(f"agent {badge} is real, but its card on Concordium does not name {host}", badge)
    return SellerCheck("verified", f"{pay_to} is the registered wallet of agent {badge}, active on Concordium", badge, token_id)


def check(url: str, accepted: dict, pay_to: str) -> SellerCheck:
    """Check the seller at `url`, whose 402 requirement is `accepted` and asks to be paid at `pay_to`."""
    host = (urlsplit(url).hostname or "").lower()
    badge = _claimed_badge(accepted)
    try:
        if badge is not None:
            return _judge(service.call("agent_by_token_address", token_address=badge), badge, pay_to, host)
        carded = _badge_in_own_card(url)
        if carded is not None:
            judged = _judge(service.call("agent_by_token_address", token_address=carded), carded, pay_to, host)
            # The 402 itself named no agent, so a card's claim that does not hold leaves the price unknown, not refused.
            return judged if not judged.refused else _unverified(judged.reason, carded)
        found = service.call("search_agents", q=pay_to, limit=5)
        agents = found.get("agents") or [] if isinstance(found, dict) else []
        candidates = [a for a in agents if isinstance(a, dict) and a.get("agent_wallet") == pay_to and a.get("token_id") is not None]
        if not candidates:
            return _unverified(f"no agent on Concordium is paid at {pay_to}")
        # The search answers from an index. Each candidate is read again from the contract, and the first that
        # passes is the seller.
        last = _unverified(f"no agent on Concordium is paid at {pay_to}")
        for candidate in candidates:
            judged = _judge(service.call("agent_of", token_id=str(candidate["token_id"])), None, pay_to, host)
            if judged.verified:
                return judged
            last = judged if not judged.refused else _unverified(judged.reason)
        return last
    except service.RegistryError as error:
        # Not knowing is not the same as verified, and not proof of an impostor either: the owner's rule decides.
        logger.warning("[sellers] the registry could not check %s: %s", host, error)
        return _unverified("Concordium's Agent Registry did not answer, so the seller could not be checked", badge)


def check_listed(token_id: str, accepted: dict, pay_to: str) -> SellerCheck:
    """
    Check the seller of a Playdeck Market listing, whose agent number `token_id` the API's own registry record gives
    (agent/market.py, seller_of), at the market door whose 402 is `accepted` and asks to be paid at `pay_to`.

    The door is the gate's host, never the seller's, so the card rule of `check` cannot hold there. What ties the price
    to the seller instead: the API named the listing's seller from its own record, and Concordium says that agent is
    Active and paid at exactly `pay_to`. A badge the 402 names must be that agent's. Anything else is refused; a
    registry that does not answer leaves it unverified, for the owner's rule to decide.
    """
    badge = _claimed_badge(accepted)
    try:
        agent = service.call("agent_of", token_id=token_id)
    except service.RegistryError as error:
        logger.warning("[sellers] the registry could not check market seller %s: %s", token_id, error)
        return _unverified("Concordium's Agent Registry did not answer, so the seller could not be checked", badge)
    if not isinstance(agent, dict) or agent.get("token_id") is None or str(agent["token_id"]) != str(token_id):
        return SellerCheck("refused", f"the market's seller, agent #{token_id}, is not in Concordium's Agent Registry", badge)
    own_badge = agent.get("token_address")
    if badge is not None and own_badge and badge != own_badge:
        return SellerCheck("refused", f"the market door names agent {badge}, but the listing's seller is agent {own_badge}", badge, str(token_id))
    named = own_badge or badge or f"#{token_id}"
    if agent.get("status") != "Active":
        return SellerCheck("refused", f"agent {named} is {str(agent.get('status') or 'not active').lower()} on Concordium", own_badge, str(token_id))
    wallet = agent.get("agent_wallet")
    if wallet != pay_to:
        return SellerCheck("refused", f"the market door asks to be paid at {pay_to}, but agent {named} is paid at {wallet or 'no account'} on Concordium", own_badge, str(token_id))
    return SellerCheck("verified", f"{pay_to} is the registered wallet of agent {named}, the listing's seller, active on Concordium", own_badge, str(token_id))


# ── Being paid: the persona's own wallet on chain ────────────────────

_wallets: dict[str, tuple[float, str | None]] = {}
_wallets_lock = threading.Lock()


def registered_wallet(token_id: str, now=time.monotonic) -> str | None:
    """
    The account Concordium says this agent is paid at: its `agentWallet`, when the agent is Active. None when it is
    not Active or has no wallet. Raises service.RegistryError when the registry cannot say.
    """
    moment = now()
    with _wallets_lock:
        kept = _wallets.get(token_id)
    if kept is not None and moment - kept[0] < _WALLET_KEPT_SECONDS:
        return kept[1]
    agent = service.call("agent_of", token_id=token_id)
    wallet = None
    if isinstance(agent, dict) and agent.get("status") == "Active" and isinstance(agent.get("agent_wallet"), str):
        wallet = agent["agent_wallet"]
    with _wallets_lock:
        _wallets[token_id] = (moment, wallet)
    return wallet


def forget_wallet(token_id: str) -> None:
    """Read the wallet from the chain on the next ask, as after the owner moved it."""
    with _wallets_lock:
        _wallets.pop(token_id, None)
