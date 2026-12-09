"""
Playdeck persona API — backend configuration

Central config module.  Reads from .env and exposes typed settings
used by every other module so nothing is hard-coded elsewhere.
"""

# ── Prefer IPv4 for outbound DNS ────────────────────────────────────
# Python's getaddrinfo returns IPv6 records first when a host has both
# AAAA and A records. On boxes whose IPv6 path is broken (common with
# Cloudflare tunnels on residential networks), every fresh outbound
# connection hangs ~30s on the IPv6 TLS handshake before falling back.
# curl avoids this with Happy Eyeballs; Python doesn't. We install this
# patch at config-import time (every backend entrypoint imports config
# first) so every later HTTP/TLS call goes IPv4-first. Falls back to
# whatever DNS returned if no IPv4 record exists.
import socket as _socket
_orig_getaddrinfo = _socket.getaddrinfo
def _ipv4_first(host, *args, **kwargs):
    results = _orig_getaddrinfo(host, *args, **kwargs)
    v4 = [r for r in results if r[0] == _socket.AF_INET]
    return v4 or results
_socket.getaddrinfo = _ipv4_first  # type: ignore[assignment]

import os
from pathlib import Path
from dotenv import load_dotenv

# Load .env from the backend directory
_env_path = Path(__file__).resolve().parent / ".env"
load_dotenv(_env_path)

# ── Supabase ─────────────────────────────────────────────────────────
SUPABASE_URL: str = os.getenv("SUPABASE_URL", "http://127.0.0.1:54321")
SUPABASE_ANON_KEY: str = os.getenv("SUPABASE_ANON_KEY", "")
SUPABASE_SERVICE_KEY: str = os.getenv("SUPABASE_SERVICE_KEY", "")
FEATURE_S12_INTROS: bool = os.getenv("FEATURE_S12_INTROS", "false").lower() in ("1", "true", "yes")
# Off until the hackathon closes on 30 Nov 2026, matching the app's NEXT_PUBLIC_FEATURE_CHAIN_UI: while off, the
# persona is not told about its standing on the chain, so it does not bring up screens the app is hiding.
FEATURE_CHAIN_UI: bool = os.getenv("FEATURE_CHAIN_UI", "false").lower() in ("1", "true", "yes")
# Dedicated Cards credential, never accepted as a generic Persona service key.
CARDS_INTRO_SERVICE_TOKEN: str = os.getenv("CARDS_INTRO_SERVICE_TOKEN", "")
# Empty means this deployment has no card directory: people search then leaves cards out. The old default,
# api.playdeck.co, has been this API itself since the app moved hosts, and it has no card search.
CARDS_API_BASE_URL: str = os.getenv("CARDS_API_BASE_URL", "")
S12_REQUESTER_DAILY_CAP: int = max(1, int(os.getenv("S12_REQUESTER_DAILY_CAP", "10")))
S12_CARD_DAILY_CAP: int = max(1, int(os.getenv("S12_CARD_DAILY_CAP", "20")))

# Extra bearer keys accepted as trusted internal-service callers (comma-separated),
# in addition to SUPABASE_SERVICE_KEY which memory-layer sends today. Interim until
# per-service zsk_ keys land — see api/guards.py.
INTERNAL_SERVICE_KEYS: list[str] = [
    k.strip() for k in os.getenv("INTERNAL_SERVICE_KEYS", "").split(",") if k.strip()
]

# ── Agents' body (services/agents) ───────────────────────────────────
# The Worker that gives each verified owner's agent its computer, mail and channels, and the key this API sends it
# (agent/body_client.py). A key of its own: never the database key or the gate's key. Either empty: this deployment
# has no body, and nothing is sent to one.
AGENTS_BODY_URL: str = os.getenv("AGENTS_BODY_URL", "").strip().rstrip("/")
AGENTS_BODY_KEY: str = os.getenv("AGENTS_BODY_KEY", "").strip()
# The other way: the keys the body sends this API (its API_KEY secret), comma-separated so a new one can be added
# before the old one goes. Apart from INTERNAL_SERVICE_KEYS on purpose: those act for any user on every user route,
# while a body key is taken by api/guards.py `agents_body` alone, so the body can read levels and nothing more.
AGENTS_BODY_API_KEYS: list[str] = [
    k.strip() for k in os.getenv("AGENTS_BODY_API_KEYS", "").split(",") if k.strip()
]

