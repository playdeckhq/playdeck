"""
The sealed vault: the part of a persona that nobody at Playdeck can read.

It runs inside a confidential VM (Intel TDX, through dstack on Phala Cloud). What it holds and does:

  keys        a signing key and a sealing key, derived inside the VM from the app's identity; they
              never exist outside it, and the same code on the same app gets the same keys back
  tokens      app tokens are sealed with that key and used from here; they are never returned
  receipts    anything the persona decides is signed in here, so a receipt proves it came from this code
  rules       the owner's rules (spend limit, apps, what needs a nod) are enforced here, not in a prompt
  off switch  a wipe deletes the persona's tokens and rules; after it the persona cannot act

The whole program is this one file. It is placed in the compose file that defines the VM, so its
hash is part of the measurement in the hardware attestation: whoever checks the quote knows which
code holds their tokens. docs/HOSTING.md, "The vault", has the operating notes.

Routes anyone may call:
  GET /health, GET /identity, GET /attestation?nonce=<hex>, GET /info
Routes only the persona API may call (header X-Vault-Key):
  POST /seal, GET /sealed/{persona}, POST /use, POST /sign, PUT /rules/{persona}, GET /rules/{persona},
  POST /decide, POST /wipe

Local run without the hardware:  VAULT_DEV_FAKE=1 VAULT_API_SECRET=dev python vault.py
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("vault")

VERSION = "v1"
DATA_DIR = Path(os.environ.get("VAULT_DATA", "/data"))
# Only the persona API may seal, use, sign and wipe. Set as an encrypted secret of the VM.
API_SECRET = os.environ.get("VAULT_API_SECRET", "")
# A machine without the TDX hardware (a laptop) gets random keys from a file, and no attestation.
DEV_FAKE = os.environ.get("VAULT_DEV_FAKE", "") == "1"
PORT = int(os.environ.get("VAULT_PORT", "8020"))

# The nonce in a quote request: hex, 8 to 64 characters. Short enough to leave room in the 64-byte
# report data for the hash that binds the quote to this vault's key.
_NONCE_MIN, _NONCE_MAX = 8, 64
# The most of a token-bearing answer that is handed back to the API. A mailbox listing fits; a dump
# of someone's whole mailbox through this route does not.
_USE_BODY_LIMIT = 256 * 1024
_NONCE_BYTES = 12
_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def canonical(value: Any) -> bytes:
    """The one way a value is written before hashing or signing, so a check can rebuild it."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


# ---------------------------------------------------------------- the hardware, or a stand-in


class Hardware:
    """What the VM gives the code: a root key tied to the app, its identity, and a quote on demand."""

    def __init__(self) -> None:
        self.fake = DEV_FAKE
        self._client = None if self.fake else self._connect()

    @staticmethod
    def _connect():
        # The SDK talks to the guest agent over /var/run/dstack.sock, which the compose file mounts.
        from dstack_sdk import DstackClient

        return DstackClient()

    def root_key(self) -> bytes:
        if self.fake:
            path = DATA_DIR / "dev-root.key"
            if not path.exists():
                path.write_bytes(secrets.token_bytes(32))
            return path.read_bytes()
        # The key for this path is derived by the KMS for this app id only: another app, or this code
        # changed without the owner's say, gets a different one and cannot open what this one sealed.
        return self._client.get_key(f"vault/{VERSION}").decode_key()

    def identity(self) -> dict:
        if self.fake:
            return {"app_id": "dev", "instance_id": "dev", "compose_hash": None, "os_image_hash": None, "key_provider": "none", "fake": True}
        info = self._client.info()
        return {
            "app_id": info.app_id,
            "instance_id": info.instance_id,
            "compose_hash": info.compose_hash or None,
            "os_image_hash": info.os_image_hash or None,
            "key_provider": info.key_provider_info,
            "fake": False,
        }

    def raw_info(self) -> dict:
        if self.fake:
            return self.identity()
        return self._client.info().model_dump()

    def quote(self, report_data: bytes) -> dict:
        if self.fake:
            return {"quote": None, "event_log": None, "vm_config": None, "note": "no TDX hardware here"}
        result = self._client.get_quote(report_data)
        return {"quote": result.quote, "event_log": result.event_log, "vm_config": result.vm_config or None}


# ---------------------------------------------------------------- keys


class Keys:
    """Everything is derived from the one root key, so a new VM of the same app can open old data."""

    def __init__(self, root: bytes) -> None:
        self.seal = self._derive(root, b"seal")
        self.signer = Ed25519PrivateKey.from_private_bytes(self._derive(root, b"sign"))
        self.public_hex = self.signer.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        ).hex()

    @staticmethod
    def _derive(root: bytes, purpose: bytes) -> bytes:
        return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=b"playdeck-vault/" + purpose).derive(root)

    def lock(self, value: str, *, bound_to: str) -> str:
        nonce = os.urandom(_NONCE_BYTES)
        sealed = AESGCM(self.seal).encrypt(nonce, value.encode(), bound_to.encode())
        return base64.urlsafe_b64encode(nonce + sealed).decode()

    def unlock(self, stored: str, *, bound_to: str) -> str:
        raw = base64.urlsafe_b64decode(stored)
        return AESGCM(self.seal).decrypt(raw[:_NONCE_BYTES], raw[_NONCE_BYTES:], bound_to.encode()).decode()

    def sign(self, payload: Any) -> dict:
        body = canonical(payload)
        return {
            "hash": hashlib.sha256(body).hexdigest(),
            "signature": self.signer.sign(body).hex(),
            "signed_by": self.public_hex,
        }


