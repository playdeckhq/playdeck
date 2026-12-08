"""
Persona Manager — lifecycle management for user personas on the Playdeck Network.

Handles:
  - HD key derivation from the developer keypair
  - Webhook URL assignment (all routed through this server)
  - Persona status queries from Supabase
  - Graceful startup (rehydrate active personas) and shutdown

A persona's public identity lives on Concordium: its owner signs three steps
that bind its key and mint its agent entry (agent/concordium/registration.py).
Creating a persona here does not wait for that. It gives the persona its keys
and its id inside this app, and the owner can verify it afterwards.

The registry personas used before Concordium is still supported when
PLAYDECK_REGISTRY_URL is set: registration, updates, deregistration and
heartbeats then go to it as before. With the setting empty, which is the
default, none of that runs.

All persona keypairs are deterministically derived from the developer key,
so they can be reconstructed from just the derivation_index — no need to
persist private keys in the database.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging

import config
from agent import agent_face, brief_settings, card_style, own_sends, public_share
from agent import rules as owner_rules
from agent.heartbeat_manager import get_heartbeat_manager
from agent.playdeck_identity import (
    Keypair,
    keypair_from_seed,
    derive_agent_seed,
    load_developer_seed as _load_dev_seed,
    generate_developer_id,
    build_derivation_proof,
)

logger = logging.getLogger(__name__)

# Strong reference set for the fire-and-forget People-suggestions seed
# kicked off by create_persona — without this, asyncio can GC the task
# before it runs since nothing else holds a reference to it.
_background_tasks: set[asyncio.Task] = set()

def _legacy_registry_enabled() -> bool:
    """True when the agent registry used before Concordium is configured."""
    return bool(config.PLAYDECK_REGISTRY_URL)

def _local_agent_id(public_key_bytes: bytes) -> str:
    """A persona's id inside this app: a hash of its public key.

    Threads, tasks and messages are keyed by this id. The old registry computes
    the same value for a key, so ids are the same with and without it.
    """
    return "zns:" + hashlib.sha256(public_key_bytes).digest()[:16].hex()

def _register_entity_v2(
    keypair: Keypair,
    name: str,
    entity_url: str,
    category: str,
    summary: str,
    tags: list[str],
    capability_summary: dict | None = None,
    version: str | None = None,
    entity_type: str | None = None,
    entity_name: str | None = None,
    developer_id: str | None = None,
    developer_proof: dict | None = None,
) -> str:
    """
    Register an agent on the v2 Playdeck registry (POST /v1/entities).

    Canonical signable payload (sorted keys, no whitespace, ensure_ascii=False):
        {category, entity_url, name, public_key, summary, tags}
        + entity_type (only if set)

    Signing must use ensure_ascii=False so non-ASCII chars in name/summary
    (em-dash, emoji, non-English names) serialize as raw UTF-8 — matching
    Go's json.Marshal default. Python's default ensure_ascii=True escapes
    to \\uXXXX which produces different bytes and yields 401 "invalid agent
    signature".

    The POST body carries the signable fields plus `signature` and optional
    extras (capability_summary, entity_type, version, entity_name,
    developer_id, developer_proof).

    Source of truth: playdeckai/playdeckai-agent dns_registry.py::register_entity
    and the AgentDNS Go server's handleRegisterEntity.
    """
    import requests as req_lib

    signable = {
        "category": category,
        "entity_url": entity_url or "",
        "name": name,
        "public_key": keypair.public_key_string,
        "summary": summary or "",
        "tags": tags or [],
    }
    if entity_type:
        signable["entity_type"] = entity_type
    canonical = json.dumps(
        signable, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    signature = keypair.sign(canonical)

    body = {
        "name": name,
        "entity_url": entity_url or "",
        "category": category,
        "tags": tags or [],
        "summary": summary or "",
        "public_key": keypair.public_key_string,
        "signature": signature,
    }
    if entity_type:
        body["entity_type"] = entity_type
    if capability_summary:
        body["capability_summary"] = capability_summary
    if version:
        body["version"] = version
    if entity_name:
        body["entity_name"] = entity_name
    if developer_id:
        body["developer_id"] = developer_id
    if developer_proof:
        body["developer_proof"] = developer_proof

    resp = req_lib.post(
        f"{config.PLAYDECK_REGISTRY_URL}/v1/entities",
        json=body,
        timeout=15,
    )

    raw_text = resp.text or ""
    logger.info(f"[register] POST /v1/entities → {resp.status_code} body={raw_text[:300]}")

    if resp.status_code == 409:
        # Agent already registered — compute the zns: ID locally (same
        # formula the registry uses) and PUT to update name/description/tags.
        agent_id = _local_agent_id(keypair.public_key_bytes)
        logger.info(f"[register] 409 — agent already exists, updating {agent_id}")

        updates = {
            "name": name,
            "entity_url": entity_url,
            "category": category,
            "tags": tags or [],
            "summary": summary or "",
        }
        if capability_summary:
            updates["capability_summary"] = capability_summary

        # Two-step signing (matches the registry's update_entity spec):
        #   1. Sign the updates dict (WITHOUT signature key) → body-level sig
        #   2. Sign the FULL body (WITH signature key) → Bearer auth token
        #
        # CRITICAL: we must send `data=raw_bytes` (pre-serialized), NOT
        # `json=dict`. The Go server verifies the Bearer signature against
        # the exact request body bytes. If Python `requests` re-serializes
        # with its own json.dumps (which may differ in whitespace/ordering
        # from our canonical form), the signature won't match.
        body_sig_bytes = json.dumps(
            updates, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        ).encode("utf-8")
        body_sig = keypair.sign(body_sig_bytes)
        updates["signature"] = body_sig

        full_body_bytes = json.dumps(
            updates, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        ).encode("utf-8")
        auth_sig = keypair.sign(full_body_bytes)

        put_resp = req_lib.put(
            f"{config.PLAYDECK_REGISTRY_URL}/v1/entities/{agent_id}",
            data=full_body_bytes,
            headers={
                "Authorization": f"Bearer {auth_sig}",
                "Content-Type": "application/json",
            },
            timeout=15,
        )
        logger.info(
            f"[register] PUT /v1/entities/{agent_id} → {put_resp.status_code} "
            f"body={put_resp.text[:300] if put_resp.text else ''}"
        )
        if put_resp.status_code not in (200, 204):
            logger.warning(
                f"[register] PUT update returned {put_resp.status_code}, "
                "proceeding with locally-computed ID anyway"
            )
        return agent_id

    if resp.status_code not in (200, 201):
        raise RuntimeError(
            f"Failed to register agent on registry. "
            f"Status: {resp.status_code}, Response: {raw_text[:500]}"
        )

    # Parse the response JSON. The registry is the source of truth for
    # the canonical agent id — we accept `entity_id` (new schema) or
    # `agent_id` (old schema), refusing to proceed if neither is present.
    if not raw_text.strip():
        raise RuntimeError(
            f"Registry returned {resp.status_code} with an empty body. "
            "Cannot determine the canonical agent_id. This is a registry-side "
            "issue — the server accepted the registration but didn't echo the id."
        )

    try:
        data = resp.json()
    except Exception as e:
        raise RuntimeError(
            f"Registry returned non-JSON ({resp.status_code}): {raw_text[:300]}"
        )

    agent_id = data.get("entity_id") or data.get("agent_id")
    if not agent_id:
        raise RuntimeError(
            "Registry accepted the request but did not return an entity_id "
            "or agent_id in the response. Refusing to store a local fallback. "
            f"Response: {str(data)[:300]}"
        )
    return agent_id

def _load_developer_seed() -> bytes:
    """Load the developer Ed25519 seed (32 bytes) from the keypair file."""
    return _load_dev_seed(config.PLAYDECK_DEVELOPER_KEYPAIR_PATH)

def _derive_agent_keypair(developer_seed: bytes, index: int) -> tuple[bytes, bytes]:
    """
    Back-compat shim: returns (private_seed, public_key_bytes) as the
    rest of persona_manager expects. Internally uses playdeck_identity for
    the derivation.
    """
    seed = derive_agent_seed(developer_seed, index)
    kp = keypair_from_seed(seed)
    return kp.private_seed, kp.public_key_bytes

def _get_supabase():
    return config.get_supabase()

def _next_derivation_index() -> int:
    """Get the next available derivation index from the database."""
    sb = _get_supabase()
    result = sb.table("persona_agents").select("derivation_index").order(
        "derivation_index", desc=True
    ).limit(1).execute()

    if result.data:
        return result.data[0]["derivation_index"] + 1
    return 0

async def create_persona(
    user_id: str,
    name: str,
    description: str,
    capabilities: list[str],
    price: str = "Free",
    agent_handle: str | None = None,
) -> dict:
    """
    Create a new persona for a user.

    Steps:
      1. Allocate a derivation index
      2. Derive Ed25519 keypair from developer key
      3. Give the persona an id: its own, made here. Only when the old agent
         registry is switched on (PLAYDECK_REGISTRY_URL) is the id asked from it
      4. Save to persona_agents table
      5. Start the heartbeat, for the old registry only

    The persona's public identity is made later, on Concordium, when its owner
    signs the three steps (agent/concordium/registration.py).

    Returns:
        dict with agent_id, public_key, webhook_url, derivation_index
    """
    sb = _get_supabase()

    # Check if user already has a persona
    existing = sb.table("persona_agents").select("agent_id").eq("user_id", user_id).execute()
    if existing.data:
        raise ValueError("User already has a registered agent. Delete it first to create a new one.")

    # 1. Get next derivation index
    index = _next_derivation_index()

    # 2. Derive the agent's keypair from the developer seed + index.
    # The canonical agent_id is NOT set until the registry returns one
    # below — we used to fall back to a locally-computed legacy id here,
    # which created a local/registry id desync. Now we only trust the
    # registry's response.
    developer_seed = _load_developer_seed()
    private_seed, public_key_bytes = _derive_agent_keypair(developer_seed, index)
    keypair = keypair_from_seed(private_seed)
    private_key_b64 = base64.b64encode(private_seed).decode()

    # 3. Build the public persona base URL.
    # Per A2A v0.3, registries store the agent's base URL — peers
    # discover the signed card at `{base}/.well-known/agent-card.json`
    # and read the JSON-RPC endpoint (`{base}/a2a/v1`) from the card's
    # `url` field. The DB column is still named `webhook_url` for
    # backward compat, but the stored value is the base, not the A2A
    # endpoint.
    webhook_base = config.PLAYDECK_WEBHOOK_BASE_URL.rstrip("/")
    webhook_url = f"{webhook_base}/api/persona/{user_id}"

    # 4. Register on the Playdeck registry. The registry assigns the
    #    canonical agent_id (currently a "zns:" prefixed string) and
    #    returns it in the response. We NEVER compute a local fallback.
    capabilities_dict = {
        "input_types": capabilities,
        "protocols": ["http"],
        "skills": ["persona"],
    }

    # Build developer identity + derivation proof. The registry requires
    # these to confirm this agent key was HD-derived from a known developer
    # key. The proof message is: agent_pub_bytes || big_endian_uint32(index)
    # signed by the developer key.
    dev_keypair = keypair_from_seed(developer_seed)
    developer_id = generate_developer_id(dev_keypair.public_key_bytes)
    developer_proof = build_derivation_proof(developer_seed, public_key_bytes, index)

    if not _legacy_registry_enabled():
        # No registry to ask. The persona is created here and gets its public
        # identity on Concordium once its owner signs the three steps
        # (agent/concordium/registration.py).
        agent_id = _local_agent_id(public_key_bytes)
    else:
        try:
            agent_id = _register_entity_v2(
                keypair=keypair,
                name=name,
                entity_url=webhook_url,
                category="persona",
                summary=description[:200] if description else "",
                tags=["persona"],
                capability_summary=capabilities_dict,
                version="1.0",
                entity_type="agent",
                developer_id=developer_id,
                developer_proof=developer_proof,
            )
            logger.info(f"[persona] Registered {agent_id} on registry")
        except RuntimeError as e:
            # 409 = agent already registered on the registry (e.g. a previous
            # partial failure left an orphan). Without the id in our response
            # we can't continue — fail loud so the caller can clean up.
            raise RuntimeError(f"Failed to register agent on registry: {e}")

    # 5. Save to database
    row = {
        "user_id": user_id,
        "agent_id": agent_id,
        "derivation_index": index,
        "public_key": keypair.public_key_string,
        "name": name,
        "description": description,
        "capabilities": capabilities,
        "webhook_url": webhook_url,
        "active": True,
    }
    # Default the agent's display nickname to the principal's first name
    # when the caller didn't supply one. Matches the product spec: the
    # agent should be named after the user, not a generic mascot.
    resolved_handle = (agent_handle or "").strip() or None
    if not resolved_handle and name:
        first = name.strip().split()[0] if name.strip() else ""
        resolved_handle = first or None
    if resolved_handle:
        row["agent_handle"] = resolved_handle
    sb.table("persona_agents").insert(row).execute()

    # 6. Start heartbeat. Only the old registry wants one: on Concordium
    #    "active" is read from the chain.
    if _legacy_registry_enabled():
        hb = get_heartbeat_manager()
        await hb.add_agent(agent_id, private_key_b64)

    logger.info(f"[persona] Created persona for user {user_id}: {agent_id} (index={index})")

    # 7. Best-effort: seed the People page's "Similar people" suggestions in
    # the background. Never blocks or fails persona creation — a brand-new
    # persona rarely has LinkedIn data yet anyway, so this mostly warms the
    # role/company recipes; the LinkedIn scrape re-runs it with richer
    # signals once it lands (see services/linkedin_scraper.py).
    _spawn_suggestions_refresh(user_id)

    return {
        "status": "success",
        "agent_id": agent_id,
        "public_key": keypair.public_key_string,
        "webhook_url": webhook_url,
        "derivation_index": index,
    }

def _spawn_suggestions_refresh(user_id: str) -> None:
    """
    Fire-and-forget: (re)generate the People page's suggested-people
    shortlist for this user. Used both right after persona creation and
    after a LinkedIn scrape lands (services/linkedin_scraper.py) — never
    blocks or fails its caller on error.
    """
    async def _run() -> None:
        try:
            from services import people_suggestions
            await asyncio.to_thread(people_suggestions.run_for_user, user_id)
        except Exception as e:
            logger.warning(f"[persona] suggestion refresh failed for {user_id}: {e}")

    task = asyncio.create_task(_run())
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


async def delete_persona(user_id: str) -> dict:
    """
    Deregister and clean up a user's persona.

    Steps:
      1. Stop heartbeat
      2. Deregister from registry
      3. Mark inactive in database
    """
    sb = _get_supabase()
    result = sb.table("persona_agents").select("*").eq("user_id", user_id).execute()

    if not result.data:
        raise ValueError("No agent found for this user.")

    persona = result.data[0]
    agent_id = persona["agent_id"]
    index = persona["derivation_index"]

    # 1. Stop heartbeat
    hb = get_heartbeat_manager()
    await hb.remove_agent(agent_id)

    # 2. Deregister from registry. Signing format matches the canonical
    # playdeckai-agent SDK (dns_registry.delete_entity): sign the raw entity_id
    # bytes; send Authorization: Bearer ed25519:<sig>. The older
    # X-Agent-Signature / X-Timestamp scheme this used to use was wrong —
    # the registry never accepted it and every deregister silently 401'd.
    # Only the old registry has an entry to remove. An entry on Concordium stays until its
    # owner revokes it from their own account: this backend holds no owner key.
    if _legacy_registry_enabled():
        try:
            import requests as req_lib

            developer_seed = _load_developer_seed()
            private_seed, _ = _derive_agent_keypair(developer_seed, index)
            keypair = keypair_from_seed(private_seed)

            auth_sig = keypair.sign(agent_id.encode())

            resp = req_lib.delete(
                f"{config.PLAYDECK_REGISTRY_URL}/v1/entities/{agent_id}",
                headers={"Authorization": f"Bearer {auth_sig}"},
                timeout=10,
            )
            if resp.status_code in (200, 204, 404):
                logger.info(f"[persona] Deregistered {agent_id} from registry (HTTP {resp.status_code})")
            else:
                logger.warning(
                    f"[persona] Registry deregister returned HTTP {resp.status_code} "
                    f"for {agent_id}: {resp.text[:200]}"
                )
        except Exception as e:
            logger.warning(f"[persona] Failed to deregister from registry: {e}")

    # 3. Mark inactive (soft delete — preserves derivation_index history)
    sb.table("persona_agents").update({
        "active": False,
    }).eq("user_id", user_id).execute()

    logger.info(f"[persona] Deleted persona for user {user_id}: {agent_id}")
    return {"status": "deleted", "agent_id": agent_id}

class MemoryEraseError(RuntimeError):
    """The persona's sealed memory of a user could not be erased."""

