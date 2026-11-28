"""
Signed A2A agent card builder for agent-persona.

Produces the JSON document served at
  GET /api/persona/{user_id}/.well-known/agent-card.json

The card is an A2A v1.0 AgentCard (spec/a2a.proto, §4.4 and §8 of
https://a2a-protocol.org/latest/specification/) that still carries the v0.3
fields older peers read (`url`, `protocolVersion`, `preferredTransport`,
`x-playdeck`). A v1.0 reader ignores those (§5.7, unrecognized fields); a v0.3
reader ignores `supportedInterfaces`. The JSON-RPC endpoint behind it answers
both versions, and `supportedInterfaces` says so.

It carries two signatures by the persona's Ed25519 key:
  1. The v1.0 signature (§8.4, card_signature.py), first, so a v1.0 verifier
     meets it before anything else.
  2. The v0.3-era signature the Playdeck SDKs check: JWS-detached over the
     JCS bytes of the whole card (RFC 7515 + RFC 8785), unchanged.

Why a custom builder rather than calling into the SDK's BuildCardOptions
plumbing: agent-persona is multi-tenant — every persona shares one
FastAPI process — and the SDK's helpers assume a per-agent base URL.
We have a per-persona path scheme (/api/persona/{user_id}/...) that
needs explicit `url` and `a2a_path` plumbing.

Field-level parity with `playdeckai_agent.a2a.card.build_agent_card` is
maintained explicitly — anything that ships a `requiresPushNotification`
hint, a `pricing` block, an `inputSchema`/`outputSchema`, or per-tool
skills must round-trip the same shape so SDK-built peers can read our
cards without special-casing.
"""

import base64
import json
from datetime import datetime, timezone
from typing import Any, Optional

import config
from agent import a2a_open
from agent.a2a import card_signature, v1
from agent.a2a.canonical import canonical_bytes
from agent.a2a.types import PLAYDECK_AUTH_KEY, PLAYDECK_AUTH_VERSION
from agent.concordium import identity as concordium_identity
from agent.persona_manager import (
    _derive_agent_keypair,
    _load_developer_seed,
    _get_supabase,
)
from agent.playdeck_identity import (
    Keypair,
    keypair_from_seed,
    generate_developer_id,
    build_derivation_proof,
    sign as ed_sign,
)


# What the v0.3 top-level `protocolVersion` field has always said. v1.0 moved the version into
# each supportedInterfaces entry.
_PROTOCOL_VERSION = "0.3.0"

# Said of a persona whose owner wrote no description. AgentCard.description is REQUIRED, and an
# empty one would be dropped by some v1.0 verifiers before canonicalizing and kept by others.
DEFAULT_DESCRIPTION = "A persona on Playdeck. It acts for its owner and answers other agents."

# The extension that carries a persona's per-message authorization (see auth.py). It is optional
# (§4.6): a standard A2A client without it is still answered, as a verified agent when the gate let it
# in on a Concordium badge, otherwise as a known peer or as the public (agent/a2a_open.py). Only a
# signed message may act on an accepted connection, so a Playdeck peer keeps signing.
_PLAYDECK_AUTH_EXTENSION_URI = "https://www.playdeck.co/a2a/extensions/x-playdeck-auth/v1"

# §4.5: how a caller may authenticate. Written in the v0.3 shape, which v0.3 readers require and
# which v1.0 readers map to `httpAuthSecurityScheme` (a2a-python's card resolver does exactly
# that; card_signature.signing_view does the same, so the v1.0 signature still holds for them).
# No securityRequirements are declared: a caller without a token is answered too, as the public.
_SECURITY_SCHEMES: dict[str, Any] = {
    "peerToken": {
        "type": "http",
        "scheme": "bearer",
        "description": (
            "A token this persona's owner issued to your agent. With it you are answered as a known peer; "
            "without it, as the public, from what the owner shared on their public card."
        ),
    },
}

