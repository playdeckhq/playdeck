"""
Putting a persona on Concordium, one owner-signed step at a time.

Three contract calls take a persona from nothing to a badge anyone can check, and each needs
the one before it to be final:

  bind_key   Key Registry (CIS-8). Binds the persona's key to the owner's account. The key
             signs a statement naming that account, so nobody can bind a key they do not hold.
  register   Agent Registry (CIS-8004). Mints the agent entry that points at the key. Its
             token address is the badge.
  pin_card   Agent Registry. Records where the Agent Card is served and the SHA-256 of its
             bytes, so the card cannot be swapped later.

The owner's account signs all three: in the owner's wallet, or with a local test key in
development (dev_signer.py). Nothing in this module signs for the owner. It reads where the
persona stands from the chain, builds the next call through the registry service and keeps
the API's record of the result (table persona_concordium).

The chain is the source of truth, so every function here is safe to run again.
"""

from __future__ import annotations

import hashlib
import logging
from dataclasses import dataclass
from datetime import datetime, timezone

import config
from agent import body_client
from agent.concordium import keys, service
from agent.concordium.keys import PersonaKey
from agent.playdeck_identity import load_developer_seed

logger = logging.getLogger(__name__)

STEPS = ("bind_key", "register", "pin_card")

# Only this network is enabled. Everything below (the registry contract, the genesis hash a
# binding statement must carry) belongs to it.
ENABLED_NETWORK = "testnet"
# The Key Registry (CIS-8) on testnet. An agent's entry points back at this contract, so a
# lookup of an agent by its key has to name it.
_KEY_REGISTRY = {"index": 12801, "subindex": 0}
# Hash of testnet's genesis block. A binding statement carries it, so a statement signed for
# testnet cannot be replayed on another Concordium network.
_GENESIS_HASH = bytes.fromhex("4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796")
# Every statement the Key Registry accepts starts with these bytes.
_STATEMENT_PREFIX = b"CIS-8/v1/canonical"

_BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
# A Concordium account address is base58check: a version byte (1), 32 bytes and a 4-byte checksum.
_ACCOUNT_VERSION = 1
_ACCOUNT_BYTES = 32
_CHECKSUM_BYTES = 4

# What another agent may ask a persona for. The card says no more than this about its owner:
# its address is recorded on a public chain, so the owner's profile stays out of it.
_CARD_DESCRIPTION = (
    "A persona on Playdeck. It acts for its owner, asks before anything leaves the owner's "
    "accounts, and answers only agents that have a verified owner."
)
_CARD_SKILLS = [
    {
        "id": "schedule",
        "name": "Schedule a meeting",
        "description": "Agrees a time with another persona and proposes it to both owners.",
        "tags": ["calendar"],
    },
    {
        "id": "introduce",
        "name": "Ask for an introduction",
        "description": "Passes an introduction request to its owner.",
        "tags": ["network"],
    },
]


class RegistrationError(RuntimeError):
    """The persona cannot take the next step, for a reason the person using the app can act on."""


@dataclass(frozen=True)
class ChainState:
    """Where a persona's key stands on chain right now."""

    owner: str | None = None
    token_id: str | None = None
    badge: str | None = None
    agent_uri: str | None = None
    card_hash: str | None = None
    revoked: bool = False


def account_bytes(address: str) -> bytes:
    """Decode a Concordium account address to its 32 bytes, checking its checksum."""
    number = 0
    for character in address:
        digit = _BASE58_ALPHABET.find(character)
        if digit < 0:
            raise RegistrationError("That is not a Concordium account address.")
        number = number * 58 + digit
    # Each leading "1" in base58 stands for one leading zero byte, which the number alone loses.
    leading_zeros = len(address) - len(address.lstrip("1"))
    raw = b"\x00" * leading_zeros + number.to_bytes((number.bit_length() + 7) // 8, "big")

    if len(raw) != 1 + _ACCOUNT_BYTES + _CHECKSUM_BYTES or raw[0] != _ACCOUNT_VERSION:
        raise RegistrationError("That is not a Concordium account address.")
    payload, checksum = raw[:-_CHECKSUM_BYTES], raw[-_CHECKSUM_BYTES:]
    if hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:_CHECKSUM_BYTES] != checksum:
        raise RegistrationError("That Concordium account address has a typing error in it.")
    return payload[1:]


