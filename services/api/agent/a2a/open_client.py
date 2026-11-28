"""
Reaching any A2A agent from its card, not only another Playdeck persona.

Spec: https://a2a-protocol.org/latest/specification/ (v1.0), with the v0.3 shapes most listed
agents still speak. A card is read from `/.well-known/agent-card.json` (§8.2), or the older
`/.well-known/agent.json`; the endpoint and protocol version come from `supportedInterfaces`
(v1.0) or `url` and `protocolVersion` (v0.3). Only the JSON-RPC binding is spoken.

Every address here comes from outside: a card URL an owner pasted, or an endpoint a stranger's
card names. So each request is held to the same rules before anything is sent:
  - https only, and no user name or password in the address;
  - the host must resolve only to public addresses (no loopback, private, link-local, shared
    or reserved ranges), so a card cannot point the persona at this server's own network;
  - the connection is made to the address that was checked, with the TLS name still checked
    against the host, so a second DNS answer cannot swap in a private address;
  - redirects are followed only for reading a card, at most twice, and each hop is checked again;
  - a time limit on every request, and a size limit on every answer.

What another agent answers is its own words. Nothing here treats it as an instruction.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import re
import socket
import uuid
from dataclasses import dataclass, field, replace
from typing import Any, Optional
from urllib.parse import SplitResult, urljoin, urlsplit, urlunsplit

import httpx

from agent.a2a.card_signature import verify_card

logger = logging.getLogger(__name__)

CARD_PATHS = ("/.well-known/agent-card.json", "/.well-known/agent.json")
# A card is a few kilobytes. A quarter of a megabyte is room for a large skill list, not for a trap.
MAX_CARD_BYTES = 256 * 1024
# An agent's answer is text and a little JSON.
MAX_REPLY_BYTES = 1024 * 1024
# What of an answer is kept and shown: enough for any real reply, short enough for a receipt line's neighbours.
MAX_REPLY_TEXT = 4000
CARD_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
# Agents that answer synchronously take seconds; the registry measured 1.5 s on average.
SEND_TIMEOUT = httpx.Timeout(60.0, connect=5.0)
MAX_REDIRECTS = 2
_REDIRECTS = frozenset({301, 302, 303, 307, 308})

# Matches "Major.Minor" with an optional patch, as A2A versions are written (§3.6).
_VERSION = re.compile(r"^\s*(\d+)\.(\d+)(?:\.\d+)?\s*$")

# Set only by tests, to answer requests without a network.
_transport: Optional[httpx.AsyncBaseTransport] = None


class OpenA2AError(RuntimeError):
    """A card could not be read or an agent could not be reached. `code` says which rule or step failed."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class AgentCardInfo:
    card_url: str
    name: str
    description: str
    endpoint: str
    # "1.0" or "0.3": the version this client will speak to the endpoint.
    version: str
    # The card carries a v1.0 signature that holds for the key it names. That proves the card was
    # not changed after that key signed it, not who holds the key.
    signed: bool
    # The card asks callers to authenticate.
    requires_auth: bool
    # A Playdeck persona's card. Those are reached over the signed Playdeck path instead.
    playdeck: bool
    raw: dict[str, Any] = field(repr=False, default_factory=dict)
    # SHA-256 of the card's bytes as they were read, for a receipt to name the card it relied on.
    sha256: Optional[str] = None


@dataclass(frozen=True)
class AgentReply:
    state: str
    text: str
    task_id: Optional[str]
    context_id: Optional[str]
    # The metadata the agent attached to its task or reply, merged; the receipt extension sits here.
    metadata: dict[str, Any]
    # SHA-256 of the request body as sent and of the answer as received, so a receipt proves both.
    request_sha256: Optional[str] = None
    response_sha256: Optional[str] = None


def _is_public(address: str) -> bool:
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    # is_global leaves out loopback, private, link-local, shared (100.64/10), reserved and unspecified.
    return ip.is_global and not ip.is_multicast


