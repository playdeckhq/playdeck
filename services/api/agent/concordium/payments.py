"""
Paying for a persona: buying one answer from a paid agent service, inside the owner's limit.

A paid service answers a request with 402 and its price (the x402 way). The persona then pays
in CCD, or in EUDemo (a test euro token, agent/concordium/tokens.py), on Concordium and asks again. The network fee is carried by the seller's facilitator as
sponsor, so the price is all the persona's owner pays.

Four things hold for every payment:

  * Money follows proof: the persona pays only while its owner is at level facts (agent/power.py). Any other level
    is refused, with a receipt, before a spend request is written or approved, or the vault or the chain is asked
    anything. `buy` and `pay_spend` ask first, so a caller cannot go around it. An outside agent's request to buy is
    the one thing taken earlier: agent/orchestrator.py stages it for the owner's approval before the tool runs, and
    the tool is then refused here.
  * The persona signs the request with its own key, so the seller can check who is buying.
  * The owner's limit is enforced twice: by the payment library before anything is signed, and
    by the paying script's own ceiling.
  * A payment made, and a payment refused by the limit, each leave a receipt.

Two ways to pay, tried in this order:

  * The persona's own testnet account, whose key is held in the sealed vault. Every spend first
    becomes a spend request with the exact price (agent/budgets.py), comes out of a budget the owner
    set, and waits for the owner's passkey unless it is inside that budget's no-tap limit. The vault
    signs the transfer only for the approved payee and amount, once, with the approval's receipt hash
    in the memo. This works on the hosted API: it needs no Node and no file.
  * Local development only: a testnet account from a wallet export on the developer's machine
    (CONCORDIUM_DEV_OWNER_EXPORT), signed in scripts/x402-pay.mjs, inside the per-payment limit.
"""

from __future__ import annotations

import base64
import json
import logging
import re
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

import config
from agent import budgets, power, receipts
from agent.concordium import local_scripts, registration, request_proof, sellers, tokens
from services import public_address, telegram_notify, vault_client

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
# Concordium's wallet proxy for testnet: answers an account's next nonce over plain HTTPS.
WALLET_PROXY = "https://wallet-proxy.testnet.concordium.com"
# A seller's answer is read whole up to this, the same cut the paying script makes.
_MAX_BODY_CHARACTERS = 65_536
# Bytes read off the wire at most: four per character covers any UTF-8 text cut at the limit above, and a
# seller that streams without end is cut off here instead of filling memory.
_MAX_BODY_BYTES = 4 * _MAX_BODY_CHARACTERS
# The x402 Concordium facilitator takes a transfer that expires at most this far ahead, and the client
# library leaves five seconds of its window unused, so a transfer is not refused for arriving late.
_MAX_TRANSFER_SECONDS = 600
_EXPIRY_MARGIN_SECONDS = 5
# A seller's reason for turning a payment down is its own text, shown to the owner and read by the persona's model.
# Kept to plain letters, digits and simple punctuation, and short, so it can carry no markup and little instruction.
# The pattern matches every run of other characters, which is replaced by a space.
_REASON_CHARACTERS = re.compile(r"[^A-Za-z0-9 _.,:;()'/-]+")
_MAX_REASON_CHARACTERS = 80
# Reasons sellers give in x402 refusals that have a plain meaning for the owner.
_REASON_WORDS = {
    "buyer_proof_required": "it asks your agent's account to prove who stands behind it before it takes a payment",
}
# Paying is a power of level 2 (BUILD-PLAN-COMPUTER.md, section 2.2): money leaves only when an accountable adult has
# proved, on Concordium, that they stand behind the agent. Per level below that: what the owner is told, and the rule
# the refusal's receipt names. An unknown level is answered as visitor. EUDemo asks for nothing more here: its issuer
# lists an account only on a nationality proof, the chain moves it only between listed accounts, and both accounts
# are looked up before a price is asked for or paid (budgets.not_on_allow_list).
_LEVEL_REFUSALS: dict[str, tuple[str, str]] = {
    power.VISITOR: (
        "Verify yourself as the owner on Concordium and prove you are an adult there first. Nothing was paid.",
        "paying needs an owner verified on Concordium who proved they are an adult",
    ),
    power.VERIFIED: (
        "Prove you are an adult on Concordium first. Your agent pays only for an owner who proved it in the last "
        "90 days. Nothing was paid.",
        "paying needs your proof on Concordium that you are an adult, from the last 90 days",
    ),
    power.OFF: (
        "Your agent is switched off on Concordium, so it pays no one. Nothing was paid.",
        "your agent is switched off on Concordium",
    ),
}
# A host as a refusal's receipt may name it: the lower-case letters, digits, dots and hyphens of a name, or the hex
# digits and colons of an IPv6 address, up to 253 characters (the longest DNS name). Anything else in the address came
# from text the agent was handed, and is not shown to the owner as if it were a seller.
_HOST_IN_RECEIPT = re.compile(r"[a-z0-9.:-]{1,253}")