def _require_enabled_network() -> None:
    if config.CONCORDIUM_NETWORK != ENABLED_NETWORK:
        raise RegistrationError(f"Only Concordium {ENABLED_NETWORK} is enabled in this build.")


def _table():
    return config.get_supabase().table("persona_concordium")


def _persona(user_id: str) -> dict:
    result = (
        config.get_supabase().table("persona_agents").select("*").eq("user_id", user_id).eq("active", True).execute()
    )
    if not result.data:
        raise RegistrationError("Create your persona first.")
    return result.data[0]


def persona_key(persona: dict) -> PersonaKey:
    """The key this persona signs with on the chain named by CONCORDIUM_KEY_NAMESPACE."""
    seed = load_developer_seed(config.PLAYDECK_DEVELOPER_KEYPAIR_PATH)
    return keys.derive(seed, persona["derivation_index"], config.CONCORDIUM_KEY_NAMESPACE)


def key_of(user_id: str) -> PersonaKey:
    """The key of this user's persona. Raises RegistrationError when the user has no persona."""
    return persona_key(_persona(user_id))


def card_url(user_id: str) -> str:
    """Where this persona's Agent Card is served. The address is pinned on chain with the card's hash."""
    base = config.CONCORDIUM_CARD_BASE_URL.rstrip("/")
    if not base:
        raise RegistrationError("No public address is set for Agent Cards (CONCORDIUM_CARD_BASE_URL).")
    return f"{base}/api/concordium/{user_id}/agent-card.json"


def _reference(key: PersonaKey) -> dict:
    return {"contract_address": _KEY_REGISTRY, "kind": "Cis8", "key": key.external_key()}


def read_chain(key: PersonaKey) -> ChainState:
    """Ask the chain, through the registry service, where this key stands."""
    binding = service.call("owner_of_key", external_key=key.external_key())
    if not isinstance(binding, dict) or not binding.get("owner"):
        return ChainState()
    owner = binding["owner"]

    agent = service.call("agent_by_external_reference", external_reference=_reference(key))
    if not isinstance(agent, dict) or agent.get("token_id") is None:
        return ChainState(owner=owner)
    return ChainState(
        owner=owner,
        token_id=str(agent["token_id"]),
        badge=agent.get("token_address"),
        agent_uri=agent.get("agent_uri"),
        card_hash=agent.get("metadata_hash_hex"),
        revoked=agent.get("status") != "Active",
    )


def _status_of(chain: ChainState, record: dict | None, url: str) -> str:
    if chain.owner is None:
        return "none"
    if chain.token_id is None:
        return "key_bound"
    if chain.revoked:
        return "revoked"
    held = record or {}
    # Pinned: the chain pins the card this record holds, at the address that card was written for. Today's address
    # (`url`) stands in only for a record that stored none. The API's public address can change after a pin; the
    # card is still the pinned one then, and measuring it against today's address would read "registered" for good.
    written_for = held.get("card_url") or url
    if held.get("card_hash") and chain.card_hash == held["card_hash"] and chain.agent_uri == written_for:
        return "pinned"
    return "registered"


def _expect_binding_statement(statement: bytes, owner: str, key: PersonaKey) -> None:
    """
    Refuse to sign anything but a statement that binds this key to this owner on this network.

    The statement comes from the registry service, and the persona's key is about to sign it.
    Without this check a service that was wrong, or taken over, could have the key sign a
    message meant for something else, such as a sign-in to another site.
    """
    # The X coordinate is in both encodings of the key, compressed and uncompressed, so this
    # holds whichever one the registry writes into the statement.
    x_coordinate = bytes.fromhex(key.public_key_hex)[1:33]
    required = (account_bytes(owner), _GENESIS_HASH, key.namespace.encode(), x_coordinate)
    if not statement.startswith(_STATEMENT_PREFIX) or any(part not in statement for part in required):
        raise service.RegistryError("The registry service returned a statement that does not bind this key to this owner.")


def _build_bind_key(key: PersonaKey, owner: str) -> dict:
    canonical = service.call(
        "build_cis8_canonical_bytes",
        concordium_account=owner,
        external_namespace=key.namespace,
        external_key_namespace=key.namespace,
        external_key_type=keys.KEY_TYPE,
        external_public_key_hex=key.public_key_hex,
        proof_scheme=keys.PROOF_SCHEME,
    )
    statement = bytes.fromhex(canonical["bytes_hex"])
    _expect_binding_statement(statement, owner, key)
    return service.call(
        "build_cis8_register",
        external_key=key.external_key(),
        proof={"scheme": keys.PROOF_SCHEME, "signature_hex": key.sign_personal(statement)},
        metadata=[],
        sender=owner,
    )


