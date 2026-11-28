"""
Signing in with a passkey, and making a new user with one.

  1. start()   asks the browser's passkey one random question and keeps its hash
  2. the person's device makes a passkey, or signs the question with one it has
  3. finish()  uses the question up, checks the answer, and hands back a one-time token that the browser turns into
               a session with Supabase

A question is good for one answer: the row that holds it is marked used in the statement that reads it, so a copy of
an answer cannot be played back. What it was for (a new user or a sign-in) is read from the row and never from the
browser, so an answer to one kind cannot be passed off as the other.

A passkey proves that the same person came back. It says nothing about who they are: a verified owner still comes
from the wallet, in Settings.
"""

from __future__ import annotations

import hashlib
import json
import logging
import secrets
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from postgrest.exceptions import APIError
from supabase_auth.errors import AuthApiError
from webauthn import (
    generate_authentication_options,
    generate_registration_options,
    options_to_json,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url
from webauthn.helpers.cose import COSEAlgorithmIdentifier
from webauthn.helpers.exceptions import WebAuthnException
from webauthn.helpers.structs import AuthenticatorSelectionCriteria, ResidentKeyRequirement, UserVerificationRequirement

import config

logger = logging.getLogger(__name__)

CHALLENGE_TABLE = "passkey_signin_challenges"
PASSKEY_TABLE = "signin_passkeys"

NEW = "new"
ENTER = "enter"

# Long enough to find a phone or a security key, short enough that a question nobody answered is soon worth nothing.
_LIFETIME = timedelta(minutes=5)

# ES256 is what phones and laptops make; RS256 is what older Windows machines make.
_ALGORITHMS = [COSEAlgorithmIdentifier.ECDSA_SHA_256, COSEAlgorithmIdentifier.RSASSA_PKCS1_v1_5_SHA_256]

_NOT_AN_ANSWER = "What the device sent back is not a passkey's answer."

# Postgres' codes for "a row with this key is already there" and, through PostgREST, "there is no such table".
_UNIQUE_VIOLATION = "23505"
_NO_TABLE = {"42P01", "PGRST205"}


class PasskeyError(Exception):
    """The sign-in cannot go through as asked. The message is for the person signing in."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _table(name: str):
    return config.get_supabase().table(name)


def _origin() -> str:
    """The one address passkeys are for. A passkey is bound to a site, so the app's other addresses cannot use these."""
    return config.FRONTEND_URL.rstrip("/")


def rp_id() -> str:
    return urlsplit(_origin()).hostname or ""


def available() -> bool:
    """False until the tables are there, so the app does not offer what would fail."""
    try:
        _table(CHALLENGE_TABLE).select("challenge_hash").limit(1).execute()
    except APIError as error:
        if error.code in _NO_TABLE:
            return False
        raise
    return True


def _hash(challenge: bytes) -> str:
    return hashlib.sha256(challenge).hexdigest()


def _room_for_one_more() -> bool:
    """
    Anyone can make a passkey, and every new user costs model calls, so the number of new users in a day is capped.
    The count is the database's, so a restart does not reset it.
    """
    since = (_now() - timedelta(days=1)).isoformat()
    counted = _table(PASSKEY_TABLE).select("credential_id", count="exact").gt("created_at", since).limit(1).execute()
    return (counted.count or 0) < config.PASSKEY_NEW_USERS_PER_DAY


def start(purpose: str) -> dict:
    """The options the browser hands to the passkey. `purpose` is NEW or ENTER."""
    if purpose not in (NEW, ENTER):
        raise PasskeyError("That is not a way to sign in.")
    if purpose == NEW and not _room_for_one_more():
        raise PasskeyError("No more new users today. Come back tomorrow.", status=429)
    issued = _now()
    challenge = secrets.token_bytes(32)
    # Questions nobody answered are cleared here, so the table holds a few minutes of them at most.
    _table(CHALLENGE_TABLE).delete().lt("expires_at", issued.isoformat()).execute()
    _table(CHALLENGE_TABLE).insert(
        {"challenge_hash": _hash(challenge), "purpose": purpose, "expires_at": (issued + _LIFETIME).isoformat()}
    ).execute()
    if purpose == ENTER:
        options = generate_authentication_options(
            rp_id=rp_id(), challenge=challenge, user_verification=UserVerificationRequirement.REQUIRED
        )
    else:
        options = generate_registration_options(
            rp_id=rp_id(),
            rp_name="Playdeck",
            # What the device's list of passkeys shows. The day tells two of them apart; nobody's name is asked for here.
            user_name=f"Playdeck, made {issued.day} {issued:%b %Y}",
            user_display_name="Playdeck",
            user_id=secrets.token_bytes(32),
            challenge=challenge,
            authenticator_selection=AuthenticatorSelectionCriteria(
                # The passkey has to be found with no name typed in, so it must be kept on the device.
                resident_key=ResidentKeyRequirement.REQUIRED,
                user_verification=UserVerificationRequirement.REQUIRED,
            ),
            supported_pub_key_algs=_ALGORITHMS,
        )
    return json.loads(options_to_json(options))


def _challenge_in(credential: dict) -> bytes:
    """The question the browser says it answered. Only used to look the row up; the answer is checked against it."""
    response = credential.get("response")
    encoded = response.get("clientDataJSON") if isinstance(response, dict) else None
    try:
        said = json.loads(base64url_to_bytes(encoded)) if isinstance(encoded, str) else None
        challenge = base64url_to_bytes(said["challenge"]) if isinstance(said, dict) and isinstance(said.get("challenge"), str) else b""
    except ValueError as error:
        raise PasskeyError(_NOT_AN_ANSWER) from error
    if not challenge:
        raise PasskeyError(_NOT_AN_ANSWER)
    return challenge


def _use_up(challenge: bytes) -> str:
    """Mark the question used and return what it was for. One statement both checks and marks."""
    now = _now().isoformat()
    used = (
        _table(CHALLENGE_TABLE)
        .update({"used_at": now})
        .eq("challenge_hash", _hash(challenge))
        .is_("used_at", "null")
        .gt("expires_at", now)
        .execute()
    )
    if not used.data:
        raise PasskeyError("That took too long or was already used. Start again.", status=401)
    return used.data[0]["purpose"]


def _one_time_token(user_id: str) -> str:
    """A token the browser exchanges with Supabase for a session as this user. No mail is sent."""
    admin = config.get_supabase().auth.admin
    email = admin.get_user_by_id(user_id).user.email
    return admin.generate_link({"type": "magiclink", "email": email}).properties.hashed_token


def _new_user(credential: dict, challenge: bytes) -> str:
    try:
        made = verify_registration_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=rp_id(),
            expected_origin=_origin(),
            require_user_verification=True,
            supported_pub_key_algs=_ALGORITHMS,
        )
    except (WebAuthnException, ValueError) as error:
        raise PasskeyError("The passkey could not be checked. Try again.", status=401) from error
    if not _room_for_one_more():
        raise PasskeyError("No more new users today. Come back tomorrow.", status=429)
    credential_id = bytes_to_base64url(made.credential_id)
    admin = config.get_supabase().auth.admin
    try:
        user_id = admin.create_user(
            {
                # Supabase wants an address. This one takes no mail, so nobody can get in by having a link sent there.
                "email": f"pk-{secrets.token_hex(20)}@{config.WALLET_SIGNIN_EMAIL_DOMAIN}",
                "email_confirm": True,
                # app_metadata can be written by this API only.
                "app_metadata": {"signed_up_with": "passkey"},
                # What they are called until they say, in place of the made-up address.
                "user_metadata": {"name": "Playdeck owner"},
            }
        ).user.id
    except AuthApiError as error:
        raise PasskeyError("Your Playdeck could not be set up just now. Try again.", status=503) from error
    try:
        _table(PASSKEY_TABLE).insert(
            {
                "credential_id": credential_id,
                "user_id": user_id,
                "public_key": bytes_to_base64url(made.credential_public_key),
                "sign_count": made.sign_count,
            }
        ).execute()
    except APIError as error:
        # The user just made has no passkey and nobody could ever sign in as them.
        try:
            admin.delete_user(user_id)
        except AuthApiError as leftover:
            logger.error("[passkey-signin] user %s was made without a passkey and could not be removed: %s", user_id, leftover)
        if error.code == _UNIQUE_VIOLATION:
            raise PasskeyError("That passkey is already in use here. Sign in with it.", status=409) from error
        raise
    logger.info("[passkey-signin] new user %s", user_id)
    return user_id


