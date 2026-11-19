"""
Signing in with a Concordium wallet.

A person proves they hold a Concordium account by signing a message with it. Nothing is sent to
the chain and nothing is paid.

  1. challenge()  writes a message with a fresh nonce in it and keeps a copy
  2. the browser asks the wallet to sign the message
  3. sign_in()    uses the message up, has the gateway check the signature against the account's
                  keys on chain, and hands back a one-time token that the browser turns into a
                  session with Supabase

Two things are taken from the browser when it comes back: the nonce and the signature. The
message is the copy kept here, and the account is the one the gateway read from the chain.

A signed message is good for one sign-in. The row that holds it is marked used in the statement
that reads it, so a copy of a signature cannot be played back.

What this cannot stop: another site can ask this API for a message and put it in front of a
person's wallet. The message names this site and says what signing does, and the wallet shows
which site is asking, so the person can see that the two do not match. Signing a message goes no
further than that.
"""

from __future__ import annotations

import hashlib
import logging
import re
import secrets
from datetime import datetime, timedelta, timezone

from postgrest.exceptions import APIError
from supabase_auth.errors import AuthApiError

import config
from agent.concordium import dev_signer, gate

logger = logging.getLogger(__name__)

CHALLENGE_TABLE = "wallet_signin_challenges"
ACCOUNTS_TABLE = "wallet_accounts"

# How every message starts. scripts/concordium-sign-message.mjs signs nothing that starts otherwise.
FIRST_LINE = "Playdeck wants you to sign in with your Concordium account:"

# Long enough to read what the wallet shows and approve it, short enough that a message nobody
# signed is soon worth nothing.
_LIFETIME = timedelta(minutes=5)

# Matches a Concordium account address. An address is Base58Check over one version byte, 32
# bytes and a 4-byte checksum, which always comes to 50 characters, and Base58 has no 0, O, I or l.
# Whether the checksum holds and the account exists is the gateway's to say.
_ACCOUNT = re.compile(r"[1-9A-HJ-NP-Za-km-z]{50}")

# Matches a nonce as challenge() writes one: 32 random bytes in lower-case hex.
_NONCE = re.compile(r"[0-9a-f]{64}")

# Postgres' code for "a row with this key is already there".
_UNIQUE_VIOLATION = "23505"

# Why the gateway said no, in words for the person signing in.
_REFUSALS = {
    "no_such_account": "Concordium has no such account on this network. Check that the wallet is set to the right one.",
    "not_the_account_address": "Sign in with the account's own address, not one of its aliases.",
    "not_signed_by_account": "The signature is not from that account. Try again.",
}


class WalletSignInError(Exception):
    """The sign-in cannot go through as asked. The message is for the person signing in."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


class WalletSignInUnavailable(RuntimeError):
    """The gateway or the chain could not be asked. Nobody is signed in on a guess."""


def _iso(moment: datetime) -> str:
    """A moment in UTC to the second, as it is written in the message: 2026-11-19T16:40:00Z."""
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _message(account: str, nonce: str, issued: datetime, expires: datetime) -> str:
    """What the wallet shows the person and signs. Plain lines, because a person reads it before approving."""
    return "\n".join(
        [
            FIRST_LINE,
            account,
            "",
            "Signing this proves the account is yours. It sends no transaction and costs nothing.",
            "",
            # The site is this server's own setting, never what a browser claims: it is there so the
            # person can tell when another site puts this message in front of them.
            f"Site: {config.FRONTEND_URL.rstrip('/')}",
            f"Network: Concordium {config.CONCORDIUM_NETWORK}",
            f"Nonce: {nonce}",
            f"Issued: {_iso(issued)}",
            f"Expires: {_iso(expires)}",
        ]
    )


def available() -> bool:
    """True when this API has a gateway to check signatures with."""
    return bool(config.CONCORDIUM_GATEWAY_URL and config.CONCORDIUM_GATE_KEY)


def challenge(account: str) -> dict:
    """Write a sign-in message for this account and keep it until it is signed or runs out."""
    if not _ACCOUNT.fullmatch(account):
        raise WalletSignInError("That is not a Concordium account address.")
    if not available():
        raise WalletSignInUnavailable("This server is not set up to check wallet signatures.")

    issued = datetime.now(timezone.utc)
    expires = issued + _LIFETIME
    nonce = secrets.token_hex(32)
    message = _message(account, nonce, issued, expires)

    sb = config.get_supabase()
    # Messages nobody signed are cleared here, so the table holds a few minutes of them at most.
    sb.table(CHALLENGE_TABLE).delete().lt("expires_at", issued.isoformat()).execute()
    sb.table(CHALLENGE_TABLE).insert(
        {"nonce": nonce, "account": account, "message": message, "expires_at": expires.isoformat()}
    ).execute()
    return {"nonce": nonce, "message": message, "expires_at": _iso(expires)}


def _use_up(nonce: str) -> dict:
    """
    Mark the message under this nonce used and return its row. Raises when there is no such
    message, it has run out, or it was used before.

    One statement both checks and marks, so of two requests with the same nonce only one gets
    the row back.
    """
    if not _NONCE.fullmatch(nonce):
        raise WalletSignInError("That sign-in request is not one this site handed out.")
    now = datetime.now(timezone.utc).isoformat()
    used = (
        config.get_supabase()
        .table(CHALLENGE_TABLE)
        .update({"used_at": now})
        .eq("nonce", nonce)
        .is_("used_at", "null")
        .gt("expires_at", now)
        .execute()
    )
    if not used.data:
        raise WalletSignInError("That sign-in request has run out or was already used. Start again.", status=401)
    return used.data[0]


def _placeholder_email(account: str, salt: str = "") -> str:
    """
    The address a wallet user is stored under. It is never written to: the domain takes no mail.

    Made from the account so it is the same on every try, and hashed so it stays inside the 64
    characters an address may have before the @.
    """
    digest = hashlib.sha256(f"{config.CONCORDIUM_NETWORK}:{account}:{salt}".encode()).hexdigest()[:40]
    return f"ccd-{digest}@{config.WALLET_SIGNIN_EMAIL_DOMAIN}"


def _create_user(account: str) -> str:
    """Make the user for an account that has not signed in before. Returns its id."""
    attributes = {
        "email_confirm": True,
        # app_metadata can be written by this API only, so it is the record of which account the
        # user proved. The copy in user_metadata is for the app to show and is trusted for nothing.
        "app_metadata": {"concordium_account": account, "concordium_network": config.CONCORDIUM_NETWORK},
        "user_metadata": {"name": f"{account[:4]}…{account[-4:]}", "concordium_account": account},
    }
    admin = config.get_supabase().auth.admin
    try:
        return admin.create_user({**attributes, "email": _placeholder_email(account)}).user.id
    except AuthApiError as error:
        if error.code != "email_exists":
            raise
    # Somebody holds the placeholder address already: a user from before the mapping existed, or
    # one made to get in this account's way. Whoever it is did not prove the account, so they are
    # left alone and this account gets a user of its own under another address.
    logger.warning("[wallet-signin] the placeholder address for %s was taken; using another", account)
    return admin.create_user({**attributes, "email": _placeholder_email(account, secrets.token_hex(8))}).user.id


def _mapped_user(account: str) -> str | None:
    found = (
        config.get_supabase()
        .table(ACCOUNTS_TABLE)
        .select("user_id")
        .eq("network", config.CONCORDIUM_NETWORK)
        .eq("account", account)
        .limit(1)
        .execute()
    )
    return found.data[0]["user_id"] if found.data else None


def _user_for(account: str) -> str:
    """The user this account signs in as. Made on the account's first sign-in."""
    known = _mapped_user(account)
    if known is not None:
        return known

    sb = config.get_supabase()
    user_id = _create_user(account)
    try:
        sb.table(ACCOUNTS_TABLE).insert({"network": config.CONCORDIUM_NETWORK, "account": account, "user_id": user_id}).execute()
    except APIError as error:
        # Either way the user just made belongs to no account and must not be left behind.
        try:
            sb.auth.admin.delete_user(user_id)
        except AuthApiError as leftover:
            logger.error("[wallet-signin] user %s was made for %s and could not be removed: %s", user_id, account, leftover)
        if error.code != _UNIQUE_VIOLATION:
            raise
        # Another sign-in for the same account wrote its pair between the look-up and the insert.
        # That one stands.
        winner = _mapped_user(account)
        if winner is None:
            raise
        return winner
    logger.info("[wallet-signin] first sign-in of %s on %s as user %s", account, config.CONCORDIUM_NETWORK, user_id)
    return user_id


