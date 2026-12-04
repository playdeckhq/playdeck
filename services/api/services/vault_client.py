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

import base64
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
# What a person is told when the vault could not be reached. No error class in it: this text reaches the screen.
_NO_ANSWER = "the vault did not answer"


class VaultUnavailable(RuntimeError):
    """The vault is not configured, cannot be reached, or failed its check."""


class VaultWiped(VaultUnavailable):
    """The vault refused because the owner switched this persona off (HTTP 410). Nothing new may be sealed or opened for it."""


class VaultOutdated(VaultUnavailable):
    """The running vault has no such route yet: it was built before the route was added and awaits a redeploy."""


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
        # `problem` is shown to people as it is (the Spending page, a 503's detail), so it says what happened in plain
        # words. Which error it was is for whoever reads the log.
        logger.warning("[vault] no answer to the attestation check: %s: %s", type(error).__name__, error)
        return VaultStatus(configured=True, problem=_NO_ANSWER)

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
        logger.warning("[vault] no answer to %s %s: %s: %s", method, path, type(error).__name__, error)
        raise VaultUnavailable(_NO_ANSWER) from error
    if answer.status_code >= 400:
        detail = answer.json().get("detail") if answer.headers.get("content-type", "").startswith("application/json") else answer.text
        if answer.status_code == 410:
            raise VaultWiped(f"the vault refused: {detail}")
        # The framework's own answer for a path it has no route for; every vault refusal names its reason.
        if answer.status_code == 404 and detail == "Not Found":
            raise VaultOutdated(f"the vault has no {path} yet")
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


def memory_seal(persona: str, plaintext: bytes) -> bytes:
    """Seal bytes with the persona's own memory key, which is derived inside the vault and never leaves it."""
    answer = _call("POST", "/memory/seal", json={"persona": persona, "data": base64.b64encode(plaintext).decode()})
    return base64.b64decode(answer["data"])


def memory_open(persona: str, sealed: bytes) -> bytes:
    """Open what memory_seal sealed for this persona. VaultUnavailable when it does not open, or the persona was wiped."""
    answer = _call("POST", "/memory/open", json={"persona": persona, "data": base64.b64encode(sealed).decode()})
    return base64.b64decode(answer["data"])


def wallet(persona: str) -> dict:
    """The persona's Concordium wallet as the vault holds it: account, public key, passkeys. Nothing secret."""
    return _call("GET", f"/wallet/{persona}")


def wallet_address(persona: str) -> str | None:
    """The persona's own testnet account, or None until the owner has set one up."""
    return wallet(persona).get("account")


def wallet_bind(persona: str, account: str) -> dict:
    return _call("POST", "/wallet/bind", json={"persona": persona, "account": account})


def wallet_import(persona: str, account: str, sign_key: str, verify_key: str) -> dict:
    return _call("POST", "/wallet/import", json={"persona": persona, "account": account, "sign_key": sign_key, "verify_key": verify_key})


def wallet_add_passkey(persona: str, credential_id: str, public_key_der: bytes, rp_id: str, origins: list[str]) -> dict:
    return _call(
        "POST",
        "/wallet/passkey",
        json={"persona": persona, "credential_id": credential_id, "public_key": base64.b64encode(public_key_der).decode(), "rp_id": rp_id, "origins": origins},
    )


def wallet_limits(persona: str, no_tap_micro_ccd: int, *, tokens: dict[str, dict[str, int]] | None = None) -> dict:
    """
    The vault's own copy of the owner's limits: the CCD no-tap limit, and per token {"no_tap", "max_spend"} in the
    token's smallest unit. A token left out pays nothing from the vault.
    """
    return _call("POST", "/wallet/limits", json={"persona": persona, "no_tap_micro_ccd": no_tap_micro_ccd, "tokens": tokens or {}})


def wallet_sign(
    persona: str,
    *,
    spend_id: str,
    spend_hash: str,
    request: dict,
    assertion: dict | None,
    receipt_hash: str,
    sponsor: str,
    nonce: int,
    expiry: int,
) -> dict:
    """
    Have the vault sign one sponsored CCD transfer for an approved spend. The vault takes payee and amount
    from `request` (what the passkey signed), checks the passkey itself and refuses a spend it signed before.
    """
    return _call(
        "POST",
        "/wallet/sign",
        json={
            "persona": persona,
            "spend_id": spend_id,
            "spend_hash": spend_hash,
            "request": request,
            "assertion": assertion,
            "receipt_hash": receipt_hash,
            "transfer": {"sponsor": sponsor, "nonce": nonce, "expiry": expiry},
        },
    )


def wallet_agent_wallet_sign(persona: str, *, token_id: str, owner: str, message_hex: str) -> dict:
    """
    Have the persona's own account sign the CIS-8004 setAgentWallet message that names it as the agent's wallet.
    The vault signs only that 162-byte message, for this persona's account. VaultOutdated before its redeploy.
    """
    return _call("POST", "/wallet/agent-wallet-sign", json={"persona": persona, "token_id": token_id, "owner": owner, "message": message_hex})
