"""
Bringing an agent that is not the user's persona to Concordium: an agent built with any framework, on any chain or
on none, gets a verified owner in three calls the user signs in their Concordium wallet.

  bind_key   Key Registry (CIS-8). The agent's own key signs a statement naming the owner's account; the owner
             sends it. Nobody can bind a key they do not hold, and the agent's key never comes near Playdeck: it
             signs in the user's browser wallet, or on the user's machine with `linkgate sign-binding`.
  register   Agent Registry (CIS-8004). Mints the agent's entry, pointing at that key. Its token address is the badge.
  pin_card   Agent Registry. Records where the agent's card is served and the SHA-256 of its bytes. Playdeck serves
             the card at its own address when the user has none (table outside_agents), or the user serves the
             exact bytes at theirs.

What Concordium verifies: the key's signature over the statement (the Key Registry checks it on chain), that the
sender owns the key's binding, the agent entry and its owner, and the card hash anyone can compare. What Playdeck
asserts: nothing about the agent itself. This module only builds calls through Concordium's registry service and
checks, before anything reaches the wallet, that each is the call it should be. The chain is the record, so every
function here can be run again and reads where things stand first.

Which label a key that lives on no chain should carry is not settled (packages/agent/README.md, "Keys on no
chain"). Such keys are labelled as Solana devnet keys here: they are ed25519 keys with a valid Solana address, and
gates check per-request ed25519 signatures only from keys labelled `solana:<reference>` today.
"""

from __future__ import annotations

import hashlib
import re
import struct
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from eth_account import Account
from eth_account.messages import encode_defunct
from eth_keys import keys as eth_keys
from eth_keys.exceptions import BadSignature, ValidationError
from eth_utils import keccak

import config
from agent import receipts
from agent.concordium import registration, service, wallet_signin
from services import public_address

# CAIP-2 id of Solana devnet: "solana:" and the first 32 characters of its genesis hash. The label an ed25519 key is
# bound under when it comes from a Solana wallet or from `linkgate keygen` (see the module text above).
SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
# Base Sepolia, the label an Ethereum-style key gets when the user's wallet names no chain.
BASE_SEPOLIA = "eip155:84532"

KINDS = ("evm", "solana", "nochain")
_EVM = {"key_type": "secp256k1-uncompressed", "proof_scheme": "ethereum-personal-sign"}
_ED25519 = {"key_type": "ed25519", "proof_scheme": "solana-ed25519"}

# Matches a CAIP-2 id of an Ethereum-style chain: "eip155:" and the chain's number.
_EVM_CHAIN = re.compile(r"^eip155:[1-9][0-9]{0,17}$")
# Matches a Solana label: "solana:" and up to 32 base58 characters of a genesis hash.
_SOLANA_CHAIN = re.compile(r"^solana:[1-9A-HJ-NP-Za-km-z]{1,32}$")
# Matches an Ethereum address: "0x" and 40 hex digits, in any case.
_EVM_ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
# Matches a signature in hex, with or without "0x": 64 bytes (ed25519) or 65 bytes (r, s, v).
_SIGNATURE = re.compile(r"^(?:0x)?(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$")
# Matches a 32-byte public key in hex.
_ED25519_HEX = re.compile(r"^[0-9a-fA-F]{64}$")
_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

# The Key Registry (CIS-8) and testnet's genesis hash: the statement names both, so it binds on this network only.
_KEY_REGISTRY = {"index": 12801, "subindex": 0}
_GENESIS_HASH = bytes.fromhex("4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796")
_STATEMENT_PREFIX = b"CIS-8/v1/canonical"

_OFF_REASON = "Switched off by its owner"
# An agent card is a few kilobytes of JSON. More than this is not a card, and is not read to the end.
_MAX_CARD_BYTES = 262_144
_CARD_TIMEOUT_SECONDS = 15.0
_NAME_LIMIT = 80
_DESCRIPTION_LIMIT = 400

_TABLE = "outside_agents"
# PostgREST names a missing table with this code, before migration 0023_outside_agents has run.
_MISSING_TABLE = {"42P01", "PGRST205"}
# Postgres's code for a unique violation: another request wrote the row for this agent first.
_UNIQUE_VIOLATION = "23505"

