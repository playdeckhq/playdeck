"""
The directory: finding an agent that is registered on Concordium, and reading its Agent Card.

This takes the place of the old agent registry. Concordium's Agent Registry (CIS-8004) says who
owns an agent and where its card is. The card itself lives wherever the agent's owner put it,
and its SHA-256 is pinned on chain. So a card is trusted only after its bytes have been fetched
and hashed here, and the hash is the one on chain.

Fetching a card means asking an address that a stranger chose. `_fetch` is written for that: it
talks only HTTPS, only to public addresses, connects to the very address it checked, follows no
redirects and reads no more than a card can be.
"""

from __future__ import annotations

import hashlib
import http.client
import ipaddress
import json
import logging
import re
import socket
import ssl
import threading
import time
from dataclasses import asdict, dataclass
from urllib.parse import urlsplit

import config
from agent.concordium import service

logger = logging.getLogger(__name__)

# The A2A extension a Concordium-built card carries its badge in. Its params also name the
# agent's endpoints.
BADGE_EXTENSION = "https://docs.concordium.com/a2a-extensions/concordium-badge/v1"

# A card is a few kilobytes of JSON. Anything larger is not a card.
_MAX_CARD_BYTES = 262_144
_FETCH_TIMEOUT_SECONDS = 8.0
# A card is immutable for a given hash, and a listing changes slowly: both are kept this long.
_CACHE_SECONDS = 300.0
_LISTING_CACHE_SECONDS = 60.0
# How many agents one page of the directory shows at most.
MAX_LISTED = 50

# An agent's number in the registry: digits only.
_NUMBER = re.compile(r"^[0-9]{1,20}$")
# A badge is a token address in base58: the digits and letters without 0, O, I and l.
_BADGE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{10,60}$")


class DirectoryError(RuntimeError):
    """The reference is not one an agent can have, or the card could not be read safely."""


@dataclass(frozen=True)
class Agent:
    """An agent as the Agent Registry records it."""

    number: str
    # The token address. A listing does not carry it; a lookup does.
    badge: str | None
    owner_account: str
    card_url: str | None
    # SHA-256 of the card, pinned on chain by the owner. None when the owner pinned none.
    card_hash: str | None
    status: str
    registered_at: str | None


@dataclass(frozen=True)
class Card:
    """What an agent says about itself, and whether those are the words its owner pinned."""

    name: str
    description: str
    # Where the agent takes A2A requests. None when the card names no such address.
    a2a_url: str | None
    skills: list[str]
    # True only when the fetched bytes hash to the value on chain.
    verified: bool


def agent_from_record(record: dict) -> Agent:
    """An agent, from a record as the registry service returns one."""
    number = record.get("token_id")
    return Agent(
        number=str(number),
        badge=record.get("token_address"),
        owner_account=record.get("owner_account") or "",
        card_url=record.get("agent_uri") or None,
        card_hash=record.get("metadata_hash_hex") or None,
        status=record.get("status") or "",
        registered_at=record.get("registered_at"),
    )


# ── Reading a card from an address a stranger chose ───────────────────


def _is_public(address: str) -> bool:
    """True for an address on the public internet. Anything that cannot be read as an address is not."""
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return False
    # An IPv4 address written inside an IPv6 one is judged as the IPv4 address it is.
    mapped = getattr(parsed, "ipv4_mapped", None)
    return (mapped or parsed).is_global


def _public_addresses(host: str, port: int) -> list[str]:
    """
    The addresses `host` resolves to, if every one of them is on the public internet.

    One private address among them is enough to refuse: a name that answers with both a public
    and an inside address is how a request gets steered at a machine behind the firewall.
    """
    try:
        found = {info[4][0] for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)}
    except socket.gaierror as error:
        raise DirectoryError("The card's address does not resolve.") from error
    if not found or not all(_is_public(address) for address in found):
        raise DirectoryError("The card's address is not on the public internet.")
    return sorted(found)