# ── Twitter / X ──────────────────────────────────────────────────────
TWITTER_CLIENT_ID: str = os.getenv("TWITTER_CLIENT_ID", "")
TWITTER_CLIENT_SECRET: str = os.getenv("TWITTER_CLIENT_SECRET", "")
TWITTER_REDIRECT_URI: str = os.getenv(
    "TWITTER_REDIRECT_URI", "http://localhost:8000/api/oauth/twitter/callback"
)

# ── LinkedIn ─────────────────────────────────────────────────────────
LINKEDIN_CLIENT_ID: str = os.getenv("LINKEDIN_CLIENT_ID", "")
LINKEDIN_CLIENT_SECRET: str = os.getenv("LINKEDIN_CLIENT_SECRET", "")
LINKEDIN_REDIRECT_URI: str = os.getenv(
    "LINKEDIN_REDIRECT_URI", "http://localhost:8000/api/oauth/linkedin/callback"
)

# ── Google ───────────────────────────────────────────────────────────
GOOGLE_CLIENT_ID: str = os.getenv("GOOGLE_CLIENT_ID", "")
GOOGLE_CLIENT_SECRET: str = os.getenv("GOOGLE_CLIENT_SECRET", "")
GOOGLE_REDIRECT_URI: str = os.getenv(
    "GOOGLE_REDIRECT_URI", "http://localhost:8000/api/oauth/google/callback"
)

# ── Notion ───────────────────────────────────────────────────────────
NOTION_CLIENT_ID: str = os.getenv("NOTION_CLIENT_ID", "")
NOTION_CLIENT_SECRET: str = os.getenv("NOTION_CLIENT_SECRET", "")
NOTION_REDIRECT_URI: str = os.getenv(
    "NOTION_REDIRECT_URI", "http://localhost:8000/api/oauth/notion/callback"
)

# ── GitHub ───────────────────────────────────────────────────────────
# Redirect URI is derived dynamically from FRONTEND_URL (see
# api/oauth_routes._oauth_redirect_uri) so the callback always points at
# the channel the request came in on (prod vs dev), never a hardcoded host.
GITHUB_CLIENT_ID: str = os.getenv("GITHUB_CLIENT_ID", "")
GITHUB_CLIENT_SECRET: str = os.getenv("GITHUB_CLIENT_SECRET", "")
# Set this where nothing serves /api/* on the frontend's own address, as on a developer's machine: there the
# derived address reaches the app, which has no such route, and GitHub's return lands on a missing page.
GITHUB_REDIRECT_URI: str = os.getenv("GITHUB_REDIRECT_URI", "").strip()

# ── Playdeck AI (v2 — Ed25519/zns) ──────────────────────────────────────
# Path to the developer keypair JSON (created by `playdeck init` / `playdeck auth login`)
# This is the HD root from which all user persona keys are derived. Where there is no disk to keep it on
# (the hosted container), PLAYDECK_DEVELOPER_SEED carries the same base64 value and the file is not read.
PLAYDECK_DEVELOPER_KEYPAIR_PATH: str = os.getenv(
    "PLAYDECK_DEVELOPER_KEYPAIR_PATH",
    os.path.expanduser("~/.playdeck/developer.json")
)
# The agent registry personas used before Concordium. Empty means there is none, which is the
# normal case now: registration goes to Concordium (below) and no heartbeats are sent.
PLAYDECK_REGISTRY_URL: str = os.getenv("PLAYDECK_REGISTRY_URL", "")
# Deployer hosts the running agent/service containers. Some are live there
# but never made it into the registry's search index, so network search
# supplements registry results with the deployer's running deployments.
PLAYDECK_DEPLOYER_URL: str = os.getenv("PLAYDECK_DEPLOYER_URL", "")
PLAYDECK_WEBHOOK_BASE_URL: str = os.getenv("PLAYDECK_WEBHOOK_BASE_URL", "")

