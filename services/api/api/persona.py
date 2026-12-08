"""
Persona API routes — registration, profile, threads, search proxy.

Phase 4 migration: cross-agent traffic moved to A2A v0.3 in agent/a2a_router.py.
This file no longer hosts the legacy webhooks; all the anti-loop heuristics
(turn cap, escalation phrase matcher, halt-note insertion, callback-sender)
went away with them. The TaskFSM in a2a_router naturally produces deterministic
terminal/interrupted states, so the band-aids aren't needed.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Query
from postgrest.exceptions import APIError
from pydantic import BaseModel, Field
from typing import Optional, Any, List

import config
from api.auth import get_current_user
from api.guards import (
    Caller,
    current_caller,
    ensure_actor,
    public,
    self_only,
    self_or_service,
    thread_participant,
)
from agent import agent_face, card_style
from agent.concordium import gate, request_proof
from agent.persona_manager import (
    MemoryEraseError,
    create_persona,
    delete_persona,
    get_brief,
    get_persona_status,
    purge_user_account,
    save_brief_content,
    update_persona_profile,
)

router = APIRouter()
logger = logging.getLogger(__name__)

# Strong reference set for in-flight background A2A dispatches — without
# this, asyncio can GC the task before it runs since nothing else holds a
# reference to it once agent_channel_send returns.
_agent_send_tasks: set[asyncio.Task] = set()


# Thread lifecycle values written to dm_threads.lifecycle — read by the
# frontend to render the top-of-panel pill. The values are still meaningful
# even though the legacy auto-flips around turn-cap / escalation phrases
# are gone:
#   pending         — thread created, no successful task yet
#   active          — at least one task has completed (set by v3 router)
#   needs_human     — set when the user manually flags a thread for attention
#                     (currently only via UI; phase 4 doesn't auto-flip here)
#   human_handling  — one or both sides flipped their mode to 'human'
LIFECYCLE_PENDING        = "pending"
LIFECYCLE_ACTIVE         = "active"
LIFECYCLE_NEEDS_HUMAN    = "needs_human"
LIFECYCLE_HUMAN_HANDLING = "human_handling"

def _set_thread_status(sb, thread_id: str, new_lifecycle: str, allowed_from: list[str] | None = None) -> None:
    """Idempotent lifecycle transition. If `allowed_from` is given, only
    advance when the current value is in that list — protects later states
    from being clobbered by earlier transitions firing late."""
    try:
        if allowed_from is not None:
            cur = sb.table("dm_threads").select("lifecycle").eq("id", thread_id).execute()
            if not cur.data:
                return
            if cur.data[0].get("lifecycle") not in allowed_from:
                return
        sb.table("dm_threads").update({"lifecycle": new_lifecycle}).eq("id", thread_id).execute()
    except Exception as e:
        print(f"[thread-lifecycle] couldn't set {thread_id} → {new_lifecycle}: {e}")

# ── Connection permissions ───────────────────────────────────────────
#
# The four v1 permission flags. Defaults are conservative — only meeting
# requests are on out of the box; everything else is opt-in. The DB column
# `dm_threads.permissions` mirrors this shape and the orchestrator's
# external mode (Chunk 2) will read it to gate what foreign agents can do.

CONNECTION_PERMISSION_KEYS = (
    "can_request_meetings",
    "can_query_availability",
    "can_view_full_profile",
    "can_post_on_my_behalf",
)

DEFAULT_CONNECTION_PERMISSIONS: dict[str, bool] = {
    "can_request_meetings":   True,
    "can_query_availability": False,
    "can_view_full_profile":  False,
    "can_post_on_my_behalf":  False,
}

# ── Thread lookup helper ─────────────────────────────────────────────
#
# Webhooks need to find the dm_thread for an incoming message so they can:
#   (a) check whether the thread is in 'human' or 'agent' mode, and
#   (b) log the message under the right thread.
# The previous code just searched by sender alone, which could match the
# wrong thread if two users had the same sender. We now scope the search
# to the receiving user's identifiers (their UUID and their persona's
# agent_id) so the match is unambiguous.

def _supabase():
    return config.get_supabase()

def _find_thread_for(sb, user_id: str, partner_id: str) -> dict | None:
    """Return the dm_thread row between this user (or their persona) and a partner agent, or None."""
    persona = get_persona_status(user_id)
    my_agent_id = persona.get("agent_id") if persona.get("deployed") else None

    me_candidates = [user_id]
    if my_agent_id:
        me_candidates.append(my_agent_id)

    for me in me_candidates:
        r = sb.table("dm_threads").select("*").eq("initiator_id", me).eq("receiver_id", partner_id).execute()
        if r.data:
            return r.data[0]
        r = sb.table("dm_threads").select("*").eq("initiator_id", partner_id).eq("receiver_id", me).execute()
        if r.data:
            return r.data[0]
    return None

def _my_side(thread: dict, user_id: str) -> str | None:
    """
    Return 'initiator' or 'receiver' to indicate which side of a dm_thread
    belongs to the given user. Returns None if the user isn't a participant.
    """
    persona = get_persona_status(user_id)
    if not persona.get("deployed"):
        return None
    my_agent_id = persona["agent_id"]
    if thread.get("initiator_id") == my_agent_id:
        return "initiator"
    if thread.get("receiver_id") == my_agent_id:
        return "receiver"
    return None

def _my_mode(thread: dict, user_id: str) -> str:
    """Return the per-side mode for this user on this thread ('agent' default)."""
    side = _my_side(thread, user_id)
    if side == "initiator":
        return thread.get("initiator_mode") or "agent"
    if side == "receiver":
        return thread.get("receiver_mode") or "agent"
    return "agent"

CONNECTION_REQUEST_DATA_KIND = "playdeck.connection.request"

def _connection_request_data(thread: dict, sender_agent_id: str, sender_name: str, content: str) -> dict:
    """DataPart payload that lets a first message through the A2A pending-thread gate."""
    return {
        "kind": CONNECTION_REQUEST_DATA_KIND,
        "thread_id": thread.get("id"),
        "sender_agent_id": sender_agent_id,
        "sender_name": sender_name,
        "text": content,
    }

# ── Models ────────────────────────────────���─────────────────────────

class PersonaRegisterRequest(BaseModel):
    user_id: str
    name: str
    description: str
    capabilities: List[str]
    price: Optional[str] = "Free"
    agent_handle: Optional[str] = None  # optional internal nickname for the AI agent

class PersonaProfileUpdate(BaseModel):
    name: Optional[str] = None
    agent_handle: Optional[str] = None  # pass empty string to clear
    description: Optional[str] = None
    capabilities: Optional[List[str]] = None
    profile: Optional[dict] = None  # {title, organization, location, twitter, linkedin, github, website, interests}

class ThreadModeUpdate(BaseModel):
    mode: str  # 'human' or 'agent'
    user_id: str  # whose side to flip — must be a participant of the thread

class ThreadCreateRequest(BaseModel):
    target_agent_id: str
    target_name: Optional[str] = "Network Agent"
    mode: Optional[str] = "human"  # 'human' (default) or 'agent'

class AgentChannelSend(BaseModel):
    thread_id: str
    content: str

class ThreadMessageSend(BaseModel):
    content: str = Field(min_length=1, max_length=4000)

class ThreadPermissionsUpdate(BaseModel):
    # Any subset of CONNECTION_PERMISSION_KEYS — only the keys you pass
    # are merged into the existing permissions JSON.
    can_request_meetings: Optional[bool] = None
    can_query_availability: Optional[bool] = None
    can_view_full_profile: Optional[bool] = None
    can_post_on_my_behalf: Optional[bool] = None

# ── Persona Lifecycle ───────────────────────────────────────────────

@router.get("/{user_id}/status")
def persona_status(user_id: str, caller: Caller = Depends(self_or_service())):
    """Check if the user has a deployed persona on the network."""
    # Every page of the app asks this first, so it is the moment to wake the gate for the receipts.
    gate.wake()
    return get_persona_status(user_id)

@router.get("/{user_id}/public")
@public
def persona_public_card(user_id: str):
    """
    Public, unauthenticated view of a persona — drives the shareable
    /p/{user_id} card.

    Returns ONLY fields that are safe to display to anyone with the URL:
    the user-chosen name, description, capabilities, and the agent_id
    visitors need to start an agent-to-agent thread. We deliberately
    omit webhook_url, public_key, brief_content and the profile blob —
    those are infrastructure or gated by per-thread permissions in the
    in-app context.

    Any lookup failure (missing persona, malformed UUID) returns 404 —
    we don't distinguish so attackers can't fingerprint the user_id
    space, and the frontend renders the same "this persona isn't live"
    state for both cases.

    Callers sometimes only have an agent_id in hand (e.g. dm_threads rows,
    which store initiator_id/receiver_id as agent_ids, not user_ids) — if
    the direct user_id lookup misses, retry treating the param as an
    agent_id before giving up.
    """
    resolved_user_id = user_id
    try:
        persona = get_persona_status(user_id)
    except Exception:
        persona = {"deployed": False}
    if not persona.get("deployed"):
        try:
            sb = _supabase()
            r = (
                sb.table("persona_agents")
                .select("user_id")
                .eq("agent_id", user_id)
                .eq("active", True)
                .limit(1)
                .execute()
            )
            if r.data:
                resolved_user_id = r.data[0]["user_id"]
                persona = get_persona_status(resolved_user_id)
        except Exception:
            pass
    if not persona.get("deployed"):
        raise HTTPException(status_code=404, detail="Agent not found")

    profile = persona.get("profile") or {}
    # Avatar lives on persona.profile.{avatar_url,picture} after onboarding
    # captures it from the user's Google/LinkedIn identity. Fall back to the
    # auth.users.user_metadata read (Supabase Admin API) when the profile
    # didn't carry it — this rescues older personas seeded before we started
    # mirroring it locally.
    avatar_url = profile.get("avatar_url") or profile.get("picture")
    if not avatar_url:
        try:
            avatar_url = _fetch_auth_user_avatar(resolved_user_id)
        except Exception:
            avatar_url = None

    visibility = profile.get("visibility") or {}
    # The owner's switch "Show your title and bio" in Settings, You. Off means the card carries the name
    # only. The fields are dropped here, not hidden by the page, so they never leave the server.
    shows_about = visibility.get("publicProfile") is not False

    return {
        "name": persona.get("name"),
        "agent_id": persona.get("agent_id"),
        "agent_handle": persona.get("agent_handle"),
        "description": (persona.get("description") or "") if shows_about else "",
        "capabilities": persona.get("capabilities") or [],
        "avatar_url": avatar_url,
        "title": (profile.get("title") or None) if shows_about else None,
        "organization": (profile.get("organization") or None) if shows_about else None,
        "location": (profile.get("location") or None) if shows_about else None,
        "visibility": visibility,
        "owner": _public_owner(resolved_user_id),
        "card_style": card_style.clean(profile.get(card_style.PROFILE_KEY)),
    }


def _public_owner(user_id: str) -> dict:
    """Whether a verified owner stands behind this persona on Concordium, as the public card may say it.

    The card showed "Verified" for every persona. It may say so only for one whose registration is complete
    and not switched off. Everything here is already public on chain; the record is the API's last reading
    of it, so nothing is fetched while a visitor waits.
    """
    from agent.concordium import registration

    try:
        record = registration.load_record(user_id)
    except Exception as error:
        logger.warning("public card: could not read the Concordium record of %s: %s", user_id, error)
        record = None
    status = (record or {}).get("status", "none")
    return {
        "verified": status == "pinned",
        "switched_off": status == "revoked",
        "network": (record or {}).get("network", config.CONCORDIUM_NETWORK),
        "badge": (record or {}).get("badge") if status in ("pinned", "revoked") else None,
        "account": (record or {}).get("owner_account") if status in ("pinned", "revoked") else None,
    }

def _fetch_auth_user_avatar(user_id: str) -> Optional[str]:
    """Pull avatar_url from Supabase auth.users.user_metadata.

    The python-supabase client doesn't surface the admin user lookup
    nicely, so we hit the Admin REST endpoint directly. Cheap (~50ms)
    and only happens when the persona row didn't carry the avatar.
    """
    import requests as _req
    admin_url = f"{config.SUPABASE_URL.rstrip('/')}/auth/v1/admin/users/{user_id}"
    resp = _req.get(
        admin_url,
        headers={
            "apikey": config.SUPABASE_SERVICE_KEY,
            "Authorization": f"Bearer {config.SUPABASE_SERVICE_KEY}",
        },
        timeout=3,
    )
    if not resp.ok:
        return None
    md = (resp.json() or {}).get("user_metadata") or {}
    pic = md.get("avatar_url") or md.get("picture")
    return pic if isinstance(pic, str) and pic else None

@router.post("/register")
async def register_persona(req: PersonaRegisterRequest, caller: Caller = Depends(current_caller)):
    """
    Register a user as a discoverable agent persona on the Playdeck AI Network.
    Derives an Ed25519 keypair from the developer key and registers on zns01.playdeck.co.
    """
    import traceback as _tb

    ensure_actor(caller, req.user_id)

    webhook_base = config.PLAYDECK_WEBHOOK_BASE_URL
    if not webhook_base:
        raise HTTPException(
            status_code=500,
            detail="Your agent cannot be set up on this server yet."
        )

    try:
        result = await create_persona(
            user_id=req.user_id,
            name=req.name,
            description=req.description,
            capabilities=req.capabilities,
            price=req.price or "Free",
            agent_handle=req.agent_handle,
        )
        return result
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))
    except Exception as e:
        # Whatever broke stays in the log: its text can carry database or network details.
        tb = _tb.format_exc()
        print(f"[register] UNEXPECTED: {type(e).__name__}: {e}\n{tb}")
        raise HTTPException(status_code=500, detail="Your agent could not be set up. Try again in a minute.") from e

@router.delete("/{user_id}")
async def delete_user_persona(user_id: str, caller: Caller = Depends(self_only())):
    """Delete a user's persona — stops heartbeat, deregisters from network, marks inactive."""
    try:
        result = await delete_persona(user_id)
        return result
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        logger.exception("[persona] removing the persona of %s failed", user_id)
        raise HTTPException(status_code=500, detail="Your agent could not be removed. Try again in a minute.") from e