class PaymentError(RuntimeError):
    """The purchase could not be made. The message is one a person can read."""


class NotAllowed(PaymentError):
    """The owner's level does not carry paying. Nothing was asked of the seller, approved or paid."""

    def __init__(self, message: str, level: str, rule: str):
        super().__init__(message)
        self.level = level
        # The rule as the refusal's receipt names it.
        self.rule = rule


class ApprovalNeeded(PaymentError):
    """Nothing is paid yet: the owner has to approve the exact price first. Carries the spend request."""

    def __init__(self, message: str, spend: dict):
        super().__init__(message)
        self.spend = spend
        self.link = approve_link(spend["id"])


def approve_link(spend_id: str) -> str:
    """Where the owner approves one spend: the Spending page with that spend's sheet open."""
    return f"{config.FRONTEND_URL.rstrip('/')}/dashboard/wallet?spend={spend_id}"


def check_may_buy(user_id: str, url: str) -> None:
    """
    Raises NotAllowed, after writing the refusal's receipt, unless the owner's level carries paying. Asked before the
    seller or anything else is, by the agent's tool, the owner's buy route, and `buy` itself.
    """
    level = power.level_of(user_id)
    if level != power.FACTS:
        raise _refused(user_id, level, what=_did_not_buy(url))


def check_may_approve(user_id: str, row: dict) -> None:
    """
    Raises NotAllowed, after writing the refusal's receipt, unless the owner's level carries paying. Asked when the owner
    goes to approve a spend: the level it was asked at may have dropped since, and an approval would let it be paid.
    """
    level = power.level_of(user_id)
    if level != power.FACTS:
        raise _refused(
            user_id,
            level,
            what=f"Did not approve paying {_money(row)} to {_short(row['payee'])} for {row['host']}",
            # One receipt per spend and level, however often the owner presses approve: receipts.write keeps the first
            # receipt of a source, so a refusal at another level (the agent switched off since, say) needs its own.
            source=f"spend:{row['id']}:approval-refused:{level}",
        )


def _refused(user_id: str, level: str, *, what: str, source: str | None = None) -> NotAllowed:
    """The refusal for a level that does not carry paying, with its receipt written."""
    message, rule = _LEVEL_REFUSALS.get(level, _LEVEL_REFUSALS[power.VISITOR])
    receipts.record(user_id, kind="action", decided_by="rule", outcome="refused", what=what, detail=rule, source=source)
    return NotAllowed(message, level, rule)


def _did_not_buy(url: str) -> str:
    """A refused purchase's receipt line. The address is unchecked here, so its host is named only when it is one."""
    try:
        host = urlsplit(url.strip()).hostname or ""
    except ValueError:
        host = ""
    return f"Did not buy from {host}" if _HOST_IN_RECEIPT.fullmatch(host) else "Did not buy from a paid service"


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


def wallet_available(user_id: str) -> bool:
    """True when the vault is trusted and holds an account for this persona to pay from."""
    if not vault_client.configured():
        return False
    try:
        return bool(vault_client.wallet_address(user_id))
    except vault_client.VaultUnavailable as error:
        logger.info("[payments] the persona wallet of %s cannot be used: %s", user_id, error)
        return False