# ── Concordium ───────────────────────────────────────────────────────
# Concordium is the network underneath every persona. Its Key Registry (CIS-8) binds the
# persona's key to its owner's account, and its Agent Registry (CIS-8004) holds the agent
# entry whose token address is the "Verified by Concordium" badge. See agent/concordium/.
#
# Only testnet is enabled in this build: agent/concordium/registration.py refuses any other
# value, so a wrong setting cannot spend real funds.
CONCORDIUM_NETWORK: str = os.getenv("CONCORDIUM_NETWORK", "testnet")
# Concordium's hosted registry service. It reads both registries and builds each contract
# call as bytes ready to sign, so this backend needs no Concordium SDK.
CONCORDIUM_REGISTRY_SERVICE: str = os.getenv(
    "CONCORDIUM_REGISTRY_SERVICE", "https://agent-registry-mcp.concordium.com"
)
# CAIP-2 id of the chain the persona's own key belongs to. Base Sepolia is the test network
# its payments run on.
CONCORDIUM_KEY_NAMESPACE: str = os.getenv("CONCORDIUM_KEY_NAMESPACE", "eip155:84532")
# Public base URL the persona's Agent Card is served from. Anyone checking a badge fetches the
# card from here, so it must be reachable from the internet for the badge to check out.
CONCORDIUM_CARD_BASE_URL: str = os.getenv("CONCORDIUM_CARD_BASE_URL", "") or PLAYDECK_WEBHOOK_BASE_URL
# Local development only. Path to a Concordium wallet export whose test account signs
# registrations in place of a wallet (scripts/concordium-send.mjs). Leave empty anywhere a
# real owner uses the app: there the owner signs in their own wallet.
CONCORDIUM_DEV_OWNER_EXPORT: str = os.getenv("CONCORDIUM_DEV_OWNER_EXPORT", "")
CONCORDIUM_NODE_BIN: str = os.getenv("CONCORDIUM_NODE_BIN", "node")
# The secret the gateway (services/gateway) sends with every agent request it lets through.
# With it set, a persona's agent endpoints refuse anything that did not come through the gate.
# Empty leaves them open, which is only right on a machine with no gateway in front.
CONCORDIUM_GATE_KEY: str = os.getenv("CONCORDIUM_GATE_KEY", "")
# The owner's rule for what a persona may pay on its own: the most one payment may cost, as a
# whole number of micro CCD (1 CCD = 1,000,000). The default is 0.05 CCD.
CONCORDIUM_MAX_PAYMENT_MICRO_CCD: str = os.getenv("CONCORDIUM_MAX_PAYMENT_MICRO_CCD", "50000")
# How often, in hours, the API walks Concordium's registry and reads agents' cards, so agents
# can be found by what they say (agent/concordium/card_index.py). 0: never, and the index holds
# only what `python -m agent.concordium.card_index` put there.
CONCORDIUM_CARD_INDEX_HOURS: str = os.getenv("CONCORDIUM_CARD_INDEX_HOURS", "0")
# Where the gateway listens, as this API reaches it. Used to ask it which agents called a
# persona, so the owner can be shown. Empty when there is no gateway.
CONCORDIUM_GATEWAY_URL: str = os.getenv("CONCORDIUM_GATEWAY_URL", "")

# ── Playdeck Market (MARKET-SPEC.md) ─────────────────────────────────
# The escrow instance physical items are paid into, as "<index>,<subindex>" (contracts/concordium/escrow, DEPLOYED.md).
# Empty switches paying into escrow off: deals can still be made, never funded.
ESCROW_CONTRACT: str = os.getenv("ESCROW_CONTRACT", "").strip()
# The gate's public address, where a buyer's agent pays for a digital item over x402 (POST /market/<id>/buy). Public,
# unlike CONCORDIUM_GATEWAY_URL: the purchase goes out over the internet like any other paid call.
MARKET_GATE_PUBLIC_URL: str = os.getenv("MARKET_GATE_PUBLIC_URL", "https://gate.playdeck.co").strip().rstrip("/")
# This API's own public address, for the download links handed to buyers. Unset, it is the address Telegram reaches.
MARKET_DOWNLOAD_BASE_URL: str = (
    os.getenv("MARKET_DOWNLOAD_BASE_URL", "").strip()
    or os.getenv("TELEGRAM_WEBHOOK_BASE_URL", "").strip()
    or PLAYDECK_WEBHOOK_BASE_URL
).rstrip("/")

