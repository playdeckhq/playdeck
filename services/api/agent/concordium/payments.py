"""
Paying for a persona: buying one answer from a paid agent service, inside the owner's limit.

A paid service answers a request with 402 and its price (the x402 way). The persona then pays
in CCD on Concordium and asks again. The network fee is carried by the seller's facilitator as
sponsor, so the price is all the persona's owner pays.

Three things hold for every payment:

  * The persona signs the request with its own key, so the seller can check who is buying.
  * The owner's limit is enforced twice: by the payment library before anything is signed, and
    by the paying script's own ceiling.
  * A payment made, and a payment refused by the limit, each leave a receipt.

The paying account is, for now, a testnet account from a wallet export on the developer's
machine (CONCORDIUM_DEV_OWNER_EXPORT), signed in scripts/x402-pay.mjs. In the product the
persona's wallet lives inside the vault. With the setting empty nothing here can run.
"""

from __future__ import annotations

import json
import logging
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

import config
from agent import receipts
from agent.concordium import local_scripts, registration, request_proof

logger = logging.getLogger(__name__)

# None when this API runs outside the repository, as in a container: then nothing can be paid.
_PAY_SCRIPT = local_scripts.script("x402-pay.mjs")
# A payment is final in a few seconds on testnet. This leaves room for a slow seller and a slow
# node, and still ends a call that hangs.
_PAY_TIMEOUT_SECONDS = 150
# One CCD is this many micro CCD. Amounts are whole numbers of micro CCD everywhere in this file.
_MICRO_CCD_PER_CCD = 1_000_000
# Paying means asking twice: once to learn the price, once with the payment. Each request needs
# a signature of its own, because a signature may be used only once.
_REQUESTS_PER_PURCHASE = 2


class PaymentError(RuntimeError):
    """The purchase could not be made. The message is one a person can read."""


def format_ccd(micro_ccd: int) -> str:
    """An amount of micro CCD in CCD, with no trailing zeros: 20000 -> "0.02"."""
    whole, fraction = divmod(micro_ccd, _MICRO_CCD_PER_CCD)
    digits = f"{fraction:06d}".rstrip("0")
    return f"{whole}.{digits}" if digits else str(whole)


def limit_micro_ccd() -> int:
    """The most one payment may cost: the owner's rule."""
    return int(config.CONCORDIUM_MAX_PAYMENT_MICRO_CCD)


def available() -> bool:
    """True when a paying test account is configured, the network is testnet and the paying script is here."""
    return (
        bool(config.CONCORDIUM_DEV_OWNER_EXPORT)
        and config.CONCORDIUM_NETWORK == registration.ENABLED_NETWORK
        and Path(config.CONCORDIUM_DEV_OWNER_EXPORT).is_file()
        and _PAY_SCRIPT is not None
    )


def _run(request: dict) -> dict:
    """Hand one purchase to the paying script and return its answer."""
    try:
        # The request goes in on standard input and no shell is involved, so nothing in it is
        # ever read as a command.
        finished = subprocess.run(
            [config.CONCORDIUM_NODE_BIN, str(_PAY_SCRIPT)],
            input=json.dumps(request),
            capture_output=True,
            text=True,
            timeout=_PAY_TIMEOUT_SECONDS,
            cwd=_PAY_SCRIPT.parent,
            check=False,
        )
    except FileNotFoundError as error:
        raise PaymentError(f"Node was not found ({config.CONCORDIUM_NODE_BIN}). Set CONCORDIUM_NODE_BIN.") from error
    except subprocess.TimeoutExpired as error:
        raise PaymentError("The seller or the chain did not answer in time. Check the Receipts page before trying again.") from error
    try:
        return json.loads(finished.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError) as error:
        raise PaymentError(f"The paying script gave no answer: {finished.stderr.strip()[:300]}") from error


def _short(account: str) -> str:
    return account if len(account) <= 13 else f"{account[:6]}…{account[-6:]}"


def buy(user_id: str, url: str, run=_run) -> dict:
    """
    Fetch `url` for this user's persona, paying the seller when it asks and the price is within
    the owner's limit.

    Returns {"status", "body", "price", "paid"}: `paid` is None when the seller asked for
    nothing, else the transaction and the amount. Raises PaymentError when nothing could be bought.
    """
    if not available():
        raise PaymentError("This server has no account set up to pay from.")
    host = urlsplit(url).hostname
    if not host:
        raise PaymentError("That is not an address a service can be reached at.")
    proof = request_proof.for_persona(user_id)
    if proof is None:
        # A purchase is made in the owner's name. Without a verified owner there is no name to make it in.
        raise PaymentError("Your persona needs a verified owner before it can pay anyone.")

    limit = limit_micro_ccd()
    rule = f"payments up to {format_ccd(limit)} CCD"
    answer = run(
        {
            "export": config.CONCORDIUM_DEV_OWNER_EXPORT,
            "url": url,
            "max_micro_ccd": str(limit),
            "proofs": [proof.headers("GET", url, {}, b"") for _ in range(_REQUESTS_PER_PURCHASE)],
        }
    )
    price = answer.get("price") if isinstance(answer.get("price"), dict) else None

    if answer.get("ok") is not True:
        refusal = _over_the_rule(price, limit)
        if refusal:
            receipts.record(
                user_id,
                kind="action",
                decided_by="rule",
                outcome="refused",
                what=f"Did not pay {refusal} to {_short(price['payTo'])} for {host}",
                detail=rule,
            )
            raise PaymentError(f"{host} asks {refusal}, and your limit is {format_ccd(limit)} CCD a payment. Nothing was paid.")
        raise PaymentError(f"Nothing was bought from {host}: {str(answer.get('error', 'the paying script failed'))[:300]}")

    paid = answer.get("paid") if isinstance(answer.get("paid"), dict) else None
    if paid and price:
        amount = f"{format_ccd(int(price['amount']))} CCD"
        receipts.record(
            user_id,
            kind="action",
            decided_by="rule",
            outcome="done",
            what=f"Paid {amount} to {_short(price['payTo'])} for {host}",
            detail=rule,
            # One receipt for one transaction, however often this is retried.
            source=f"payment:{paid.get('transaction')}",
        )
        paid = {"transaction": paid.get("transaction"), "amount": amount, "pay_to": price["payTo"]}
    return {"status": answer.get("status"), "body": answer.get("body"), "price": price, "paid": paid}


def _over_the_rule(price: dict | None, limit: int) -> str | None:
    """How the seller's price breaks the owner's rule, as words for a receipt. None when it does not."""
    if not price:
        return None
    amount, asset = str(price.get("amount", "")), str(price.get("asset", ""))
    if asset != "CCD":
        return f"in {asset or 'another asset'}"
    if amount.isdigit() and int(amount) > limit:
        return f"{format_ccd(int(amount))} CCD"
    return None
