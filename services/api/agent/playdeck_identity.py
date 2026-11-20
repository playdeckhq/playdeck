"""
Minimal Ed25519 identity primitives for the Playdeck Network.

Replaces the playdeckai-agent SDK's `ed25519_identity` module with a local
implementation built directly on the `cryptography` library. We use
this module wherever we previously imported `Ed25519Keypair`,
`keypair_from_private_bytes`, `sign`, etc.

The wire format matches what the registry (and every other Playdeck agent)
expects:

  - Public keys as `ed25519:<base64>` strings
  - Signatures as `ed25519:<base64>` strings
  - Private seeds as raw 32 bytes (kept in memory, never persisted)
  - HD derivation: seed[i] = sha512(dev_seed || "agdns:agent:" || i_be)[:32]
    (the "agdns:agent:" salt is a cryptographic constant — do NOT change it)
  - Agent IDs use the `zns:` prefix (assigned by the registry)
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import struct
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)


@dataclass
class Keypair:
    """
    An Ed25519 keypair with just the fields our code actually uses.
    Holds the raw 32-byte seed alongside the derived public key bytes
    so we don't have to re-derive on every signing call.
    """
    private_seed: bytes
    public_key_bytes: bytes

    @property
    def public_key_b64(self) -> str:
        return base64.b64encode(self.public_key_bytes).decode()

    @property
    def public_key_string(self) -> str:
        """Canonical `ed25519:<b64>` form used in registry payloads."""
        return f"ed25519:{self.public_key_b64}"

    @property
    def private_key(self) -> bytes:
        """Compat alias for `private_seed` — matches the SDK's
        Ed25519Keypair API. The vendored a2a/auth.py reads
        `keypair.private_key` and passes it to the module-level
        `sign(seed_bytes, message)` helper below.
        """
        return self.private_seed

    def sign(self, message: bytes) -> str:
        """Sign `message` and return an `ed25519:<b64>` signature string."""
        priv = Ed25519PrivateKey.from_private_bytes(self.private_seed)
        sig = priv.sign(message)
        return "ed25519:" + base64.b64encode(sig).decode()


# Compat alias — the vendored a2a/auth.py imports `Ed25519Keypair`,
# which is the SDK's name for the same shape.
Ed25519Keypair = Keypair


# ── Low-level helpers ─────────────────────────────────────────────────

def keypair_from_seed(seed: bytes) -> Keypair:
    """Build a Keypair from a raw 32-byte Ed25519 seed."""
    if len(seed) != 32:
        raise ValueError(f"Ed25519 seed must be 32 bytes, got {len(seed)}")
    priv = Ed25519PrivateKey.from_private_bytes(seed)
    pub_bytes = priv.public_key().public_bytes_raw()
    return Keypair(private_seed=seed, public_key_bytes=pub_bytes)


def load_developer_seed(path: str) -> bytes:
    """
    Load the 32-byte developer seed from a JSON keypair file.
    Expected format: {"private_key": "<base64 of 32 bytes>", ...}

    A hosted deployment has no file on disk: it gives the same base64 value in PLAYDECK_DEVELOPER_SEED, which
    wins over the file when set.
    """
    given = os.environ.get("PLAYDECK_DEVELOPER_SEED", "").strip()
    if given:
        where = "PLAYDECK_DEVELOPER_SEED"
        encoded = given
    else:
        where = path
        with open(path, "r") as f:
            encoded = json.load(f)["private_key"]
    seed = base64.b64decode(encoded)
    if len(seed) != 32:
        raise ValueError(
            f"Developer seed at {where} must decode to 32 bytes, got {len(seed)}"
        )
    return seed


def derive_agent_seed(developer_seed: bytes, index: int) -> bytes:
    """
    HD-derive a 32-byte agent seed from the developer seed + an index.
    Algorithm: sha512(developer_seed || "agdns:agent:" || index_be)[:32]
    Matches the SDK's derivation spec so agents keep the same ids when
    we migrate off the SDK.
    """
    index_bytes = index.to_bytes(4, byteorder="big")
    return hashlib.sha512(
        developer_seed + b"agdns:agent:" + index_bytes
    ).digest()[:32]


def derive_agent_keypair(developer_seed: bytes, index: int) -> Keypair:
    """Convenience: derive the seed at `index` and build a Keypair."""
    return keypair_from_seed(derive_agent_seed(developer_seed, index))


def derive_group_seed(developer_seed: bytes, index: int) -> bytes:
    """
    HD-derive a 32-byte seed for a persona group, kept in a domain
    disjoint from agents so collisions with agent derivation indices are
    impossible by construction.

    Algorithm: sha512(developer_seed || "agdns:group:" || index_be)[:32]

    Used by group A2A `group_context` claims (phase 2 cross-instance
    follow-up): each persona_group has a deterministic keypair that
    signs envelopes carrying the group_id + asker agent_id, and the
    receiver verifies membership before honoring brief/calendar queries.
    """
    index_bytes = index.to_bytes(4, byteorder="big")
    return hashlib.sha512(
        developer_seed + b"agdns:group:" + index_bytes
    ).digest()[:32]


def derive_group_keypair(developer_seed: bytes, index: int) -> Keypair:
    """Convenience: derive the seed for group ``index`` and build a Keypair."""
    return keypair_from_seed(derive_group_seed(developer_seed, index))


def sign(seed: bytes, message: bytes) -> str:
    """
    Standalone sign helper for callers that only have raw seed bytes
    (e.g. the heartbeat manager, which stores seeds as base64 and
    reconstructs them per-call rather than holding Keypair instances).
    """
    priv = Ed25519PrivateKey.from_private_bytes(seed)
    sig = priv.sign(message)
    return "ed25519:" + base64.b64encode(sig).decode()


def verify(public_key_b64: str, message: bytes, signature: str) -> bool:
    """
    Verify an Ed25519 signature against a public key.

    Arguments:
      public_key_b64: bare base64 (no `ed25519:` prefix) OR `ed25519:<b64>`
                     — both accepted because the wire formats vary.
      message:       the bytes that were signed.
      signature:     `ed25519:<b64>` string (the format `sign()` returns).

    Returns True on a valid signature, False on any failure (bad key, bad
    signature, malformed input). Never raises — verify-or-not is the
    caller's decision based on the bool.
    """
    try:
        if public_key_b64.startswith("ed25519:"):
            public_key_b64 = public_key_b64[len("ed25519:"):]
        if signature.startswith("ed25519:"):
            signature = signature[len("ed25519:"):]
        pub = Ed25519PublicKey.from_public_bytes(base64.b64decode(public_key_b64))
        pub.verify(base64.b64decode(signature), message)
        return True
    except (InvalidSignature, ValueError, TypeError, base64.binascii.Error):
        return False


def verify_derivation_proof(proof: dict, agent_public_key_b64: str) -> bool:
    """
    Verify a `developer_proof` block against an agent's public key.

    The proof shape (matches build_derivation_proof above and the Go
    registry's identity.go):
        {
          "developer_public_key": "ed25519:<b64>",
          "entity_index":         int,
          "developer_signature":  "ed25519:<b64>"
        }

    The signed bytes are: agent_pub_bytes || big_endian_uint32(index)

    Returns True only when the developer's signature over those bytes
    verifies against `developer_public_key`. False on any error.
    """
    try:
        dev_pub = proof["developer_public_key"]
        index = int(proof["entity_index"])
        signature = proof["developer_signature"]
        if agent_public_key_b64.startswith("ed25519:"):
            agent_public_key_b64 = agent_public_key_b64[len("ed25519:"):]
        agent_pub_bytes = base64.b64decode(agent_public_key_b64)
        message = agent_pub_bytes + struct.pack(">I", index)
        return verify(dev_pub, message, signature)
    except (KeyError, ValueError, TypeError, base64.binascii.Error):
        return False


# ── Developer identity / derivation proof ────────────────────────────

def generate_developer_id(public_key_bytes: bytes) -> str:
    """
    Compute the canonical developer ID from an Ed25519 public key.
    Format: zns:dev:<sha256(pub)[:16].hex()>

    Matches the Go registry's identity.go::GenerateDeveloperID.
    """
    digest = hashlib.sha256(public_key_bytes).digest()
    return "zns:dev:" + digest[:16].hex()


def build_derivation_proof(
    developer_seed: bytes,
    agent_public_key_bytes: bytes,
    index: int,
) -> dict:
    """
    Build a `developer_proof` dict proving that `agent_public_key_bytes`
    was HD-derived from the developer key at `index`.

    The developer signs the exact bytes:
        agent_public_key_bytes || big_endian_uint32(index)

    This matches the Go registry's identity.go::buildProofMessage and
    playdeckai_agent.ed25519_identity.create_derivation_proof.

    Returns a dict the registry expects in the `developer_proof` field:
        {
          "developer_public_key": "ed25519:<b64>",
          "entity_index": int,
          "developer_signature": "ed25519:<b64>"
        }
    """
    dev_kp = keypair_from_seed(developer_seed)
    message = agent_public_key_bytes + struct.pack(">I", index)
    signature = dev_kp.sign(message)
    return {
        "developer_public_key": dev_kp.public_key_string,
        "entity_index": index,
        "developer_signature": signature,
    }