def _returning_user(credential: dict, challenge: bytes) -> str:
    credential_id = str(credential.get("id") or "")
    found = _table(PASSKEY_TABLE).select("*").eq("credential_id", credential_id).limit(1).execute()
    if not found.data:
        raise PasskeyError("That passkey is not known here. Set up your Playdeck first.", status=401)
    passkey = found.data[0]
    try:
        checked = verify_authentication_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=rp_id(),
            expected_origin=_origin(),
            credential_public_key=base64url_to_bytes(passkey["public_key"]),
            credential_current_sign_count=int(passkey["sign_count"]),
            require_user_verification=True,
        )
    except (WebAuthnException, ValueError) as error:
        raise PasskeyError("The passkey could not be checked. Try again.", status=401) from error
    _table(PASSKEY_TABLE).update({"sign_count": checked.new_sign_count, "last_used_at": _now().isoformat()}).eq(
        "credential_id", credential_id
    ).execute()
    return passkey["user_id"]


def finish(credential: dict) -> dict:
    """Check the passkey's answer and return the one-time token, and whether a user was made."""
    challenge = _challenge_in(credential)
    purpose = _use_up(challenge)
    user_id = _new_user(credential, challenge) if purpose == NEW else _returning_user(credential, challenge)
    return {"token_hash": _one_time_token(user_id), "new": purpose == NEW}
