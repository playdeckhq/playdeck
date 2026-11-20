"""
The persona API's side of the sealed vault (services/vault/vault.py).

Before anything is trusted to the vault, this checks that the vault is the code we expect running
on real confidential hardware: it asks for a quote with a fresh nonce, has the quote verified
against Intel's roots, confirms the quote is bound to the vault's key and our nonce, and compares
the measured compose hash with the one this server was told to expect. The result is kept for a
while, so the check is not repeated on every call.

Settings: VAULT_URL, VAULT_API_SECRET, VAULT_EXPECTED_COMPOSE_HASH (optional, pins the code).
"""

from __future__ import annotations

import hashlib
import logging
import secrets
import time
from dataclasses import dataclass, field

import httpx

import config

logger = logging.getLogger(__name__)

# Phala Cloud checks a quote against Intel's collateral. The answer says whether the chain of
# signatures up to Intel holds; what the quote says about the app is checked here, by us.
VERIFY_URL = "https://cloud-api.phala.com/api/v1/attestations/verify"
# How long a passed check is believed before it is repeated.
_CHECK_TTL_SECONDS = 10 * 60
# A vault that did not answer is remembered for a minute. The VM is stopped between demos, and without this
# every page that shows the vault waited six seconds for the same "no answer". It can only delay trust after
# the vault comes back, never grant it: a remembered "no answer" is still "not trusted", and `force` asks again.
_UNREACHABLE_TTL_SECONDS = 60
_TIMEOUT = 20


class VaultUnavailable(RuntimeError):
    """The vault is not configured, cannot be reached, or failed its check."""


@dataclass
class VaultStatus:
    configured: bool
    reachable: bool = False
    fake: bool = False
    vault_key: str | None = None
    app_id: str | None = None
    compose_hash: str | None = None
    os_image_hash: str | None = None
    key_provider: str | None = None
    quote_verified: bool | None = None
    bound_to_key: bool | None = None
    code_matches: bool | None = None
    checked_at: str | None = None
    problem: str | None = None
    # Everything a third party needs to repeat the check without trusting this server.
    evidence: dict = field(default_factory=dict)

    @property
    def trusted(self) -> bool:
        return self.reachable and not self.fake and bool(self.quote_verified and self.bound_to_key and self.code_matches)

    def as_dict(self) -> dict:
        return {**self.__dict__, "trusted": self.trusted}


_cache: tuple[float, VaultStatus] | None = None


def configured() -> bool:
    return bool(config.VAULT_URL and config.VAULT_API_SECRET)


def _headers() -> dict:
    return {"X-Vault-Key": config.VAULT_API_SECRET}


def check(force: bool = False) -> VaultStatus:
    """The vault's state, from a fresh attestation when the last one is older than the ttl."""
    global _cache
    if not force and _cache:
        ttl = _CHECK_TTL_SECONDS if _cache[1].reachable else _UNREACHABLE_TTL_SECONDS
        if time.monotonic() - _cache[0] < ttl:
            return _cache[1]
    status = _check_now()
    _cache = (time.monotonic(), status)
    return status


def _check_now() -> VaultStatus:
    if not configured():
        return VaultStatus(configured=False, problem="VAULT_URL or VAULT_API_SECRET is not set")
    nonce = secrets.token_hex(16)
    try:
        answer = httpx.get(f"{config.VAULT_URL}/attestation", params={"nonce": nonce}, timeout=_TIMEOUT)
        answer.raise_for_status()
        att = answer.json()
    except (httpx.HTTPError, ValueError) as error:
        return VaultStatus(configured=True, problem=f"the vault did not answer: {type(error).__name__}")

    status = VaultStatus(
        configured=True,
        reachable=True,
        fake=bool(att.get("fake")),
        vault_key=att.get("vault_key"),
        app_id=att.get("app_id"),
        compose_hash=att.get("compose_hash"),
        os_image_hash=att.get("os_image_hash"),
        key_provider=att.get("key_provider"),
        checked_at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        evidence={"nonce": nonce, "report_data": att.get("report_data"), "quote": att.get("quote")},
    )
    if status.fake or not att.get("quote"):
        status.problem = "the vault is not running on confidential hardware"
        return status

    expected_report = hashlib.sha256(bytes.fromhex(status.vault_key or "") + bytes.fromhex(nonce)).hexdigest()
    status.bound_to_key = att.get("report_data") == expected_report
    status.code_matches = (
        True if not config.VAULT_EXPECTED_COMPOSE_HASH else status.compose_hash == config.VAULT_EXPECTED_COMPOSE_HASH
    )
    status.quote_verified, verdict = _verify_quote(att["quote"], expected_report)
    status.evidence["verifier"] = verdict
    if not status.quote_verified:
        status.problem = "the quote did not verify against Intel's roots"
    elif not status.bound_to_key:
        status.problem = "the quote is not bound to this vault's key and our nonce"
    elif not status.code_matches:
        status.problem = "the vault runs code other than the expected compose hash"
    return status


