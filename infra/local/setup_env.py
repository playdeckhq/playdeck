#!/usr/bin/env python3
"""Generate local-only secrets and write the env files every part of the app reads.

    python3 infra/local/setup_env.py            # create what is missing
    python3 infra/local/setup_env.py --force    # rewrite the env files, keeping the secrets

Run it once, before `supabase start`. All generated values live in infra/local/.env; the
other files are rendered from it. An env file that already exists is left alone unless
--force is given, so a model key pasted into services/api/.env survives a re-run.
Nothing here is meant for a deployed environment.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import secrets
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOCAL = ROOT / "infra" / "local"
STATE = LOCAL / ".env"
KEYPAIR = LOCAL / "secrets" / "developer.json"
DEV_OWNER_EXPORT = LOCAL / "secrets" / "testnet-owner.export"

SUPABASE_URL = "http://127.0.0.1:54321"
SUPABASE_DB_URL = "postgresql://postgres:postgres@127.0.0.1:54322/postgres"
MEMORY_DB_URL = "postgresql://playdeck:playdeck@127.0.0.1:5433/playdeck"
REDIS_URL = "redis://127.0.0.1:6380"
APP_URL = "http://127.0.0.1:3000"
API_URL = "http://127.0.0.1:8000"
# The gate in front of the API. Other agents, and the personas of this app when they call each other, come in here.
GATEWAY_URL = "http://127.0.0.1:8010"
MEMORY_URL = "http://127.0.0.1:8001"
# The agent registry, the deployer and the cards API are separate products. Nothing listens
# on the discard port, so calls to them are refused at once instead of leaving the machine.
NOT_RUNNING = "http://127.0.0.1:9"
# Where a local OpenAI-compatible model server would listen. None is installed.
LOCAL_MODEL_URL = "http://127.0.0.1:11434/v1"

# Same claim set the Supabase CLI gives its own local keys; the far-future expiry is its default.
SUPABASE_KEY_EXPIRY = 1983812996


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _role_jwt(secret: str, role: str) -> str:
    """HS256 token PostgREST, Auth and Realtime accept as the given database role."""
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    claims = _b64url(json.dumps(
        {"iss": "supabase-demo", "role": role, "exp": SUPABASE_KEY_EXPIRY}, separators=(",", ":")).encode())
    signature = hmac.new(secret.encode(), f"{header}.{claims}".encode(), hashlib.sha256).digest()
    return f"{header}.{claims}.{_b64url(signature)}"


def _opaque_key(kind: str) -> str:
    return f"sb_{kind}_{secrets.token_urlsafe(16)[:22]}_{secrets.token_urlsafe(6)[:8]}"


def _read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for line in path.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, _, value = line.partition("=")
            values[key.strip()] = value.strip()
    return values


def _write_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        handle.write(text)
    os.chmod(path, 0o600)


def load_or_create_state() -> dict[str, str]:
    """Every generated value, created once and then reused so a re-run never rotates a secret."""
    state = _read_env(STATE)
    jwt_secret = state.setdefault("SUPABASE_AUTH_JWT_SECRET", secrets.token_hex(32))
    generators = {
        "SUPABASE_AUTH_ANON_KEY": lambda: _role_jwt(jwt_secret, "anon"),
        "SUPABASE_AUTH_SERVICE_ROLE_KEY": lambda: _role_jwt(jwt_secret, "service_role"),
        "SUPABASE_AUTH_PUBLISHABLE_KEY": lambda: _opaque_key("publishable"),
        "SUPABASE_AUTH_SECRET_KEY": lambda: _opaque_key("secret"),
        "MEMORY_JWT_SECRET": lambda: secrets.token_hex(32),
        "MEMORY_OAUTH_CLIENT_SECRET": lambda: secrets.token_hex(24),
        "MEMORY_DEPLOYER_OAUTH_CLIENT_SECRET": lambda: secrets.token_hex(24),
        "API_APP_SECRET_KEY": lambda: secrets.token_hex(32),
        # Encrypts app tokens before the API writes them to the database (services/api/services/token_crypto.py).
        "API_TOKEN_ENCRYPTION_KEY": lambda: secrets.token_hex(32),
        # Shared by the gateway and the API: the gateway sends it, the API refuses agent requests without it.
        "GATE_KEY": lambda: secrets.token_hex(32),
        "TEST_USER_EMAIL": lambda: "alex@example.com",
        "TEST_USER_NAME": lambda: "Alex Morgan",
        "TEST_USER_PASSWORD": lambda: secrets.token_urlsafe(18),
        # A second user whose persona is left unverified, for trying the wallet flow from the start.
        "SECOND_USER_EMAIL": lambda: "jordan@example.com",
        "SECOND_USER_NAME": lambda: "Jordan Reed",
        "SECOND_USER_PASSWORD": lambda: secrets.token_urlsafe(18),
    }
    for key, make in generators.items():
        if not state.get(key):
            state[key] = make()
    body = "".join(f"{key}={value}\n" for key, value in state.items())
    _write_private(STATE, "# Generated by infra/local/setup_env.py for this machine only. Never commit.\n" + body)
    return state


def ensure_keypair() -> bool:
    """The developer keypair file every persona key is derived from (services/api reads it)."""
    if KEYPAIR.exists():
        return False
    seed = secrets.token_bytes(32)
    _write_private(KEYPAIR, json.dumps({"private_key": base64.b64encode(seed).decode()}, indent=2) + "\n")
    return True


def render(state: dict[str, str]) -> dict[Path, str]:
    anon = state["SUPABASE_AUTH_ANON_KEY"]
    service = state["SUPABASE_AUTH_SERVICE_ROLE_KEY"]
    note = "# Local development only. Written by infra/local/setup_env.py. Never commit.\n"
    supabase_cli = note + "".join(
        f"{key}={state[key]}\n" for key in (
            "SUPABASE_AUTH_JWT_SECRET", "SUPABASE_AUTH_ANON_KEY", "SUPABASE_AUTH_SERVICE_ROLE_KEY",
            "SUPABASE_AUTH_PUBLISHABLE_KEY", "SUPABASE_AUTH_SECRET_KEY"))
    app = f"""{note}NEXT_PUBLIC_SUPABASE_URL={SUPABASE_URL}