def _build_card(persona: dict, key: PersonaKey, owner: str, token_id: str, url: str) -> tuple[str, str]:
    """Have the registry service write the Agent Card. Returns its exact text and that text's SHA-256."""
    handle = (persona.get("agent_handle") or "").strip()
    endpoint = (persona.get("webhook_url") or "").rstrip("/")
    card = service.call(
        "build_agent_card",
        name=f"{handle}'s persona" if handle else "A Playdeck persona",
        description=_CARD_DESCRIPTION,
        agent_uri=url,
        owner_account=owner,
        token_id=token_id,
        version="0.1.0",
        skills=_CARD_SKILLS,
        provider={"organization": "Playdeck", "url": "https://www.playdeck.co"},
        documentation_url="https://www.playdeck.co/#concordium",
        external_reference={"kind": "Cis8", "namespace": key.namespace, "identifier": key.address},
        # Where other agents reach this persona. A card is public, so an address only this
        # machine can reach (plain http, as in local development) is left out of it.
        services={"a2a": f"{endpoint}/a2a/v1"} if endpoint.startswith("https://") else None,
    )
    text = card.get("agent_card_json")
    if not isinstance(text, str):
        raise service.RegistryError("The registry service returned no Agent Card.")
    # These exact bytes are served and hashed. Parsing and writing the JSON again could move a
    # space or reorder a key, and the pinned hash would no longer match.
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    if card.get("metadata_hash_hex") != digest:
        raise service.RegistryError("The Agent Card does not match the hash the registry service gave for it.")
    return text, digest


def _save(user_id: str, key: PersonaKey, **fields) -> dict:
    row = {
        "user_id": user_id,
        "network": config.CONCORDIUM_NETWORK,
        "key_namespace": key.namespace,
        "key_address": key.address,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        **fields,
    }
    result = _table().upsert(row, on_conflict="user_id").execute()
    return result.data[0] if result.data else row


def load_record(user_id: str) -> dict | None:
    result = _table().select("*").eq("user_id", user_id).execute()
    return result.data[0] if result.data else None


def _sync(user_id: str, key: PersonaKey, chain: ChainState, record: dict | None, url: str) -> dict:
    """Write what the chain says into the API's record, and return the record."""
    status = _status_of(chain, record, url)
    saved = _save(user_id, key, owner_account=chain.owner, token_id=chain.token_id, badge=chain.badge, status=status)
    # Told only once the record says revoked: when the save fails, the next refresh still sees the change and tells
    # the body then.
    if status == "revoked" and (record or {}).get("status") != "revoked":
        _switch_off_body(user_id)
    return saved


def _switch_off_body(user_id: str) -> None:
    """
    The first time the API sees this persona revoked, tell the agents' body to switch its agent off now rather than
    at its next check of the level. Best effort: a failure is logged and the refresh goes on, because the body asks
    for the level before every wake, run and send (agent/power.py answers "off" from the record just written), and
    that check is what holds the agent off (BUILD-PLAN-COMPUTER.md, section 7).
    """
    if not body_client.configured():
        return
    try:
        name = body_client.name_for_user(user_id)
        if name is not None:
            body_client.push_level(name, body_client.OFF)
    # Broad on purpose: nothing that goes wrong while telling the body may fail a refresh that recorded a revoke.
    except Exception as error:
        logger.warning(
            "[registration] %s is revoked, but the body could not be told to switch its agent off: %s: %s",
            user_id[:8],
            type(error).__name__,
            error,
        )


def _digits(amount: int | None) -> str | None:
    """An amount as text. A browser reads a JSON number as a float, and money is never a float."""
    return None if amount is None else str(int(amount))


def describe(user_id: str, record: dict | None) -> dict:
    """The record in the shape the app shows it. Reads nothing from the chain."""
    status = (record or {}).get("status", "none")
    reached = {"none": 0, "key_bound": 1, "registered": 2, "pinned": 3, "revoked": 3}[status]
    return {
        "user_id": user_id,
        "network": (record or {}).get("network", config.CONCORDIUM_NETWORK),
        "status": status,
        "key": None if record is None else {"namespace": record["key_namespace"], "address": record["key_address"]},
        "owner_account": (record or {}).get("owner_account"),
        "token_id": (record or {}).get("token_id"),
        "badge": (record or {}).get("badge"),
        "card_url": (record or {}).get("card_url"),
        "card_hash": (record or {}).get("card_hash"),
        "steps": [{"id": step, "done": position < reached} for position, step in enumerate(STEPS)],
        # What a call to this persona costs, in micro CCD, as digits. None: calls are free.
        "price_micro_ccd": _digits((record or {}).get("price_micro_ccd")),
        "updated_at": (record or {}).get("updated_at"),
    }