class _PinnedConnection(http.client.HTTPSConnection):
    """HTTPS to one address that was checked beforehand, with the certificate checked against the name."""

    def __init__(self, host: str, address: str, port: int):
        super().__init__(host, port, timeout=_FETCH_TIMEOUT_SECONDS, context=ssl.create_default_context())
        self._address = address

    def connect(self) -> None:
        # The name is not resolved a second time: a second answer could differ from the one that was checked.
        raw = socket.create_connection((self._address, self.port), self.timeout)
        self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


def _fetch(url: str) -> bytes:
    """The bytes at `url`, or DirectoryError. HTTPS only, public addresses only, no redirects, bounded size."""
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise DirectoryError("A card is read over HTTPS from a plain address.")
    port = parts.port or 443
    address = _public_addresses(parts.hostname, port)[0]
    path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")

    connection = _PinnedConnection(parts.hostname, address, port)
    try:
        connection.request("GET", path, headers={"Accept": "application/json", "User-Agent": "playdeck-directory"})
        response = connection.getresponse()
        # A redirect would lead to an address nobody checked.
        if response.status != 200:
            raise DirectoryError(f"The card's address answered {response.status}.")
        body = response.read(_MAX_CARD_BYTES + 1)
    except (OSError, http.client.HTTPException) as error:
        raise DirectoryError(f"The card could not be fetched ({type(error).__name__}).") from error
    finally:
        connection.close()
    if len(body) > _MAX_CARD_BYTES:
        raise DirectoryError("What is at the card's address is too large to be a card.")
    return body


def _a2a_url(card: dict) -> str | None:
    """Where the card says the agent takes A2A requests, when that is an HTTPS address."""
    candidates: list[object] = []
    for extension in (card.get("capabilities") or {}).get("extensions") or []:
        if isinstance(extension, dict) and extension.get("uri") == BADGE_EXTENSION:
            candidates.append(((extension.get("params") or {}).get("services") or {}).get("a2a"))
    # A plain A2A card names its endpoint at the top, when its transport is JSON-RPC.
    if card.get("preferredTransport") == "JSONRPC":
        candidates.append(card.get("url"))
    for candidate in candidates:
        if isinstance(candidate, str) and candidate.startswith("https://"):
            return candidate
    return None


def read_card(agent: Agent, fetch=_fetch) -> Card | None:
    """The agent's card, or None when it names no card. Raises DirectoryError when the card cannot be read."""
    if not agent.card_url:
        return None
    body = fetch(agent.card_url)
    try:
        card = json.loads(body)
    except ValueError as error:
        raise DirectoryError("What is at the card's address is not JSON.") from error
    if not isinstance(card, dict):
        raise DirectoryError("What is at the card's address is not an Agent Card.")
    skills = [skill.get("name") for skill in card.get("skills") or [] if isinstance(skill, dict) and isinstance(skill.get("name"), str)]
    return Card(
        name=str(card.get("name") or "")[:120],
        description=str(card.get("description") or "")[:600],
        a2a_url=_a2a_url(card),
        skills=skills[:12],
        verified=agent.card_hash is not None and hashlib.sha256(body).hexdigest() == agent.card_hash.lower(),
    )


# ── Looking agents up ─────────────────────────────────────────────────

_cache: dict[tuple, tuple[float, object]] = {}
_cache_lock = threading.Lock()


def _cached(key: tuple, seconds: float, produce):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < seconds:
            return hit[1]
    value = produce()
    with _cache_lock:
        _cache[key] = (now, value)
    return value


def find(reference: str) -> Agent | None:
    """The agent with this number or badge, or None when the registry has none."""
    text = reference.strip()
    network = config.CONCORDIUM_NETWORK
    if _NUMBER.match(text):
        record = service.call("agent_of", token_id=text, network=network)
    elif _BADGE.match(text):
        try:
            record = service.call("agent_by_token_address", token_address=text, network=network)
        except service.RegistryError as error:
            # The service answers a string that is not a token address with an error, not with "no such agent".
            if "invalid" in str(error).lower() or "checksum" in str(error).lower():
                return None
            raise
    else:
        raise DirectoryError("An agent is looked up by its number or its badge.")
    return agent_from_record(record) if record else None