def checked_url(url: str) -> SplitResult:
    """The address split into its parts, when it is one this client reaches: https, a host, no user or password."""
    try:
        parts = urlsplit(url.strip())
        port = parts.port
    except ValueError as error:
        raise OpenA2AError("bad_address", "That is not a web address.") from error
    if parts.scheme != "https":
        raise OpenA2AError("not_https", "Only https addresses can be reached.")
    if not parts.hostname or parts.username is not None or parts.password is not None:
        raise OpenA2AError("bad_address", "That is not a web address an agent can be reached at.")
    if port is not None and not 0 < port < 65536:
        raise OpenA2AError("bad_address", "That address names no valid port.")
    return parts


async def public_address(host: str, port: int) -> str:
    """One public address of the host. Refuses a host with any non-public address among its answers."""
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        if not _is_public(host):
            raise OpenA2AError("blocked_address", "That address is not on the public internet.")
        return host
    try:
        answers = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as error:
        raise OpenA2AError("unreachable", f"{host} could not be found.") from error
    addresses = list(dict.fromkeys(str(answer[4][0]) for answer in answers))
    if not addresses:
        raise OpenA2AError("unreachable", f"{host} could not be found.")
    # One private answer among public ones is how a rebinding attack starts. All must be public.
    if not all(_is_public(address) for address in addresses):
        raise OpenA2AError("blocked_address", f"{host} points at an address that is not on the public internet.")
    return addresses[0]


async def _request(
    method: str,
    url: str,
    *,
    max_bytes: int,
    timeout: httpx.Timeout,
    headers: Optional[dict[str, str]] = None,
    content: Optional[bytes] = None,
) -> tuple[int, bytes, str]:
    """One request under the rules above. Returns the status, the body and the final address."""
    for _hop in range(MAX_REDIRECTS + 1):
        parts = checked_url(url)
        host = parts.hostname or ""
        port = parts.port or 443
        address = await public_address(host, port)
        netloc = f"[{address}]:{port}" if ":" in address else f"{address}:{port}"
        pinned = urlunsplit(parts._replace(netloc=netloc))
        sent_headers = {**(headers or {}), "Host": parts.netloc.rsplit("@", 1)[-1]}
        try:
            async with httpx.AsyncClient(timeout=timeout, follow_redirects=False, trust_env=False, transport=_transport) as client:
                async with client.stream(
                    method, pinned, headers=sent_headers, content=content, extensions={"sni_hostname": host}
                ) as response:
                    if response.status_code in _REDIRECTS and method == "GET":
                        location = response.headers.get("location")
                        if not location:
                            raise OpenA2AError("bad_reply", f"{host} redirected without saying where.")
                        url = urljoin(url, location)
                        continue
                    declared = response.headers.get("content-length")
                    if declared is not None and declared.isdigit() and int(declared) > max_bytes:
                        raise OpenA2AError("too_large", f"{host} sent more than this persona reads.")
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        body.extend(chunk)
                        if len(body) > max_bytes:
                            raise OpenA2AError("too_large", f"{host} sent more than this persona reads.")
                    return response.status_code, bytes(body), url
        except httpx.TimeoutException as error:
            raise OpenA2AError("timeout", f"{host} did not answer in time.") from error
        except httpx.HTTPError as error:
            raise OpenA2AError("unreachable", f"{host} could not be reached ({type(error).__name__}).") from error
    raise OpenA2AError("bad_reply", "Too many redirects.")


def card_addresses(given: str) -> list[str]:
    """
    Where to look for a card, from what an owner pasted: a card's own address, or a site or
    agent address, under which the well-known paths are tried in order.
    """
    text = given.strip()
    if "://" not in text:
        text = f"https://{text}"
    parts = checked_url(text)
    if parts.path.endswith(".json"):
        return [urlunsplit(parts._replace(query="", fragment=""))]
    origin = urlunsplit((parts.scheme, parts.netloc, "", "", ""))
    base = parts.path.rstrip("/")
    # An ERC-8004 registration names an A2A endpoint that answers a GET with its card, at any path, so a path that
    # was given is read as it is first.
    given_itself = [urlunsplit(parts._replace(fragment=""))] if base else []
    tried = [f"{origin}{base}{path}" for path in CARD_PATHS] if base else []
    return list(dict.fromkeys([*given_itself, *tried, *(f"{origin}{path}" for path in CARD_PATHS)]))


