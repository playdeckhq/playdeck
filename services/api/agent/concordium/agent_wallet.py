"""
Point the persona's Agent Registry entry at the persona's own account, so buyers pay the persona itself.

CIS-8004 sets an agent's agentWallet to the owner's account at register. Changing it takes two signatures: the
new wallet's account signs the 162-byte `CIS-8004/v1/setAgentWallet` message (the vault does this for the
persona's account, and signs nothing else of that kind), and the owner sends the `setAgentWallet` call from
their own account, sponsored like every other owner call.

Verified by Concordium: the contract checks both signatures, the live nonce and the deadline, and from then on
`getAgentWallet` names the persona's account; buyers check payTo against it (sellers.py). Asserted by Playdeck:
that the vault's account belongs to this persona. Until the vault is redeployed with the signing route, this
says so and the wallet stays the owner's account.
"""

from __future__ import annotations

import hashlib
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from agent import receipts
from agent.concordium import registration, sellers, service
from services import vault_client

# How long the signed message stays good. The owner approves the call in their wallet right after it is built.
_DEADLINE_MS = 10 * 60 * 1000
# The CIS-8004 setAgentWallet signed message is 162 bytes (CIS-8004 spec, "setAgentWallet signed message").
_MESSAGE_BYTES = 162


def _unavailable(reason: str, wallet: str | None) -> dict:
    return {"status": "unavailable", "reason": reason, "wallet": wallet, "transaction": None}


def prepare(user_id: str, owner: str, *, now_ms=lambda: int(time.time() * 1000)) -> dict:
    """
    Build the owner's setAgentWallet call naming the persona's own account. Returns {"status", "reason", "wallet",
    "transaction"}: status "ready" with the call to sign, "done" when chain already names the persona's account,
    or "unavailable" with the reason payments stay with the owner's account.
    """
    registration.account_bytes(owner)
    token_id = (registration.load_record(user_id) or {}).get("token_id")
    if token_id is None:
        raise registration.RegistrationError("Link the persona on Concordium first.")
    token_id = str(token_id)
    agent = service.call("agent_of", token_id=token_id)
    if not isinstance(agent, dict) or agent.get("status") != "Active":
        raise registration.RegistrationError("Concordium does not show this persona as active.")
    if agent.get("owner_account") != owner:
        raise registration.RegistrationError("Only the account that owns this persona can change where it is paid.")
    current = agent.get("agent_wallet")

    try:
        account = vault_client.wallet_address(user_id)
    except vault_client.VaultUnavailable as error:
        return _unavailable(f"The persona's vault could not be asked ({error}), so payments stay with your account.", current)
    if not account:
        return _unavailable("Set up the persona's wallet first. Until then payments go to your account.", current)
    if current == account:
        return {"status": "done", "reason": None, "wallet": account, "transaction": None}

    deadline = now_ms() + _DEADLINE_MS
    canonical = service.call("set_agent_wallet_canonical_bytes", token_id=token_id, new_wallet=account, deadline_unix_ms=deadline)
    message_hex = str((canonical or {}).get("bytes_hex", ""))
    if len(message_hex) != 2 * _MESSAGE_BYTES or canonical.get("owner_account") != owner:
        raise service.RegistryError("The registry service gave a setAgentWallet message this app does not expect.")
    try:
        signed = vault_client.wallet_agent_wallet_sign(user_id, token_id=token_id, owner=owner, message_hex=message_hex)
    except vault_client.VaultOutdated:
        return _unavailable("The persona's vault cannot sign for its account yet. Payments stay with your account until it is updated.", current)
    except vault_client.VaultUnavailable as error:
        return _unavailable(f"The persona's vault did not sign ({error}), so payments stay with your account.", current)
    # The vault's answer is checked here as the contract will check it, so a bad signature never reaches the owner.
    try:
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(signed["public_key"])).verify(bytes.fromhex(signed["signature"]), bytes.fromhex(message_hex))
    except (InvalidSignature, KeyError, ValueError) as error:
        raise vault_client.VaultUnavailable("the vault's signature over the setAgentWallet message does not hold") from error
    if signed.get("account") != account:
        raise vault_client.VaultUnavailable("the vault signed for another account than the persona's")

    receipts.record(
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Your persona's account agreed to receive its payments",
        detail=f"the vault signed the Agent Registry's setAgentWallet message for agent {token_id} naming {account}; it takes effect when you send the call",
        source=f"agent-wallet:{hashlib.sha256(bytes.fromhex(message_hex)).hexdigest()}",
    )
    transaction = service.call(
        "build_set_agent_wallet", token_id=token_id, new_wallet=account, deadline_unix_ms=deadline, signature_hex=signed["signature"], sender=owner
    )
    return {"status": "ready", "reason": None, "wallet": account, "transaction": transaction}


def moved(user_id: str) -> None:
    """After the owner's setAgentWallet call is final: read the wallet from chain again on the next price."""
    token_id = (registration.load_record(user_id) or {}).get("token_id")
    if token_id is not None:
        sellers.forget_wallet(str(token_id))
