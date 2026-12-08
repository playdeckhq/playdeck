"""
Common utilities for all Google Workspace tools.
Handles authentication and credentials building.
"""

import logging
from datetime import datetime, timezone

from google.auth.exceptions import RefreshError
from google.oauth2.credentials import Credentials
from services.token_store import get_tokens, mark_sign_in_expired, save_tokens
import config

logger = logging.getLogger(__name__)


class PersistentCredentials(Credentials):
    """Credentials that persist refreshed access tokens back to the DB.

    Without this, every tool call builds a fresh Credentials from the stored
    (possibly stale) access token and google-auth re-refreshes each time,
    wasting a Google token endpoint call per tool invocation. This subclass
    saves the new access token after each successful refresh so the next
    ``get_google_creds()`` loads the current token.
    """

    _user_id: str
    # The scopes stored with the token. Saved back with each refreshed token because the save
    # replaces the whole row, and the app reads these scopes to tell whether Calendar is connected.
    _stored_scope: str

    def refresh(self, request):
        try:
            super().refresh(request)
        except RefreshError:
            # Kept on the stored row, so the Vault page shows the sign-in as expired instead of "Connected".
            try:
                mark_sign_in_expired(self._user_id, "google")
            except Exception as error:
                logger.warning("[google] could not mark the sign-in of user %s as expired: %s", self._user_id, type(error).__name__)
            raise ValueError(
                "Google token has expired or been revoked. "
                "Please reconnect your Google account on the Vault page."
            ) from None

        # Best-effort persist — a save failure shouldn't crash the caller
        # because the credentials are already valid in-memory.
        try:
            expires_in = None
            if self.expiry:
                # google-auth keeps `expiry` as a naive UTC datetime; subtracting an aware one from
                # it raised, and every refreshed token went unsaved.
                expiry = self.expiry.replace(tzinfo=timezone.utc)
                expires_in = max(0, int((expiry - datetime.now(timezone.utc)).total_seconds()))
            save_tokens(
                user_id=self._user_id,
                provider="google",
                tokens={
                    "access_token": self.token,
                    "refresh_token": self.refresh_token,
                    "scope": self._stored_scope,
                    **({"expires_in": expires_in} if expires_in is not None else {}),
                },
            )
        except Exception as error:
            logger.warning("[google] could not store the refreshed token of user %s: %s", self._user_id, type(error).__name__)


def get_google_creds(user_id: str) -> PersistentCredentials:
    """
    Build Google OAuth2 credentials from stored tokens in the database.

    Returns a :class:`PersistentCredentials` that auto-refreshes when expired
    and persists the new access token so subsequent calls reuse it.

    Args:
        user_id (str): The platform user ID to fetch tokens for.

    Returns:
        PersistentCredentials: Ready-to-use google-auth credentials with
                               auto-refresh + DB persistence.

    Raises:
        ValueError: If the user hasn't connected Google, or if the stored
                    refresh token is invalid / revoked.
    """
    tokens = get_tokens(user_id=user_id, provider="google")
    if not tokens:
        raise ValueError("Google not connected. Please connect your Google account on the Vault page.")

    creds = PersistentCredentials(
        token=tokens.get("access_token"),
        refresh_token=tokens.get("refresh_token"),
        token_uri="https://oauth2.googleapis.com/token",
        client_id=config.GOOGLE_CLIENT_ID,
        client_secret=config.GOOGLE_CLIENT_SECRET,
    )
    creds._user_id = user_id
    creds._stored_scope = tokens.get("scope") or ""
    return creds
