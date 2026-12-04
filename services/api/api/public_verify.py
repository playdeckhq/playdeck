"""
Public verification — anyone can check a persona's chain of proof, without signing in.

  GET /api/public/verify/{user_id}   every check, each with its outcome, its evidence and a link to repeat it

The checks, in the order the page shows them:

  vault         the sealed vault's attestation (services/vault_client.py)
  receipts      the newest anchored receipt, checked against Concordium (api/receipts.py)
  owner         the Agent Registry entry and the Key Registry binding (agent/concordium)
  card          the Agent Card's A2A v1.0 signature, on the card as anyone fetches it (agent/a2a/card_signature.py)
  registration  the ERC-8004 registration file, and that it names that card (agent/erc8004.py)

Each check passes, fails, or is not available. "Not available" means there was nothing to check
right now (the vault is stopped between demos, the owner has not registered yet) and is never
shown as a failure.

Only public facts leave this module: hashes, times, kinds, addresses and what the chain already
says. Never a receipt's words, a token, or anything from the persona's memory.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import threading
import time
from typing import Any, Callable

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

import config
from agent import erc8004
from agent.a2a import card, card_signature
from agent.concordium import gate, identity, registration, service
from api import receipts as receipts_api
from api.guards import public
from api.public_search import _client_ip, _rate_limited
from services import vault_client

router = APIRouter()
logger = logging.getLogger(__name__)

PASS, FAIL, UNAVAILABLE = "pass", "fail", "unavailable"

# A user id is a UUID in lower-case hex. Anything else is refused before it reaches the cache or the database.
_USER_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

# One answer per persona is kept this long: the button can be pressed again and again without
# asking the vault, the chain and the gateway each time.
_CACHE_SECONDS = 60.0
# Beyond this many personas the cache starts over, so random ids cannot grow it without bound.
_CACHE_LIMIT = 512
_cache: dict[str, tuple[float, dict]] = {}
_cache_lock = threading.Lock()

# A fresh run asks Phala's verifier, Concordium's registry service and the gateway. An anonymous
# caller gets this many fresh runs a minute; cached answers do not count.
_HITS: dict[str, tuple[float, int]] = {}
_WINDOW_SECONDS = 60.0
_MAX_FRESH_PER_WINDOW = 12

# Fetching the card and the registration file from their public address.
_FETCH_TIMEOUT_SECONDS = 15.0

# ccdexplorer.io serves one page per transaction for each network, and says plainly when a hash is not on chain.
_EXPLORER = "https://ccdexplorer.io/{network}/transaction/{transaction}"

_NAMES = {
    "vault": "Sealed vault",
    "receipts": "Receipts anchored on Concordium",
    "owner": "Verified owner on Concordium",
    "card": "Signed Agent Card",
    "registration": "ERC-8004 registration file",
}


# Who answers each check. Only the owner check is Concordium's own verdict; the others are Playdeck's
# servers reading public evidence, and the page says so next to each row.
_SOURCES = {
    "vault": "The vault's own attestation, verified by Phala against Intel's roots and by Playdeck against the published code hash",
    "receipts": "Playdeck's gateway, reading the anchoring transaction back from a Concordium node",
    "owner": "Concordium's registry service (badge check and Key Registry read)",
    "card": "Playdeck's server, checking the card's signature",
    "registration": "Playdeck's server, reading the ERC-8004 file",
}


def explorer_url(transaction: str, network: str | None = None) -> str:
    return _EXPLORER.format(network=network or config.CONCORDIUM_NETWORK, transaction=transaction)


# What a failed owner check says when the entry was revoked. The agent's public page (api/agent_public.py) tells a
# revoke from the other failures by this sentence, so both read it from here and cannot drift apart.
REVOKED_EVIDENCE = "The owner switched this agent off on Concordium."


def _result(check: str, status: str, evidence: str, *, details: dict | None = None, link: dict | None = None) -> dict:
    return {
        "id": check,
        "name": _NAMES[check],
        "status": status,
        "evidence": evidence,
        "details": details or {},
        # A url that starts with "/" is on this API; the page puts the API's address in front of it.
        "link": link,
        "checked_by": "server",
        "source": _SOURCES[check],
    }


def _short(value: str | None, keep: int = 10) -> str:
    if not value:
        return ""
    return value if len(value) <= keep * 2 else f"{value[:keep]}…{value[-4:]}"


def _fetch(url: str) -> httpx.Response:
    return httpx.get(url, timeout=_FETCH_TIMEOUT_SECONDS, headers={"Accept": "application/json"}, follow_redirects=True)


# ── The checks ───────────────────────────────────────────────────────


def _check_vault(_user_id: str) -> dict:
    status = vault_client.check()
    verifier = status.evidence.get("verifier") or {}
    details = {
        "trusted": status.trusted,
        "compose_hash": status.compose_hash,
        # Empty when this server does not pin the vault's code to one compose hash.
        "expected_compose_hash": config.VAULT_EXPECTED_COMPOSE_HASH or None,
        "verifier_verified": verifier.get("verified"),
        "tee": verifier.get("tee"),
        "measured_at": status.checked_at,
    }
    link = {"label": "Repeat the check", "url": "/api/vault/status"}
    if not status.configured:
        return _result("vault", UNAVAILABLE, "This server has no sealed vault set up.", details=details)
    if not status.reachable:
        return _result("vault", UNAVAILABLE, "The sealed vault is not running right now.", details=details, link=link)
    if not status.trusted:
        return _result("vault", FAIL, f"The vault did not pass: {status.problem or 'its check failed'}.", details=details, link=link)
    pinned = "matches the expected one" if config.VAULT_EXPECTED_COMPOSE_HASH else "is reported, not pinned"
    return _result(
        "vault",
        PASS,
        f"Intel-rooted quote verified by Phala; compose hash {_short(status.compose_hash)} {pinned}.",
        details=details,
        link=link,
    )


def _receipt_failure(answer: dict) -> str:
    if answer.get("on_chain") is False:
        return "The anchoring transaction does not carry this receipt's record."
    if answer.get("in_record") is False:
        return "The gateway's record no longer leads to the anchored hash."
    if answer.get("own_chain") is False:
        return "The owner's chain of receipts is broken before this one."
    return "This receipt could not be matched to its anchor on Concordium."


def _check_receipts(user_id: str) -> dict:
    try:
        listing = receipts_api._read(user_id)
    except gate.GateUnavailable as error:
        logger.warning("[verify] the gate did not answer for %s: %s", user_id, error)
        return _result("receipts", UNAVAILABLE, "The gateway that anchors receipts did not answer.")
    if not listing["available"]:
        return _result("receipts", UNAVAILABLE, "Receipts are not anchored on Concordium on this server.")
    newest = next(
        (r for r in listing["receipts"] if r.get("anchor") and receipts_api._HASH.match(r.get("hash") or "")),
        None,
    )
    if newest is None:
        return _result("receipts", UNAVAILABLE, "No receipt has been anchored on Concordium yet.")

    try:
        answer = receipts_api._check(user_id, newest["hash"])
    except gate.GateUnavailable as error:
        logger.warning("[verify] the gate did not check a receipt for %s: %s", user_id, error)
        return _result("receipts", UNAVAILABLE, "The gateway that anchors receipts did not answer.")

    transaction = answer.get("transaction") or newest["anchor"]
    details = {
        # Only what identifies the receipt. What it says stays with its owner.
        "hash": newest["hash"],
        "at": newest.get("at"),
        "kind": newest.get("kind"),
        "transaction": transaction,
        "in_record": answer.get("in_record"),
        "on_chain": answer.get("on_chain"),
        "own_chain": answer.get("own_chain"),
    }
    link = {"label": "See the transaction", "url": explorer_url(transaction)}
    if not answer.get("sound"):
        return _result("receipts", FAIL, _receipt_failure(answer), details=details, link=link)
    return _result(
        "receipts",
        PASS,
        f"Newest anchored receipt {_short(newest['hash'])} is carried by transaction {_short(transaction)}.",
        details=details,
        link=link,
    )


def _check_owner(user_id: str) -> dict:
    record = registration.load_record(user_id) or {}
    badge = record.get("badge")
    if not badge:
        return _result("owner", UNAVAILABLE, "This agent is not registered on Concordium yet.")

    network = config.CONCORDIUM_NETWORK
    link = {
        "label": "Run Concordium's badge check",
        "url": f"{config.CONCORDIUM_REGISTRY_SERVICE.rstrip('/')}/v1/check-badge/{badge}?network={network}",
    }
    try:
        verdict = service.check_badge(badge)
        bound = registration.read_chain(registration.key_of(user_id))
    except (service.RegistryError, registration.RegistrationError) as error:
        logger.warning("[verify] the registry could not be read for %s: %s", user_id, error)
        return _result("owner", UNAVAILABLE, "Concordium's registry service did not answer.", details={"badge": badge}, link=link)

    owner = (verdict.get("on_chain") or {}).get("owner_account")
    issues = [str(issue) for issue in (verdict.get("issues") or [])][:5]
    details = {
        "badge": badge,
        "agent_id": verdict.get("token_id"),
        "owner_account": owner,
        "key_namespace": record.get("key_namespace"),
        "key_address": record.get("key_address"),
        "key_bound_to": bound.owner,
        "badge_valid": verdict.get("badge_valid") is True,
        "issues": issues,
    }
    # The badge alone says an owner registered an agent. The binding says the key this persona signs
    # with belongs to that same owner, so the badge cannot be borrowed by another agent.
    key_bound = bound.owner is not None and bound.owner == owner and bound.badge == badge
    if bound.revoked:
        return _result("owner", FAIL, REVOKED_EVIDENCE, details=details, link=link)
    if verdict.get("badge_valid") is not True:
        return _result("owner", FAIL, f"Concordium's check did not pass: {issues[0] if issues else 'the badge is not valid'}.", details=details, link=link)
    if not key_bound:
        return _result("owner", FAIL, "The agent's key is not bound to the badge's owner in the Key Registry.", details=details, link=link)
    return _result(
        "owner",
        PASS,
        f"Agent {verdict.get('token_id')} is active, and its key is bound to owner {_short(owner)}.",
        details=details,
        link=link,
    )


def _fetched_json(check: str, url: str, what: str) -> tuple[Any, dict | None]:
    """The document at `url`, or the result that says why there is none."""
    try:
        response = _fetch(url)
    except httpx.HTTPError as error:
        logger.warning("[verify] %s could not be fetched from %s: %s", what, url, type(error).__name__)
        return None, _result(check, UNAVAILABLE, f"The {what} could not be fetched from its public address.")
    if response.status_code == 404:
        return None, _result(check, UNAVAILABLE, f"The {what} is not served at its public address yet.", link={"label": "Open the address", "url": url})
    if response.status_code != 200:
        return None, _result(check, UNAVAILABLE, f"The {what}'s address answered {response.status_code}.", link={"label": "Open the address", "url": url})
    try:
        return response.json(), None
    except ValueError:
        return None, _result(check, FAIL, f"The {what} at its public address is not JSON.", link={"label": "Open the address", "url": url})


def _v1_header(signed: dict) -> dict:
    """The protected header of the card's first signature, read only to show where its key is published."""
    first = (signed.get("signatures") or [{}])[0]
    protected = first.get("protected") if isinstance(first, dict) else None
    if not isinstance(protected, str):
        return {}
    try:
        header = json.loads(base64.urlsafe_b64decode(protected + "=" * (-len(protected) % 4)))
    except ValueError:
        return {}
    return header if isinstance(header, dict) else {}