STEP_WORDS = {
    "bind_key": "Bound the key of your agent {name} to your Concordium account",
    "register": "Registered your agent {name} in Concordium's Agent Registry",
    "pin_card": "Pinned the card of your agent {name} on Concordium",
    "switch_off": "Switched off your agent {name} on Concordium",
}


class BringError(RuntimeError):
    """The step cannot be taken as asked. The message is one a person can read."""

    def __init__(self, message: str, status: int = 409):
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class OutsideKey:
    """An agent's key as the Key Registry stores it, with the address it has on its own chain."""

    namespace: str
    key_type: str
    public_key_hex: str
    proof_scheme: str
    address: str

    def external_key(self) -> dict:
        return {"namespace": self.namespace, "key_type": self.key_type, "public_key_hex": self.public_key_hex}

    def reference(self) -> dict:
        return {"contract_address": _KEY_REGISTRY, "kind": "Cis8", "key": self.external_key()}

    def as_dict(self) -> dict:
        return {
            "namespace": self.namespace,
            "key_type": self.key_type,
            "public_key_hex": self.public_key_hex,
            "proof_scheme": self.proof_scheme,
            "address": self.address,
        }


# ── Keys ──────────────────────────────────────────────────────────────


def _base58_decode(text: str) -> bytes:
    number = 0
    for character in text:
        digit = _BASE58.find(character)
        if digit < 0:
            raise BringError("That is not a Solana address: it has a character base58 does not use.", 400)
        number = number * 58 + digit
    # Each leading "1" stands for one leading zero byte, which the number alone loses.
    leading = len(text) - len(text.lstrip("1"))
    return b"\x00" * leading + (number.to_bytes((number.bit_length() + 7) // 8, "big") if number else b"")


def _base58_encode(raw: bytes) -> str:
    number = int.from_bytes(raw, "big")
    out = ""
    while number:
        number, digit = divmod(number, 58)
        out = _BASE58[digit] + out
    return "1" * (len(raw) - len(raw.lstrip(b"\x00"))) + out


def reveal_message(address: str) -> str:
    """
    What an Ethereum wallet signs so Playdeck can read the key's public half, which the statement must name. A wallet
    gives out addresses, not public keys; the key is recovered from this signature. It moves and grants nothing.
    """
    return (
        f"Playdeck reads the public key of {address} to bind it to your Concordium account. "
        "This signature moves nothing and gives no one access."
    )


def _personal_hash(message: bytes) -> bytes:
    # EIP-191 version 0x45, as personal_sign hashes: the prefix with the message length, then the message.
    return keccak(b"\x19Ethereum Signed Message:\n" + str(len(message)).encode() + message)


def _signature_bytes(signature_hex: str) -> bytes:
    if not _SIGNATURE.match(signature_hex.strip()):
        raise BringError("That is not a signature: it should be 64 or 65 bytes written in hex.", 400)
    return bytes.fromhex(signature_hex.strip().removeprefix("0x"))


def _recover_evm(message: bytes, signature_hex: str) -> eth_keys.PublicKey:
    raw = _signature_bytes(signature_hex)
    if len(raw) != 65:
        raise BringError("An Ethereum signature is 65 bytes.", 400)
    # Wallets write the recovery id as 27 or 28; eth_keys takes 0 or 1.
    recovery = raw[64] - 27 if raw[64] >= 27 else raw[64]
    try:
        return eth_keys.Signature(vrs=(recovery, int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:64], "big"))).recover_public_key_from_msg_hash(
            _personal_hash(message)
        )
    except (BadSignature, ValueError) as error:
        raise BringError("That signature does not come from any Ethereum key.", 400) from error