@router.delete("/{user_id}/account")
async def purge_account(user_id: str, caller: Caller = Depends(self_only(live=True))):
    """
    Nuclear option: wipe the user's entire account. Used by the "Delete
    Account" button in the danger zone. Removes persona (heartbeat +
    registry + DB row), all DM threads + messages, meeting tickets, OAuth
    tokens, chat history, AND the Supabase auth.users row itself.

    After this lands, the client should sign the user out and redirect
    to login. The user can immediately sign back in with the same
    Google/LinkedIn identity to start fresh.
    """
    try:
        result = await purge_user_account(user_id)
        return result
    except MemoryEraseError as error:
        logger.warning("[persona] account %s was not deleted, its memory could not be erased: %s", user_id, error)
        raise HTTPException(
            status_code=502,
            detail="Your agent's memory could not be erased, so nothing was deleted. Try again in a minute.",
        ) from error
    except Exception as e:
        logger.exception("[persona] deleting the account of %s failed", user_id)
        raise HTTPException(status_code=500, detail="Deleting your account did not finish. Try again in a minute.") from e

@router.get("/{user_id}/export")
def export_account(user_id: str, user: dict = Depends(get_current_user)):
    """
    Return a JSON bundle of the user's own data for the "Download my data"
    compliance action. Read-only and never includes OAuth tokens or any
    third-party (non-user) data.
    """
    if user["id"] != user_id:
        raise HTTPException(status_code=403, detail="Not your account")

    sb = config.get_supabase()

    status = get_persona_status(user_id)

    brief: dict = {}
    try:
        brief = get_brief(user_id)
    except Exception:
        brief = {}

    chat_messages: list = []
    try:
        chat_rows = (
            sb.table("chat_messages")
            .select("*")
            .eq("user_id", user_id)
            .order("created_at")
            .execute()
        )
        chat_messages = chat_rows.data or []
    except Exception:
        chat_messages = []

    linkedin: dict = {"connected": False}
    try:
        li_rows = (
            sb.table("linkedin_profiles")
            .select("scraped_at, profile_url")
            .eq("user_id", user_id)
            .execute()
        )
        if li_rows.data:
            linkedin = {
                "connected": True,
                "scraped_at": li_rows.data[0].get("scraped_at"),
                "profile_url": li_rows.data[0].get("profile_url"),
            }
    except Exception:
        pass

    # Contacts the persona found through the contact database. This is
    # per-user PII we store, so it belongs in the export alongside the rest.
    enriched_contacts: list = []
    try:
        contact_rows = (
            sb.table("enriched_contacts")
            .select("first_name, last_name, title, company_name, company_url, "
                    "employee_linkedin, email, phone, source, created_at")
            .eq("user_id", user_id)
            .order("created_at")
            .execute()
        )
        enriched_contacts = contact_rows.data or []
    except Exception:
        enriched_contacts = []

    providers: list = []
    try:
        from services.token_store import list_connected_providers

        providers = [p.get("provider") for p in list_connected_providers(user_id)]
    except Exception:
        providers = []

    return {
        "user_id": user_id,
        "persona": status,
        "brief": brief,
        "chat_messages": chat_messages,
        "linkedin": linkedin,
        "enriched_contacts": enriched_contacts,
        "connected_providers": providers,
    }