def _version(value: Any) -> Optional[str]:
    match = _VERSION.match(value) if isinstance(value, str) else None
    return f"{int(match.group(1))}.{int(match.group(2))}" if match else None


def _endpoint(card: dict[str, Any]) -> tuple[str, str]:
    """The JSON-RPC endpoint and the version to speak there: v1.0 where offered, else v0.3."""
    offered: dict[str, str] = {}
    interfaces = card.get("supportedInterfaces")
    if isinstance(interfaces, list):
        for interface in interfaces:
            if not isinstance(interface, dict) or str(interface.get("protocolBinding", "")).upper() != "JSONRPC":
                continue
            version, url = _version(interface.get("protocolVersion")), interface.get("url")
            if version in ("1.0", "0.3") and isinstance(url, str) and version not in offered:
                offered[version] = url
    url = card.get("url")
    transport = str(card.get("preferredTransport") or "JSONRPC").upper()
    if isinstance(url, str) and transport == "JSONRPC" and "0.3" not in offered:
        offered["0.3"] = url
    for version in ("1.0", "0.3"):
        if version in offered:
            checked_url(offered[version])
            return offered[version], version
    raise OpenA2AError("no_endpoint", "The card names no JSON-RPC endpoint this persona can speak to.")


def parse_card(card_url: str, card: Any) -> AgentCardInfo:
    if not isinstance(card, dict) or not isinstance(card.get("name"), str) or not card["name"].strip():
        raise OpenA2AError("not_a_card", "That address does not hold an A2A agent card.")
    endpoint, version = _endpoint(card)
    signatures = card.get("signatures")
    return AgentCardInfo(
        card_url=card_url,
        name=" ".join(card["name"].split())[:120],
        description=str(card.get("description") or "")[:500],
        endpoint=endpoint,
        version=version,
        signed=isinstance(signatures, list) and len(signatures) > 0 and verify_card(card),
        requires_auth=bool(card.get("securityRequirements") or card.get("security")),
        playdeck=isinstance(card.get("x-playdeck"), dict),
        raw=card,
    )


async def fetch_card(given: str) -> AgentCardInfo:
    """Read and parse the agent card behind an address. Raises OpenA2AError."""
    last: Optional[OpenA2AError] = None
    for address in card_addresses(given):
        try:
            status, body, final = await _request(
                "GET", address, max_bytes=MAX_CARD_BYTES, timeout=CARD_TIMEOUT, headers={"Accept": "application/json"}
            )
        except OpenA2AError as error:
            # An address that breaks a rule is refused outright: trying the next path would not change the host.
            if error.code in ("blocked_address", "not_https", "bad_address"):
                raise
            last = error
            continue
        if status != 200:
            last = OpenA2AError("not_a_card", f"No agent card at {address} (it answered {status}).")
            continue
        try:
            card = json.loads(body)
        except (json.JSONDecodeError, UnicodeDecodeError):
            last = OpenA2AError("not_a_card", f"{address} does not hold JSON.")
            continue
        try:
            parsed = parse_card(final, card)
        except OpenA2AError as error:
            # An endpoint can answer a GET with JSON that is not its card; the well-known paths may still hold it.
            if error.code != "not_a_card":
                raise
            last = error
            continue
        return replace(parsed, sha256=hashlib.sha256(body).hexdigest())
    raise last or OpenA2AError("not_a_card", "No agent card was found there.")


def _text_of(parts: Any) -> list[str]:
    texts: list[str] = []
    for part in parts if isinstance(parts, list) else []:
        if isinstance(part, dict) and isinstance(part.get("text"), str):
            texts.append(part["text"])
    return texts