def _json_body(body: object) -> str | None:
    """A purchase's body as the exact JSON text sent, signed for and shown to the owner. None for a GET."""
    if body is None:
        return None
    if not isinstance(body, dict):
        raise PaymentError("A request body is a JSON object. Nothing was bought.")
    try:
        text = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
    except (TypeError, ValueError) as error:
        raise PaymentError("The request body is not plain JSON. Nothing was bought.") from error
    if len(text.encode()) > budgets.MAX_BODY_BYTES:
        raise PaymentError(f"The request body is over {budgets.MAX_BODY_BYTES} bytes. Nothing was bought.")
    return text


def buy(user_id: str, url: str, run=_run, body: dict | None = None, seller_token_id: str | None = None) -> dict:
    """
    Fetch `url` for this user's persona, paying the seller when it asks and the owner allows it. With `body`, the
    request is a POST of that JSON object, as for a seller that prices a question asked in the body. With
    `seller_token_id`, the caller already knows from its own records which registry agent sells here (a Playdeck Market
    listing's seller): the payee is checked against that agent's wallet (sellers.check_listed) instead of the card rule.

    Returns {"status", "body", "price", "paid"}: `paid` is None when the seller asked for
    nothing, else the transaction and the amount. Raises ApprovalNeeded when the owner has to tap
    first, NotAllowed when the owner's level does not carry paying, and PaymentError when nothing
    could be bought.
    """
    check_may_buy(user_id, url)
    # Checked before anything else runs, on either path: the address comes from what the persona read or was
    # asked, and must not reach this server's own network (services/public_address.py).
    try:
        parts = public_address.checked_url(url)
        host = parts.hostname or ""
        public_address.public_address(host, parts.port or 443)
    except public_address.BlockedAddress as error:
        raise PaymentError(f"Nothing was bought: {error}") from error
    text = _json_body(body)
    wallet = wallet_available(user_id)
    if not wallet and not available():
        raise PaymentError("This server has no account set up to pay from.")
    proof = request_proof.for_persona(user_id)
    if proof is None:
        # A purchase is made in the owner's name. Without a verified owner there is no name to make it in.
        raise PaymentError("Your agent needs a verified owner before it can pay anyone.")
    if wallet:
        return _buy_from_wallet(user_id, url, host, proof, text, seller_token_id)
    if seller_token_id is not None:
        # The local paying script checks no seller; a known seller's wallet would go unchecked.
        raise PaymentError("Only your agent's own account can buy on the market. Nothing was bought.")
    if text is not None:
        # The local paying script only GETs; a body would be dropped, and a different thing bought than was asked.
        raise PaymentError("Only your agent's own account can pay for a request with a body. Nothing was bought.")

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


# ── Paying from the persona's own account in the vault ───────────────


def _money(row: dict) -> str:
    return tokens.money(int(row["amount_micro_ccd"]), budgets.unit_of_row(row))


def _bought(row: dict, status: int, body: str) -> dict:
    amount = _money(row)
    return {
        "status": status,
        "body": body,
        "price": {"amount": str(row["amount_micro_ccd"]), "asset": row["asset"], "payTo": row["payee"]},
        "paid": {"transaction": row.get("tx_hash"), "amount": amount, "pay_to": row["payee"]},
    }


def _fetch(address: str, headers: dict, host: str, method: str = "GET", content: bytes | None = None) -> httpx.Response:
    """GET (or POST `content`) to a checked IP address as `host`, never following a redirect, reading at most _MAX_BODY_BYTES."""
    # trust_env off: a proxy from the environment would make the connection to a name again, not to the checked IP.
    with httpx.Client(timeout=_PAY_TIMEOUT_SECONDS, follow_redirects=False, trust_env=False) as client:
        with client.stream(method, address, headers=headers, content=content, extensions={"sni_hostname": host}) as response:
            body = bytearray()
            for chunk in response.iter_bytes():
                body.extend(chunk[: _MAX_BODY_BYTES - len(body)])
                if len(body) >= _MAX_BODY_BYTES:
                    break
            return httpx.Response(response.status_code, headers=response.headers, content=bytes(body), request=response.request)