def evm_key(address: str, chain: str, reveal_signature: str) -> OutsideKey:
    """An Ethereum-style key, its public half recovered from the wallet's signature of reveal_message(address)."""
    if not _EVM_ADDRESS.match(address.strip()):
        raise BringError("That is not an Ethereum address: 0x and 40 hex digits.", 400)
    if not _EVM_CHAIN.match(chain):
        raise BringError("An Ethereum-style key is bound under eip155 and its chain number, for example eip155:84532.", 400)
    public = _recover_evm(reveal_message(address.strip()).encode(), reveal_signature)
    if public.to_checksum_address().lower() != address.strip().lower():
        raise BringError("The signature was made by another key than the address you gave. Sign with the agent's own account.", 400)
    return OutsideKey(namespace=chain, address=public.to_checksum_address(), public_key_hex="04" + public.to_bytes().hex(), **_EVM)


def ed25519_key(public_key: str, chain: str = SOLANA_DEVNET) -> OutsideKey:
    """An ed25519 key from a Solana wallet or `linkgate keygen`, given as its Solana address or its 32 bytes in hex."""
    text = public_key.strip()
    raw = bytes.fromhex(text) if _ED25519_HEX.match(text) else _base58_decode(text)
    if len(raw) != 32:
        raise BringError("An ed25519 public key is 32 bytes: a Solana address, or 64 hex digits.", 400)
    if not _SOLANA_CHAIN.match(chain):
        raise BringError("Gates check ed25519 keys only under a solana: label today.", 400)
    try:
        Ed25519PublicKey.from_public_bytes(raw)
    except ValueError as error:
        raise BringError("Those 32 bytes are not an ed25519 public key.", 400) from error
    return OutsideKey(namespace=chain, address=_base58_encode(raw), public_key_hex=raw.hex(), **_ED25519)


def key_from(body: dict) -> OutsideKey:
    """The key a later step names. It is checked again here: the browser only hands back what an earlier step returned."""
    key_type = body.get("key_type")
    if key_type == _EVM["key_type"]:
        public_hex = str(body.get("public_key_hex") or "")
        try:
            public = eth_keys.PublicKey(bytes.fromhex(public_hex.removeprefix("04")))
        except (ValueError, ValidationError) as error:
            raise BringError("That is not an Ethereum public key.", 400) from error
        if not _EVM_CHAIN.match(str(body.get("namespace") or "")):
            raise BringError("An Ethereum-style key is bound under eip155 and its chain number.", 400)
        return OutsideKey(namespace=body["namespace"], address=public.to_checksum_address(), public_key_hex="04" + public.to_bytes().hex(), **_EVM)
    if key_type == _ED25519["key_type"]:
        return ed25519_key(str(body.get("public_key_hex") or ""), str(body.get("namespace") or ""))
    raise BringError("A key is an Ethereum-style key or an ed25519 key.", 400)


# ── The statement the agent's key signs ───────────────────────────────


def _text(value: str) -> bytes:
    data = value.encode()
    return struct.pack("<I", len(data)) + data


def statement(key: OutsideKey, owner: str) -> bytes:
    """
    The CIS-8 canonical message binding `key` to `owner` on testnet, built here byte for byte (the layout in
    packages/agent/src/canonical.ts): the prefix, the account, the registry's index and subindex, the genesis hash,
    then the key's label twice, its type, its public bytes and its proof scheme, each with a u32 length.
    """
    public = bytes.fromhex(key.public_key_hex)
    return (
        _STATEMENT_PREFIX
        + registration.account_bytes(owner)
        + struct.pack("<QQ", _KEY_REGISTRY["index"], _KEY_REGISTRY["subindex"])
        + _GENESIS_HASH
        + _text(key.namespace)
        + _text(key.namespace)
        + _text(key.key_type)
        + struct.pack("<I", len(public))
        + public
        + _text(key.proof_scheme)
    )


def _agreed_statement(key: OutsideKey, owner: str) -> bytes:
    """The statement, once Concordium's registry service builds the same bytes. The key signs only what both agree on."""
    ours = statement(key, owner)
    theirs = service.call(
        "build_cis8_canonical_bytes",
        concordium_account=owner,
        external_namespace=key.namespace,
        external_key_namespace=key.namespace,
        external_key_type=key.key_type,
        external_public_key_hex=key.public_key_hex,
        proof_scheme=key.proof_scheme,
    )
    if not isinstance(theirs, dict) or str(theirs.get("bytes_hex", "")).lower() != ours.hex():
        raise service.RegistryError("The registry service and Playdeck disagree on the statement to sign. Nothing was signed.")
    return ours