def look_up(reference: str) -> dict | None:
    """
    An agent and its card, for showing to an owner. None when the registry has no such agent.

    A card that cannot be read does not hide the agent: the agent is returned with the reason.
    """
    agent = find(reference)
    if agent is None:
        return None
    card, problem = None, None
    try:
        card = _cached(("card", agent.card_url, agent.card_hash), _CACHE_SECONDS, lambda: read_card(agent))
    except DirectoryError as error:
        problem = str(error)
    return {"agent": asdict(agent), "card": asdict(card) if card else None, "card_problem": problem}


def _listed(agents: list[Agent]) -> list[dict]:
    """Agents as a listing shows them, each with what its pinned card says when the card index has read it."""
    # Taken in here, not at the top: the card index is built on this module.
    from agent.concordium import card_index

    said: dict[str, dict] = {}
    try:
        said = card_index.said_by([agent.number for agent in agents])
    except Exception:
        # The index is a convenience on top of the registry. Without it the listing still stands.
        logger.warning("[directory] the card index could not be read", exc_info=True)
    return [{**asdict(agent), "name": said.get(agent.number, {}).get("name"), "description": said.get(agent.number, {}).get("description")} for agent in agents]


def listing(query: str = "", limit: int = 20) -> dict:
    """
    Agents in the registry: the newest active ones when `query` is empty, else those found by it.

    A query that is words is looked for in what agents' pinned cards say (the card index). When
    that finds nothing, and for a number or part of a card's address, Concordium's own search is
    asked. `searched` says which of the two answered. Cards are not fetched here: `look_up` reads
    one, and checks it against the chain again, when an agent is opened.
    """
    count = max(1, min(int(limit), MAX_LISTED))
    network = config.CONCORDIUM_NETWORK
    wanted = query.strip()

    def produce() -> dict:
        if wanted:
            if not _NUMBER.match(wanted):
                by_card = _by_card(wanted, count)
                if by_card:
                    return {"total": len(by_card), "agents": by_card, "searched": "cards"}
            found = service.call("search_agents", q=wanted, limit=count, network=network)
            agents = [agent_from_record(record) for record in found.get("agents") or []]
            return {"total": len(agents), "agents": _listed(agents), "searched": "registry"}
        # The registry lists agents oldest first. The newest are the last page, so the total is asked for first.
        total = int(service.call("list_agents", limit=1, status="Active", network=network).get("total") or 0)
        page = service.call("list_agents", limit=count, offset=max(total - count, 0), status="Active", network=network)
        newest_first = [agent_from_record(record) for record in reversed(page.get("agents") or [])]
        return {"total": total, "agents": _listed(newest_first), "searched": None}

    return _cached(("listing", network, wanted.lower(), count), _LISTING_CACHE_SECONDS, produce)


def _by_card(words: str, count: int) -> list[dict]:
    """Agents whose pinned card mentions these words, in the shape of a listing. Empty when the index cannot say."""
    from agent.concordium import card_index

    try:
        rows = card_index.search(words, count)
    except Exception:
        logger.warning("[directory] the card index could not be searched", exc_info=True)
        return []
    return [
        {
            "number": row["number"],
            # The index is filled from the registry's listing, which does not carry the badge. Opening the agent does.
            "badge": None,
            "owner_account": row["owner_account"],
            "card_url": row.get("card_url"),
            "card_hash": row.get("card_hash"),
            "status": row["status"],
            "registered_at": None,
            "name": row.get("name"),
            "description": row.get("description"),
        }
        for row in rows
    ]


def a2a_url_of(reference: str) -> str | None:
    """
    Where to send an A2A request for this agent. None unless the agent is active and its card,
    as pinned by its owner, names an address: an unpinned or changed card is not followed.
    """
    found = look_up(reference)
    if not found or found["agent"]["status"] != "Active":
        return None
    card = found["card"]
    return card["a2a_url"] if card and card["verified"] else None
