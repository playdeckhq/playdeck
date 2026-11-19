"""
Signing a persona's outgoing requests (ERC-8128).

When a persona calls another agent it proves who it is. The request carries an HTTP Message
Signature (RFC 9421) made with the persona's own key, in the form ERC-8128 gives it for
Ethereum keys, and it names the persona's badge. The receiving side checks the signature,
looks the badge up on Concordium and learns which accountable owner stands behind the call.
This is the caller's half of the gate in packages/gate.

The wire format is that of the reference library @slicekit/erc8128 0.4.1, which the gate
verifies with. tests/test_request_proof.py holds requests signed by that library and checks
that this module produces the same bytes.
"""

from __future__ import annotations

import base64
import hashlib
import os
import time
from dataclasses import dataclass
from typing import Mapping
from urllib.parse import urlsplit

from agent.concordium import registration
from agent.concordium.keys import PersonaKey

BADGE_HEADER = "Agent-Badge"

# The name the reference library gives its signature, and the tag that marks it as ERC-8128.
_LABEL = "request"
_TAG = "erc8128"
# How long a signature stays valid. The gate accepts up to five minutes; one is enough for a
# request that is sent at once, and leaves a stolen copy little time.
VALIDITY_SECONDS = 60
# 16 random bytes: enough that two requests never share a nonce, which is what lets the
# receiving side refuse a request it has already seen.
_NONCE_BYTES = 16
_DEFAULT_PORTS = {"http": 80, "https": 443}


def content_digest(body: bytes) -> str:
    """The Content-Digest header for a body (RFC 9530): its SHA-256, base64, between colons."""
    return f"sha-256=:{base64.b64encode(hashlib.sha256(body).digest()).decode()}:"


def _chain_id(namespace: str) -> int:
    family, _, reference = namespace.partition(":")
    if family != "eip155" or not reference.isdigit():
        raise ValueError(f"ERC-8128 signs with Ethereum keys; {namespace} is not an eip155 chain")
    return int(reference)


def _authority(scheme: str, host: str, port: int | None) -> str:
    """Host and port as the signature covers them: lower case, the port left out when it is the default."""
    if port is None or port == _DEFAULT_PORTS.get(scheme):
        return host
    return f"{host}:{port}"


def _covered(url: str, method: str, headers: Mapping[str, str], body: bytes) -> list[tuple[str, str]]:
    """The parts of the request the signature covers, in the order the reference library lists them."""
    parts = urlsplit(url)
    if parts.scheme not in _DEFAULT_PORTS or not parts.hostname:
        raise ValueError(f"cannot sign a request to {url!r}: it is not an absolute http(s) address")
    lower = {name.lower(): value.strip() for name, value in headers.items()}

    covered = [
        ("@scheme", parts.scheme),
        ("@authority", _authority(parts.scheme, parts.hostname, parts.port)),
        ("@method", method.upper()),
        ("@path", parts.path or "/"),
        # A request with no query is signed as "?", so one cannot be added on the way.
        ("@query", f"?{parts.query}"),
    ]
    # The digest ties the signature to the body. An empty body has none.
    if body:
        covered.append(("content-digest", content_digest(body)))
    if "content-type" in lower:
        covered.append(("content-type", lower["content-type"]))
    return covered


@dataclass(frozen=True)
class RequestProof:
    """Signs requests as one persona: its key, and the badge that key answers to."""

    key: PersonaKey
    badge: str

    def headers(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: bytes = b"",
        *,
        created: int | None = None,
        nonce: str | None = None,
    ) -> dict[str, str]:
        """
        The headers to add to a request so the receiving side can check who sent it.

        `headers` are the request's own headers and `body` the exact bytes that will be sent.
        `created` and `nonce` exist for test vectors; leave them out and they are set here.
        """
        chain_id = _chain_id(self.key.namespace)
        issued = int(time.time()) if created is None else created
        once = nonce or base64.urlsafe_b64encode(os.urandom(_NONCE_BYTES)).rstrip(b"=").decode()

        covered = _covered(url, method, headers, body)
        names = " ".join(f'"{name}"' for name, _ in covered)
        params = (
            f"({names});created={issued};expires={issued + VALIDITY_SECONDS};"
            f'nonce="{once}";keyid="eip155:{chain_id}:{self.key.address.lower()}";tag="{_TAG}"'
        )
        # The signature base of RFC 9421: one line per covered part, then the parameters. The
        # signature is over exactly these bytes, so the receiving side rebuilds them the same way.
        lines = [f'"{name}": {value}' for name, value in covered]
        lines.append(f'"@signature-params": {params}')
        signature = bytes.fromhex(self.key.sign_personal("\n".join(lines).encode()))

        signed = {
            BADGE_HEADER: self.badge,
            "Signature-Input": f"{_LABEL}={params}",
            "Signature": f"{_LABEL}=:{base64.b64encode(signature).decode()}:",
        }
        if body:
            signed["Content-Digest"] = content_digest(body)
        return signed


def for_persona(user_id: str) -> RequestProof | None:
    """
    What this user's persona signs its outgoing requests with, or None while it has no badge.

    A persona with no badge has nothing to prove: its key is not bound to an owner yet, so a
    signature would lead nowhere. It can still call agents that ask for no proof.
    """
    record = registration.load_record(user_id)
    if not record or not record.get("badge") or record.get("status") == "revoked":
        return None
    return RequestProof(key=registration.key_of(user_id), badge=record["badge"])