def check_signature(key: OutsideKey, owner: str, signature_hex: str) -> str:
    """
    Refuses a signature that does not come from `key` over the statement for `owner`, so a wrong paste is said in
    words here rather than refused by the chain after the owner approved. Returns the signature as the registry takes
    it: hex without "0x".
    """
    message = statement(key, owner)
    raw = _signature_bytes(signature_hex)
    if key.key_type == _ED25519["key_type"]:
        try:
            Ed25519PublicKey.from_public_bytes(bytes.fromhex(key.public_key_hex)).verify(raw, message)
        except (InvalidSignature, ValueError) as error:
            raise BringError("That signature is not the agent key's signature of this statement. Sign again for this account.", 400) from error
        return raw.hex()
    signer = Account.recover_message(encode_defunct(primitive=message), signature=raw)
    if signer.lower() != key.address.lower():
        raise BringError("That signature is not the agent key's signature of this statement. Sign again for this account.", 400)
    return raw.hex()


# ── Whose account it is ───────────────────────────────────────────────


def proven_accounts(user_id: str) -> set[str]:
    """
    The Concordium accounts this user has proved are theirs: the ones they signed in with (wallet_accounts, written
    only after the wallet's signature checked out against the account's keys on chain), and the account their
    persona's key is bound to on chain. The owner account a request names is trusted only if it is one of these.
    """
    proven: set[str] = set()
    try:
        signed_in = (
            config.get_supabase()
            .table(wallet_signin.ACCOUNTS_TABLE)
            .select("account")
            .eq("network", config.CONCORDIUM_NETWORK)
            .eq("user_id", user_id)
            .execute()
        )
        proven.update(str(row["account"]) for row in signed_in.data or [] if row.get("account"))
    except Exception as error:
        if not _missing(error):
            raise
    record = registration.load_record(user_id) or {}
    if record.get("owner_account") and record.get("status") not in (None, "none"):
        proven.add(str(record["owner_account"]))
    return proven


def _require_proven(user_id: str, owner: str) -> None:
    """Refuses an owner account this user has not proved is theirs. Every call built here names it as sender."""
    if owner not in proven_accounts(user_id):
        raise BringError(
            "That Concordium account is not one you signed in with or own your persona with. Sign in with it first.", 403
        )


# ── Reading the chain ─────────────────────────────────────────────────


def _require_testnet() -> None:
    if config.CONCORDIUM_NETWORK != registration.ENABLED_NETWORK:
        raise BringError(f"Only Concordium {registration.ENABLED_NETWORK} is enabled in this build.")


def _agent_view(entry: object) -> dict | None:
    if not isinstance(entry, dict) or entry.get("token_id") is None:
        return None
    return {
        "token_id": str(entry["token_id"]),
        "badge": entry.get("token_address"),
        "owner": entry.get("owner_account"),
        "status": entry.get("status"),
        "agent_uri": entry.get("agent_uri"),
        "card_hash": entry.get("metadata_hash_hex"),
    }


def where(key: OutsideKey) -> dict:
    """Where the key stands on chain: who it is bound to, and its agent entry if there is one."""
    binding = service.call("owner_of_key", external_key=key.external_key())
    bound_to = binding.get("owner") if isinstance(binding, dict) and binding.get("status", "Active") == "Active" else None
    agent = _agent_view(service.call("agent_by_external_reference", external_reference=key.reference())) if bound_to else None
    return {"bound_to": bound_to, "agent": agent}


def start(user_id: str, key: OutsideKey, owner: str) -> dict:
    """The key, where it stands, and the statement its key is to sign. Nothing is built for the wallet yet."""
    _require_testnet()
    registration.account_bytes(owner)
    _require_proven(user_id, owner)
    standing = where(key)
    if standing["bound_to"] and standing["bound_to"] != owner:
        raise BringError(f"This key is already bound to another Concordium account, {standing['bound_to']}. Nothing was changed.")
    return {"key": key.as_dict(), "statement_hex": _agreed_statement(key, owner).hex(), **standing}