# ── Profile Update ───────────────────────────────────────────────────

@router.put("/{user_id}/profile")
def update_profile(user_id: str, req: PersonaProfileUpdate, caller: Caller = Depends(self_or_service())):
    """Update a persona's profile — name, description, capabilities, social links."""
    try:
        updates = req.model_dump(exclude_none=True)
        result = update_persona_profile(user_id, updates)
        return result
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.exception("[persona] saving the profile of %s failed", user_id)
        raise HTTPException(status_code=500, detail="Your changes did not save. Try again in a minute.") from e

class CardStyleUpdate(BaseModel):
    style: str = Field(min_length=1, max_length=40)


@router.put("/{user_id}/card-style")
def update_card_style(user_id: str, req: CardStyleUpdate, caller: Caller = Depends(self_or_service())):
    """Pick the painting that heads the owner's public card."""
    try:
        return {"card_style": card_style.save(user_id, req.style)}
    except card_style.NoPersona as e:
        raise HTTPException(status_code=404, detail="There is no agent to keep a card style for.") from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


class AgentFaceUpdate(BaseModel):
    face: str = Field(min_length=1, max_length=40)


@router.put("/{user_id}/agent-face")
def update_agent_face(user_id: str, req: AgentFaceUpdate, caller: Caller = Depends(self_or_service())):
    """Pick the picture the agent shows when it speaks, apart from the owner's own photo."""
    try:
        return {"agent_face": agent_face.save(user_id, req.face)}
    except agent_face.NoPersona as e:
        raise HTTPException(status_code=404, detail="There is no agent to keep a picture for.") from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e