def _reply_of(result: Any, version: str) -> AgentReply:
    """The agent's answer as one shape, whichever version and whether a Task or a Message came back."""
    if version == "1.0" and isinstance(result, dict) and len(result) == 1 and ("task" in result or "message" in result):
        result = result.get("task") or result.get("message")
    if not isinstance(result, dict):
        raise OpenA2AError("bad_reply", "The agent answered with something that is neither a task nor a message.")

    metadata: dict[str, Any] = {}
    texts: list[str] = []
    is_message = "parts" in result and "status" not in result
    if is_message:
        texts = _text_of(result.get("parts"))
        metadata.update(result.get("metadata") or {})
        state = "completed"
    else:
        status = result.get("status") if isinstance(result.get("status"), dict) else {}
        raw_state = str(status.get("state") or "unknown")
        state = raw_state.removeprefix("TASK_STATE_").lower().replace("_", "-")
        message = status.get("message")
        if isinstance(message, dict):
            texts.extend(_text_of(message.get("parts")))
            metadata.update(message.get("metadata") or {})
        for artifact in result.get("artifacts") or []:
            if isinstance(artifact, dict):
                texts.extend(text for text in _text_of(artifact.get("parts")) if text not in texts)
                metadata.update(artifact.get("metadata") or {})
        metadata.update(result.get("metadata") or {})

    text = "\n".join(text.strip() for text in texts if text.strip())
    return AgentReply(
        state=state,
        text=text[:MAX_REPLY_TEXT],
        task_id=result.get("taskId") if is_message else result.get("id"),
        context_id=result.get("contextId"),
        metadata=metadata,
    )


def build_message(text: str, version: str, *, context_id: Optional[str], metadata: dict[str, Any], extensions: list[str]) -> dict[str, Any]:
    message: dict[str, Any] = {"messageId": str(uuid.uuid4()), "metadata": metadata, "extensions": extensions}
    if version == "1.0":
        message.update({"role": "ROLE_USER", "parts": [{"text": text}]})
    else:
        message.update({"kind": "message", "role": "user", "parts": [{"kind": "text", "text": text}]})
    if context_id:
        message["contextId"] = context_id
    return message


async def send_message(
    card: AgentCardInfo,
    text: str,
    *,
    metadata: dict[str, Any],
    extensions: list[str],
    context_id: Optional[str] = None,
    bearer: Optional[str] = None,
) -> AgentReply:
    """Send one text message and wait for the answer (blocking send). Raises OpenA2AError."""
    message = build_message(text, card.version, context_id=context_id, metadata=metadata, extensions=extensions)
    if card.version == "1.0":
        body = {"jsonrpc": "2.0", "id": str(uuid.uuid4()), "method": "SendMessage", "params": {"message": message}}
    else:
        body = {"jsonrpc": "2.0", "id": str(uuid.uuid4()), "method": "message/send", "params": {"message": message, "configuration": {"blocking": True}}}
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "A2A-Version": card.version,
        # §3.2.6: the extensions this message carries data for.
        "A2A-Extensions": ",".join(extensions),
    }
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"

    request = json.dumps(body).encode("utf-8")
    status, raw, _ = await _request("POST", card.endpoint, max_bytes=MAX_REPLY_BYTES, timeout=SEND_TIMEOUT, headers=headers, content=request)
    if status == 402:
        raise OpenA2AError("payment_required", f"{card.name} asks to be paid before it answers. Nothing was paid.")
    if status in (401, 403):
        raise OpenA2AError("unauthorized", f"{card.name} wants a token this persona does not have (it answered {status}).")
    if status == 429:
        raise OpenA2AError("rate_limited", f"{card.name} is taking no more messages for now.")
    if not 200 <= status < 300:
        raise OpenA2AError("remote_error", f"{card.name} answered {status}.")
    try:
        envelope = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise OpenA2AError("bad_reply", f"{card.name} did not answer with JSON.") from error
    if not isinstance(envelope, dict):
        raise OpenA2AError("bad_reply", f"{card.name} did not answer with JSON-RPC.")
    if isinstance(envelope.get("error"), dict):
        said = str(envelope["error"].get("message") or "an error")[:200]
        raise OpenA2AError("refused", f"{card.name} said: {said}")
    reply = _reply_of(envelope.get("result"), card.version)
    return replace(reply, request_sha256=hashlib.sha256(request).hexdigest(), response_sha256=hashlib.sha256(raw).hexdigest())