def _verify_quote(quote_hex: str, expected_report: str) -> tuple[bool, dict]:
    """Phala's verifier on the raw quote, and our own look at the report data it extracted."""
    try:
        answer = httpx.post(VERIFY_URL, json={"hex": quote_hex}, timeout=_TIMEOUT)
        answer.raise_for_status()
        result = answer.json()
    except (httpx.HTTPError, ValueError) as error:
        return False, {"error": f"verifier did not answer: {type(error).__name__}"}
    # The answer carries the parsed quote at the top level; older answers wrapped it in "result".
    quote = result.get("quote") or (result.get("result") or {}).get("quote") or {}
    body = quote.get("body") or {}
    verified = bool(quote.get("verified"))
    reported = str(body.get("reportdata") or body.get("report_data") or quote.get("report_data") or "").removeprefix("0x").lower()
    # The verifier parsed the quote itself; its report data must carry what the vault claimed.
    if not reported.startswith(expected_report):
        verified = False
    return verified, {
        "verified": quote.get("verified"),
        "tee": (quote.get("header") or {}).get("tee_type"),
        "proof_of_cloud": result.get("proof_of_cloud"),
        "checksum": result.get("checksum"),
        "report_data": reported or None,
    }


def _call(method: str, path: str, **kwargs) -> dict:
    status = check()
    if not status.trusted:
        raise VaultUnavailable(status.problem or "the vault did not pass its check")
    try:
        answer = httpx.request(method, f"{config.VAULT_URL}{path}", headers=_headers(), timeout=_TIMEOUT, **kwargs)
    except httpx.HTTPError as error:
        raise VaultUnavailable(f"the vault did not answer: {type(error).__name__}") from error
    if answer.status_code >= 400:
        detail = answer.json().get("detail") if answer.headers.get("content-type", "").startswith("application/json") else answer.text
        raise VaultUnavailable(f"the vault refused: {detail}")
    return answer.json()


def seal(persona: str, name: str, value: str, hosts: list[str]) -> dict:
    return _call("POST", "/seal", json={"persona": persona, "name": name, "value": value, "hosts": hosts})


def sealed(persona: str) -> list[dict]:
    return _call("GET", f"/sealed/{persona}")["tokens"]


def use(persona: str, name: str, method: str, url: str, headers: dict | None = None, body=None) -> dict:
    return _call("POST", "/use", json={"persona": persona, "name": name, "method": method, "url": url, "headers": headers or {}, "body": body})


def sign(persona: str, payload: dict) -> dict:
    return _call("POST", "/sign", json={"persona": persona, "payload": payload})


def set_rules(persona: str, *, max_spend_micro_ccd: int, allowed_apps: list[str], needs_approval: list[str]) -> dict:
    return _call("PUT", f"/rules/{persona}", json={"max_spend_micro_ccd": max_spend_micro_ccd, "allowed_apps": allowed_apps, "needs_approval": needs_approval})


def decide(persona: str, action: dict) -> dict:
    return _call("POST", "/decide", json={"persona": persona, "action": action})


def wipe(persona: str, reason: str) -> dict:
    return _call("POST", "/wipe", json={"persona": persona, "reason": reason})