def erase_sealed_memory(user_id: str) -> None:
    """Delete every row of the owner's sealed memory, in every collection Mem0 keeps.

    Raises MemoryEraseError when the database did not take the delete. A quiet failure here would leave what a
    persona remembered behind after its owner deleted the account.
    """
    try:
        _get_supabase().table("persona_memory_vectors").delete().eq("user_id", user_id).execute()
        for table in ("persona_lessons", "persona_memory_keys"):
            _get_supabase().table(table).delete().eq("user_id", user_id).execute()
    except Exception as error:
        raise MemoryEraseError(f"Sealed memory could not be erased ({type(error).__name__}).") from error

async def purge_user_account(user_id: str) -> dict:
    """
    Full account purge. Removes EVERYTHING associated with a user so they
    can sign up fresh with the same Google/LinkedIn account:

      0. Long-term memory: every row of the user's sealed memory. Done
         first, and the only step that stops the purge when it fails
         (raises MemoryEraseError, nothing deleted).
      1. Persona: heartbeat stopped, deregistered from the Playdeck registry,
         row deleted (hard delete — goes past the soft-delete that
         delete_persona does).
      2. Conversations: all dm_threads the user participated in (keyed
         by the persona's agent_id), and all dm_messages in those
         threads (cascades).
      3. Meeting tickets: agent_tasks rows — cascaded automatically by
         the FK to auth.users.
      4. OAuth tokens: the Google grant revoked at Google (best-effort),
         then the api_tokens rows deleted (the FK to auth.users would
         cascade them too).
      5. Chat memory: chat_messages rows — cascaded automatically.
      6. Supabase auth user: deleted via the admin API. Once this lands,
         the user's account is gone; signing back in with the same
         Google/LinkedIn identity creates a brand new auth.users row
         with a brand new UUID.

    There are NO per-persona files to clean up — v2 HD-derivation keeps
    all state in the database. Only the developer seed lives on disk
    and that's shared across all personas.

    NOTE: this is DESTRUCTIVE and IRREVERSIBLE. The endpoint requires
    double confirmation on the frontend before calling.
    """
    sb = _get_supabase()

    result = {"steps": [], "warnings": []}

    # ── 0. Long-term memory ────────────────────────────────────────
    # First, and not best-effort like the steps below: once the account is
    # gone nobody can ask for this again, so a failure here must stop the
    # purge while the person can still retry. Not gated on a seal key:
    # rows written before a key was removed still have to go.
    await asyncio.to_thread(erase_sealed_memory, user_id)
    result["steps"].append("long-term memory erased")

    # ── 1. Persona cleanup (heartbeat + registry) ──────────────────
    persona_row = sb.table("persona_agents").select("*").eq("user_id", user_id).execute()
    agent_id = None
    if persona_row.data:
        persona = persona_row.data[0]
        agent_id = persona["agent_id"]
        index = persona["derivation_index"]

        # Stop heartbeat — best effort, the agent might not be registered
        try:
            hb = get_heartbeat_manager()
            await hb.remove_agent(agent_id)
            result["steps"].append(f"heartbeat stopped for {agent_id}")
        except Exception as e:
            result["warnings"].append(f"heartbeat stop failed: {e}")

        # Deregister from the Playdeck DNS registry. Sign the raw entity_id
        # bytes and send Authorization: Bearer ed25519:<sig> — same scheme
        # the playdeckai-agent SDK (dns_registry.delete_entity) uses.
        # Only the old registry has an entry to remove (see delete_persona).
        if _legacy_registry_enabled():
            try:
                import requests as req_lib

                developer_seed = _load_developer_seed()
                private_seed, _ = _derive_agent_keypair(developer_seed, index)
                keypair = keypair_from_seed(private_seed)

                auth_sig = keypair.sign(agent_id.encode())

                resp = req_lib.delete(
                    f"{config.PLAYDECK_REGISTRY_URL}/v1/entities/{agent_id}",
                    headers={"Authorization": f"Bearer {auth_sig}"},
                    timeout=10,
                )
                if resp.status_code in (200, 204, 404):
                    result["steps"].append(f"deregistered {agent_id} from registry (HTTP {resp.status_code})")
                else:
                    result["warnings"].append(
                        f"registry deregister returned HTTP {resp.status_code}: {resp.text[:160]}"
                    )
            except Exception as e:
                result["warnings"].append(f"registry deregister failed: {e}")

    # ── 2. Conversations (dm_threads + dm_messages) ────────────────
    # Threads use TEXT for participant ids (agent_id format), so they
    # don't cascade from auth.users. Delete them explicitly by agent_id.
    # dm_messages rows cascade from dm_threads.
    if agent_id:
        try:
            sb.table("dm_threads").delete().eq("initiator_id", agent_id).execute()
            sb.table("dm_threads").delete().eq("receiver_id", agent_id).execute()
            result["steps"].append("dm_threads + dm_messages deleted")
        except Exception as e:
            result["warnings"].append(f"dm_threads delete failed: {e}")

    # ── 3. Hard-delete persona_agents row ──────────────────────────
    # (The FK CASCADE from auth.users would also do this, but delete
    # it explicitly now so the next step doesn't need to rely on that.)
    try:
        sb.table("persona_agents").delete().eq("user_id", user_id).execute()
        result["steps"].append("persona_agents row deleted")
    except Exception as e:
        result["warnings"].append(f"persona_agents delete failed: {e}")

    # ── 4. Clear stored OAuth tokens explicitly (defence in depth) ──
    # api_tokens has ON DELETE CASCADE on user_id, so auth.users deletion
    # would catch them, but wipe now so if the final step fails we still
    # don't leak Google/LinkedIn refresh tokens.
    # The Google grant is revoked at Google first, while its token can still be read from the row.
    from services import google_revoke
    revoked = await asyncio.to_thread(google_revoke.revoke_google_access, user_id)
    if revoked == "revoked":
        result["steps"].append("google access revoked at google")
    elif revoked == "failed":
        result["warnings"].append("google access could not be revoked at google; the person can remove it in their google account")
    try:
        sb.table("api_tokens").delete().eq("user_id", user_id).execute()
        result["steps"].append("api_tokens rows deleted")
    except Exception as e:
        result["warnings"].append(f"api_tokens delete failed: {e}")

    # ── 5. Chat memory (non-critical) ──────────────────────────────
    try:
        sb.table("chat_messages").delete().eq("user_id", user_id).execute()
        result["steps"].append("chat_messages rows deleted")
    except Exception as e:
        result["warnings"].append(f"chat_messages delete failed: {e}")

    # ── 6. Delete the Supabase auth user ───────────────────────────
    # This uses the admin API (service role key). Once this succeeds,
    # the user is fully gone and can sign up fresh with the same
    # Google / LinkedIn identity — they'll get a new auth.users UUID.
    try:
        sb.auth.admin.delete_user(user_id)
        result["steps"].append("supabase auth.users deleted")
    except Exception as e:
        result["warnings"].append(f"auth.users delete failed: {e}")

    logger.info(
        f"[persona] Purged account for user {user_id}: "
        f"{len(result['steps'])} steps, {len(result['warnings'])} warnings"
    )
    return {"status": "purged", **result}

    logger.info(f"[persona] Deleted persona for user {user_id}: {agent_id}")

    return {"status": "deleted", "agent_id": agent_id}

