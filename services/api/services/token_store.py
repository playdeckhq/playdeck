"""
Token Store — manages scoped OAuth API tokens in the `api_tokens` table.

These are the platform API access tokens (LinkedIn, Twitter, Google)
needed to call their APIs on behalf of the user. They are separate
from Supabase auth tokens which only handle login identity.

Tokens are encrypted before they are written when TOKEN_ENCRYPTION_KEY is set
(services/token_crypto.py), and every read and write of a token goes through
this file, so nothing else has to know.

The table schema is in db/schema.sql.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

import config
from services import token_crypto

logger = logging.getLogger(__name__)

TABLE = "api_tokens"

# The parts of a provider's answer that are secrets. They are kept in their own columns and
# nowhere else: `raw_data` is read to show things such as a user name, and must not carry a
# second, unencrypted copy of a token.
_SECRETS_IN_AN_ANSWER = ("access_token", "refresh_token", "id_token")

def _sb():
    return config.get_supabase()

def save_tokens(
    user_id: str,
    provider: str,
    tokens: dict,
) -> None:
    """
    Upsert API tokens for a user + provider.

    Args:
        user_id: Supabase user ID
        provider: 'linkedin', 'twitter', or 'google'
        tokens: dict with at least 'access_token', optionally
                'refresh_token', 'expires_in', 'scope', etc.
    """
    if "access_token" not in tokens:
        # Only the names of what came back are shown. The values may be secrets of another kind.
        raise ValueError(f"Missing access_token in the {provider} token response, which has: {sorted(tokens)}")

    sb = _sb()

    expires_at = None
    if "expires_in" in tokens:
        expires_at = (
            datetime.now(timezone.utc) + timedelta(seconds=tokens["expires_in"])
        ).isoformat()

    sb.table(TABLE).upsert(_row(user_id, provider, tokens, expires_at), on_conflict="user_id,provider").execute()


def _row(user_id: str, provider: str, tokens: dict, expires_at: str | None) -> dict:
    """One row of the table, with its tokens encrypted when a key is set."""
    seal = lambda field: token_crypto.encrypt(tokens.get(field), user_id=user_id, provider=provider, field=field)  # noqa: E731
    return {
        "user_id": user_id,
        "provider": provider,
        "access_token": seal("access_token"),
        "refresh_token": seal("refresh_token"),
        "expires_at": expires_at,
        "scopes": tokens.get("scope", ""),
        "raw_data": {name: value for name, value in tokens.items() if name not in _SECRETS_IN_AN_ANSWER},
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }

def get_tokens(user_id: str, provider: str) -> dict | None:
    """
    Retrieve API tokens for a user + provider.

    Returns:
        dict with 'access_token', 'refresh_token', etc. or None if not found.
    """
    sb = _sb()
    result = (
        sb.table(TABLE)
        .select("access_token, refresh_token, expires_at, scopes, raw_data")
        .eq("user_id", user_id)
        .eq("provider", provider)
        .maybe_single()
        .execute()
    )

    if not result or not hasattr(result, 'data') or not result.data:
        return None

    row = result.data
    try:
        access_token = token_crypto.decrypt(row["access_token"], user_id=user_id, provider=provider, field="access_token")
        refresh_token = token_crypto.decrypt(row.get("refresh_token"), user_id=user_id, provider=provider, field="refresh_token")
    except token_crypto.TokenUnreadable as error:
        # The app counts as not connected, and the owner connects it again. Said loudly here,
        # because a key that was lost or changed makes every stored token unreadable at once.
        logger.error("[tokens] the %s token of user %s cannot be read: %s", provider, user_id, error)
        return None
    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_at": row.get("expires_at"),
        "scope": row.get("scopes", ""),
    }


def encrypt_stored_tokens() -> int:
    """
    Encrypt the tokens that were stored before a key was set, and take the copies of them out of
    `raw_data`. Returns how many rows were rewritten. Safe to run again: a row that is already
    encrypted, with nothing secret in its `raw_data`, is left alone.

    Run once after setting TOKEN_ENCRYPTION_KEY:  python -m services.token_store
    """
    if not token_crypto.enabled():
        raise RuntimeError("TOKEN_ENCRYPTION_KEY is not set, so there is nothing to encrypt with")
    sb = _sb()
    rows = sb.table(TABLE).select("user_id, provider, access_token, refresh_token, raw_data").execute().data or []
    rewritten = 0
    for row in rows:
        user_id, provider = row["user_id"], row["provider"]
        raw = row.get("raw_data") or {}
        plain = [name for name in ("access_token", "refresh_token") if row.get(name) and not row[name].startswith(token_crypto.PREFIX)]
        copies = [name for name in _SECRETS_IN_AN_ANSWER if name in raw]
        if not plain and not copies:
            continue
        changes: dict = {"raw_data": {name: value for name, value in raw.items() if name not in _SECRETS_IN_AN_ANSWER}}
        for name in plain:
            changes[name] = token_crypto.encrypt(row[name], user_id=user_id, provider=provider, field=name)
        sb.table(TABLE).update(changes).eq("user_id", user_id).eq("provider", provider).execute()
        rewritten += 1
    return rewritten

# Set in `raw_data` when the provider refused to renew the stored sign-in (it expired or the person took access
# back at the provider). The row stays, so the app can say "sign in again" instead of "not connected"; the next
# save_tokens writes a fresh `raw_data` without it.
SIGN_IN_EXPIRED = "sign_in_expired_at"


def mark_sign_in_expired(user_id: str, provider: str) -> None:
    """Record that the provider no longer accepts this stored sign-in."""
    sb = _sb()
    result = sb.table(TABLE).select("raw_data").eq("user_id", user_id).eq("provider", provider).maybe_single().execute()
    if not result or not getattr(result, "data", None):
        return
    raw = dict(result.data.get("raw_data") or {})
    raw[SIGN_IN_EXPIRED] = datetime.now(timezone.utc).isoformat()
    sb.table(TABLE).update({"raw_data": raw}).eq("user_id", user_id).eq("provider", provider).execute()


def delete_tokens(user_id: str, provider: str) -> None:
    """Delete API tokens for a user + provider (disconnect)."""
    sb = _sb()
    sb.table(TABLE).delete().eq("user_id", user_id).eq("provider", provider).execute()

def list_connected_providers(user_id: str) -> list[dict]:
    """Return info for all platform providers that have stored API tokens."""
    sb = _sb()
    result = (
        sb.table(TABLE)
        .select("provider, scopes, raw_data")
        .eq("user_id", user_id)
        .execute()
    )
    return result.data or []

def is_linkedin_scraped(user_id: str) -> bool:
    """Check if the user has LinkedIn profile data from scraping."""
    sb = _sb()
    result = (
        sb.table("linkedin_profiles")
        .select("scraped_at")
        .eq("user_id", user_id)
        .execute()
    )
    return bool(result.data)


if __name__ == "__main__":
    print(f"encrypted the tokens of {encrypt_stored_tokens()} stored connection(s)")