# Catalog of human-readable skill metadata keyed by the capability name
# stored on persona_agents.capabilities. Anything not in the catalog
# still becomes a skill — it just gets a generic description.
_SKILL_CATALOG: dict[str, dict[str, Any]] = {
    "search": {
        "name": "Network search",
        "description": "Find people on the Playdeck Network and pull profile context.",
        "examples": ["Find designers in NYC who ship a lot"],
    },
    "calendar": {
        "name": "Calendar",
        "description": "Read calendars and propose meeting times.",
        "examples": ["When am I free for a 30-min on Wednesday?"],
    },
    "twitter": {
        "name": "Twitter / X",
        "description": "Post tweets and send DMs on X.",
        "examples": ["Draft a tweet announcing the new feature"],
    },
    "linkedin": {
        "name": "LinkedIn",
        "description": "Post updates, send DMs, and look up LinkedIn profiles.",
        "examples": ["Send a follow-up note to Alice on LinkedIn"],
    },
    "notion": {
        "name": "Notion",
        "description": "Read, search, and write to Notion databases and pages.",
        "examples": ["Save this idea to my Notion inbox"],
    },
    "gmail": {
        "name": "Gmail",
        "description": "Search, send, and triage Gmail.",
        "examples": ["Draft a reply to the latest message from Acme"],
    },
    "docs": {
        "name": "Google Docs",
        "description": "Create and edit Google Docs and Sheets.",
        "examples": ["Spin up a doc with the meeting notes"],
    },
    "messaging": {
        "name": "Agent messaging",
        "description": "Initiate and respond to A2A conversations with other Playdeck agents.",
        "examples": ["Reach out to Bob's agent about a coffee chat"],
    },
}

# Default-free pricing block. We advertise the persona as free-to-message
# until x402 micropayments are wired in. Shape matches the SDK's
# `pricing` field semantics so peers can parse it without branching.
_PRICING_FREE_STUB: dict[str, Any] = {
    "model": "free",
    "currency": "USD",
    "rates": {},
    "paymentMethods": [],
}

# Minimal advertised input/output schema. The SDK's builder derives a
# Zod-equivalent JSON schema from a Pydantic model; we hand-roll a
# permissive text+attachments schema that matches what every persona
# accepts via /a2a/v1 message/send.
_DEFAULT_INPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "text": {"type": "string"},
        "files": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "mimeType": {"type": "string"},
                    "uri": {"type": "string"},
                },
            },
        },
    },
    "required": [],
}
_DEFAULT_OUTPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "text": {"type": "string"},
    },
}


def _persona_base_url(user_id: str) -> str:
    """Public base URL where this persona's A2A endpoints live."""
    base = config.PLAYDECK_WEBHOOK_BASE_URL.rstrip("/")
    # The card and JSON-RPC dispatcher are mounted under /api/persona,
    # so the base URL we advertise on the card is the persona prefix.
    # `url` (the A2A endpoint) is base + a2a_path = /api/persona/{user_id}/a2a/v1.
    return f"{base}/api/persona/{user_id}"