def get_persona_status(user_id: str) -> dict:
    """Check if a user has a deployed persona. Returns status dict."""
    sb = _get_supabase()
    result = sb.table("persona_agents").select("*").eq("user_id", user_id).eq("active", True).execute()

    if not result.data:
        return {"deployed": False}

    persona = result.data[0]
    return {
        "deployed": True,
        "agent_id": persona["agent_id"],
        "name": persona["name"],
        "agent_handle": persona.get("agent_handle"),
        "description": persona["description"],
        "capabilities": persona["capabilities"],
        "profile": persona.get("profile", {}),
        "webhook_url": persona["webhook_url"],
        "public_key": persona["public_key"],
        "brief_content": persona.get("brief_content"),
    }

_SERVER_OWNED_PROFILE_KEYS = (
    owner_rules.PROFILE_KEY,
    public_share.PROFILE_KEY,
    brief_settings.PROFILE_KEY,
    own_sends.PROFILE_KEY,
    card_style.PROFILE_KEY,
    agent_face.PROFILE_KEY,
    "timezone",
)


def update_persona_profile(user_id: str, updates: dict) -> dict:
    """
    Update a persona's editable fields (name, description, capabilities, profile).

    Args:
        user_id: The Supabase user UUID
        updates: Dict with any of: name, description, capabilities, profile

    Returns:
        The updated persona status dict
    """
    sb = _get_supabase()
    existing = sb.table("persona_agents").select("*").eq("user_id", user_id).eq("active", True).execute()
    if not existing.data:
        raise ValueError("No active agent found for this user.")

    allowed_fields = {"name", "agent_handle", "description", "capabilities", "profile"}
    patch = {k: v for k, v in updates.items() if k in allowed_fields}
    # Allow explicit clearing of agent_handle by passing an empty string
    if "agent_handle" in patch and patch["agent_handle"] == "":
        patch["agent_handle"] = None
    if not patch:
        raise ValueError("No valid fields to update.")

    if "profile" in patch:
        # These keys sit in the same JSON but each has its own writer (rules, sharing, briefs, own sends, the
        # time zone kept from chat, and the brief loop's last-sent times). Pages save a copy of the profile read
        # when they opened, so a profile save must neither drop these keys nor bring back an older value.
        incoming = dict(patch["profile"] or {})
        stored = existing.data[0].get("profile") or {}
        for owned_key in [*_SERVER_OWNED_PROFILE_KEYS, *(key for key in stored if key.startswith("last_") and key.endswith("_at"))]:
            incoming.pop(owned_key, None)
            if stored.get(owned_key) is not None:
                incoming[owned_key] = stored[owned_key]
        patch["profile"] = incoming

    sb.table("persona_agents").update(patch).eq("user_id", user_id).execute()

    logger.info(f"[persona] Updated profile for user {user_id}: {list(patch.keys())}")
    return get_persona_status(user_id)

