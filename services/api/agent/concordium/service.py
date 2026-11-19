"""
Client for Concordium's hosted registry service.

The service does two jobs for this backend. It reads the Key Registry (CIS-8) and the Agent
Registry (CIS-8004), and it builds each contract call as bytes ready to sign, so no Concordium
SDK is needed here. It never signs: the owner's account does that.

Its tools are reached over MCP (JSON-RPC over HTTP). The badge check also has a plain REST form.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

import httpx

import config

logger = logging.getLogger(__name__)

# A read of the chain through the service takes a second or two. This is long enough for a
# slow node and short enough that a request from the app does not hang.
TIMEOUT_SECONDS = 25.0

# A token address is base58: the digits and letters without 0, O, I and l.
_BASE58 = re.compile(r"^[1-9A-HJ-NP-Za-km-z]+$")


class RegistryError(RuntimeError):
    """The registry service could not be reached, or it answered with an error."""


def _base_url() -> str:
    return config.CONCORDIUM_REGISTRY_SERVICE.rstrip("/")


def _result_of(tool: str, raw: str) -> Any:
    """Unwrap one tool reply: an MCP envelope whose first content item is JSON text."""
    # The service may send its reply as a server-sent event: the JSON then follows "data:".
    line = next((entry for entry in raw.split("\n") if entry.startswith("data:")), None)
    try:
        envelope = json.loads(raw if line is None else line[len("data:"):])
    except json.JSONDecodeError as error:
        raise RegistryError(f"{tool}: the registry service did not answer with JSON") from error

    if envelope.get("error") is not None:
        raise RegistryError(f"{tool} failed: {envelope['error'].get('message', 'unknown error')}")
    result = envelope.get("result") or {}
    content = result.get("content") or []
    text = content[0].get("text") if content else None
    if not isinstance(text, str):
        raise RegistryError(f"{tool} returned no content")
    if result.get("isError") is True:
        raise RegistryError(f"{tool} failed: {text[:300]}")
    try:
        return json.loads(text)
    except json.JSONDecodeError as error:
        raise RegistryError(f"{tool}: the result is not JSON") from error


def call(tool: str, **arguments: Any) -> Any:
    """Call one tool of the registry service and return its JSON result (None for "not found")."""
    body = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": tool, "arguments": {"network": config.CONCORDIUM_NETWORK, **arguments}},
    }
    try:
        response = httpx.post(
            f"{_base_url()}/mcp",
            json=body,
            headers={"Accept": "application/json, text/event-stream"},
            timeout=TIMEOUT_SECONDS,
        )
    except httpx.HTTPError as error:
        raise RegistryError(f"{tool}: the registry service is unreachable ({type(error).__name__})") from error
    if response.status_code != 200:
        raise RegistryError(f"{tool}: the registry service answered {response.status_code}")
    return _result_of(tool, response.text)


def check_badge(badge: str) -> dict:
    """Run the service's full check of one badge: the agent on chain, its card and the hash."""
    # The badge goes into the URL path, so anything that is not base58 is refused here.
    if not _BASE58.match(badge):
        raise RegistryError("that is not a badge: a badge is a base58 token address")
    try:
        response = httpx.get(
            f"{_base_url()}/v1/check-badge/{badge}",
            params={"network": config.CONCORDIUM_NETWORK},
            timeout=TIMEOUT_SECONDS,
        )
    except httpx.HTTPError as error:
        raise RegistryError(f"check-badge: the registry service is unreachable ({type(error).__name__})") from error
    if response.status_code != 200:
        raise RegistryError(f"check-badge: the registry service answered {response.status_code}")
    try:
        return response.json()
    except json.JSONDecodeError as error:
        raise RegistryError("check-badge: the registry service did not answer with JSON") from error