# ---------------------------------------------------------------- storage


class Store:
    """One JSON file per kind on the VM's encrypted disk. Values inside are sealed again with the vault key."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._data: dict = json.loads(path.read_text()) if path.exists() else {}

    def read(self) -> dict:
        with self._lock:
            return json.loads(json.dumps(self._data))

    def change(self, fn) -> Any:
        with self._lock:
            result = fn(self._data)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self._data))
            os.replace(tmp, self.path)
            return result


DATA_DIR.mkdir(parents=True, exist_ok=True)
hardware = Hardware()
keys = Keys(hardware.root_key())
tokens = Store(DATA_DIR / "tokens.json")
rules = Store(DATA_DIR / "rules.json")
wipes = Store(DATA_DIR / "wipes.json")
STARTED = now()
log.info("vault %s up; signing key %s; fake=%s", VERSION, keys.public_hex, hardware.fake)


# ---------------------------------------------------------------- the API


app = FastAPI(title="Playdeck vault", version=VERSION, docs_url=None, redoc_url=None)


def api_only(x_vault_key: str = Header(default="")) -> None:
    if not API_SECRET or not hmac.compare_digest(x_vault_key, API_SECRET):
        raise HTTPException(status_code=401, detail="Only the persona API may call this.")


def _persona(value: str) -> str:
    value = value.strip()
    if not value or len(value) > 128:
        raise HTTPException(status_code=400, detail="persona must be a short id")
    return value


@app.get("/health")
def health():
    return {"ok": True, "version": VERSION, "since": STARTED, "fake": hardware.fake}


@app.get("/identity")
def identity():
    """Who this vault is: its signing key, and which code on which app the hardware says is running."""
    return {"vault_key": keys.public_hex, "version": VERSION, **hardware.identity()}


@app.get("/attestation")
def attestation(nonce: str = ""):
    """
    The hardware quote, bound to this vault's key and the caller's nonce:
      report_data = sha256(vault_key || nonce) padded to 64 bytes.
    A checker verifies the quote with Intel's roots, then recomputes report_data; a quote lifted from
    another VM, or an old one, will not match.
    """
    nonce = nonce.strip().lower()
    if not (_NONCE_MIN <= len(nonce) <= _NONCE_MAX) or any(c not in "0123456789abcdef" for c in nonce):
        raise HTTPException(status_code=400, detail=f"nonce must be {_NONCE_MIN} to {_NONCE_MAX} hex characters")
    report = hashlib.sha256(bytes.fromhex(keys.public_hex) + bytes.fromhex(nonce)).digest()
    return {
        "vault_key": keys.public_hex,
        "nonce": nonce,
        "report_data": report.hex(),
        **hardware.identity(),
        **hardware.quote(report),
    }


@app.get("/info")
def info():
    """The VM's own description of itself, including the compose file the code was measured from."""
    return hardware.raw_info()


class SealRequest(BaseModel):
    persona: str
    name: str = Field(min_length=1, max_length=64)
    value: str = Field(min_length=1, max_length=16384)
    # Where this token may be sent. A token for Google cannot be made to go anywhere else.
    hosts: list[str] = Field(min_length=1, max_length=8)


@app.post("/seal", dependencies=[Depends(api_only)])
def seal(request: SealRequest):
    """Keep a token. It is not returned by any route; it is only used by /use."""
    persona = _persona(request.persona)
    hosts = sorted({h.strip().lower() for h in request.hosts if h.strip()})
    entry = {
        "sealed": keys.lock(request.value, bound_to=f"{persona}|{request.name}"),
        "hosts": hosts,
        "sealed_at": now(),
    }
    tokens.change(lambda data: data.setdefault(persona, {}).__setitem__(request.name, entry))
    return {"persona": persona, "name": request.name, "hosts": hosts, "sealed_at": entry["sealed_at"]}


@app.get("/sealed/{persona}", dependencies=[Depends(api_only)])
def sealed(persona: str):
    persona = _persona(persona)
    return {
        "persona": persona,
        "tokens": [
            {"name": name, "hosts": entry["hosts"], "sealed_at": entry["sealed_at"]}
            for name, entry in tokens.read().get(persona, {}).items()
        ],
    }


class UseRequest(BaseModel):
    persona: str
    name: str
    method: str = Field(min_length=3, max_length=6)
    url: str
    headers: dict[str, str] = {}
    body: Any = None
    # How the token goes into the request. The token is substituted inside the vault only.
    token_header: str = "Authorization"
    token_format: str = "Bearer {token}"