def _check_card(user_id: str) -> dict:
    url = card.card_url(user_id)
    document, missing = _fetched_json("card", url, "Agent Card")
    if missing is not None:
        return missing
    link = {"label": "Open the card", "url": url}
    if not isinstance(document, dict):
        return _result("card", FAIL, "The Agent Card is not a JSON object.", link=link)

    jwks = card.build_persona_jwks(user_id) or {"keys": []}
    expected_key = next((key.get("kid") for key in jwks["keys"] if key.get("kid")), None)
    header = _v1_header(document)
    details = {"url": url, "key": expected_key, "jku": header.get("jku"), "algorithm": header.get("alg")}
    if expected_key is None:
        return _result("card", UNAVAILABLE, "This agent has no signing key published.", details=details, link=link)
    # Pinned to the persona's own key, so a card re-signed with any other key does not pass.
    if not card_signature.verify_card(document, expected_key):
        return _result("card", FAIL, "The card's signature does not match its contents or the agent's key.", details=details, link=link)
    return _result(
        "card",
        PASS,
        f"A2A v1.0 signature by the agent's key {_short(expected_key, 14)} holds over the card.",
        details=details,
        link=link,
    )


def _registration_url(user_id: str) -> str:
    # ERC-8004 names the file under the same /.well-known/ folder as the Agent Card (agent/erc8004.py).
    return card.card_url(user_id).removesuffix("agent-card.json") + "agent-registration.json"


