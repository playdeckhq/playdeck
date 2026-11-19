#!/usr/bin/env python3
"""Print what a browser needs to be signed in as the local test user. Local development only.

    python3 infra/local/session.py            # a snippet for the browser console
    python3 infra/local/session.py --token    # only the access token, for curl
    python3 infra/local/session.py --second   # the second user, whose persona is not verified yet

The app signs in through a social provider that cannot run locally. This signs the test
user in with its password against the local Auth server instead, then prints one line of
JavaScript that stores the session where the app's Supabase client looks for it. Open
http://127.0.0.1:3000, paste the line into the browser console, and the dashboard loads.
The product's own sign-in code is not involved and is not changed.

The session is tied to the origin: paste it on http://127.0.0.1:3000, not on localhost.
The access token lasts an hour; the client renews it by itself with the refresh token.
"""
from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]


def _read_env(path: Path) -> dict[str, str]:
    if not path.exists():
        sys.exit(f"{path.relative_to(ROOT)} is missing: run infra/local/setup_env.py first")
    pairs = (line.partition("=") for line in path.read_text().splitlines()
             if line and not line.startswith("#") and "=" in line)
    return {key.strip(): value.strip() for key, _, value in pairs}


def sign_in(supabase_url: str, anon_key: str, email: str, password: str) -> dict:
    request = urllib.request.Request(
        f"{supabase_url}/auth/v1/token?grant_type=password",
        data=json.dumps({"email": email, "password": password}).encode(),
        headers={"apikey": anon_key, "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        sys.exit(f"sign-in failed: HTTP {error.code} {error.read().decode()[:200]}\n"
                 "Has infra/local/seed_user.py been run?")
    except urllib.error.URLError as error:
        sys.exit(f"cannot reach {supabase_url}: {error.reason}. Is the Supabase stack running?")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--token", action="store_true", help="print only the access token")
    parser.add_argument("--second", action="store_true", help="sign in as the second test user")
    args = parser.parse_args()
    prefix = "SECOND_USER" if args.second else "TEST_USER"

    app_env = _read_env(ROOT / "apps" / "app" / ".env.local")
    state = _read_env(ROOT / "infra" / "local" / ".env")
    supabase_url = app_env["NEXT_PUBLIC_SUPABASE_URL"].rstrip("/")
    session = sign_in(supabase_url, app_env["NEXT_PUBLIC_SUPABASE_ANON_KEY"],
                      state[f"{prefix}_EMAIL"], state[f"{prefix}_PASSWORD"])
    if args.token:
        print(session["access_token"])
        return 0

    # supabase-js keeps the session under sb-<first label of the API hostname>-auth-token.
    storage_key = f"sb-{urlsplit(supabase_url).hostname.split('.')[0]}-auth-token"
    snippet = (f"localStorage.setItem({json.dumps(storage_key)}, {json.dumps(json.dumps(session))}); "
               f"location.assign('/dashboard');")
    print(f"// Signed in as {session['user']['email']} (user id {session['user']['id']}).", file=sys.stderr)
    print("// Paste the next line into the browser console on http://127.0.0.1:3000", file=sys.stderr)
    print(snippet)
    return 0


if __name__ == "__main__":
    sys.exit(main())