@app.post("/use", dependencies=[Depends(api_only)])
def use(request: UseRequest):
    """Make one HTTPS call with a sealed token, and return the answer. The token stays here."""
    persona = _persona(request.persona)
    if request.method.upper() not in _METHODS:
        raise HTTPException(status_code=400, detail="method must be one of GET, POST, PUT, PATCH, DELETE")
    entry = tokens.read().get(persona, {}).get(request.name)
    if not entry:
        raise HTTPException(status_code=404, detail="no such token")
    target = urlsplit(request.url)
    if target.scheme != "https" or target.hostname not in entry["hosts"]:
        raise HTTPException(status_code=403, detail="this token may not be sent there")
    token = keys.unlock(entry["sealed"], bound_to=f"{persona}|{request.name}")
    headers = {k: v for k, v in request.headers.items() if k.lower() != request.token_header.lower()}
    headers[request.token_header] = request.token_format.replace("{token}", token)
    try:
        answer = httpx.request(request.method.upper(), request.url, headers=headers, json=request.body, timeout=30)
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail=f"the call failed: {type(error).__name__}") from error
    text = answer.text[:_USE_BODY_LIMIT]
    try:
        body: Any = json.loads(text) if text and len(answer.text) <= _USE_BODY_LIMIT else text
    except ValueError:
        body = text
    return {"status": answer.status_code, "body": body, "truncated": len(answer.text) > _USE_BODY_LIMIT}


class SignRequest(BaseModel):
    persona: str
    payload: dict


@app.post("/sign", dependencies=[Depends(api_only)])
def sign(request: SignRequest):
    """Sign a receipt with the vault's key. Only code running in here can produce this signature."""
    persona = _persona(request.persona)
    if persona in wipes.read():
        raise HTTPException(status_code=410, detail="this persona was switched off")
    return {"persona": persona, "signed_at": now(), **keys.sign({"persona": persona, **request.payload})}


class Rules(BaseModel):
    # The most one action may spend, in micro CCD. Zero: the persona may not pay at all.
    max_spend_micro_ccd: int = Field(default=0, ge=0)
    # Apps the persona may act in. Empty: none.
    allowed_apps: list[str] = []
    # Kinds of action that always wait for the owner, whatever else the rules say.
    needs_approval: list[str] = []


@app.put("/rules/{persona}", dependencies=[Depends(api_only)])
def put_rules(persona: str, body: Rules):
    persona = _persona(persona)
    entry = {**body.model_dump(), "set_at": now()}
    rules.change(lambda data: data.__setitem__(persona, entry))
    return {"persona": persona, **entry}


@app.get("/rules/{persona}", dependencies=[Depends(api_only)])
def get_rules(persona: str):
    persona = _persona(persona)
    entry = rules.read().get(persona)
    if not entry:
        raise HTTPException(status_code=404, detail="no rules set")
    return {"persona": persona, **entry}


class Action(BaseModel):
    kind: str = Field(min_length=1, max_length=64)
    app: str = ""
    amount_micro_ccd: int = Field(default=0, ge=0)
    to: str = ""


class DecideRequest(BaseModel):
    persona: str
    action: Action


@app.post("/decide", dependencies=[Depends(api_only)])
def decide(request: DecideRequest):
    """
    The rule engine. The model proposes; this decides, and the decision is signed so the receipt
    shows which rule spoke. Text inside an email cannot change these rules: they are not a prompt.
    """
    persona = _persona(request.persona)
    action = request.action
    if persona in wipes.read():
        verdict, rule = "deny", "the persona was switched off"
    else:
        current = rules.read().get(persona)
        if not current:
            verdict, rule = "deny", "no rules were set, so nothing is allowed"
        elif action.kind in current["needs_approval"]:
            verdict, rule = "approve", f"'{action.kind}' always waits for you"
        elif action.app and action.app not in current["allowed_apps"]:
            verdict, rule = "deny", f"the persona may not act in {action.app}"
        elif action.amount_micro_ccd > current["max_spend_micro_ccd"]:
            verdict, rule = "deny", f"over the spend limit of {current['max_spend_micro_ccd']} micro CCD"
        else:
            verdict, rule = "allow", "within your rules"
    decision = {"persona": persona, "action": action.model_dump(), "decision": verdict, "rule": rule, "at": now()}
    return {**decision, **keys.sign(decision)}


class WipeRequest(BaseModel):
    persona: str
    reason: str = Field(min_length=1, max_length=256)


@app.post("/wipe", dependencies=[Depends(api_only)])
def wipe(request: WipeRequest):
    """
    The off switch, vault half. Tokens and rules go; the persona can neither act nor sign again.
    The API calls this once Concordium shows the owner revoked the persona, or the owner pressed stop.
    """
    persona = _persona(request.persona)
    gone = tokens.change(lambda data: len(data.pop(persona, {}) or {}))
    rules.change(lambda data: data.pop(persona, None))
    receipt = {"persona": persona, "event": "wiped", "tokens_wiped": gone, "reason": request.reason, "at": now()}
    signed = {**receipt, **keys.sign(receipt)}
    wipes.change(lambda data: data.__setitem__(persona, signed))
    log.info("wiped persona %s: %d tokens", persona, gone)
    return signed


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="info")