NEXT_PUBLIC_SUPABASE_ANON_KEY={anon}
NEXT_PUBLIC_API_URL={API_URL}
NEXT_PUBLIC_MEMORY_API_URL={MEMORY_URL}
NEXT_PUBLIC_PAGE_BASE_URL={APP_URL}
NEXT_PUBLIC_FEATURE_S12_INTROS=false
NEXT_TELEMETRY_DISABLED=1
"""
    api = f"""{note}
# Supabase (local stack)
SUPABASE_URL={SUPABASE_URL}
SUPABASE_ANON_KEY={anon}
SUPABASE_SERVICE_KEY={service}

# URLs
FRONTEND_URL={APP_URL}
PUBLIC_PAGE_BASE_URL={APP_URL}
# The address other agents use to reach a persona: the gateway, never the API itself.
PLAYDECK_WEBHOOK_BASE_URL={GATEWAY_URL}
MEMORY_LAYER_URL={MEMORY_URL}

# The registry and deployer personas used before Concordium. Empty: there is none.
PLAYDECK_REGISTRY_URL=
PLAYDECK_DEPLOYER_URL=
# Not part of this repo; refused locally (see infra/local/setup_env.py)
CARDS_API_BASE_URL={NOT_RUNNING}

# Concordium testnet. The export is a test account made by scripts/testnet-accounts.mjs; with it
# set, a persona can be registered on this machine without a wallet. Never set it on a server.
CONCORDIUM_NETWORK=testnet
CONCORDIUM_DEV_OWNER_EXPORT={DEV_OWNER_EXPORT}
# The gateway's secret. Must equal GATEWAY_KEY in services/gateway/.env. With it set, other agents reach a
# persona only through the gateway on port 8010, which checks who they are.
CONCORDIUM_GATE_KEY={state["GATE_KEY"]}
# The API walks the registry this often and reads agents' cards, so agents can be found by what they say.
CONCORDIUM_CARD_INDEX_HOURS=6
CONCORDIUM_GATEWAY_URL={GATEWAY_URL}

# Generated secrets. MEMORY_LAYER_JWT_SECRET must equal JWT_SECRET in services/memory/.env
APP_SECRET_KEY={state["API_APP_SECRET_KEY"]}
# App tokens are encrypted with this before they are stored. Lose it and every app has to be connected again.
TOKEN_ENCRYPTION_KEY={state["API_TOKEN_ENCRYPTION_KEY"]}
MEMORY_LAYER_JWT_SECRET={state["MEMORY_JWT_SECRET"]}
PLAYDECK_DEVELOPER_KEYPAIR_PATH={KEYPAIR}
FEATURE_S12_INTROS=false

# Apps a persona connects to (Google, LinkedIn, GitHub, Notion). Paste each app's id and secret here once it is
# registered with its provider: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and the same two for the others.
# Google, LinkedIn and Notion come back to http://localhost:8000/api/oauth/<provider>/callback unless told
# otherwise. GitHub would come back to the app's address, where nothing serves /api/* on this machine.
GITHUB_REDIRECT_URI=http://localhost:8000/api/oauth/github/callback