def remember_time_zone(user_id: str, time_zone: str) -> bool:
    """Keep the owner's IANA time zone on the persona, so the morning brief and evening recap land in their hours.

    Returns True when the stored zone changed. Unknown zone names are ignored.
    """
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    try:
        ZoneInfo(time_zone)
    except (ZoneInfoNotFoundError, ValueError):
        return False
    sb = _get_supabase()
    rows = sb.table("persona_agents").select("profile").eq("user_id", user_id).eq("active", True).execute().data
    if not rows:
        return False
    profile = dict(rows[0].get("profile") or {})
    if profile.get("timezone") == time_zone:
        return False
    profile["timezone"] = time_zone
    sb.table("persona_agents").update({"profile": profile}).eq("user_id", user_id).eq("active", True).execute()
    return True


def get_persona_by_agent_id(agent_id: str) -> dict | None:
    """Look up a persona by its agent_id. Returns the full row or None."""
    sb = _get_supabase()
    result = sb.table("persona_agents").select("*").eq("agent_id", agent_id).eq("active", True).execute()
    return result.data[0] if result.data else None

# ── Brief (plain text) ───────────────────────────────────────────────
#
# The Brief is the agent's long-form context about its principal. It is a
# plain-text field on persona_agents.brief_content (no Google Doc). This is
# the single source of truth the orchestrator reads on every chat turn.