def status(user_id: str) -> dict:
    """Where the persona stood when the chain was last read. Fast: it reads only the API's record."""
    record = load_record(user_id)
    state = describe(user_id, record)
    if record is None:
        # Nothing was read from the chain yet. The key is known anyway, so the app can show it.
        key = persona_key(_persona(user_id))
        state["key"] = {"namespace": key.namespace, "address": key.address}
    return state


def refresh(user_id: str) -> dict:
    """Read the chain again and bring the record up to date. Run after the owner has signed a step."""
    _require_enabled_network()
    key = persona_key(_persona(user_id))
    record = _sync(user_id, key, read_chain(key), load_record(user_id), card_url(user_id))
    return describe(user_id, record)


# What the chain is told when an owner switches a persona off. Public, like everything on chain.
_OFF_REASON = "Switched off by its owner"


def switch_off(user_id: str, owner: str) -> dict:
    """
    Build the call that switches this persona off: the revocation of its agent entry, for
    `owner` to sign. Returns {"transaction", "state"}.

    Once it is final every gate turns the persona away, and it takes no calls from agents. It
    cannot be undone from here: the entry stays on chain, marked as revoked.
    """
    _require_enabled_network()
    account_bytes(owner)
    key = persona_key(_persona(user_id))
    chain = read_chain(key)
    record = _sync(user_id, key, chain, load_record(user_id), card_url(user_id))
    if chain.token_id is None:
        raise RegistrationError("This persona has no agent on Concordium to switch off.")
    if chain.revoked:
        raise RegistrationError("This persona is already switched off on Concordium.")
    if chain.owner != owner:
        raise RegistrationError("Only the account that owns this persona can switch it off.")
    transaction = service.call("build_revoke", token_id=chain.token_id, reason=_OFF_REASON, sender=owner)
    return {"transaction": transaction, "state": describe(user_id, record)}


def is_switched_off(user_id: str) -> bool:
    """True when the owner has revoked this persona on Concordium, as the API last read it."""
    return (load_record(user_id) or {}).get("status") == "revoked"


def advance(user_id: str, owner: str) -> dict:
    """
    Work out the next step for this persona and build its contract call for `owner` to sign.

    Returns {"step", "transaction", "state"}. `step` and `transaction` are None once all three
    steps are final on chain.
    """
    _require_enabled_network()
    # Raises unless `owner` is a well-formed account address with a correct checksum.
    account_bytes(owner)
    persona = _persona(user_id)
    key = persona_key(persona)
    url = card_url(user_id)
    chain = read_chain(key)
    record = _sync(user_id, key, chain, load_record(user_id), url)

    if chain.owner is not None and chain.owner != owner:
        raise RegistrationError(
            f"This persona's key is already bound to another account ({chain.owner}). Use that account, or revoke the binding from it first."
        )
    if chain.revoked:
        raise RegistrationError("This persona was revoked on Concordium by its owner.")

    step: str | None = None
    transaction: dict | None = None
    if chain.owner is None:
        step, transaction = "bind_key", _build_bind_key(key, owner)
    elif chain.token_id is None:
        step = "register"
        transaction = service.call("build_register", external_reference=_reference(key), initial_metadata=[], sender=owner)
    elif record["status"] != "pinned":
        step = "pin_card"
        # A card written for this agent and address is kept and pinned as it is. Writing a new
        # one here would change the bytes under a pin call the owner may already be signing.
        reusable = record.get("card_json") and record.get("card_url") == url
        text, digest = (record["card_json"], record["card_hash"]) if reusable else _build_card(persona, key, owner, chain.token_id, url)
        # The card is stored before its hash is pinned, so it is already being served when the
        # pin becomes final.
        record = _save(user_id, key, card_url=url, card_json=text, card_hash=digest)
        transaction = service.call(
            "build_set_agent_uri", token_id=chain.token_id, agent_uri=url, metadata_hash_hex=digest, sender=owner
        )

    return {"step": step, "transaction": transaction, "state": describe(user_id, record)}
