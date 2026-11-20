"""
Playdeck persona API — FastAPI entry point

Registers all routers and starts the application.
Run with:  uvicorn main:app --reload --port 8000
"""
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

import config
from services import error_reports

# Before the app is built, so the FastAPI integration sees every route.
error_reports.start()

# ── Routers ──────────────────────────────────────────────────────────
from api.auth import router as auth_router
from api.wallet_auth import router as wallet_auth_router
from api.guards import public
from api.oauth_routes import router as oauth_router
from api.chat import router as chat_router
from api.connections import router as connections_router
from api.people import router as people_router
from api.persona import router as persona_router
from api.concordium import router as concordium_router
from api.receipts import router as receipts_router
from agent.a2a_router import router as a2a_router
from api.meetings import router as meetings_router
from api.telegram import router as telegram_router
from api.linkedin import router as linkedin_router
from api.twitter import router as twitter_router
from api.approvals import router as approvals_router
from api.matches import router as matches_router
from api.todos import router as todos_router
from api.memory import router as memory_router
from api.voice import router as voice_router
from api.groups import router as groups_router
from api.services import router as services_router
from api.agents import router as agents_router
from api.pages import router as pages_router
from api.transcribe import router as transcribe_router
from api.public_search import router as public_search_router
from api.public_ask import router as public_ask_router
from api.intros import router as intros_router
from api.vault import router as vault_router
from api.rules import router as rules_router