def _ask(url: str, proof, extra: dict | None = None, body: str | None = None) -> httpx.Response:
    """
    Ask the seller once, with a GET, or a POST of `body` (JSON text). Every request to a seller passes here, so the
    address is checked, and resolved, right before each one; the connection goes to the IP that passed the check,
    with the name in Host and TLS.
    """
    try:
        address, host_header, host = public_address.pinned(url)
    except public_address.BlockedAddress as error:
        raise PaymentError(f"Nothing was paid: {error}") from error
    if body is None:
        headers = {**proof.headers("GET", url, {}, b""), **(extra or {}), "Host": host_header}
    else:
        content = body.encode()
        # The proof covers the body (its digest) and its type, so the seller can check what was asked as well as who asked.
        typed = {"Content-Type": "application/json"}
        headers = {**proof.headers("POST", url, typed, content), **typed, **(extra or {}), "Host": host_header}
    try:
        answer = _fetch(address, headers, host) if body is None else _fetch(address, headers, host, "POST", content)
    except httpx.HTTPError as error:
        raise PaymentError(f"{host} did not answer: {type(error).__name__}") from error
    if answer.is_redirect or 300 <= answer.status_code < 400:
        # A redirect could lead anywhere, the vault's own address included. It ends the purchase instead.
        raise PaymentError(f"{host} answered with a redirect, which is not followed. Nothing was paid.")
    return answer


def _buy_from_wallet(user_id: str, url: str, host: str, proof, body: str | None = None, seller_token_id: str | None = None) -> dict:
    waiting = budgets.take_paid_result(user_id, url, body)
    if waiting:
        return _bought(waiting, 200, waiting.get("result_body") or "")
    open_spend = budgets.find_open_spend(user_id, url, body)
    if open_spend and open_spend["status"] == "approved":
        return pay_spend(user_id, open_spend["id"])
    if open_spend:
        raise ApprovalNeeded(_waiting_words(open_spend), open_spend)

    first = _ask(url, proof, body=body)
    if first.status_code != 402:
        return {"status": first.status_code, "body": first.text[:_MAX_BODY_CHARACTERS], "price": None, "paid": None}
    # A seller may name a price in CCD and one in EUDemo; the one asked about is in a unit the owner budgeted.
    offer = budgets.choose_offer(user_id, budgets.read_offers(first.headers.get("payment-required")))
    if offer is None:
        raise PaymentError(f"{host} asked to be paid in a way this wallet cannot read. Nothing was paid.")
    # Before the owner is asked anything: is the account in this price the seller's registered wallet on Concordium?
    if seller_token_id is not None:
        seller = sellers.check_listed(seller_token_id, offer.accepted, offer.payee)
    else:
        seller = sellers.check(url, offer.accepted, offer.payee)
    # A token with an allow list moves only between listed accounts, so the paying account is looked up too.
    payer = vault_client.wallet_address(user_id) if offer.asset != tokens.CCD and tokens.unit_of(offer.asset) else None
    try:
        row = budgets.create_spend_request(user_id, url, offer, seller=seller, payer=payer, body=body)
    except budgets.BudgetError as error:
        raise PaymentError(str(error)) from error
    budget = row.pop("budget")
    if offer.amount_micro_ccd <= int(budget["ask_above_micro_ccd"]):
        budgets.approve_by_rule(user_id, row, budget)
        return pay_spend(user_id, row["id"])
    waiting = ApprovalNeeded(_waiting_words(row), row)
    # Only a new spend is pushed. Asking again for one that already waits finds it above and stays quiet.
    telegram_notify.push_spend(user_id, str(waiting), waiting.link)
    raise waiting


def _waiting_words(row: dict) -> str:
    return (
        f"{row['host']} asks {_money(row)}, paid to {_short(row['payee'])}. "
        "It waits for your passkey on the Spending page; nothing is paid until you approve."
    )