# ── The three calls ───────────────────────────────────────────────────


def build_bind(user_id: str, key: OutsideKey, owner: str, signature_hex: str) -> dict:
    """The Key Registry call that binds the key, or {"done": True} when it is already bound to this owner."""
    _require_testnet()
    _require_proven(user_id, owner)
    standing = where(key)
    if standing["bound_to"] == owner:
        return {"done": True, "transaction": None}
    if standing["bound_to"]:
        raise BringError(f"This key is already bound to another Concordium account, {standing['bound_to']}. Nothing was changed.")
    _agreed_statement(key, owner)
    signature = check_signature(key, owner, signature_hex)
    built = service.call(
        "build_cis8_register",
        external_key=key.external_key(),
        proof={"scheme": key.proof_scheme, "signature_hex": signature},
        metadata=[],
        sender=owner,
    )
    return {"done": False, "transaction": built}


def build_register(user_id: str, key: OutsideKey, owner: str) -> dict:
    """The Agent Registry call that makes the agent's entry, or the entry when it is already there."""
    _require_testnet()
    _require_proven(user_id, owner)
    standing = where(key)
    if standing["bound_to"] != owner:
        raise BringError("Bind the key to your account first, and wait until that is final.")
    if standing["agent"] is not None:
        _yours(standing["agent"], owner)
        return {"done": True, "transaction": None, "agent": standing["agent"]}
    built = service.call("build_register", external_reference=key.reference(), initial_metadata=[], sender=owner)
    return {"done": False, "transaction": built, "agent": None}


def _yours(agent: dict, owner: str) -> None:
    """Refuses an agent whose owner on chain is not `owner`. The owner is read from Concordium, never from the request."""
    if agent.get("owner") != owner:
        raise BringError(f"Agent {agent['token_id']} belongs to another owner on Concordium, {agent.get('owner') or 'unknown'}. Nothing was changed.", 403)


def hosted_card_url(token_id: str) -> str:
    """Where Playdeck serves the card of a brought agent that has no address of its own for one."""
    base = config.CONCORDIUM_CARD_BASE_URL.rstrip("/")
    if not base:
        raise BringError("This server has no public address for agent cards (CONCORDIUM_CARD_BASE_URL). Give your own card address.")
    return f"{base}/api/bring/cards/{token_id}/agent-card.json"


def _built_card(key: OutsideKey, owner: str, agent: dict, *, name: str, description: str, url: str, service_url: str | None) -> tuple[str, str]:
    card = service.call(
        "build_agent_card",
        name=name,
        description=description,
        agent_uri=url,
        owner_account=owner,
        token_id=agent["token_id"],
        version="0.1.0",
        external_reference={"kind": "Cis8", "namespace": key.namespace, "identifier": key.address},
        services={"a2a": service_url} if service_url else None,
    )
    text = card.get("agent_card_json") if isinstance(card, dict) else None
    if not isinstance(text, str):
        raise service.RegistryError("The registry service returned no agent card.")
    # These exact bytes are served and hashed; writing the JSON out again could move a space and break the hash.
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    if card.get("metadata_hash_hex") != digest:
        raise service.RegistryError("The agent card does not match the hash the registry service gave for it.")
    return text, digest


def _served_hash(url: str) -> str | None:
    """The SHA-256 of what `url` serves now, or None when it serves nothing readable."""
    try:
        status, body = public_address.fetch_capped(url, max_bytes=_MAX_CARD_BYTES, timeout=_CARD_TIMEOUT_SECONDS)
    except (public_address.BlockedAddress, httpx.HTTPError):
        return None
    return hashlib.sha256(body).hexdigest() if status == 200 and len(body) < _MAX_CARD_BYTES else None


def _clean(text: str, limit: int, what: str) -> str:
    cleaned = " ".join((text or "").split())
    if not 1 <= len(cleaned) <= limit:
        raise BringError(f"Give your agent a {what} of 1 to {limit} characters.", 400)
    return cleaned