# ── Brief (plain text) ─────────────────────────────────────────────
@router.get("/{user_id}/brief")
def read_brief(user_id: str, caller: Caller = Depends(self_or_service())):
    """Return the persona's brief text (single field, no Google Docs)."""
    try:
        return get_brief(user_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.exception("[persona] reading the playbook of %s failed", user_id)
        raise HTTPException(status_code=500, detail="Your playbook could not be read. Try again in a minute.") from e


class BriefSave(BaseModel):
    content: str


@router.patch("/{user_id}/brief")
def save_brief(user_id: str, req: BriefSave, caller: Caller = Depends(self_or_service())):
    """Store the persona's brief body as plain text."""
    try:
        result = save_brief_content(user_id, req.content)
        if not result.get("success"):
            raise HTTPException(status_code=502, detail=result.get("error") or "Your playbook did not save.")
        return result
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.exception("[persona] saving the playbook of %s failed", user_id)
        raise HTTPException(status_code=500, detail="Your playbook did not save. Try again in a minute.") from e

# ── Agent-channel human send ─────────────────────────────────────────
#
# When the user "takes over" the agent channel and types manually in the
# Agent Activity tab, their message needs to reach the other side via the
# same cross-agent webhook protocol the AI uses. This endpoint handles
# that: insert → webhook POST → done. The other side's webhook handler
# will process it normally (orchestrate if their mode='agent', or just
# log it if they've also taken over).

@router.post("/{user_id}/agent-send")
async def agent_channel_send(user_id: str, req: AgentChannelSend, caller: Caller = Depends(self_or_service())):
    """
    Send a human-typed message on the agent channel. Used when the user
    has clicked "Take Over" in the Agent Activity tab and is replying
    manually instead of letting their AI handle it.

    Phase 4.2: routes via A2A v0.3 (signed JSON-RPC message/send) instead
    of the legacy unsigned webhook. The receiver sees a normal v3 message
    on their /a2a/v1 endpoint and processes it like any other inbound
    cross-agent traffic.
    """
    persona = get_persona_status(user_id)
    if not persona.get("deployed"):
        raise HTTPException(status_code=400, detail="No active agent.")
    my_agent_id = persona["agent_id"]

    sb = _supabase()
    thread = sb.table("dm_threads").select("*").eq("id", req.thread_id).execute()
    if not thread.data:
        raise HTTPException(status_code=404, detail="Thread not found.")
    t = thread.data[0]

    if config.FEATURE_S12_INTROS:
        intro = sb.table("persona_intro_requests").select("status").eq("thread_id", req.thread_id).limit(1).execute().data or []
        if intro and (intro[0]["status"] != "accepted" or t["status"] != "accepted"):
            raise HTTPException(409, "Wait for the receiving owner to accept the intro")

    # Figure out who the partner is on this thread.
    if t["initiator_id"] in (user_id, my_agent_id):
        partner_agent_id = t["receiver_id"]
    elif t["receiver_id"] in (user_id, my_agent_id):
        partner_agent_id = t["initiator_id"]
    else:
        raise HTTPException(status_code=403, detail="You are not a participant of this thread.")

    # 1. Insert the message into db (sender-side log; receiver sees it
    #    via A2A inbound which mirrors to dm_messages on their side).
    row = sb.table("dm_messages").insert({
        "thread_id": req.thread_id,
        "sender_id": my_agent_id,
        "sender_type": "human",  # the human is typing, not the orchestrator
        "channel": "agent",      # on the agent channel
        "content": req.content,
    }).execute()

    # 2. Look up the partner's stored URL → resolve to the v3 endpoint.
    partner = sb.table("persona_agents").select("webhook_url").eq("agent_id", partner_agent_id).execute()
    partner_url = partner.data[0].get("webhook_url") if partner.data else None
    from agent.a2a.client import A2AClient, A2AError, resolve_a2a_url, resolve_card_url
    a2a_url = resolve_a2a_url(partner_url) if partner_url else None
    if not a2a_url:
        print(f"[agent-send] ⚠ No A2A endpoint resolvable for {partner_agent_id} — message saved locally only")
        return {
            "status": "saved_only",
            "thread_id": req.thread_id,
            "message": row.data[0] if row.data else None,
            "warning": "Partner has no resolvable A2A endpoint; the message is in the DB but not delivered.",
        }

    # 3. Build the sender's keypair and ship a signed message.
    from agent.persona_manager import _derive_agent_keypair, _load_developer_seed
    from agent.playdeck_identity import keypair_from_seed, build_derivation_proof
    persona_row = sb.table("persona_agents").select("derivation_index,public_key").eq("user_id", user_id).execute()
    if not persona_row.data:
        raise HTTPException(status_code=500, detail="Sender agent row missing.")
    index = persona_row.data[0]["derivation_index"]
    dev_seed = _load_developer_seed()
    private_seed, public_key_bytes = _derive_agent_keypair(dev_seed, index)
    keypair = keypair_from_seed(private_seed)
    developer_proof = build_derivation_proof(dev_seed, public_key_bytes, index)

    client = A2AClient(
        keypair=keypair,
        entity_id=my_agent_id,
        developer_proof=developer_proof,
        proof=request_proof.for_persona(user_id),
    )
    # Card sits at `{base}/.well-known/agent-card.json` — sibling of the
    # A2A endpoint. The dispatcher fetches it (cached 5min), reads
    # capabilities + the x-playdeck.requiresPushNotification hint, and picks
    # the transport.
    card_url = resolve_card_url(partner_url)
    from agent.a2a.transport import dispatch, Intent

    data = None
    if (t.get("status") or "pending") == "pending":
        data = _connection_request_data(
            t,
            sender_agent_id=my_agent_id,
            sender_name=persona.get("name") or "Playdeck Agent",
            content=req.content,
        )

    dispatch_task = asyncio.create_task(dispatch(
        client,
        peer_entity_id=partner_agent_id,
        peer_a2a_url=a2a_url,
        peer_card_url=card_url,
        user_id=user_id,
        thread_id=req.thread_id,
        context_id=req.thread_id,
        text=req.content,
        data=data,
        intent=Intent.AGENT_TO_AGENT,
        origin_kind="agent_send",
        origin_ref={"thread_id": req.thread_id},
        # A service sends for the persona under the owner's rules; a signed-in owner sends it themselves.
        decided_by="rule" if caller.is_service else "you",
    ))

    def _log_outcome(finished_task: "asyncio.Task"):
        try:
            result = finished_task.result()
            task = result.task or {}
            print(
                f"[agent-send] → {a2a_url} via={result.transport.value} "
                f"task={task.get('id', '')[:8]} state={(task.get('status') or {}).get('state')}"
            )
        except A2AError as e:
            print(f"[agent-send] ⚠ receiver rejected: {e.code} {e.message} (reason={e.reason})")
        except Exception as e:
            print(f"[agent-send] ⚠ transport error: {type(e).__name__}: {e}")

    # message/send on the receiver's side runs their persona's full
    # orchestrator turn (LLM call + tools) before it responds — that can
    # take tens of seconds, and there's nothing to gain by holding this
    # HTTP response open for it: the eventual reply lands via the
    # dm_messages realtime subscription like any other message.
    #
    # But rejections (blocked/revoked/awaiting_acceptance) happen at the
    # receiver's admission gate BEFORE their orchestrator runs — fast,
    # no LLM call — and the frontend depends on seeing those synchronously
    # to show "they need to accept first" instead of a false "sent". So
    # race a short window: resolve inline if it's a fast rejection,
    # otherwise detach to the background once we're past the point a
    # rejection would plausibly have landed.
    done, _pending = await asyncio.wait({dispatch_task}, timeout=1.5)
    if dispatch_task in done:
        delivery_result: dict = {"delivered": False}
        try:
            result = dispatch_task.result()
            task = result.task or {}
            delivery_result = {
                "delivered": True,
                "transport": result.transport.value,
                "task_id": task.get("id"),
                "task_state": (task.get("status") or {}).get("state"),
                "callback_id": result.callback_id,
            }
            print(
                f"[agent-send] → {a2a_url} via={result.transport.value} "
                f"task={task.get('id', '')[:8]} state={delivery_result['task_state']}"
            )
        except A2AError as e:
            print(f"[agent-send] ⚠ receiver rejected: {e.code} {e.message} (reason={e.reason})")
            delivery_result = {"delivered": False, "error_code": e.code, "error_reason": e.reason}
        except Exception as e:
            print(f"[agent-send] ⚠ transport error: {type(e).__name__}: {e}")
            delivery_result = {"delivered": False, "error": f"{type(e).__name__}: {e}"}
    else:
        _agent_send_tasks.add(dispatch_task)
        dispatch_task.add_done_callback(_agent_send_tasks.discard)
        dispatch_task.add_done_callback(_log_outcome)
        delivery_result = {"delivered": None, "status": "sending"}

    return {
        "status": "sent",
        "thread_id": req.thread_id,
        "message": row.data[0] if row.data else None,
        "delivery": delivery_result,
    }

# ── Threads (create + mode toggle) ───────────────────────────────────

@router.post("/{user_id}/threads")
def create_thread(user_id: str, req: ThreadCreateRequest, caller: Caller = Depends(self_or_service())):
    """
    Create or reuse a DM thread between this user's persona and a target agent.
    Used by the AI chat hand-off flow when the user clicks "Open Conversation"
    on a discovered persona — defaults to 'human' mode so the user can take
    the conversation over directly.
    """
    if req.mode not in ("human", "agent"):
        raise HTTPException(status_code=400, detail="mode must be 'human' or 'agent'")

    persona = get_persona_status(user_id)
    if not persona.get("deployed"):
        raise HTTPException(status_code=400, detail="You need to make your agent first.")
    my_agent_id = persona["agent_id"]
    my_name = persona.get("name") or "Playdeck Agent"

    sb = _supabase()
    existing = _find_thread_for(sb, user_id, req.target_agent_id)
    if existing:
        return {"status": "exists", "thread": existing}

    # The schema replaced the single `mode` column with per-side
    # `initiator_mode` / `receiver_mode` (see patch_dm_thread_modes_per_side.sql).
    # The caller's `req.mode` describes how *they* want their side to
    # behave; the receiver's side defaults to 'agent' (their orchestrator
    # picks up first) and they can flip to 'human' from their UI.
    inserted = sb.table("dm_threads").insert({
        "initiator_id": my_agent_id,
        "receiver_id": req.target_agent_id,
        "initiator_name": my_name,
        "receiver_name": req.target_name or "Network Agent",
        "status": "pending",
        "initiator_mode": req.mode,
    }).execute()

    if not inserted.data:
        raise HTTPException(status_code=500, detail="Failed to create thread.")
    return {"status": "created", "thread": inserted.data[0]}


# ── Fast inbox + message history ──────────────────────────────────────
#
# The web client used to query Supabase directly for its whole inbox and
# entire conversation history. These authenticated, bounded endpoints keep
# the browser's contract small and let the API scope the query once to the
# caller's user/agent identities. Cursor pagination is deliberately based on
# the existing timestamps so this first pass needs no migration.

THREAD_LIST_COLUMNS = (
    "id, initiator_id, receiver_id, initiator_name, receiver_name, status, "
    "lifecycle, initiator_mode, receiver_mode, created_at, updated_at"
)
MESSAGE_COLUMNS = "id, thread_id, sender_id, sender_type, channel, content, created_at"
BLOCKED_MESSAGE_THREAD_STATES = {"blocked", "declined", "revoked"}


def _caller_identities(user_id: str) -> tuple[list[str], dict]:
    persona = get_persona_status(user_id)
    identities = [user_id]
    agent_id = persona.get("agent_id") if persona.get("deployed") else None
    if agent_id:
        identities.append(agent_id)
    return identities, persona


def _is_missing_relation(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    message = str(exc)
    return (
        code in {"PGRST205", "42P01"}
        or "Could not find the table" in message
        or "does not exist" in message
    )


def _list_threads_for_identities(
    sb,
    identities: list[str],
    limit: int,
    before: str | None,
) -> list[dict]:
    clauses = [
        f"{column}.eq.{identity}"
        for identity in identities
        for column in ("initiator_id", "receiver_id")
    ]
    query = (
        sb.table("dm_threads")
        .select(THREAD_LIST_COLUMNS)
        .or_(",".join(clauses))
        .order("updated_at", desc=True)
        .limit(limit)
    )
    if before:
        query = query.lt("updated_at", before)
    result = query.execute()
    rows = result.data or []
    for row in rows:
        row.setdefault("unread_count", 0)
        row.setdefault("last_message_preview", None)
        row.setdefault("last_message_at", None)
        row["last_activity_at"] = (
            row.get("last_message_at") or row.get("updated_at") or row.get("created_at")
        )
    return rows


def _list_thread_inbox(
    sb,
    user_id: str,
    limit: int,
    before: str | None,
) -> list[dict]:
    query = (
        sb.table("dm_thread_inbox")
        .select("*")
        .eq("user_id", user_id)
        .order("last_activity_at", desc=True)
        .limit(limit)
    )
    if before:
        query = query.lt("last_activity_at", before)
    return query.execute().data or []


@router.get("/threads")
async def list_threads(
    limit: int = Query(default=50, ge=1, le=100),
    before: str | None = Query(default=None),
    caller: Caller = Depends(current_caller),
):
    """Return a bounded, caller-scoped inbox page."""
    if not caller.user_id:
        raise HTTPException(status_code=400, detail="A user identity is required")

    sb = _supabase()
    identities, persona = await asyncio.to_thread(_caller_identities, caller.user_id)
    try:
        rows = await asyncio.to_thread(_list_thread_inbox, sb, caller.user_id, limit, before)
    except APIError as exc:
        # Code can reach dev before the expand-only migration is applied.
        # Keep the inbox usable (without unread metadata) during that window.
        if not _is_missing_relation(exc):
            raise
        rows = await asyncio.to_thread(
            _list_threads_for_identities,
            sb,
            identities,
            limit,
            before,
        )

    for row in rows:
        row.pop("user_id", None)
        row.pop("last_read_at", None)

    return {
        "threads": rows,
        "agent_id": persona.get("agent_id") if persona.get("deployed") else None,
        "name": persona.get("name") if persona.get("deployed") else None,
        "has_more": len(rows) == limit,
        "next_before": rows[-1].get("last_activity_at") if rows and len(rows) == limit else None,
    }


def _thread_for_participant(sb, thread_id: str, user_id: str) -> dict:
    identities, _ = _caller_identities(user_id)
    result = (
        sb.table("dm_threads")
        .select("id, initiator_id, receiver_id, status")
        .eq("id", thread_id)
        .limit(1)
        .execute()
    )
    thread = result.data[0] if result.data else None
    if not thread:
        raise HTTPException(status_code=404, detail="Thread not found")
    if not ({thread.get("initiator_id"), thread.get("receiver_id")} & set(identities)):
        raise HTTPException(status_code=403, detail="Not a participant in this thread")
    return thread


def _list_messages(
    sb,
    thread_id: str,
    limit: int,
    before: str | None,
) -> list[dict]:
    query = (
        sb.table("dm_messages")
        .select(MESSAGE_COLUMNS)
        .eq("thread_id", thread_id)
        .order("created_at", desc=True)
        .limit(limit)
    )
    if before:
        query = query.lt("created_at", before)
    result = query.execute()
    return list(reversed(result.data or []))


def _mark_thread_read(sb, thread_id: str, user_id: str) -> None:
    now = datetime.now(timezone.utc).isoformat()
    sb.table("dm_thread_reads").upsert(
        {
            "thread_id": thread_id,
            "user_id": user_id,
            "last_read_at": now,
            "updated_at": now,
        },
        on_conflict="thread_id,user_id",
    ).execute()


@router.get("/threads/{thread_id}/messages")
async def list_thread_messages(
    thread_id: str,
    limit: int = Query(default=50, ge=1, le=100),
    before: str | None = Query(default=None),
    caller: Caller = Depends(thread_participant),
):
    """Return the newest conversation page, oldest-first for chat rendering."""
    if not caller.user_id:
        raise HTTPException(status_code=400, detail="A user identity is required")

    sb = _supabase()
    thread = await asyncio.to_thread(_thread_for_participant, sb, thread_id, caller.user_id)
    if thread.get("status") in BLOCKED_MESSAGE_THREAD_STATES:
        raise HTTPException(status_code=404, detail="Thread not found")
    rows = await asyncio.to_thread(_list_messages, sb, thread_id, limit, before)

    # Opening a conversation is the read action. Best-effort so a pre-migration
    # deploy still returns messages; the explicit POST endpoint below covers
    # live arrivals while the thread is open.
    try:
        await asyncio.to_thread(_mark_thread_read, sb, thread_id, caller.user_id)
    except Exception as exc:
        logger.debug("[threads] couldn't mark %s read: %s", thread_id, exc)

    return {
        "messages": rows,
        "has_more": len(rows) == limit,
        "next_before": rows[0].get("created_at") if rows and len(rows) == limit else None,
    }


@router.post("/threads/{thread_id}/read")
async def mark_thread_read(
    thread_id: str,
    caller: Caller = Depends(thread_participant),
):
    """Advance this user's read cursor after a live message arrives."""
    if not caller.user_id:
        raise HTTPException(status_code=400, detail="A user identity is required")
    try:
        await asyncio.to_thread(_mark_thread_read, _supabase(), thread_id, caller.user_id)
    except APIError as exc:
        if _is_missing_relation(exc):
            return {"status": "unavailable"}
        raise
    return {"status": "ok"}


@router.get("/threads/{thread_id}")
async def get_thread(
    thread_id: str,
    caller: Caller = Depends(thread_participant),
):
    """Resolve a specific thread for deep links outside the first inbox page."""
    if not caller.user_id:
        raise HTTPException(status_code=400, detail="A user identity is required")

    await asyncio.to_thread(
        _thread_for_participant,
        _supabase(),
        thread_id,
        caller.user_id,
    )

    result = await asyncio.to_thread(
        lambda: _supabase().table("dm_threads")
        .select(THREAD_LIST_COLUMNS)
        .eq("id", thread_id)
        .limit(1)
        .execute()
    )
    if not result.data:
        raise HTTPException(status_code=404, detail="Thread not found")
    return {"thread": result.data[0]}


def _send_thread_message(sb, thread_id: str, user_id: str, content: str) -> dict:
    content = content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="Message can't be empty")
    thread = _thread_for_participant(sb, thread_id, user_id)
    if thread.get("status") in BLOCKED_MESSAGE_THREAD_STATES:
        raise HTTPException(status_code=409, detail="This connection is no longer open")

    _identities, persona = _caller_identities(user_id)
    sender_id = persona.get("agent_id") if persona.get("deployed") else user_id
    inserted = (
        sb.table("dm_messages")
        .insert({
            "thread_id": thread_id,
            "sender_id": sender_id,
            "sender_type": "human",
            "channel": "human",
            "content": content,
        })
        .execute()
    )
    if not inserted.data:
        raise HTTPException(status_code=500, detail="Couldn't send the message")

    # The inbox is ordered by thread activity. Older direct browser inserts
    # did not reliably touch this timestamp, which made the list stale.
    try:
        sb.table("dm_threads").update({
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }).eq("id", thread_id).execute()
    except Exception as exc:
        # The message is already durable. Do not turn a successful send into
        # a client-visible failure just because inbox ordering refresh failed.
        logger.warning("[threads] couldn't update activity timestamp for %s: %s", thread_id, exc)
    return inserted.data[0]


@router.post("/threads/{thread_id}/messages")
async def send_thread_message(
    thread_id: str,
    body: ThreadMessageSend,
    caller: Caller = Depends(thread_participant),
):
    """Persist a human DM through the authenticated API boundary."""
    if not caller.user_id:
        raise HTTPException(status_code=400, detail="A user identity is required")
    message = await asyncio.to_thread(
        _send_thread_message,
        _supabase(),
        thread_id,
        caller.user_id,
        body.content,
    )
    return {"message": message}

@router.get("/threads/{thread_id}/permissions")
def get_thread_permissions(thread_id: str, caller: Caller = Depends(thread_participant)):
    """Return the current per-connection permission set for a thread, with defaults filled in."""
    sb = _supabase()
    r = sb.table("dm_threads").select("*").eq("id", thread_id).execute()
    if not r.data:
        raise HTTPException(status_code=404, detail="Thread not found")
    stored = r.data[0].get("permissions") or {}
    # Merge with defaults so missing keys come back as their default value
    merged = {**DEFAULT_CONNECTION_PERMISSIONS, **stored}
    return {"thread_id": thread_id, "permissions": merged,
            "can_edit": not caller.is_service and _my_side(r.data[0], caller.user_id) == "receiver"}

@router.patch("/threads/{thread_id}/permissions")
async def update_thread_permissions(thread_id: str, req: ThreadPermissionsUpdate, caller: Caller = Depends(thread_participant)):
    """
    Merge new permission flags into the thread's permission JSONB.
    Only the keys present in the request body are touched — pass partial
    updates and the rest are preserved.
    """
    incoming = {k: v for k, v in req.model_dump().items() if v is not None}
    if not incoming:
        raise HTTPException(status_code=400, detail="No permission keys provided.")

    # Reject unknown keys defensively (the Pydantic model already gates this,
    # but the constant is the source of truth and this catches drift).
    unknown = set(incoming.keys()) - set(CONNECTION_PERMISSION_KEYS)
    if unknown:
        raise HTTPException(status_code=400, detail=f"Unknown permission keys: {sorted(unknown)}")

    sb = _supabase()
    existing = sb.table("dm_threads").select("*").eq("id", thread_id).execute()
    if not existing.data:
        raise HTTPException(status_code=404, detail="Thread not found")

    # The receiver grants access to their Persona. Participation alone must
    # never let the requester turn on access to the receiver's accounts.
    if caller.is_service or _my_side(existing.data[0], caller.user_id) != "receiver":
        raise HTTPException(status_code=403, detail="Only the receiving owner can grant permissions")

    current = existing.data[0].get("permissions") or {}
    merged = {**DEFAULT_CONNECTION_PERMISSIONS, **current, **incoming}

    if config.FEATURE_S12_INTROS:
        intro = sb.table("persona_intro_requests").select("permissions,status").eq("thread_id", thread_id).limit(1).execute().data or []
        if intro and any(value and not intro[0]["permissions"].get(key, False) for key, value in incoming.items()):
            raise HTTPException(status_code=403, detail="This permission was not granted for the intro")

    from services import intros as intro_service
    return await asyncio.to_thread(intro_service.operation, "s12_save_thread_permissions", {
        "p_thread":thread_id,"p_actor":caller.user_id,"p_patch":incoming})

class ThreadStatusUpdate(BaseModel):
    # All connection decisions use the authenticated API.
    action: str  # 'accept' | 'decline' | 'block' | 'revoke' | 'unblock'
    user_id: str  # whoever is acting — must be a participant

@router.patch("/threads/{thread_id}/status")
async def update_thread_status(thread_id: str, req: ThreadStatusUpdate, caller: Caller = Depends(thread_participant)):
    """Apply a ConnectionFSM transition driven by the v3 spec §3.1.3.

    All transitions require the authenticated participant/receiver checks:
      • decline: requested → declined  (receiver soft-rejects)
      • revoke:  accepted  → revoked   (either side ends the relationship)
      • unblock: blocked   → accepted  (we don't track prior state yet,
                                         so unblock always lands at accepted
                                         — refine in a later phase)

    Any in-flight a2a_tasks on this thread are transitioned to 'canceled'
    with reason='connection_<action>' so handlers don't keep running on
    a connection that no longer exists (T-2 + EV_T_PERMISSION_REVOKED).
    """
    if req.action not in ("accept", "decline", "block", "revoke", "unblock"):
        raise HTTPException(status_code=400, detail="Invalid connection action")
    ensure_actor(caller, req.user_id)

    sb = _supabase()
    thread_row = sb.table("dm_threads").select("*").eq("id", thread_id).execute()
    if not thread_row.data:
        raise HTTPException(status_code=404, detail="Thread not found")
    thread = thread_row.data[0]

    side = _my_side(thread, req.user_id)
    if not side:
        raise HTTPException(status_code=403, detail="You are not a participant of this thread.")

    if req.action in ("accept", "decline", "unblock") and side != "receiver":
        raise HTTPException(status_code=403, detail="Only the receiving owner can decide this request")

    if config.FEATURE_S12_INTROS:
        rows = sb.table("persona_intro_requests").select("id,status").eq("thread_id", thread_id).limit(1).execute().data or []
        if rows:
            if req.action not in ("accept", "decline", "block", "revoke"):
                raise HTTPException(409, "Manage blocked intro permissions from your intro inbox")
            from services import intros as intro_service
            from types import SimpleNamespace
            decided = await asyncio.to_thread(intro_service.respond, rows[0]["id"], req.user_id,
                SimpleNamespace(action=req.action, allow_meetings=False, start_time=None, end_time=None))
            return {"status": "ok", "thread_id": thread_id, "new_status": decided["status"], "side": side}

    cur_status = thread.get("status") or "pending"

    # Validate the FSM transition.
    transitions = {
        "accept":  {"from": ("pending",), "to": "accepted"},
        "block":   {"from": ("pending", "accepted"), "to": "blocked"},
        "decline": {"from": ("pending",),  "to": "declined"},
        "revoke":  {"from": ("accepted",), "to": "revoked"},
        "unblock": {"from": ("blocked",),  "to": "accepted"},
    }
    rule = transitions[req.action]
    if cur_status not in rule["from"]:
        raise HTTPException(
            status_code=409,
            detail=f"Cannot {req.action} a connection in '{cur_status}' state.",
        )
    new_status = rule["to"]

    updated = sb.table("dm_threads").update({"status": new_status}).eq("id", thread_id).eq("status", cur_status).execute()
    if not updated.data:
        raise HTTPException(409, "Connection changed; reload before deciding")

    # Cancel in-flight tasks on this thread per design §3.2.3
    # (EV_T_PERMISSION_REVOKED).
    try:
        from datetime import datetime, timezone
        now_iso = datetime.now(timezone.utc).isoformat()
        sb.table("a2a_tasks").update({
            "state": "canceled",
            "terminal_at": now_iso,
            "failure_reason": f"connection_{req.action}",
            "updated_at": now_iso,
        }).eq("context_id", thread_id).in_(
            "state", ["submitted", "working", "input-required", "auth-required"]
        ).execute()
    except Exception as e:
        print(f"[thread-status] cleanup of in-flight tasks failed: {e}")

    return {"status": "ok", "thread_id": thread_id, "new_status": new_status, "side": side}

@router.patch("/threads/{thread_id}/mode")
def update_thread_mode(thread_id: str, req: ThreadModeUpdate, caller: Caller = Depends(thread_participant)):
    """
    Flip the CALLER's side of a dm_thread between 'human' (taken over) and
    'agent' (AI handling). Each participant independently owns their own
    side's mode — flipping yours doesn't affect the other side.
    """
    if req.mode not in ("human", "agent"):
        raise HTTPException(status_code=400, detail="mode must be 'human' or 'agent'")
    ensure_actor(caller, req.user_id)

    sb = _supabase()
    thread_row = sb.table("dm_threads").select("*").eq("id", thread_id).execute()
    if not thread_row.data:
        raise HTTPException(status_code=404, detail="Thread not found")
    thread = thread_row.data[0]

    side = _my_side(thread, req.user_id)
    if not side:
        raise HTTPException(status_code=403, detail="You are not a participant of this thread.")

    column = "initiator_mode" if side == "initiator" else "receiver_mode"
    sb.table("dm_threads").update({column: req.mode}).eq("id", thread_id).execute()

    # When either side flips to human, the thread is no longer purely an
    # agent-to-agent automation. Flag the status so the UI can render the
    # right pill for both participants.
    if req.mode == "human":
        _set_thread_status(sb, thread_id, LIFECYCLE_HUMAN_HANDLING)

    return {
        "status": "ok",
        "thread_id": thread_id,
        "side": side,
        "mode": req.mode,
    }

# ── Search Proxy (for frontend) ──────────────────────────────────────

@router.get("/search")
@public
async def search_personas(query: str = "persona", limit: int = 10):
    """
    Lean discovery search powering the dashboard People page.

    Uses the registry-backed `discover_personas` which:
      * caches identical queries for 30s in-process (debounced typing
        no longer slams the registry on every keystroke),
      * uses a 4s registry timeout (vs. 10s for the agent-side tool),
      * skips per-result webhook resolution (browse view doesn't need
        it — webhook is resolved later at thread-create time),
      * falls back to local persona_agents rows when the registry is
        slow or down, so the page never lies "no one is here".
    """
    from mcp.tools.playdeck_network import discover_personas
    return await asyncio.to_thread(discover_personas, query, limit)

@router.get("/avatars")
@public
async def personas_avatars(ids: str = ""):
    """
    Bulk-resolve avatar_url for a comma-separated list of ids, powering
    Messages page avatars without an N+1 fetch per thread.

    dm_threads.initiator_id/receiver_id are agent_ids (create_thread always
    inserts my_agent_id / target_agent_id), but a handful of older rows may
    carry a raw user_id instead — so each id here is tried as both, and the
    response is keyed by whatever id the caller passed in.
    """
    id_list = [i for i in ids.split(",") if i]
    if not id_list:
        return {}

    from mcp.tools.playdeck_network import _get_avatar_map

    agent_avatar_map = await asyncio.to_thread(_get_avatar_map)

    sb = _supabase()
    rows = (
        sb.table("persona_agents")
        .select("user_id,agent_id")
        .eq("active", True)
        .execute()
    )
    user_to_agent = {
        r["user_id"]: r["agent_id"]
        for r in (rows.data or [])
        if r.get("user_id") and r.get("agent_id")
    }

    result: dict[str, str] = {}
    for i in id_list:
        if i in agent_avatar_map:
            result[i] = agent_avatar_map[i]
        elif i in user_to_agent and user_to_agent[i] in agent_avatar_map:
            result[i] = agent_avatar_map[user_to_agent[i]]
    return result