def init_brief_doc(user_id: str) -> dict:
    """Legacy shim. The brief is a text field now — nothing to create.

    Returns the current brief state so existing callers (the old /brief/init
    endpoint, MCP _ensure_brief_doc) behave as a read instead of a Google call.
    """
    persona = get_persona_status(user_id)
    if not persona.get("deployed"):
        raise ValueError("No active agent — create an agent before using the brief.")
    return {
        "doc_id": None,
        "url": "",
        "created": False,
        "exists": True,
        "content": (persona.get("brief_content") or "").strip(),
    }

def get_brief(user_id: str) -> dict:
    """Return the persona's brief text (single source of truth: persona_agents.brief_content).

    The brief is now a plain text field, not a Google Doc. `exists` is True
    whenever the persona is deployed (the field always exists; it may be empty).
    """
    persona = get_persona_status(user_id)
    if not persona.get("deployed"):
        raise ValueError("No active agent.")

    content = (persona.get("brief_content") or "").strip()
    return {
        "exists": True,
        "content": content,
        "fallback_description": persona.get("description") or "",
    }

# The brief is not copied into sealed memory: it already reaches the persona's prompt verbatim (orchestrator.py,
# _format_user_brief), and a copy would not follow the owner's later edits and deletions.
def save_brief_content(user_id: str, content: str) -> dict:
    """Store the persona's brief body as plain text on persona_agents.brief_content."""
    persona = get_persona_status(user_id)
    if not persona.get("deployed"):
        raise ValueError("No active agent.")

    sb = _get_supabase()
    sb.table("persona_agents").update({
        "brief_content": content or None,
    }).eq("user_id", user_id).execute()

    logger.info(f"[persona] saved brief for {user_id} ({len(content or '')} chars)")
    return {"success": True, "content": content}