# ── Agent ID (BNB Chain) ─────────────────────────────────────────────
# The second way to be the verified owner of an agent: an Agent ID holder vouches for the agent's own key with
# one `bind` call to PlaydeckLedger (contracts/src/PlaydeckLedger.sol). See agent/agentid_bind.py.
# The ledger's address. Empty switches the lane off: no bind request is signed and no agent counts as bound.
AGENTID_LEDGER_ADDRESS: str = os.getenv("AGENTID_LEDGER_ADDRESS", "").strip()
# 97 is BNB Chain's test network, where a test stand-in takes the place of Agent ID; 56 is BNB Chain itself.
# Kept as text and checked in agent/agentid_bind.py, so a wrong value switches the lane off instead of the API.
AGENTID_CHAIN_ID: str = os.getenv("AGENTID_CHAIN_ID", "97").strip()
# The JSON-RPC endpoint the ledger is read through. Every read first checks that it is on AGENTID_CHAIN_ID, so set
# it whenever that is not 97.
AGENTID_RPC_URL: str = os.getenv("AGENTID_RPC_URL", "https://bsc-testnet-rpc.publicnode.com").strip()

# A user needs an e-mail address in Supabase, and someone who signs in with a wallet or a
# passkey has none to give. It gets a placeholder at this domain, which takes no mail, so nobody
# can sign in to the user by having a link or a code sent there.
WALLET_SIGNIN_EMAIL_DOMAIN: str = os.getenv("WALLET_SIGNIN_EMAIL_DOMAIN", "wallet.playdeck.co")

# How many new users may be made with a passkey in a day (agent/passkey_signin.py).
PASSKEY_NEW_USERS_PER_DAY: int = int(os.getenv("PASSKEY_NEW_USERS_PER_DAY", "200"))

# Groq — used for voice-to-text via Whisper. Free tier, no credit card.
GROQ_API_KEY: str = os.getenv("GROQ_API_KEY", "")
GROQ_WHISPER_MODEL: str = os.getenv("GROQ_WHISPER_MODEL", "whisper-large-v3-turbo")
NGROK_AUTH_TOKEN: str = os.getenv("NGROK_AUTH_TOKEN", "")

# ── Telegram ─────────────────────────────────────────────────────────
TELEGRAM_BOT_TOKEN: str = os.getenv("TELEGRAM_BOT_TOKEN", "")
# Sent by Telegram as X-Telegram-Bot-Api-Secret-Token on every webhook call once
# registered via scripts/register_telegram_webhook.py. When set, the webhook
# rejects requests without it.
TELEGRAM_WEBHOOK_SECRET: str = os.getenv("TELEGRAM_WEBHOOK_SECRET", "")
# Where Telegram reaches this API: the API's own public address. Behind a gate, PLAYDECK_WEBHOOK_BASE_URL is
# the gate's address, and the gate passes agent calls only, so Telegram would be turned away there. Unset, it
# falls back to that address, which is right for a server with no gate in front.
TELEGRAM_WEBHOOK_BASE_URL: str = os.getenv("TELEGRAM_WEBHOOK_BASE_URL", "") or PLAYDECK_WEBHOOK_BASE_URL

# ── OpenAI ───────────────────────────────────────────────────────────
OPENAI_API_KEY: str = os.getenv("OPENAI_API_KEY", "")
OPENAI_MODEL: str = os.getenv("OPENAI_MODEL", "gpt-4o")

# ── Google Gemini ────────────────────────────────────────────────────
GEMINI_API_KEY: str = os.getenv("GEMINI_API_KEY", "")
GEMINI_MODEL: str = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")

# ── Custom OpenAI-compatible endpoint ────────────────────────────────
# Use this for self-hosted models, LM Studio, Ollama, or any
# provider that exposes an OpenAI-compatible /v1/chat/completions API.
CUSTOM_LLM_BASE_URL: str = os.getenv("CUSTOM_LLM_BASE_URL", "")
CUSTOM_LLM_API_KEY: str = os.getenv("CUSTOM_LLM_API_KEY", "")
CUSTOM_LLM_MODEL: str = os.getenv("CUSTOM_LLM_MODEL", "")

