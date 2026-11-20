"""
A persona's agent registration file, as ERC-8004 (Trustless Agents) defines it.

Spec: https://eips.ethereum.org/EIPS/eip-8004, "Agent URI and Agent Registration File". The ERC
is a Draft. An agent's agentURI resolves to this file; it is served per persona at
  GET /api/persona/{user_id}/.well-known/agent-registration.json
which is the name the ERC gives the file under "Endpoint Domain Verification".

Every value comes from what the API already holds about the persona. The registry entry is
Concordium's Agent Registry (CIS-8004), whose agentId and CAIP-10 address have the shape the
ERC asks for; a persona with no entry there has no `registrations` at all.
"""

from __future__ import annotations

from typing import Any, Optional

from agent.a2a import card, v1
from agent.concordium import identity, pricing, registration
from services import vault_client

REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1"


def build_registration(user_id: str) -> Optional[dict[str, Any]]:
    """The registration file for this user's persona, or None when there is no active persona."""
    persona = card.active_persona(user_id)
    if persona is None:
        return None
    on_chain = identity.of_record(registration.load_record(user_id))

    document: dict[str, Any] = {
        "type": REGISTRATION_TYPE,
        "name": persona.get("name") or "Persona",
        "description": persona.get("description") or card.DEFAULT_DESCRIPTION,
    }
    image = card.avatar_url(persona)
    if image:
        document["image"] = image
    # The ERC's example names the Agent Card as the A2A endpoint. The card lists the JSON-RPC
    # endpoint and both protocol versions it answers.
    document["services"] = [{"name": "A2A", "endpoint": card.card_url(user_id), "version": v1.PROTOCOL_VERSION}]
    # Calls are paid over x402 only when the owner has put a price on them (pricing.py).
    document["x402Support"] = pricing.price_of(user_id) is not None
    document["active"] = on_chain is None or not on_chain.revoked
    if on_chain is not None:
        document["registrations"] = [{"agentId": on_chain.agent_id, "agentRegistry": on_chain.agent_registry}]
    trust = _supported_trust()
    if trust:
        document["supportedTrust"] = trust
    return document


def _supported_trust() -> list[str]:
    """The ERC's trust models this persona can back.

    The owner's sealed vault runs in a TEE whose attestation anyone can check at
    /api/vault/status, so "tee-attestation" is claimed where a vault is configured. Who the owner
    is rests on the Concordium registration above, which the ERC carries in `registrations`
    rather than here.
    """
    return ["tee-attestation"] if vault_client.configured() else []
