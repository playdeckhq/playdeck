"""
A persona's identity on Concordium, in the forms other standards name it.

The Agent Card (A2A) and the agent registration file (ERC-8004) both point at the persona's
entry in Concordium's Agent Registry and at the account that owns it. This module reads the
API's record of that entry (registration.py keeps it in step with the chain) and writes it as
CAIP identifiers. It reads nothing from the chain itself.
"""

from __future__ import annotations

from dataclasses import dataclass

import config
from agent.concordium import registration

# CAIP-2 chain id of Concordium testnet: the "ccd" namespace and the first 16 bytes of the
# genesis block hash (the same hash registration.py makes binding statements carry).
_CAIP2 = {"testnet": f"ccd:{registration._GENESIS_HASH[:16].hex()}"}
# The registries' contract addresses on testnet, as Concordium's registry service writes them
# into the cards it builds (agent 1259's card) and as packages/core pins them.
_AGENT_REGISTRY = {"testnet": "12802.0"}
_KEY_REGISTRY = {"testnet": f"{registration._KEY_REGISTRY['index']}.{registration._KEY_REGISTRY['subindex']}"}

# The A2A extension Concordium defines for an agent's badge.
# https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html
BADGE_EXTENSION_URI = "https://docs.concordium.com/a2a-extensions/concordium-badge/v1"

_ON_CHAIN = ("registered", "pinned", "revoked")


@dataclass(frozen=True)
class OnChainIdentity:
    agent_id: int
    badge: str
    owner_account: str
    key_namespace: str
    key_address: str
    network: str
    revoked: bool

    @property
    def caip2(self) -> str:
        return _CAIP2[self.network]

    @property
    def agent_registry(self) -> str:
        """The Agent Registry as a CAIP-10 contract id, the shape ERC-8004's agentRegistry takes."""
        return f"{self.caip2}:{_AGENT_REGISTRY[self.network]}"

    @property
    def key_registry(self) -> str:
        return f"{self.caip2}:{_KEY_REGISTRY[self.network]}"

    def badge_extension(self) -> dict:
        """The concordium-badge/v1 extension for an Agent Card's capabilities.extensions."""
        return {
            "uri": BADGE_EXTENSION_URI,
            "description": "The owner of this agent is a verified account on Concordium, recorded in its Agent Registry (CIS-8004).",
            "required": False,
            "params": {
                "agentId": self.agent_id,
                "tokenAddress": f"{self.caip2}/cis-2:{self.badge}",
                "owner": {"account": f"{self.caip2}:{self.owner_account}"},
                "contracts": {"cis8004": self.agent_registry, "cis8": self.key_registry},
                "externalReference": {
                    "kind": "Cis8",
                    "namespace": self.key_namespace,
                    "identifier": self.key_address,
                    "contractAddress": self.key_registry,
                },
            },
        }


def of_record(record: dict | None) -> OnChainIdentity | None:
    """The identity a record describes, or None when the persona has no agent entry on chain."""
    network = (record or {}).get("network")
    # Registry addresses are known for these networks only. Anything else is left out rather
    # than guessed.
    if record is None or network not in _CAIP2 or network != config.CONCORDIUM_NETWORK:
        return None
    if record.get("status") not in _ON_CHAIN:
        return None
    token_id = str(record.get("token_id") or "")
    badge = record.get("badge")
    owner = record.get("owner_account")
    if not token_id.isdigit() or not badge or not owner:
        return None
    return OnChainIdentity(
        agent_id=int(token_id),
        badge=badge,
        owner_account=owner,
        key_namespace=record["key_namespace"],
        key_address=record["key_address"],
        network=network,
        revoked=record["status"] == "revoked",
    )


def of_user(user_id: str) -> OnChainIdentity | None:
    """This user's persona on Concordium, as the API last read it."""
    return of_record(registration.load_record(user_id))
