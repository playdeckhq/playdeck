"""
Connections routes — list and manage OAuth API connections.

Reads from the `api_tokens` table to check which platforms
have stored API tokens (i.e. the user completed the custom
OAuth flow for that provider).
"""

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends
from agent import receipts
from api.auth import get_current_user
from services.token_store import SIGN_IN_EXPIRED, list_connected_providers, delete_tokens
from services import google_revoke, telegram_store, token_crypto
import config
from mcp.tools.google.calendar import list_events

logger = logging.getLogger(__name__)

router = APIRouter()

PROVIDERS = ["linkedin", "google", "notion", "github", "telegram"]

# Providers whose OAuth callback captures a username into api_tokens.raw_data
# (see api/oauth_routes._identity). Surfaced so the Accounts page can show
# "Connected as @handle".
USERNAME_PROVIDERS = {"github"}


def apps_set_up() -> dict[str, bool]:
    """Which apps this server can connect a person to at all.

    Each needs an app registered with its provider, Telegram a bot, and X the service that reads public posts
    (there is no sign-in with X here). Without one there is nothing to connect to, and the Vault page says so
    instead of offering a button that leads to the provider's error page.
    """
    return {
        "google": bool(config.GOOGLE_CLIENT_ID and config.GOOGLE_CLIENT_SECRET),
        "linkedin": bool(config.LINKEDIN_CLIENT_ID and config.LINKEDIN_CLIENT_SECRET),
        "github": bool(config.GITHUB_CLIENT_ID and config.GITHUB_CLIENT_SECRET),
        "notion": bool(config.NOTION_CLIENT_ID and config.NOTION_CLIENT_SECRET),
        "telegram": bool(config.TELEGRAM_BOT_TOKEN),
        "twitter": bool(config.APIFY_API_TOKEN),
        # Reading a person's public LinkedIn profile from its address, which the first-run screens offer.
        # It goes through the same outside service as X does, and is a different thing from "linkedin"
        # above, which is the person connecting their own LinkedIn account.
        "linkedin_profile": bool(config.APIFY_API_TOKEN),
    }


@router.get("/")
def list_connections(user: dict = Depends(get_current_user)):
    """Return connection status for all providers."""
    user_conns = list_connected_providers(user["id"])
    
    # Map for easy lookup
    conn_map = {c["provider"]: c for c in user_conns}

    connections = {}
    for provider in ["linkedin", "google", "notion", "github"]:
        conn_info = conn_map.get(provider)
        raw = (conn_info.get("raw_data") or {}) if conn_info else {}
        connections[provider] = {
            "connected": provider in conn_map,
            "scopes": conn_info.get("scopes", "") if conn_info else "",
            "username": raw.get("username") if provider in USERNAME_PROVIDERS else None,
            "sign_in_expired": bool(raw.get(SIGN_IN_EXPIRED)),
        }
        
    # Telegram link lives in Supabase (telegram_links), written by the
    # /start webhook handshake — not in api_tokens. Connected iff this
    # user has a linked chat_id.
    try:
        connections["telegram"] = {
            "connected": telegram_store.get_chat_id_for_user(user["id"]) is not None,
            "scopes": "",
        }
    except Exception as e:
        logger.warning(f"[connections] telegram status check failed: {e}")
        connections["telegram"] = {"connected": False, "scopes": ""}

    # Whether tokens are encrypted in the database, so the Vault page can say what is true of this server.
    return {"connections": connections, "tokens_encrypted": token_crypto.enabled(), "set_up": apps_set_up()}


@router.get("/calendar/today")
def calendar_today(tz: str = "UTC", days: int = 1, user: dict = Depends(get_current_user)):
    """The events on the owner's own calendar for their day, read for the opening lines of Today.

    `days` widens the window from the start of today, up to two weeks, for the Calendar page's coming days.

    `available` is false when Google is not connected or the calendar could not be read. The app then leaves the
    calendar out of what it says, instead of telling the owner their day is clear.
    """
    try:
        zone = ZoneInfo(tz)
    except (ZoneInfoNotFoundError, ValueError):
        zone = timezone.utc
    if not any(row.get("provider") == "google" for row in list_connected_providers(user["id"])):
        return {"available": False, "events": []}
    day_start = datetime.now(zone).replace(hour=0, minute=0, second=0, microsecond=0)
    result = list_events(
        user_id=user["id"],
        max_results=20 if days == 1 else 50,
        time_min=day_start.isoformat(),
        time_max=(day_start + timedelta(days=max(1, min(days, 14)))).isoformat(),
    )
    if not result.get("success"):
        return {"available": False, "events": []}
    events = [
        # An all-day event has a plain date for its start, with no time part.
        {"title": e["summary"], "start": e["start"], "end": e["end"], "all_day": "T" not in (e["start"] or "")}
        for e in result.get("events", [])
        if not e.get("declined")
    ]
    return {"available": True, "events": events}


@router.delete("/{provider}")
async def disconnect(provider: str, user: dict = Depends(get_current_user)):
    """Remove stored API tokens for a provider (disconnect)."""
    if provider not in PROVIDERS:
        return {"error": f"Unknown provider: {provider}"}
        
    if provider == "telegram":
        chat_id = telegram_store.get_chat_id_for_user(user["id"])
        if chat_id:
            telegram_store.unlink_chat(chat_id)
            await asyncio.to_thread(receipts.record_connection, user["id"], provider, False)
        return {"status": "disconnected", "provider": provider}

    # A receipt says access was taken away, so it is written only if there was access to take.
    was_connected = any(row.get("provider") == provider for row in list_connected_providers(user["id"]))
    if provider == "google":
        await asyncio.to_thread(google_revoke.revoke_google_access, user["id"])
    delete_tokens(user_id=user["id"], provider=provider)
    if was_connected:
        await asyncio.to_thread(receipts.record_connection, user["id"], provider, False)
    return {"status": "disconnected", "provider": provider}


@router.delete("/{provider}/data")
def delete_provider_data(provider: str, user: dict = Depends(get_current_user)):
    """Delete stored data for a provider while keeping the user's account.

    Removes OAuth tokens and, where applicable, stored provider content
    (e.g. the scraped LinkedIn profile). This is the granular "delete my
    <provider> data" compliance action, distinct from a full disconnect."""
    if provider not in PROVIDERS:
        return {"error": f"Unknown provider: {provider}"}

    if provider == "telegram":
        chat_id = telegram_store.get_chat_id_for_user(user["id"])
        if chat_id:
            telegram_store.unlink_chat(chat_id)
        return {"status": "deleted", "provider": provider}

    if provider == "google":
        google_revoke.revoke_google_access(user["id"])
    delete_tokens(user_id=user["id"], provider=provider)

    if provider == "linkedin":
        config.get_supabase().table("linkedin_profiles").delete().eq("user_id", user["id"]).execute()

    if provider == "github":
        config.get_supabase().table("github_profiles").delete().eq("user_id", user["id"]).execute()

    return {"status": "deleted", "provider": provider}