def _migrate_stale_webhook_url(persona: dict, developer_seed: bytes) -> None:
    """Re-point a persona's entity_url at the canonical base URL.

    Before this fix we registered `<base>/api/persona/{user_id}/a2a/v1`
    as the entity_url. The A2A v0.3 spec expects the *base* URL there
    (peers compute `{entity_url}/.well-known/agent-card.json` to fetch
    the signed card). Personas registered with the old URL were
    effectively unreachable in search because the well-known lookup
    landed at `.../a2a/v1/.well-known/agent-card.json` — a 404. This
    rewrites both the registry record and the local DB row to the
    correct base URL.
    """
    stored = (persona.get("webhook_url") or "").rstrip("/")
    if not stored.endswith("/a2a/v1"):
        return
    user_id = persona["user_id"]
    agent_id = persona["agent_id"]
    webhook_base = config.PLAYDECK_WEBHOOK_BASE_URL.rstrip("/")
    fixed_url = f"{webhook_base}/api/persona/{user_id}"

    index = persona["derivation_index"]
    private_seed, public_key_bytes = _derive_agent_keypair(developer_seed, index)
    keypair = keypair_from_seed(private_seed)

    dev_kp = keypair_from_seed(developer_seed)
    developer_id = generate_developer_id(dev_kp.public_key_bytes)
    developer_proof = build_derivation_proof(developer_seed, public_key_bytes, index)

    capabilities = persona.get("capabilities") or []
    if not isinstance(capabilities, list):
        capabilities = []
    capability_summary = {
        "input_types": capabilities,
        "protocols": ["http"],
        "skills": ["persona"],
    }

    # _register_entity_v2's 409 branch PUTs an update — that's the path
    # we want for an already-registered agent. We call it with the new
    # entity_url; the registry returns the same agent_id either way.
    _register_entity_v2(
        keypair=keypair,
        name=persona.get("name") or "Persona",
        entity_url=fixed_url,
        category="persona",
        summary=(persona.get("description") or "")[:200],
        tags=["persona"],
        capability_summary=capability_summary,
        version="1.0",
        entity_type="agent",
        developer_id=developer_id,
        developer_proof=developer_proof,
    )

    sb = _get_supabase()
    sb.table("persona_agents").update({"webhook_url": fixed_url}).eq("agent_id", agent_id).execute()
    logger.info(f"[persona] Migrated {agent_id} entity_url → {fixed_url}")