def build_pin(
    user_id: str,
    key: OutsideKey,
    owner: str,
    *,
    name: str,
    description: str,
    card_url: str | None = None,
    service_url: str | None = None,
) -> dict:
    """
    The call that pins the agent's card. With no `card_url` Playdeck serves the card; with one, the user must serve
    the exact bytes returned here first, and the call is built only once that address serves them.
    """
    _require_testnet()
    _require_proven(user_id, owner)
    name, description = _clean(name, _NAME_LIMIT, "name"), _clean(description, _DESCRIPTION_LIMIT, "description")
    for address in (a for a in (card_url, service_url) if a):
        try:
            public_address.checked_url(address)
        except public_address.BlockedAddress as error:
            raise BringError(f"{address} cannot be used: {error}", 400) from error
    standing = where(key)
    agent = standing["agent"]
    if agent is None:
        raise BringError("Register the agent first, and wait until that is final.")
    _yours(agent, owner)
    if standing["bound_to"] != owner:
        raise BringError("The agent's key is no longer bound to your account on Concordium. Nothing was changed.", 403)
    if agent["status"] != "Active":
        raise BringError(f"Agent {agent['token_id']} is switched off on Concordium. Its card can no longer be pinned.")
    url = card_url or hosted_card_url(agent["token_id"])
    held = _row(agent["token_id"])
    _not_anothers(held, user_id)
    if held and agent["agent_uri"] == url and agent["card_hash"] == held["card_hash"]:
        # Pinned already. Building the card again could change its bytes, and the pinned hash would stop matching.
        return {"done": True, "transaction": None, "card_url": url, "card_hash": held["card_hash"], "card_text": held.get("card_text"), "hosted": True, "agent": agent}
    text, digest = _built_card(key, owner, agent, name=name, description=description, url=url, service_url=service_url)
    row = {
        "user_id": user_id,
        "network": registration.ENABLED_NETWORK,
        "token_id": agent["token_id"],
        "badge": agent["badge"],
        "key_namespace": key.namespace,
        "key_type": key.key_type,
        "public_key_hex": key.public_key_hex,
        "address": key.address,
        "name": name,
        "card_url": url,
        "card_hash": digest,
        "card_text": None if card_url else text,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    if card_url is None:
        _keep(row, held, required=True)
    else:
        if _served_hash(card_url) != digest:
            # Not pinned before the card is there: a hash pinned first would make every check of the badge fail.
            return {"done": False, "transaction": None, "card_url": url, "card_hash": digest, "card_text": text, "hosted": False, "served": False, "agent": agent}
        _keep(row, held, required=False)
    if agent["agent_uri"] == url and agent["card_hash"] == digest:
        return {"done": True, "transaction": None, "card_url": url, "card_hash": digest, "card_text": text, "hosted": card_url is None, "agent": agent}
    built = service.call("build_set_agent_uri", token_id=agent["token_id"], agent_uri=url, metadata_hash_hex=digest, sender=owner)
    return {"done": False, "transaction": built, "card_url": url, "card_hash": digest, "card_text": text, "hosted": card_url is None, "served": True, "agent": agent}


# ── The user's brought agents ─────────────────────────────────────────


def _table():
    return config.get_supabase().table(_TABLE)


def _missing(error: Exception) -> bool:
    return getattr(error, "code", None) in _MISSING_TABLE


def _not_anothers(held: dict | None, user_id: str) -> None:
    if held and held.get("user_id") != user_id:
        raise BringError("That agent was brought by another Playdeck account. Nothing was changed.", 403)


def _keep(row: dict, held: dict | None, *, required: bool) -> None:
    """
    Save the row of this user's agent. A row is never written over blindly: with none there it is inserted, and the
    unique key on (network, token_id) lets only one request win; with one there it is updated only where it is this
    user's, so a row another account holds is left as it was even if it appeared after the check above. Before
    migration 0023 a hosted card has nowhere to live, so that path says so; the other goes on.
    """
    user_id = row["user_id"]
    try:
        if held is None:
            try:
                _table().insert(row).execute()
                return
            except Exception as error:
                if getattr(error, "code", None) != _UNIQUE_VIOLATION:
                    raise
            # Another request inserted it between the read and the insert. Only its owner may go on.
            _not_anothers(_row(row["token_id"]), user_id)
        changed = (
            _table()
            .update({k: v for k, v in row.items() if k not in ("user_id", "network", "token_id")})
            .eq("network", row["network"])
            .eq("token_id", row["token_id"])
            .eq("user_id", user_id)
            .execute()
        )
        if not changed.data:
            raise BringError("That agent was brought by another Playdeck account. Nothing was changed.", 403)
    except Exception as error:
        if not _missing(error):
            raise
        if required:
            raise BringError("Playdeck cannot serve agent cards until the database update 0023_outside_agents runs. Give your own card address.", 503) from error


def _row(token_id: str) -> dict | None:
    try:
        result = _table().select("*").eq("network", registration.ENABLED_NETWORK).eq("token_id", token_id).limit(1).execute()
    except Exception as error:
        if _missing(error):
            return None
        raise
    return (result.data or [None])[0]


def hosted_card(token_id: str) -> str | None:
    """The exact bytes of a card Playdeck serves, or None."""
    if not token_id.isdigit():
        return None
    row = _row(token_id)
    return (row or {}).get("card_text")


def brought(user_id: str) -> list[dict]:
    """The agents this user brought, newest first, each with its state read from the chain now."""
    try:
        result = _table().select("*").eq("user_id", user_id).order("created_at", desc=True).execute()
    except Exception as error:
        if _missing(error):
            return []
        raise
    own = str((registration.load_record(user_id) or {}).get("token_id") or "")
    agents = []
    for row in result.data or []:
        if row["token_id"] == own:
            continue
        try:
            chain = _agent_view(service.call("agent_of", token_id=row["token_id"]))
            status = (chain or {}).get("status") or "Unknown"
            reason = None
        except service.RegistryError as error:
            status, reason = "Unknown", str(error)
        agents.append(
            {
                "token_id": row["token_id"],
                "badge": row["badge"],
                "name": row["name"],
                "address": row["address"],
                "key_namespace": row["key_namespace"],
                "card_url": row["card_url"],
                "hosted": row.get("card_text") is not None,
                "status": status,
                "status_problem": reason,
            }
        )
    return agents


def build_switch_off(user_id: str, token_id: str, owner: str) -> dict:
    """The sponsored-ready CIS-8004 revoke for one of the user's brought agents. Never for their own persona."""
    _require_testnet()
    if not token_id.isdigit():
        raise BringError("An agent's number is digits only.", 400)
    _require_proven(user_id, owner)
    _not_anothers(_row(token_id), user_id)
    if str((registration.load_record(user_id) or {}).get("token_id") or "") == token_id:
        raise BringError("That is your persona. Switch it off from Settings, Identity.")
    agent = _agent_view(service.call("agent_of", token_id=token_id))
    if agent is None:
        raise BringError("No agent with that number is registered on Concordium.", 404)
    _yours(agent, owner)
    if agent["status"] != "Active":
        return {"done": True, "transaction": None, "agent": agent}
    built = service.call("build_revoke", token_id=token_id, reason=_OFF_REASON, sender=owner)
    return {"done": False, "transaction": built, "agent": agent}


# Matches a Concordium transaction hash: 64 hex digits.
_TRANSACTION = re.compile(r"^[0-9a-f]{64}$")


def record_sent(user_id: str, *, step: str, transaction: str, owner: str, sponsor: str | None, name: str) -> dict | None:
    """The receipt for one step the user sent. The transaction itself, sender and sponsor, is on Concordium."""
    if step not in STEP_WORDS or not _TRANSACTION.match(transaction):
        raise BringError("That is not a step this page sends.", 400)
    registration.account_bytes(owner)
    _require_proven(user_id, owner)
    if sponsor is not None:
        registration.account_bytes(sponsor)
    words = STEP_WORDS[step].format(name=_clean(name, _NAME_LIMIT, "name"))
    return receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what=words,
        detail=(f"signed by {owner}; Playdeck paid the fee as sponsor {sponsor}" if sponsor else f"signed by {owner}, who paid the fee")
        + f"; transaction {transaction}",
        source=f"bring:{step}:{transaction}",
    )