def next_nonce(account: str, http=httpx) -> int:
    """The persona account's next nonce, from Concordium's testnet wallet proxy."""
    try:
        answer = http.get(f"{WALLET_PROXY}/v0/accNonce/{account}", timeout=15)
        answer.raise_for_status()
        return int(answer.json()["nonce"])
    except (httpx.HTTPError, ValueError, KeyError) as error:
        raise PaymentError(f"Concordium did not say the account's next nonce: {type(error).__name__}") from error


def _settlement(response: httpx.Response) -> dict | None:
    header = response.headers.get("payment-response") or response.headers.get("x-payment-response")
    if not header:
        return None
    try:
        settled = json.loads(base64.b64decode(header))
    except ValueError:
        return None
    return settled if isinstance(settled, dict) else None


def _refusal(response: httpx.Response) -> str | None:
    """
    The reason the seller gave for turning the payment down before settling it. An x402 server that refuses a payment
    answers with a new 402 whose `error` says why, such as "buyer_proof_required" from a seller that checks who pays.
    """
    header = response.headers.get("payment-required")
    if not header:
        return None
    try:
        required = json.loads(base64.b64decode(header))
    except ValueError:
        return None
    error = required.get("error") if isinstance(required, dict) else None
    return error if isinstance(error, str) else None


def _turned_down(host: str, reason: object) -> str:
    """The owner's sentence for a payment the seller turned down, quoting the seller's own reason as plain text."""
    words = " ".join(_REASON_CHARACTERS.sub(" ", str(reason or "")).split())
    if len(words) > _MAX_REASON_CHARACTERS:
        words = words[: _MAX_REASON_CHARACTERS - 1].rstrip() + "…"
    if not words:
        return f"{host} turned the payment down without a reason. Nothing was paid."
    meaning = _REASON_WORDS.get(words)
    if meaning:
        return f"{host} turned the payment down: {meaning} (its reason: “{words}”). Nothing was paid."
    return f"{host} turned the payment down with the reason “{words}”. Nothing was paid."


def _payment_refused(user_id: str, spend_id: str, level: str) -> PaymentError:
    """
    The refusal of a spend at a level that does not carry paying, before it is claimed, signed or sent. An approved
    spend is refused for good, as claim_for_payment refuses one its budget no longer allows, so it holds no room in
    its budget; one that still waits for a tap is left to expire on its own.
    """
    try:
        row = budgets.spend(user_id, spend_id)
    except budgets.BudgetError as error:
        return PaymentError(str(error))
    refusal = _refused(
        user_id,
        level,
        what=f"Did not pay {_money(row)} to {_short(row['payee'])} for {row['host']}",
        source=f"spend:{spend_id}:payment-refused",
    )
    budgets.refuse_approved(user_id, spend_id, refusal.rule)
    return refusal


