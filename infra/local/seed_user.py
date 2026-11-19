#!/usr/bin/env python3
"""Create the local test users and their personas. Local development only.

    services/api/.venv/bin/python infra/local/seed_user.py
    services/api/.venv/bin/python infra/local/seed_user.py --reset-password

Run it with the API's virtualenv (it uses the API's own config and key derivation) after
the Supabase stack is up and `db:migrate` has been applied. It can be re-run safely: an
existing user keeps its password and its sessions unless --reset-password is given.

The user is created through the local Auth admin API with a confirmed email and a password,
so no social sign-in is needed, and is marked as having finished onboarding. When this machine
has a test key for Concordium, the first user is also the one that key signs in as, so the
sign-in page's "Sign in with this machine's test key" opens that user's persona.

The persona row is written directly. The product registers a persona with an agent registry
and refuses to store one without the id the registry returns; that registry does not run
locally. The id and public key written here are derived the same way the API derives them
at startup, from the developer keypair that setup_env.py generated.
"""
from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services" / "api"))

import config  # noqa: E402  (loads services/api/.env)
from agent.concordium import wallet_signin  # noqa: E402
from agent.playdeck_identity import derive_agent_keypair, load_developer_seed  # noqa: E402

STATE = ROOT / "infra" / "local" / ".env"

# The flags apps/app/src/lib/onboarding.ts reads; with a persona present they resolve to "done".
ONBOARDING_DONE = {
    "linkedin_step_seen": True,
    "reading_seen": True,
    "skipped_brief": True,
    "skipped_calendar": True,
    "matches_shown": True,
    "dashboard_tour_seen": True,
}


def _state() -> dict[str, str]:
    if not STATE.exists():
        sys.exit(f"{STATE.relative_to(ROOT)} is missing: run infra/local/setup_env.py first")
    pairs = (line.partition("=") for line in STATE.read_text().splitlines()
             if line and not line.startswith("#") and "=" in line)
    return {key.strip(): value.strip() for key, _, value in pairs}


def _find_user(admin, email: str):
    page = 1
    while True:
        users = admin.list_users(page=page, per_page=200)
        for user in users:
            if (user.email or "").lower() == email.lower():
                return user
        if len(users) < 200:
            return None
        page += 1


def ensure_user(sb, email: str, password: str, name: str, reset_password: bool) -> str:
    metadata = {"full_name": name, "name": name, "onboarding": ONBOARDING_DONE}
    existing = _find_user(sb.auth.admin, email)
    if existing is None:
        created = sb.auth.admin.create_user(
            {"email": email, "password": password, "email_confirm": True, "user_metadata": metadata})
        print(f"created user  {email}")
        return created.user.id
    changes = {"email_confirm": True, "user_metadata": {**(existing.user_metadata or {}), **metadata}}
    # Setting a password through the admin API signs the user out everywhere, even when the
    # password is unchanged, so a plain re-run leaves it alone and browser sessions survive.
    if reset_password:
        changes["password"] = password
    sb.auth.admin.update_user_by_id(existing.id, changes)
    print(f"updated user  {email}" + (" (password reset, sessions ended)" if reset_password else ""))
    return existing.id


def ensure_persona(sb, user_id: str, name: str) -> str:
    existing = sb.table("persona_agents").select("agent_id").eq("user_id", user_id).execute()
    if existing.data:
        print("kept persona ", existing.data[0]["agent_id"])
        return existing.data[0]["agent_id"]

    last = sb.table("persona_agents").select("derivation_index").order(
        "derivation_index", desc=True).limit(1).execute()
    index = last.data[0]["derivation_index"] + 1 if last.data else 0
    keypair = derive_agent_keypair(load_developer_seed(config.PLAYDECK_DEVELOPER_KEYPAIR_PATH), index)
    # The formula the registry uses for its ids; the API falls back to it too
    # (agent/persona_manager.py, the 409 branch of _register_entity_v2).
    agent_id = "zns:" + hashlib.sha256(keypair.public_key_bytes).digest()[:16].hex()
    sb.table("persona_agents").insert({
        "user_id": user_id,
        "agent_id": agent_id,
        "derivation_index": index,
        "public_key": keypair.public_key_string,
        "name": name,
        "agent_handle": name.split()[0],
        "description": "Local test persona.",
        "capabilities": ["general"],
        "webhook_url": f"{config.PLAYDECK_WEBHOOK_BASE_URL.rstrip('/')}/api/persona/{user_id}",
        "active": True,
    }).execute()
    print("created persona", agent_id)
    return agent_id


def link_test_key(sb, user_id: str) -> None:
    """Have the server's test key sign in as this user, when this machine has a test key.

    In the product a Concordium account gets its user the first time it signs in. Here the user is made first,
    with a password, so the pair is written by hand. It is the same account that registers this user's persona
    on Concordium (dev-register), so the account that answers for the persona is also the one that opens it.
    """
    account = wallet_signin.dev_account()
    if account is None:
        return
    sb.table(wallet_signin.ACCOUNTS_TABLE).upsert(
        {"network": config.CONCORDIUM_NETWORK, "account": account, "user_id": user_id},
        on_conflict="network,account",
    ).execute()
    print(f"test key      signs in as this user ({account[:6]}…{account[-4:]})")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--reset-password", action="store_true",
                        help="set the stored password again on an existing user; this ends its sessions")
    args = parser.parse_args()

    state = _state()
    sb = config.get_supabase()
    # TEST_USER is the everyday user. SECOND_USER has a persona nobody has verified on Concordium yet, so the
    # wallet flow can be tried from its first step. A state file from before it existed has only the first.
    for prefix in ("TEST_USER", "SECOND_USER"):
        if f"{prefix}_EMAIL" not in state:
            continue
        name = state[f"{prefix}_NAME"]
        user_id = ensure_user(sb, state[f"{prefix}_EMAIL"], state[f"{prefix}_PASSWORD"], name, args.reset_password)
        ensure_persona(sb, user_id, name)
        if prefix == "TEST_USER":
            link_test_key(sb, user_id)
        print(f"user id       {user_id}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