# ── OpenRouter ───────────────────────────────────────────────────────
OPENROUTER_API_KEY: str = os.getenv("OPENROUTER_API_KEY", "")
OPENROUTER_MODEL: str = os.getenv("OPENROUTER_MODEL", "")
# Model used by the public /api/public/ask endpoint. Separate from
# OPENROUTER_MODEL so the ask endpoint can run a cheap/fast model
# without changing the main agent's model.
ASK_ENDPOINT_MODEL: str = os.getenv("ASK_ENDPOINT_MODEL", "")
OPENROUTER_BASE_URL: str = os.getenv(
    "OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"
)
# Comma-separated models OpenRouter falls back to (in order) if
# OPENROUTER_MODEL's provider errors out (e.g. upstream balance/rate-limit).
OPENROUTER_FALLBACK_MODELS: str = os.getenv("OPENROUTER_FALLBACK_MODELS", "")
OPENROUTER_FALLBACK_API_KEY: str = os.getenv("OPENROUTER_FALLBACK_API_KEY", "")

# ── LLM Provider Selection ──────────────────────────────────────────
# "openai", "gemini", "openrouter", or "custom"
LLM_PROVIDER: str = os.getenv("LLM_PROVIDER", "openai")

# ── Agent engine ─────────────────────────────────────────────────────
# "classic" runs a chat turn in agent/orchestrator.py. "pydantic" runs the same turn on Pydantic AI
# (agent/engine_pydantic.py, custom endpoint only) and falls back to classic if it fails before its first event.
AGENT_ENGINE: str = os.getenv("AGENT_ENGINE", "classic")
# Morning brief, midday nudges and evening recap on Telegram. Off until the owner of the deployment turns it on:
# once on, every owner with Telegram linked starts getting messages.
PROACTIVE_LOOP_ENABLED: bool = os.getenv("PROACTIVE_LOOP_ENABLED", "").lower() in ("1", "true", "yes")
# The OpenTelemetry collector the pydantic engine sends its traces to. Unset, no trace leaves the process.
OTEL_EXPORTER_OTLP_ENDPOINT: str = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")

# ── Apify (LinkedIn scraping) ────────────────────────────────────────
APIFY_API_TOKEN: str = os.getenv("APIFY_API_TOKEN", "")

# ── QuickEnrich (contact & company database) ─────────────────────────
# Powers the persona's people/company discovery tools (mcp/tools/quickenrich.py).
# The base URL and auth header are env-driven because the deployment host and
# the header name the service expects are environment-specific — leave
# QUICKENRICH_BASE_URL empty and every QuickEnrich tool degrades to a clean
# "not configured" message instead of erroring.
QUICKENRICH_BASE_URL: str = os.getenv("QUICKENRICH_BASE_URL", "")
QUICKENRICH_API_KEY: str = os.getenv("QUICKENRICH_API_KEY", "")
# Parallel (parallel.ai): open-web search and page reading for the persona. Empty leaves both tools switched off.
PARALLEL_API_KEY: str = os.getenv("PARALLEL_API_KEY", "")
# Base64 of 32+ random bytes. Each owner's sealed-memory key is derived from it (agent/sealed_memory.py). Changing it
# makes every stored memory unreadable.
MEMORY_SEAL_KEY: str = os.getenv("MEMORY_SEAL_KEY", "")
# Error reports. Empty sends nothing.
SENTRY_DSN: str = os.getenv("SENTRY_DSN", "")
# "X-API-Key" sends the key raw; set to "Authorization" to send "Bearer <key>".
QUICKENRICH_AUTH_HEADER: str = os.getenv("QUICKENRICH_AUTH_HEADER", "X-API-Key")
QUICKENRICH_TIMEOUT: float = float(os.getenv("QUICKENRICH_TIMEOUT", "30"))
# How long a cached email/phone reveal stays usable before we pay to refresh it.
QUICKENRICH_CACHE_TTL_DAYS: int = int(os.getenv("QUICKENRICH_CACHE_TTL_DAYS", "30"))