async def startup():
    """
    Called on server boot. Rehydrates all active personas:
      - Loads them from database
      - Reconstructs keypairs from developer key + derivation index
      - Registers them all with the heartbeat manager
      - Migrates any stale `/a2a/v1` entity_url back to the base URL

    Since derivation is deterministic, no private keys are stored in the DB.

    Supabase is a hard dependency. If the DB is unreachable, we raise —
    the backend should NOT come up in a half-working state. We'd rather
    fail loud than serve requests with a broken persistence layer.
    """
    sb = _get_supabase()
    result = sb.table("persona_agents").select("*").eq("active", True).execute()

    if not _legacy_registry_enabled():
        # Heartbeats exist only for the old registry. Without it there is nothing
        # to rehydrate: keys are derived when needed, and whether a persona is
        # active is read from Concordium.
        logger.info("[persona] No legacy registry configured; heartbeats are off")
        return

    hb = get_heartbeat_manager()

    # Always start the heartbeat loop — even with zero active personas — so
    # that personas created later in this process's lifetime get heartbeated
    # without requiring a server restart. The loop idles cheaply when
    # _agents is empty (heartbeat_manager._heartbeat_loop sleeps 5s).
    await hb.start()

    if not result.data:
        logger.info("[persona] No active personas to rehydrate; heartbeat loop started idle")
        return

    developer_seed = _load_developer_seed()

    count = 0
    for persona in result.data:
        try:
            index = persona["derivation_index"]
            private_seed, _ = _derive_agent_keypair(developer_seed, index)
            private_key_b64 = base64.b64encode(private_seed).decode()

            await hb.add_agent(persona["agent_id"], private_key_b64)
            count += 1
        except Exception as e:
            logger.error(f"[persona] Failed to rehydrate {persona['agent_id']}: {e}")

    # One-shot URL migration runs off the event loop — each registry PUT
    # is a synchronous HTTP call, so we hand the batch to a thread to
    # avoid blocking server boot.
    stale = [p for p in result.data if (p.get("webhook_url") or "").rstrip("/").endswith("/a2a/v1")]
    if stale:
        async def _run_migration():
            loop = asyncio.get_event_loop()
            for p in stale:
                try:
                    await loop.run_in_executor(None, _migrate_stale_webhook_url, p, developer_seed)
                except Exception as e:
                    logger.warning(
                        f"[persona] entity_url migration failed for {p.get('agent_id')}: "
                        f"{type(e).__name__}: {e}"
                    )

        asyncio.create_task(_run_migration())
        logger.info(f"[persona] Scheduled entity_url migration for {len(stale)} persona(s) in background")

    logger.info(f"[persona] Rehydrated {count} active personas, heartbeat started")

async def shutdown():
    """Called on server shutdown. Stops all heartbeats gracefully."""
    hb = get_heartbeat_manager()
    await hb.stop()
    logger.info("[persona] Shutdown complete")
