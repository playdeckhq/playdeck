"""
Local development only: sign a persona's registration with a test key in place of a wallet.

In the product the owner signs each step in their own Concordium wallet, and this backend never
holds an owner's key. On a developer's machine there may be no wallet, so the three steps can be
signed with a testnet account from a wallet export instead (CONCORDIUM_DEV_OWNER_EXPORT). The
signing itself happens in scripts/concordium-send.mjs, which uses Concordium's own SDK and
refuses anything but a testnet account and the two registry contracts.

The setting is empty by default. With it empty, nothing here can run.
"""

from __future__ import annotations

import json
import logging
import subprocess
from pathlib import Path

import config
from agent.concordium import local_scripts, registration

logger = logging.getLogger(__name__)

# None when this API runs outside the repository, as in a container: then there is no test signer.
_SEND_SCRIPT = local_scripts.script("concordium-send.mjs")
_SIGN_MESSAGE_SCRIPT = local_scripts.script("concordium-sign-message.mjs")
# Signing a message touches no network. Longer than this and Node is not going to answer.
_SIGN_MESSAGE_TIMEOUT_SECONDS = 30
# A transaction is final in about four seconds on testnet. This leaves room for a slow node
# and still ends a call that hangs.
_SEND_TIMEOUT_SECONDS = 180
# One more than the number of steps: the last pass only confirms that nothing is left to do.
_MAX_PASSES = len(registration.STEPS) + 1


class DevSignerError(RuntimeError):
    """The local test key could not sign or send a step."""


def available() -> bool:
    """True when a test key is configured, the network is testnet and the signing script is here."""
    return (
        bool(config.CONCORDIUM_DEV_OWNER_EXPORT)
        and config.CONCORDIUM_NETWORK == registration.ENABLED_NETWORK
        and Path(config.CONCORDIUM_DEV_OWNER_EXPORT).is_file()
        and _SEND_SCRIPT is not None
    )


def owner_account() -> str:
    """The address of the test account in the wallet export. Reads no key material."""
    with open(config.CONCORDIUM_DEV_OWNER_EXPORT, encoding="utf-8") as file:
        return json.load(file)["value"]["address"]


def can_sign_messages() -> bool:
    """True when the test key can stand in for a wallet at sign-in: it is configured and the signing script is here."""
    return available() and _SIGN_MESSAGE_SCRIPT is not None


def sign_message(message: str) -> dict:
    """The test key's signature on a sign-in message, in the form a Concordium wallet hands one back."""
    if not can_sign_messages():
        raise DevSignerError("No local test key is configured (CONCORDIUM_DEV_OWNER_EXPORT).")
    request = json.dumps({"export": config.CONCORDIUM_DEV_OWNER_EXPORT, "message": message})
    try:
        # As in send(): the request goes in on standard input and no shell is involved.
        finished = subprocess.run(
            [config.CONCORDIUM_NODE_BIN, str(_SIGN_MESSAGE_SCRIPT)],
            input=request,
            capture_output=True,
            text=True,
            timeout=_SIGN_MESSAGE_TIMEOUT_SECONDS,
            cwd=_SIGN_MESSAGE_SCRIPT.parent,
            check=False,
        )
    except FileNotFoundError as error:
        raise DevSignerError(f"Node was not found ({config.CONCORDIUM_NODE_BIN}). Set CONCORDIUM_NODE_BIN.") from error
    except subprocess.TimeoutExpired as error:
        raise DevSignerError("The signing script did not answer in time.") from error

    try:
        answer = json.loads(finished.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as error:
        raise DevSignerError(f"The signing script gave no answer: {finished.stderr.strip()[:300]}") from error
    if answer.get("ok") is not True or not isinstance(answer.get("signature"), dict):
        raise DevSignerError(str(answer.get("error", "the signing script failed")))
    return answer["signature"]


def send(transaction: dict) -> str:
    """Sign one built contract call with the test key, send it, wait until it is final. Returns its hash."""
    if not available():
        raise DevSignerError("No local test key is configured (CONCORDIUM_DEV_OWNER_EXPORT).")
    request = json.dumps({"export": config.CONCORDIUM_DEV_OWNER_EXPORT, "built": transaction})
    try:
        # The request goes in on standard input and no shell is involved, so nothing in it is
        # ever read as a command.
        finished = subprocess.run(
            [config.CONCORDIUM_NODE_BIN, str(_SEND_SCRIPT)],
            input=request,
            capture_output=True,
            text=True,
            timeout=_SEND_TIMEOUT_SECONDS,
            cwd=_SEND_SCRIPT.parent,
            check=False,
        )
    except FileNotFoundError as error:
        raise DevSignerError(f"Node was not found ({config.CONCORDIUM_NODE_BIN}). Set CONCORDIUM_NODE_BIN.") from error
    except subprocess.TimeoutExpired as error:
        raise DevSignerError("The transaction was not final in time. Check it on chain before trying again.") from error

    try:
        answer = json.loads(finished.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as error:
        raise DevSignerError(f"The signing script gave no answer: {finished.stderr.strip()[:300]}") from error
    if answer.get("ok") is not True:
        raise DevSignerError(str(answer.get("error", "the signing script failed")))
    return answer["hash"]


def switch_off(user_id: str) -> dict:
    """Switch a persona off for good, signing the revocation with the test key. Returns its state afterwards."""
    result = registration.switch_off(user_id, owner_account())
    transaction_hash = send(result["transaction"])
    logger.info("[concordium] revocation final for %s in %s", user_id, transaction_hash)
    return {**registration.refresh(user_id), "transactions": [{"step": "switch_off", "hash": transaction_hash}]}


def register(user_id: str) -> dict:
    """Take a persona through every step that is still missing, signing each with the test key."""
    owner = owner_account()
    transactions: list[dict] = []
    for _ in range(_MAX_PASSES):
        result = registration.advance(user_id, owner)
        if result["step"] is None:
            return {**result["state"], "transactions": transactions}
        transaction_hash = send(result["transaction"])
        logger.info("[concordium] %s final for %s in %s", result["step"], user_id, transaction_hash)
        transactions.append({"step": result["step"], "hash": transaction_hash})
    # Each pass must move the persona one step on. Still not done after every step was sent
    # means the chain is not showing what was sent, and sending again would not help.
    raise DevSignerError("The steps were sent but the chain does not show them yet. Refresh in a minute.")