# Model provider. LLM_PROVIDER accepts: openai, gemini, openrouter, custom.
# No key is set. "custom" points at a local OpenAI-compatible server that is not running,
# so a chat turn fails with a connection error and nothing is sent to a hosted model.
# To use a hosted model, set LLM_PROVIDER and paste the key on the matching line.
LLM_PROVIDER=custom
CUSTOM_LLM_BASE_URL={LOCAL_MODEL_URL}
CUSTOM_LLM_API_KEY=
CUSTOM_LLM_MODEL=local-model
OPENAI_API_KEY=
OPENAI_MODEL=gpt-4o
GEMINI_API_KEY=
GEMINI_MODEL=gemini-2.5-flash
OPENROUTER_API_KEY=
OPENROUTER_MODEL=
"""
    memory = f"""{note}ENVIRONMENT=development
DATABASE_URL={MEMORY_DB_URL}
REDIS_URL={REDIS_URL}
# Offline embeddings and extraction: no model key, no spend.
MOCK_LLM=true

# Generated secrets. JWT_SECRET must equal MEMORY_LAYER_JWT_SECRET in services/api/.env
JWT_SECRET={state["MEMORY_JWT_SECRET"]}
OAUTH_CLIENT_SECRET={state["MEMORY_OAUTH_CLIENT_SECRET"]}
DEPLOYER_OAUTH_CLIENT_SECRET={state["MEMORY_DEPLOYER_OAUTH_CLIENT_SECRET"]}

# URLs
PUBLIC_BASE_URL={MEMORY_URL}
MCP_PUBLIC_BASE_URL=http://127.0.0.1:8090
PERSONA_BASE_URL={API_URL}
PERSONA_LOGIN_URL={APP_URL}
DASHBOARD_URL={APP_URL}
CARDS_LOGIN_URL={APP_URL}
CORS_ORIGINS={APP_URL},http://localhost:3000
DEPLOYER_ALLOWED_REDIRECT_PREFIXES=http://localhost:3100/,http://127.0.0.1:3100/

# Supabase (local stack). Memory and the API share it, so persona lookups are on.
SUPABASE_URL={SUPABASE_URL}
SUPABASE_ANON_KEY={anon}
SUPABASE_SERVICE_KEY={service}
PERSONA_ENABLED=true

# Not part of this repo; refused locally (see infra/local/setup_env.py)
PLAYDECK_REGISTRY_URL={NOT_RUNNING}
PLAYDECK_DEPLOYER_URL={NOT_RUNNING}
CARDS_API_BASE_URL={NOT_RUNNING}
CARDS_API_URL={NOT_RUNNING}
"""
    gateway = f"""{note}# The gate in front of a persona's agent endpoints (services/gateway).
GATEWAY_PORT=8010
GATEWAY_UPSTREAM={API_URL}
# Must equal CONCORDIUM_GATE_KEY in services/api/.env
GATEWAY_KEY={state["GATE_KEY"]}
GATEWAY_RECEIPTS={LOCAL / "logs" / "gate-receipts.jsonl"}
# The gate operator's test account (scripts/testnet-accounts.mjs) pays for anchoring the receipts on testnet.
GATEWAY_ANCHOR_EXPORT={LOCAL / "secrets" / "testnet-gate.export"}
GATEWAY_ANCHOR_EVERY_MINUTES=60
# The sponsor test account carries the network fee when a persona is paid for a call.
GATEWAY_SPONSOR_EXPORT={LOCAL / "secrets" / "testnet-sponsor.export"}
"""
    db = f"""{note}# Used by `pnpm --filter @playdeck/db db:migrate` and `memory:migrate`.
DATABASE_URL={SUPABASE_DB_URL}
MEMORY_DATABASE_URL={MEMORY_DB_URL}
"""
    return {
        LOCAL / "supabase" / ".env": supabase_cli,
        ROOT / "apps" / "app" / ".env.local": app,
        ROOT / "services" / "api" / ".env": api,
        ROOT / "services" / "memory" / ".env": memory,
        ROOT / "services" / "gateway" / ".env": gateway,
        ROOT / "packages" / "db" / ".env": db,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--force", action="store_true", help="rewrite env files that already exist")
    args = parser.parse_args()

    state = load_or_create_state()
    print(f"secrets   {STATE.relative_to(ROOT)}")
    print(f"{'created' if ensure_keypair() else 'kept   '}   {KEYPAIR.relative_to(ROOT)}")
    for path, text in render(state).items():
        if path.exists() and not args.force:
            print(f"kept      {path.relative_to(ROOT)}")
            continue
        _write_private(path, text)
        print(f"wrote     {path.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