def _check_registration(user_id: str) -> dict:
    url = _registration_url(user_id)
    document, missing = _fetched_json("registration", url, "registration file")
    if missing is not None:
        return missing
    link = {"label": "Open the file", "url": url}
    if not isinstance(document, dict):
        return _result("registration", FAIL, "The registration file is not a JSON object.", link=link)

    card_address = card.card_url(user_id)
    services = [entry for entry in document.get("services") or [] if isinstance(entry, dict)]
    names_card = any(entry.get("name") == "A2A" and entry.get("endpoint") == card_address for entry in services)
    on_chain = identity.of_user(user_id)
    expected_entry = None if on_chain is None or on_chain.revoked else {"agentId": on_chain.agent_id, "agentRegistry": on_chain.agent_registry}
    entries = [entry for entry in document.get("registrations") or [] if isinstance(entry, dict)]
    details = {
        "url": url,
        "type": document.get("type"),
        "a2a_endpoint": next((entry.get("endpoint") for entry in services if entry.get("name") == "A2A"), None),
        "registrations": [{"agentId": entry.get("agentId"), "agentRegistry": entry.get("agentRegistry")} for entry in entries],
    }
    if document.get("type") != erc8004.REGISTRATION_TYPE:
        return _result("registration", FAIL, "The file does not declare itself an ERC-8004 registration.", details=details, link=link)
    if not names_card:
        return _result("registration", FAIL, "The file does not name this agent's Agent Card as its A2A endpoint.", details=details, link=link)
    if expected_entry is not None and expected_entry not in details["registrations"]:
        return _result("registration", FAIL, "The file does not name the agent's entry in Concordium's Agent Registry.", details=details, link=link)
    on_registry = " and its Concordium registry entry" if expected_entry is not None else ""
    return _result("registration", PASS, f"Names the signed Agent Card as its A2A endpoint{on_registry}.", details=details, link=link)


