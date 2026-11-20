"""
Taking back at Google the access a person gave this app.

Deleting the stored tokens only makes this server forget them; the grant stays alive at Google until
it is revoked there, and the person still sees the app under their Google account's third-party
access. So disconnecting Google and deleting an account revoke the grant first, then delete the row.

Revoking is best-effort: a failure is logged and the local delete goes ahead, because a person who
asked for their data to be gone must not be left with it stored here because Google did not answer.
"""

from __future__ import annotations

import logging
from typing import Literal

import httpx

from services.token_store import get_tokens

logger = logging.getLogger(__name__)

REVOKE_URL = "https://oauth2.googleapis.com/revoke"

RevokeOutcome = Literal["revoked", "not_connected", "failed"]


def _client() -> httpx.Client:
    return httpx.Client(timeout=httpx.Timeout(10.0, connect=5.0))


def _error_code(response: httpx.Response) -> str:
    try:
        body = response.json()
    except ValueError:
        return ""
    return body.get("error", "") if isinstance(body, dict) else ""


def revoke_google_access(user_id: str) -> RevokeOutcome:
    """
    Revoke the person's Google grant at Google. Call it before their api_tokens row is deleted,
    since the token to revoke is read from that row. Never raises; no token value is ever logged.
    """
    try:
        tokens = get_tokens(user_id=user_id, provider="google")
    except Exception as error:
        logger.warning("[google] could not read the Google tokens of user %s to revoke them: %s", user_id, type(error).__name__)
        return "failed"
    # Revoking the refresh token ends the whole grant, and with it every access token issued from it.
    # An access token alone is revoked only when no refresh token was stored.
    token = (tokens or {}).get("refresh_token") or (tokens or {}).get("access_token")
    if not token:
        return "not_connected"

    try:
        with _client() as client:
            response = client.post(REVOKE_URL, data={"token": token})
    except httpx.HTTPError as error:
        logger.warning("[google] revoking the Google access of user %s failed: %s", user_id, type(error).__name__)
        return "failed"
    # Google answers 400 invalid_token for a token that is already expired or revoked: the grant is gone either way.
    if response.status_code == 400 and _error_code(response) == "invalid_token":
        logger.info("[google] the Google access of user %s was already revoked", user_id)
        return "revoked"
    if response.status_code != 200:
        logger.warning("[google] revoking the Google access of user %s was answered with HTTP %s", user_id, response.status_code)
        return "failed"
    logger.info("[google] revoked the Google access of user %s", user_id)
    return "revoked"