def pay_spend(user_id: str, spend_id: str, http=httpx, nonce_of=next_nonce) -> dict:
    """
    Pay one approved spend from the persona's account. The seller is asked again and must name the same
    price and payee the owner approved; the vault signs only those, once, and the facilitator co-signs.
    """
    # The last line for every spend: the owner's tap, a purchase inside a no-tap limit, and any caller yet to come
    # all pay here. The level is asked again, since it may have dropped since the spend was approved.
    level = power.level_of(user_id)
    if level != power.FACTS:
        raise _payment_refused(user_id, spend_id, level)
    try:
        row = budgets.claim_for_payment(user_id, spend_id)
    except budgets.BudgetError as error:
        raise PaymentError(str(error)) from error
    proof = request_proof.for_persona(user_id)
    url, host = row["url"], row["host"]
    body = (row.get("request") or {}).get("body")
    payer: str | None = None
    try:
        if proof is None:
            raise PaymentError("Your agent needs a verified owner before it can pay anyone.")
        if body is not None and budgets.body_digest(body) != row["request"].get("body_sha256"):
            raise PaymentError(f"The request to {host} does not match the one you approved. Nothing was paid.")
        unit = budgets.unit_of_row(row)
        offer = budgets.read_offer(_ask(url, proof, body=body).headers.get("payment-required"), unit)
        if offer is None or (offer.payee, offer.amount_micro_ccd, offer.asset, offer.network) != (
            row["payee"],
            int(row["amount_micro_ccd"]),
            row["asset"],
            budgets.TESTNET,
        ):
            raise PaymentError(f"{host} changed its price or payee after you approved. Nothing was paid.")
        # The agent may have been switched off, or its wallet moved, since the tap.
        again = sellers.check(url, offer.accepted, offer.payee)
        if again.refused:
            raise PaymentError(f"Concordium shows {again.reason}. Nothing was paid.")
        if not offer.fee_payer:
            raise PaymentError(f"{host} named no one to carry the network fee. Nothing was paid.")
        payer = vault_client.wallet_address(user_id)
        if not payer:
            raise PaymentError("Your agent has no account in the vault yet. Nothing was paid.")
        budgets.note_payer(spend_id, payer)
        if unit != tokens.CCD:
            # Either account may have left the list since the tap. Said here in words, not as a refused transfer.
            unlisted = budgets.not_on_allow_list(unit, offer.payee, payer)
            if unlisted:
                raise PaymentError(f"{unlisted[0].upper()}{unlisted[1:]}. Nothing was paid.")
        lifetime = min(offer.max_timeout_seconds, _MAX_TRANSFER_SECONDS) - _EXPIRY_MARGIN_SECONDS
        signed = vault_client.wallet_sign(
            user_id,
            spend_id=spend_id,
            spend_hash=row["hash"],
            request=row["request"],
            assertion=row.get("approval"),
            receipt_hash=row.get("receipt_hash") or row["hash"],
            sponsor=offer.fee_payer,
            nonce=nonce_of(payer, http=http),
            expiry=int(time.time()) + lifetime,
        )
        payment = {"x402Version": 2, "payload": {"signedTransaction": signed["signed_transaction"]}, "accepted": offer.accepted}
        if offer.resource is not None:
            payment["resource"] = offer.resource
        if offer.extensions is not None:
            payment["extensions"] = offer.extensions
        header = base64.b64encode(json.dumps(payment, separators=(",", ":")).encode()).decode()
        answer = _ask(url, proof, {"PAYMENT-SIGNATURE": header}, body=body)
        settled = _settlement(answer)
        if not settled or settled.get("success") is not True or not settled.get("transaction"):
            reason = (settled or {}).get("errorReason") or _refusal(answer)
            if not reason:
                raise PaymentError(f"{host} did not take the payment (the seller answered {answer.status_code}). Nothing was paid.")
            raise PaymentError(_turned_down(host, reason))
    except (PaymentError, vault_client.VaultUnavailable) as error:
        budgets.mark_failed(spend_id, str(error), payer=payer)
        receipts.record(
            user_id,
            kind="action",
            decided_by="rule",
            outcome="failed",
            what=f"Could not pay {_money(row)} to {_short(row['payee'])} for {host}",
            detail=str(error),
            source=f"spend:{spend_id}:failed",
        )
        if isinstance(error, PaymentError):
            raise
        raise PaymentError(f"The vault did not sign the payment: {error}") from error

    transaction = settled["transaction"]
    body = answer.text[:_MAX_BODY_CHARACTERS]
    # The vault names the memo; one that predates EUDemo only signed CCD transfers, which carry it in the payload.
    memo = signed.get("memo") or signed["signed_transaction"]["payload"]["memo"]
    budgets.mark_paid(spend_id, payer=payer, transaction=transaction, memo=memo, body=body)
    tapped = bool(row.get("approval"))
    receipts.record(
        user_id,
        kind="action",
        decided_by="you" if tapped else "rule",
        outcome="done",
        what=f"Paid {_money(row)} to {_short(row['payee'])} for {host}",
        detail=("approved with your passkey" if tapped else "inside your no-tap limit")
        + f"; drawn from {(row.get('request') or {}).get('task') or 'no budget'}; from your agent's account {_short(payer)}",
        source=f"payment:{transaction}",
    )
    paid_row = {**row, "tx_hash": transaction, "status": "paid"}
    return _bought(paid_row, answer.status_code, body)
