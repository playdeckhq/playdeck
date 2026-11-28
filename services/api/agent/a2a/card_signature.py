"""Agent Card signatures as A2A v1.0 defines them.

Spec: https://a2a-protocol.org/latest/specification/ §8.4 (Agent Card Signing), with the
field presence rules of §5.7 and the AgentCard message of spec/a2a.proto.

A signature is a JWS (RFC 7515) in the AgentCardSignature shape: `protected` and `signature`,
both base64url. The payload is the card canonicalized with JCS (RFC 8785) after the steps of
§8.4.1: `signatures` removed and fields that hold their default value left out. Personas sign
with their Ed25519 key, so `alg` is EdDSA (RFC 8037).

What is canonicalized is the card as a v1.0 reader holds it: only the fields spec/a2a.proto
defines. The reference SDK (a2a-python, a2a.utils.signing) verifies exactly that, after
parsing the card into its proto type, which drops every field the proto does not know. A
persona's card also carries v0.3 fields and `x-playdeck` for older peers; those sit outside
this signature and are covered by the card's second, older signature (card.py).
"""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any, Optional

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from agent.a2a.canonical import canonical_bytes
from agent.playdeck_identity import Keypair

ALGORITHM = "EdDSA"

# How each AgentCard field is read, following spec/a2a.proto. "str" and "strs" are copied as
# they are. "bool" is a plain proto3 bool, whose default (false) a v1.0 reader does not keep;
# "bool?" is declared `optional`, so an explicit false stays (§5.7). "json" is a Struct or a
# message this module does not take apart; it is copied as it is.
_INTERFACE = {"url": "str", "protocolBinding": "str", "tenant": "str", "protocolVersion": "str"}
_PROVIDER = {"url": "str", "organization": "str"}
_EXTENSION = {"uri": "str", "description": "str", "required": "bool", "params": "json"}
_CAPABILITIES = {
    "streaming": "bool?",
    "pushNotifications": "bool?",
    "extensions": [_EXTENSION],
    "extendedAgentCard": "bool?",
}
_SKILL = {
    "id": "str",
    "name": "str",
    "description": "str",
    "tags": "strs",
    "examples": "strs",
    "inputModes": "strs",
    "outputModes": "strs",
    "securityRequirements": "json",
}
_CARD = {
    "name": "str",
    "description": "str",
    "supportedInterfaces": [_INTERFACE],
    "provider": _PROVIDER,
    "version": "str",
    "documentationUrl": "str",
    "capabilities": _CAPABILITIES,
    "securitySchemes": "json",
    "securityRequirements": "json",
    "defaultInputModes": "strs",
    "defaultOutputModes": "strs",
    "skills": [_SKILL],
    "iconUrl": "str",
}


# A security scheme written in the v0.3 shape names its kind in `type`. A v1.0 reader holds it as
# the matching member of the SecurityScheme oneof (§4.5.1); a2a-python's card resolver maps it so
# (client/card_resolver.py, _handle_security_compatibility). The fields each member keeps are those
# of spec/a2a.proto; the reader drops the rest when it parses.
_LEGACY_SCHEMES = {
    "apiKey": ("apiKeySecurityScheme", ("description", "location", "name")),
    "http": ("httpAuthSecurityScheme", ("description", "scheme", "bearerFormat")),
    "oauth2": ("oauth2SecurityScheme", None),
    "openIdConnect": ("openIdConnectSecurityScheme", None),
    "mutualTLS": ("mtlsSecurityScheme", None),
}


def _security_schemes_as_read(schemes: Any) -> Any:
    """securitySchemes as a v1.0 reader holds them, with v0.3-shaped entries mapped to the v1.0 shape."""
    if not isinstance(schemes, dict):
        return schemes
    read: dict[str, Any] = {}
    for name, scheme in schemes.items():
        mapped = _LEGACY_SCHEMES.get(scheme.get("type")) if isinstance(scheme, dict) else None
        if mapped is None:
            read[name] = scheme
            continue
        member, fields = mapped
        inner = {key: value for key, value in scheme.items() if key != "type"}
        if member == "apiKeySecurityScheme" and "in" in inner:
            inner["location"] = inner.pop("in")
        read[name] = {member: inner if fields is None else {key: inner[key] for key in fields if key in inner}}
    return read


def signing_view(card: dict[str, Any]) -> dict[str, Any]:
    """The part of `card` a v1.0 signature covers (§8.4.1 steps 1 and 3)."""
    projected = _project(card, _CARD)
    if isinstance(projected, dict) and "securitySchemes" in projected:
        projected["securitySchemes"] = _security_schemes_as_read(projected["securitySchemes"])
    return _without_empty(projected) or {}