# ─────────────────────────────────────────────────────────────────────


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup and shutdown lifecycle for the application."""

    # ── Startup ──
    # A key for encrypting app tokens that is set and malformed stops the server here, before
    # the first token would be written with it or read without it.
    from services import token_crypto
    if not token_crypto.enabled():
        print("[Playdeck] Warning: TOKEN_ENCRYPTION_KEY is not set. App tokens are stored unencrypted.")

    if not config.PLAYDECK_WEBHOOK_BASE_URL:
        print("[Playdeck] Warning: PLAYDECK_WEBHOOK_BASE_URL is not set.")
        config.PLAYDECK_WEBHOOK_BASE_URL = "http://localhost:8000"

    # Rehydrate all active user personas and start heartbeats.
    # (The old global PlaydeckNetworkingAgent is retired — personas handle
    # all networking now. See agent/playdeck_core.py for details.)
    from agent.persona_manager import startup as persona_startup
    await persona_startup()

    # A2A v3 lifecycle: reconcile orphan tasks (any 'working'/'submitted'
    # rows from a prior process get flipped to failed/server_restart),
    # then start the idle-TTL sweeper for interrupted tasks.
    from agent.a2a_router import start_a2a_lifecycle
    await start_a2a_lifecycle()

    # Wire the outbound-callback registrar into agent.a2a.transport.
    # Importing this module performs the wiring as a side effect — no
    # function call needed. Without this, push-mode dispatches degrade
    # to sync SEND because the dispatcher has no place to persist them.
    import services.callbacks  # noqa: F401

    # Watch each persona's Brief Google Doc for changes and extract
    # any new todo items the user added. Single async task; safe to
    # run alongside the heartbeat manager.
    from agent.brief_watcher import brief_watcher
    await brief_watcher.start()

    # Proactive agent — daily briefs, nudges, evening recaps.
    # Runs on a background cadence per active user. Safe to start
    # after personas are rehydrated (needs active user list).
    from agent.proactive_loop import get_proactive_agent
    await get_proactive_agent().start()

    # GitHub sync — refreshes connected users' repos/languages daily
    # and writes new knowledge to the memory layer.
    from agent.github_sync_loop import get_github_sync_loop
    await get_github_sync_loop().start()

    # Twitter sync — refreshes connected users' X profiles weekly and
    # writes new interest facts to the memory layer.
    from agent.twitter_sync_loop import get_twitter_sync_loop
    await get_twitter_sync_loop().start()

    # People suggestions — refreshes the People page's proactive "Similar
    # people" shortlist weekly for every active persona (also seeded
    # on persona creation and after a LinkedIn scrape — see
    # agent/persona_manager.py and services/linkedin_scraper.py).
    from agent.people_suggestions_loop import get_people_suggestions_loop
    await get_people_suggestions_loop().start()

    # Card index: walks Concordium's registry at the pace CONCORDIUM_CARD_INDEX_HOURS asks for,
    # so agents can be found by what their cards say. Off unless that setting is above zero.
    from agent.concordium import card_index
    card_index.start()

    yield

    # ── Shutdown ──
    await card_index.stop()
    from agent.people_suggestions_loop import get_people_suggestions_loop as _psl
    await _psl().stop()
    from agent.twitter_sync_loop import get_twitter_sync_loop as _tws
    await _tws().stop()
    from agent.github_sync_loop import get_github_sync_loop as _ghs
    await _ghs().stop()
    from agent.proactive_loop import get_proactive_agent as _pa
    await _pa().stop()
    from agent.a2a_router import stop_a2a_lifecycle
    await stop_a2a_lifecycle()
    from agent.brief_watcher import brief_watcher as bw
    await bw.stop()
    from agent.persona_manager import shutdown as persona_shutdown
    await persona_shutdown()
    print("[Playdeck] Graceful shutdown complete")


# One worker serves every request. A route declared `async def` runs on the event loop, so a blocking
# database call inside it holds up all the others: when a dashboard page opened, its thirteen reads were
# answered one after another (4 s for the last). Read routes that never await are therefore declared plain
# `def`, which FastAPI runs in its thread pool. Keep new read routes that way unless they await something.
# `tests/test_read_routes_do_not_block.py` holds the ones a page load depends on.
app = FastAPI(
    title="Playdeck persona API",
    version="2.0.0",
    description="Backend of the Playdeck persona app.",
    lifespan=lifespan,
    # Caddy only routes /api/* to the backend (everything else hits the
    # Next.js web app), so the OpenAPI schema + docs must live under
    # /api/ or external callers (ChatGPT Actions, curl) get a web-app 404.
    openapi_url="/api/openapi.json",
    docs_url="/api/docs",
)

# ChatGPT Actions only accept OpenAPI 3.0.x schemas; FastAPI generates
# 3.1.0 by default, which fails ChatGPT's schema validation. This is an
# ATTRIBUTE (not a constructor kwarg) — the FastAPI docs explicitly say
# the class doesn't take it as a parameter.
app.openapi_version = "3.0.2"

# ── CORS (allow Next.js frontend) ────────────────────────────────────
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        config.FRONTEND_URL,
        *config.FRONTEND_EXTRA_ORIGINS,
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://0.0.0.0:3000",
        "https://app.playdeck.co",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
)

# ── Mount routers ────────────────────────────────────────────────────
app.include_router(auth_router, prefix="/api/auth", tags=["Auth"])
app.include_router(wallet_auth_router, prefix="/api/auth/wallet", tags=["Auth"])
app.include_router(oauth_router, prefix="/api/oauth", tags=["OAuth"])
app.include_router(chat_router, prefix="/api/chat", tags=["Chat"])
app.include_router(connections_router, prefix="/api/connections", tags=["Connections"])
app.include_router(people_router, prefix="/api/people", tags=["People"])
app.include_router(persona_router, prefix="/api/persona", tags=["Persona"])
app.include_router(concordium_router, prefix="/api/concordium", tags=["Concordium"])
app.include_router(receipts_router, prefix="/api/receipts", tags=["Receipts"])
app.include_router(vault_router, prefix="/api/vault", tags=["Vault"])
app.include_router(rules_router, prefix="/api/rules", tags=["Rules"])
# A2A v3 transport. Mounted at the same prefix as the persona router
# so the per-persona base URL `/api/persona/{user_id}` is the discoverable
# entity_url: peers fetch the signed card from
# /api/persona/{user_id}/.well-known/agent-card.json and dispatch
# signed JSON-RPC envelopes at /api/persona/{user_id}/a2a/v1.
app.include_router(a2a_router, prefix="/api/persona", tags=["A2A"])
app.include_router(meetings_router, prefix="/api/meetings", tags=["Meetings"])
app.include_router(telegram_router, prefix="/api/telegram", tags=["Telegram"])
app.include_router(linkedin_router, prefix="/api/linkedin", tags=["LinkedIn"])
app.include_router(twitter_router, prefix="/api/twitter", tags=["Twitter"])
app.include_router(approvals_router, prefix="/api/approvals", tags=["Approvals"])
app.include_router(matches_router, prefix="/api/matches", tags=["Matches"])
app.include_router(todos_router, prefix="/api/todos", tags=["Todos"])
app.include_router(memory_router, prefix="/api/memory", tags=["Memory"])
app.include_router(voice_router, prefix="/api/voice", tags=["Voice"])
app.include_router(groups_router, prefix="/api/groups", tags=["Groups"])
app.include_router(services_router, prefix="/api/services", tags=["Services"])
app.include_router(agents_router, prefix="/api/agents", tags=["Agents"])
app.include_router(pages_router, prefix="/api/pages", tags=["Pages"])
app.include_router(transcribe_router, prefix="/api/transcribe", tags=["Transcribe"])
app.include_router(public_search_router, prefix="/api/public", tags=["Public"])
app.include_router(public_ask_router, prefix="/api/public", tags=["Public"])
app.include_router(intros_router,prefix="/api/intros",tags=["Intros"])


@app.get("/health")
@public
async def health():
    from agent.heartbeat_manager import get_heartbeat_manager
    hb = get_heartbeat_manager()
    return {
        "status": "ok",
        "llm_provider": config.LLM_PROVIDER,
        "heartbeat": {
            "active_personas": hb.active_count,
        },
    }
