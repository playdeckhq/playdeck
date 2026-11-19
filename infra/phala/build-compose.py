#!/usr/bin/env python3
"""
Write the compose file that runs the vault on Phala Cloud, with the vault's code inside it.

    python3 infra/phala/build-compose.py            writes infra/phala/vault.compose.yml

The code travels in an environment variable of the compose file rather than in an image, so that
no image has to be built or trusted: the base image is pinned by digest, the Python packages by
version, and the vault's source is part of the compose file itself. The VM measures the compose
file (its hash is in the attestation), so the measurement covers the code that runs.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "services" / "vault" / "vault.py"
OUT = Path(__file__).resolve().parent / "vault.compose.yml"

# python:3.12-slim on 20 Nov 2026, multi-arch index digest. Change only on purpose: it changes the measurement.
IMAGE = "python:3.12-slim@sha256:5e2bdb1b0d542d5039cffb8181c65930093949194a65c365dfb1b0fe13a4fa5b"
PACKAGES = [
    "fastapi==0.115.6",
    "uvicorn==0.34.0",
    "cryptography==44.0.0",
    "httpx==0.28.1",
    "dstack-sdk==0.5.4",
]
PORT = 8020

# Installs the packages, writes the code out of the environment and runs it. One Python one-liner,
# so there is no shell quoting to get wrong inside YAML.
BOOT = (
    "import os,subprocess,sys;"
    f"subprocess.check_call([sys.executable,'-m','pip','install','-q','--no-cache-dir',{','.join(repr(p) for p in PACKAGES)}]);"
    "open('/vault.py','w').write(os.environ.pop('VAULT_SOURCE'));"
    "os.execv(sys.executable,[sys.executable,'/vault.py'])"
)


def main() -> int:
    code = SOURCE.read_text()
    # Compose interpolates "$" in the file. The code has none, and must keep it that way.
    if "$" in code:
        print("vault.py must not contain '$': compose would interpolate it", file=sys.stderr)
        return 1
    indented = "".join("        " + line if line.strip() else "\n" for line in code.splitlines(keepends=True))
    compose = f"""services:
  vault:
    image: {IMAGE}
    ports:
      - "{PORT}:{PORT}"
    volumes:
      - /var/run/dstack.sock:/var/run/dstack.sock
      - vault-data:/data
    environment:
      VAULT_PORT: "{PORT}"
      VAULT_DATA: /data
      VAULT_API_SECRET: ${{VAULT_API_SECRET}}
      VAULT_SOURCE: |
{indented}    command:
      - python
      - -c
      - {BOOT!r}
    restart: unless-stopped

volumes:
  vault-data:
"""
    OUT.write_text(compose)
    print(f"wrote {OUT} ({len(compose)} bytes, code {len(code)} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