def sign_card(card: dict[str, Any], keypair: Keypair, *, jku: Optional[str] = None) -> dict[str, str]:
    """An AgentCardSignature over `card` by `keypair` (§8.4.2)."""
    header: dict[str, str] = {"alg": ALGORITHM, "typ": "JOSE", "kid": keypair.public_key_string}
    if jku:
        header["jku"] = jku
    protected = _b64url(canonical_bytes(header))
    payload = _b64url(canonical_bytes(signing_view(card)))
    signature = Ed25519PrivateKey.from_private_bytes(keypair.private_seed).sign(f"{protected}.{payload}".encode("ascii"))
    return {"protected": protected, "signature": _b64url(signature)}


def public_jwk(keypair: Keypair) -> dict[str, str]:
    """The persona's public key as an OKP JSON Web Key (RFC 8037 §2), for the card's `jku`."""
    return {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": _b64url(keypair.public_key_bytes),
        "kid": keypair.public_key_string,
        "alg": ALGORITHM,
        "use": "sig",
    }


def verify_card(card_json: Any, public_key: Optional[str] = None) -> bool:
    """True when at least one of the card's signatures is a valid v1.0 signature (§8.4.3).

    `card_json` is the card as text, bytes or an already parsed dict. `public_key`
    (`ed25519:<base64>`) pins the key the card must be signed with. Without it the key named by
    each signature's `kid` is used, which proves the card was not changed after that key signed
    it, not who holds the key: a caller that knows which agent it expects passes its key.
    """
    card = _parsed(card_json)
    if not isinstance(card, dict) or not isinstance(card.get("signatures"), list):
        return False
    try:
        payload = _b64url(canonical_bytes(signing_view(card)))
    except (TypeError, ValueError):
        # A card with no canonical form (a non-finite number, a non-string key) has no valid signature.
        return False
    return any(_verifies(signature, payload, public_key) for signature in card["signatures"])


def _verifies(signature: Any, payload: str, pinned_key: Optional[str]) -> bool:
    if not isinstance(signature, dict):
        return False
    protected, value = signature.get("protected"), signature.get("signature")
    if not isinstance(protected, str) or not isinstance(value, str):
        return False
    try:
        header = json.loads(_b64url_decode(protected))
        raw_signature = _b64url_decode(value)
        signing_input = f"{protected}.{payload}".encode("ascii")
    except (ValueError, binascii.Error):
        return False
    # Only EdDSA is accepted: taking the algorithm from the header would let a forged card
    # name a weaker one. `crit` names extensions (such as RFC 7797's unencoded payload) this
    # verifier does not implement, and RFC 7515 §4.1.11 requires rejecting those.
    if not isinstance(header, dict) or header.get("alg") != ALGORITHM or "crit" in header:
        return False
    key = pinned_key or header.get("kid")
    if not isinstance(key, str):
        return False
    try:
        Ed25519PublicKey.from_public_bytes(_public_key_bytes(key)).verify(raw_signature, signing_input)
    except (InvalidSignature, ValueError, binascii.Error):
        return False
    return True


def _project(value: Any, spec: Any) -> Any:
    if isinstance(spec, dict):
        if not isinstance(value, dict):
            return None
        return {name: _project(value[name], field) for name, field in spec.items() if name in value}
    if isinstance(spec, list):
        if not isinstance(value, list):
            return None
        return [_project(item, spec[0]) for item in value]
    if spec == "bool":
        return True if value is True else None
    if spec == "bool?":
        return value if isinstance(value, bool) else None
    return value


def _without_empty(value: Any) -> Any:
    """Drop None, empty strings, lists and objects, at every depth.

    A v1.0 reader holds no difference between an empty value and an absent one, and the
    reference SDK removes them before canonicalizing (a2a.utils.signing._clean_empty).
    """
    if isinstance(value, dict):
        kept = {key: inner for key, item in value.items() if (inner := _without_empty(item)) is not None}
        return kept or None
    if isinstance(value, list):
        kept_items = [inner for item in value if (inner := _without_empty(item)) is not None]
        return kept_items or None
    if value is None or value == "":
        return None
    return value


def _parsed(card_json: Any) -> Any:
    if isinstance(card_json, (str, bytes, bytearray)):
        try:
            return json.loads(card_json)
        except ValueError:
            return None
    return card_json


def _public_key_bytes(key: str) -> bytes:
    encoded = key[len("ed25519:"):] if key.startswith("ed25519:") else key
    return base64.b64decode(encoded, validate=True)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