_CHECKS: tuple[tuple[str, Callable[[str], dict]], ...] = (
    ("vault", _check_vault),
    ("receipts", _check_receipts),
    ("owner", _check_owner),
    ("card", _check_card),
    ("registration", _check_registration),
)


def _run(check: str, fn: Callable[[str], dict], user_id: str) -> dict:
    """One check. A fault in it is logged and shown as not available, so the other checks still answer."""
    try:
        return fn(user_id)
    except Exception:
        logger.exception("[verify] the %s check failed unexpectedly for %s", check, user_id)
        return _result(check, UNAVAILABLE, "This could not be checked right now.")


async def _verify(user_id: str) -> dict:
    results = await asyncio.gather(*(asyncio.to_thread(_run, check, fn, user_id) for check, fn in _CHECKS))
    return {
        "user_id": user_id,
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "network": config.CONCORDIUM_NETWORK,
        # Where the browser fetches the card to check its signature itself.
        "card_url": card.card_url(user_id),
        "checks": list(results),
    }


def _cached(user_id: str) -> dict | None:
    with _cache_lock:
        entry = _cache.get(user_id)
    if entry and time.monotonic() - entry[0] < _CACHE_SECONDS:
        return entry[1]
    return None


def _remember(user_id: str, answer: dict) -> None:
    with _cache_lock:
        if len(_cache) >= _CACHE_LIMIT:
            _cache.clear()
        _cache[user_id] = (time.monotonic(), answer)


@router.get("/verify/{user_id}")
@public
async def verify_persona(user_id: str, request: Request):
    """
    Public on purpose: the whole point is that a stranger can check a persona without trusting
    its owner or signing in. Every value returned is already public somewhere, and each check
    links to where it can be repeated without this server.
    """
    if not _USER_ID.match(user_id):
        raise HTTPException(status_code=404, detail="No agent here.")
    answer = _cached(user_id)
    if answer is None:
        if _rate_limited(_client_ip(request), _HITS, _WINDOW_SECONDS, _MAX_FRESH_PER_WINDOW):
            raise HTTPException(status_code=429, detail="Too many checks. Wait a minute and try again.")
        if await asyncio.to_thread(card.active_persona, user_id) is None:
            raise HTTPException(status_code=404, detail="No agent here.")
        answer = await _verify(user_id)
        _remember(user_id, answer)
    return JSONResponse(answer, headers={"Cache-Control": f"public, max-age={int(_CACHE_SECONDS)}"})