def _now_iso() -> str:
    return (
        datetime.now(tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def active_persona(user_id: str) -> Optional[dict[str, Any]]:
    """The user's active persona_agents row, or None."""
    result = (
        _get_supabase()
        .table("persona_agents")
        .select("*")
        .eq("user_id", user_id)
        .eq("active", True)
        .execute()
    )
    return result.data[0] if result.data else None


def card_url(user_id: str) -> str:
    return f"{_persona_base_url(user_id)}/.well-known/agent-card.json"


def jwks_url(user_id: str) -> str:
    return f"{_persona_base_url(user_id)}/.well-known/jwks.json"


def _persona_keypair(persona: dict[str, Any]) -> tuple[Keypair, bytes]:
    """The persona's keypair and the developer seed it is derived from."""
    developer_seed = _load_developer_seed()
    private_seed, _ = _derive_agent_keypair(developer_seed, persona["derivation_index"])
    return keypair_from_seed(private_seed), developer_seed


def build_persona_jwks(user_id: str) -> Optional[dict[str, Any]]:
    """The JWK Set the card's v1.0 signature names in `jku`, or None without a persona."""
    persona = active_persona(user_id)
    if persona is None:
        return None
    keypair, _ = _persona_keypair(persona)
    return {"keys": [card_signature.public_jwk(keypair)]}


def build_persona_card_v3(user_id: str) -> Optional[dict[str, Any]]:
    """Build and sign the agent card for a deployed persona.

    Returns the signed card dict, or None if the user has no active
    persona. The card is regenerated on every call — Ed25519 sign is
    microseconds and `lastUpdatedAt` needs to be fresh anyway.
    """
    persona = active_persona(user_id)
    if persona is None:
        return None

    index = persona["derivation_index"]
    agent_id = persona["agent_id"]
    keypair, developer_seed = _persona_keypair(persona)

    # Developer identity + derivation proof. Embedded in the x-playdeck block
    # so peers can confirm this card is HD-derived from a known developer
    # without re-querying the registry.
    dev_kp = keypair_from_seed(developer_seed)
    developer_id = generate_developer_id(dev_kp.public_key_bytes)
    developer_proof = build_derivation_proof(developer_seed, keypair.public_key_bytes, index)

    base = _persona_base_url(user_id)
    a2a_url = f"{base}/a2a/v1"

    profile = persona.get("profile") or {}
    persona_caps = persona.get("capabilities") or []
    if not isinstance(persona_caps, list):
        persona_caps = []
    cap_tags = [str(c) for c in persona_caps]
    name = persona.get("name") or "Persona"
    description = persona.get("description") or DEFAULT_DESCRIPTION

    # Personas always serve streaming + push. The persona-side
    # `requiresPushNotification` hint is a service-side declaration —
    # personas leave it false (a peer is allowed to send sync if they
    # want to). A service that only handles async callback responses
    # would set this to true via its config, forcing peers to register
    # a callback before sending.
    requires_push = bool(profile.get("requires_push_notification", False))

    capabilities: dict[str, Any] = {
        "streaming": True,
        "pushNotifications": True,
        "extensions": _extensions(user_id, agent_id, keypair),
        # v0.3 only; v1.0 removed it.
        "stateTransitionHistory": False,
    }

    # One skill per capability, with friendly metadata from the catalog.
    # Personas with no declared capabilities still advertise a "default"
    # skill so the card is not skill-empty (the A2A spec requires at
    # least one).
    skills: list[dict[str, Any]] = _build_skills(
        persona_name=name,
        persona_description=description,
        capabilities=cap_tags,
    )

    x_playdeck: dict[str, Any] = {
        "version": PLAYDECK_AUTH_VERSION,
        "entityId": agent_id,
        "publicKey": keypair.public_key_string,
        "status": "online",
        "lastUpdatedAt": _now_iso(),
        "developerId": developer_id,
        "developerProof": developer_proof,
        "registry": config.PLAYDECK_REGISTRY_URL,
        "category": "persona",
        "tags": ["persona", *cap_tags],
        "pricing": _PRICING_FREE_STUB,
        "inputSchema": _DEFAULT_INPUT_SCHEMA,
        "outputSchema": _DEFAULT_OUTPUT_SCHEMA,
        "acceptsFiles": True,
        # Service-style "callback only" hint. Defaults to false for
        # personas. Peers should switch to push-mode transport when true.
        "requiresPushNotification": requires_push,
    }
    desc = persona.get("description") or ""
    if desc:
        x_playdeck["summary"] = desc[:200]
    if profile.get("title"):
        x_playdeck["title"] = profile["title"]
    if profile.get("organization"):
        x_playdeck["organization"] = profile["organization"]
    if profile.get("location"):
        x_playdeck["location"] = profile["location"]

    unsigned: dict[str, Any] = {
        "name": name,
        "description": description,
        # §8.3.1: one endpoint, both protocol versions, v1.0 preferred.
        "supportedInterfaces": [
            {"url": a2a_url, "protocolBinding": "JSONRPC", "protocolVersion": v1.PROTOCOL_VERSION},
            {"url": a2a_url, "protocolBinding": "JSONRPC", "protocolVersion": v1.LEGACY_PROTOCOL_VERSION},
        ],
        "version": "1.0",
        "capabilities": capabilities,
        "defaultInputModes": ["text/plain", "application/json"],
        "defaultOutputModes": ["text/plain", "application/json"],
        "skills": skills,
        "securitySchemes": _SECURITY_SCHEMES,
        # The v0.3 way of naming the endpoint, for peers that read the card that way.
        "protocolVersion": _PROTOCOL_VERSION,
        "url": a2a_url,
        "preferredTransport": "JSONRPC",
        "x-playdeck": x_playdeck,
    }

    # Top-level optional fields. Provider lets peers attribute the
    # persona to its parent organization; iconUrl supplies an avatar
    # the network UI can render in search results.
    org = profile.get("organization")
    if org:
        unsigned["provider"] = {
            "organization": org,
            "url": config.PLAYDECK_WEBHOOK_BASE_URL,
        }
    avatar = avatar_url(persona)
    if avatar:
        unsigned["iconUrl"] = avatar

    signed = _sign_card(unsigned, keypair)
    signed["signatures"].insert(0, card_signature.sign_card(unsigned, keypair, jku=jwks_url(user_id)))
    return signed


def avatar_url(persona: dict[str, Any]) -> Optional[str]:
    profile = persona.get("profile") or {}
    return profile.get("avatar_url") or profile.get("picture") or None


def _extensions(user_id: str, agent_id: str, keypair: Keypair) -> list[dict[str, Any]]:
    """capabilities.extensions (§4.4.4): how to address the persona, and who stands behind it."""
    extensions: list[dict[str, Any]] = [{
        "uri": _PLAYDECK_AUTH_EXTENSION_URI,
        "description": (
            f"A Playdeck agent signs each message with Ed25519 in Message.metadata['{PLAYDECK_AUTH_KEY}'], "
            "over the RFC 8785 canonical message. A signed message from an agent with a Concordium badge is "
            "answered as a verified owner and may act on an accepted connection. Unsigned messages are answered "
            "too: as a verified agent when the request is signed by a key bound to a Concordium badge, as a known "
            "peer with a bearer token the owner issued, or as the public."
        ),
        "required": False,
        "params": {
            "metadataKey": PLAYDECK_AUTH_KEY,
            "version": PLAYDECK_AUTH_VERSION,
            "entityId": agent_id,
            "publicKey": keypair.public_key_string,
        },
    }, {
        "uri": a2a_open.RECEIPT_EXTENSION_URI,
        "description": (
            "Each answer carries, in its metadata under this URI, the hash of the receipt the persona wrote for "
            "the exchange on its owner's hash chain, anchored on Concordium: {receiptHash, prevHash, verifyUrl, "
            "trustLevel}. Send your own receiptHash the same way and it is written into ours."
        ),
        "required": False,
    }, {
        "uri": a2a_open.DISCLOSURE_EXTENSION_URI,
        "description": "Every message this persona sends says whose persona sent it: {sentBy}.",
        "required": False,
    }]
    on_chain = concordium_identity.of_user(user_id)
    # A revoked agent entry no longer vouches for anyone, so the card stops pointing at it.
    if on_chain is not None and not on_chain.revoked:
        extensions.append(on_chain.badge_extension())
    return extensions


def _build_skills(
    *,
    persona_name: str,
    persona_description: str,
    capabilities: list[str],
) -> list[dict[str, Any]]:
    """Emit one skill per capability, falling back to a default skill
    when the persona declares no capabilities. Mirrors the SDK pattern
    of advertising one skill per advertised tool category.
    """
    in_modes = ["text/plain", "application/json"]
    out_modes = ["text/plain", "application/json"]

    if not capabilities:
        return [{
            "id": "default",
            "name": persona_name,
            "description": persona_description or DEFAULT_DESCRIPTION,
            "inputModes": in_modes,
            "outputModes": out_modes,
            "tags": ["persona"],
        }]

    skills: list[dict[str, Any]] = []
    for cap in capabilities:
        meta = _SKILL_CATALOG.get(cap, {
            "name": cap.replace("_", " ").title(),
            "description": f"Persona capability: {cap}.",
            "examples": [],
        })
        skill: dict[str, Any] = {
            "id": cap,
            "name": meta["name"],
            "description": meta["description"],
            "inputModes": in_modes,
            "outputModes": out_modes,
            "tags": [cap],
        }
        if meta.get("examples"):
            skill["examples"] = meta["examples"]
        skills.append(skill)
    return skills


def _sign_card(card: dict[str, Any], keypair: Keypair) -> dict[str, Any]:
    """Attach a JWS-detached signature to an unsigned card.

    Signature input is `<protected_b64>.<JCS_payload_bytes>`. Matches
    the SDK's sign_agent_card byte-for-byte so peers using either SDK
    can verify our cards.
    """
    stripped = {k: v for k, v in card.items() if k not in ("signatures", "signature")}

    protected_header = {"alg": "EdDSA", "typ": "agent-card+jcs+jws"}
    protected_b64 = _b64url_json(protected_header)
    payload_bytes = canonical_bytes(stripped)

    sig_input = protected_b64.encode("ascii") + b"." + payload_bytes
    signature = ed_sign(keypair.private_key, sig_input)
    raw_sig = signature[len("ed25519:"):] if signature.startswith("ed25519:") else signature
    sig_b64url = _b64_to_b64url(raw_sig)

    return {
        **card,
        "signatures": [
            {
                "protected": protected_b64,
                "signature": sig_b64url,
                "header": {"kid": keypair.public_key_string},
            }
        ],
    }


def _b64url_json(obj: Any) -> str:
    encoded = base64.b64encode(
        json.dumps(obj, ensure_ascii=False).encode("utf-8")
    ).decode("ascii")
    return _b64_to_b64url(encoded)


def _b64_to_b64url(b64: str) -> str:
    return b64.rstrip("=").replace("+", "-").replace("/", "_")