def _one_time_token(user_id: str) -> str:
    """
    A token the browser exchanges with Supabase for a session as this user. Supabase makes it the
    way it makes the token in a sign-in link, and no mail is sent.
    """
    admin = config.get_supabase().auth.admin
    email = admin.get_user_by_id(user_id).user.email
    return admin.generate_link({"type": "magiclink", "email": email}).properties.hashed_token


def sign_in(nonce: str, signature: dict) -> dict:
    """
    Sign in whoever signed the message kept under this nonce. Returns the one-time token and the
    account that was proved.
    """
    row = _use_up(nonce)
    try:
        checked = gate.check_wallet_signature(row["account"], row["message"], signature)
    except gate.BadWalletSignature as error:
        raise WalletSignInError("What the wallet sent back is not a signature.") from error
    except gate.GateUnavailable as error:
        raise WalletSignInUnavailable(str(error)) from error
    if checked is None:
        raise WalletSignInUnavailable("This server is not set up to check wallet signatures.")
    if not checked.valid or checked.account is None:
        raise WalletSignInError(_REFUSALS.get(checked.reason or "", _REFUSALS["not_signed_by_account"]), status=401)

    # The account is the one the gateway read from the chain, not the one the browser named.
    return {"token_hash": _one_time_token(_user_for(checked.account)), "account": checked.account}


# ── Local development: the test key in place of a wallet ──────────────────────


def dev_account() -> str | None:
    """The test account that can sign in without a wallet, or None when this server has no test key."""
    return dev_signer.owner_account() if dev_signer.can_sign_messages() else None


def dev_signature(nonce: str) -> dict:
    """
    The test key's signature on the message kept under this nonce, as a wallet would hand it back.
    The message is not used up: sign_in() does that, exactly as it does for a wallet.
    """
    account = dev_account()
    if account is None:
        raise WalletSignInError("This server has no test key.", status=404)
    if not _NONCE.fullmatch(nonce):
        raise WalletSignInError("That sign-in request is not one this site handed out.")
    now = datetime.now(timezone.utc).isoformat()
    waiting = (
        config.get_supabase()
        .table(CHALLENGE_TABLE)
        .select("account,message")
        .eq("nonce", nonce)
        .is_("used_at", "null")
        .gt("expires_at", now)
        .limit(1)
        .execute()
    )
    if not waiting.data:
        raise WalletSignInError("That sign-in request has run out or was already used. Start again.", status=401)
    row = waiting.data[0]
    if row["account"] != account:
        raise WalletSignInError("The test key signs in as its own account only.", status=403)
    try:
        return dev_signer.sign_message(row["message"])
    except dev_signer.DevSignerError as error:
        raise WalletSignInUnavailable(str(error)) from error
