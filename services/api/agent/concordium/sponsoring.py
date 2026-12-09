"""
Playdeck pays the fee for an owner's registry calls, and for the escrow calls of Playdeck Market (sponsored
transactions, Concordium protocol 10).

The owner signs each call in their own wallet and stays its sender, so the chain shows them as the accountable
owner; Playdeck's gateway co-signs as sponsor and pays the fee, so the owner can hold 0 CCD. The gateway decides
what it co-signs (services/gateway/src/sponsor.ts: registry and entrypoint allow-list, dry run, energy and daily
caps). This module asks it, and refuses to ask for a call that is not one of this persona's own registry steps.

When the gateway refuses or cannot be reached, the owner sends the same call unsponsored and pays the fee
themselves. Each sent step leaves a receipt naming the sender and, when there was one, the sponsor. The receipt
is Playdeck's record; the transaction itself, with sender and sponsor on separate lines, is on Concordium.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import re

import httpx

import config
from agent import receipts
from agent.concordium import registration

logger = logging.getLogger(__name__)

# The owner calls Playdeck asks the sponsor to pay for, by contract. The gateway keeps its own copy of this list
# and is the one that decides; this copy stops the API from passing on anything else.
_OWNER_CALLS = {
    (12801, 0): {"CIS-8.registerExternalKey", "CIS-8.revoke"},
    (12802, 0): {"CIS-8004.register", "CIS-8004.setAgentURI", "CIS-8004.setMetadata", "CIS-8004.setAgentWallet", "CIS-8004.revoke"},
}
_TIMEOUT_SECONDS = 20.0
# Keeps the caller hash of this use apart from any other keyed hash of a user id made with the same key.
_CALLER_LABEL = b"playdeck-sponsor-caller:"
# A Concordium transaction hash: SHA-256 in hex, 64 characters.
_TRANSACTION = re.compile(r"^[0-9a-f]{64}$")

# How each step reads on a receipt.
_STEP_WORDS = {
    "bind_key": "bound your agent's key to your account",
    "register": "registered your agent in the Agent Registry",
    "pin_card": "pinned your agent's card",
    "switch_off": "switched your agent off",
    "set_wallet": "pointed your agent's payments at its own account",
}


def _owner_call(call: dict) -> bool:
    address = call.get("contract_address") if isinstance(call.get("contract_address"), dict) else {}
    try:
        key = (int(address.get("index")), int(address.get("subindex")))
    except (TypeError, ValueError):
        return False
    return call.get("receive_name") in _OWNER_CALLS.get(key, set())


def _caller(user_id: str) -> str:
    """
    Who asks the gateway, as it counts free calls: an HMAC-SHA256 of the user id under the gate key, so the same person
    is always the same caller and the gateway's log holds no user id. Counted per caller rather than per sender: until
    a persona's key is bound, a call may name any sender, so a count per sender could be spent by a stranger naming
    another owner's account.
    """
    return hmac.new(config.CONCORDIUM_GATE_KEY.encode(), _CALLER_LABEL + user_id.encode(), hashlib.sha256).hexdigest()


def sponsor(user_id: str, owner: str, call: dict) -> dict:
    """
    Ask the gateway to co-sign one registry call for `owner` to sign as sender. Returns {"sponsored": True,
    "sponsor", "transaction", "expiry"}, or {"sponsored": False, "reason"} when the owner has to pay the fee.
    """
    registration.account_bytes(owner)
    record = registration.load_record(user_id) or {}
    bound = record.get("owner_account")
    # Once the key is bound, only its owner's calls are paid for. Before that the first step decides who owns it.
    if bound and bound != owner:
        raise registration.RegistrationError("Only the account that owns this agent can send its registry calls.")
    if not _owner_call(call):
        return {"sponsored": False, "reason": "Playdeck pays the fee only for your agent's registry calls."}
    return _co_signed(user_id, owner, call)


def sponsor_escrow(user_id: str, sender: str, call: dict) -> dict:
    """
    Ask the gateway to co-sign one Playdeck Market escrow call (open, release or refund) for `sender` to sign in their
    own wallet. The caller (api/market.py) built `call` from the deal itself, so the browser cannot change the amount,
    the seller or the escrow id; the gateway's dry run, as `sender`, is what tells whether the contract takes it. Only
    `open` carries CCD, the buyer's own. Same answer as `sponsor`.
    """
    registration.account_bytes(sender)
    return _co_signed(user_id, sender, call)


def _co_signed(user_id: str, owner: str, call: dict) -> dict:
    base = config.CONCORDIUM_GATEWAY_URL.rstrip("/")
    if not base or not config.CONCORDIUM_GATE_KEY:
        return {"sponsored": False, "reason": "This server has no fee payer set up."}
    try:
        response = httpx.post(
            f"{base}/internal/sponsor",
            headers={"X-Gate-Key": config.CONCORDIUM_GATE_KEY},
            json={"caller": _caller(user_id), "sender": owner, "network": registration.ENABLED_NETWORK, "call": call},
            timeout=_TIMEOUT_SECONDS,
        )
        body = response.json()
    except (httpx.HTTPError, ValueError) as error:
        logger.warning("[sponsoring] the gate could not be asked to pay a fee: %s", error)
        return {"sponsored": False, "reason": "Playdeck's fee payer could not be reached."}
    if response.status_code == 200 and isinstance(body, dict) and body.get("sponsored") is True and isinstance(body.get("transaction"), str):
        return {"sponsored": True, "sponsor": body.get("sponsor"), "transaction": body["transaction"], "expiry": body.get("expiry")}
    reason = body.get("reason") if isinstance(body, dict) else None
    return {"sponsored": False, "reason": str(reason or f"Playdeck's fee payer answered {response.status_code}.")}


def record_sent(user_id: str, *, step: str, transaction: str, sender: str, sponsor_account: str | None) -> dict | None:
    """
    The receipt for one registry call the owner sent from their wallet: who signed it and who paid the fee. The
    names are as the app reported them; the transaction on Concordium is where anyone checks them.
    """
    if step not in _STEP_WORDS or not _TRANSACTION.match(transaction):
        raise registration.RegistrationError("That is not a registry call this app sends.")
    registration.account_bytes(sender)
    if sponsor_account is not None:
        registration.account_bytes(sponsor_account)
    paid_by = f"Playdeck paid the fee as sponsor ({sponsor_account})" if sponsor_account else "you paid the fee"
    return receipts.record(
        user_id,
        kind="permission" if step in ("bind_key", "register", "set_wallet") else "action",
        decided_by="you",
        outcome="done",
        what=f"You {_STEP_WORDS[step]} on Concordium",
        detail=f"signed in your wallet by {sender}; {paid_by}; transaction {transaction}",
        # One receipt for one transaction, however often the app reports it.
        source=f"concordium:{transaction}",
    )