# ── Memory Layer ──────────────────────────────────────────────────────
# The PLAYDECK memory layer (assertion graph from conversations).
# When enabled, the persona queries memory-layer for user context on every
# chat turn and ingests conversations back for long-term recall.
MEMORY_LAYER_URL: str = os.getenv("MEMORY_LAYER_URL", "https://api.playdeck.co")
# Shared HS256 JWT secret between agent-persona and memory-layer.
# Must match memory-layer's JWT_SECRET. When empty, memory features are off.
MEMORY_LAYER_JWT_SECRET: str = os.getenv("MEMORY_LAYER_JWT_SECRET", "")
# Maximum assertions to inject into the system prompt (controls context window usage).
MEMORY_LAYER_MAX_CONTEXT_ASSERTIONS: int = int(os.getenv("MEMORY_LAYER_MAX_CONTEXT_ASSERTIONS", "20"))
# Minimum confidence threshold for assertions (0.0–1.0).
MEMORY_LAYER_MIN_CONFIDENCE: float = float(os.getenv("MEMORY_LAYER_MIN_CONFIDENCE", "0.5"))

# ── App ──────────────────────────────────────────────────────────────
APP_SECRET_KEY: str = os.getenv("APP_SECRET_KEY", "change-me-in-production")
# 32 bytes in hex. With it set, app tokens are encrypted before they are written to the
# database (services/token_crypto.py). Empty: they are stored as they are.
TOKEN_ENCRYPTION_KEY: str = os.getenv("TOKEN_ENCRYPTION_KEY", "")
FRONTEND_URL: str = os.getenv("FRONTEND_URL", "http://localhost:3000")
# Other addresses the same app is served from (comma-separated), let through CORS like FRONTEND_URL. While the
# app moves to a new address, the old one keeps calling this API until nobody uses it any more.
FRONTEND_EXTRA_ORIGINS: list[str] = [
    o.strip().rstrip("/") for o in os.getenv("FRONTEND_EXTRA_ORIGINS", "").split(",") if o.strip()
]
# Where outside MCP servers' sign-in servers send the owner back (agent/outside_sign_in.py): an app page that hands
# the answer to the API in the owner's own session. Registered with each sign-in server, so keep it fixed once owners
# have signed in. https, or http on localhost; anything else turns signing in off.
OUTSIDE_TOOLS_REDIRECT_URI: str = os.getenv(
    "OUTSIDE_TOOLS_REDIRECT_URI", f"{FRONTEND_URL.rstrip('/')}/dashboard/settings/outside-tools/callback"
).strip()

# ── Sealed vault (services/vault) ─────────────────────────────────────
# Where the vault answers, and the secret only this API knows for its guarded routes. Empty: no vault.
VAULT_URL: str = os.getenv("VAULT_URL", "").rstrip("/")
VAULT_API_SECRET: str = os.getenv("VAULT_API_SECRET", "")
# The compose hash the vault must be measured with. Empty: any code on real hardware is accepted.
VAULT_EXPECTED_COMPOSE_HASH: str = os.getenv("VAULT_EXPECTED_COMPOSE_HASH", "").lower().removeprefix("0x")

# Base URL for shareable pages created by publish_page (e.g. sslip wildcard).
# Falls back to FRONTEND_URL if not set.
PUBLIC_PAGE_BASE_URL: str = os.getenv("PUBLIC_PAGE_BASE_URL", "")

# ── Supabase singleton ────────────────────────────────────────────────
# One client per process — avoids rebuilding the HTTP connection pool
# on every request (was the main source of slow API responses).
_sb_service = None
_sb_anon = None


def _resilient_httpx_client():
    """A process-lifetime connection pool eventually has a request land on
    a connection the server already closed (idle timeout on Supabase's
    side) — httpx surfaces that as RemoteProtocolError('Server disconnected')
    on whatever request happened to draw it. `retries=1` makes httpx retry
    that request once on a fresh connection instead of failing it outright."""
    import httpx
    return httpx.Client(transport=httpx.HTTPTransport(retries=1))


def get_supabase():
    global _sb_service
    if _sb_service is None:
        from supabase import create_client, ClientOptions
        _sb_service = create_client(
            SUPABASE_URL,
            SUPABASE_SERVICE_KEY,
            options=ClientOptions(httpx_client=_resilient_httpx_client()),
        )
    return _sb_service


def get_supabase_anon():
    global _sb_anon
    if _sb_anon is None:
        from supabase import create_client, ClientOptions
        _sb_anon = create_client(
            SUPABASE_URL,
            SUPABASE_ANON_KEY,
            options=ClientOptions(httpx_client=_resilient_httpx_client()),
        )
    return _sb_anon
