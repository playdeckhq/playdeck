"""
The sealed vault: the part of a persona that nobody at Playdeck can read.

It runs inside a confidential VM (Intel TDX, through dstack on Phala Cloud). What it holds and does:

  keys        a signing key and a sealing key, derived inside the VM from the app's identity; they
              never exist outside it, and the same code on the same app gets the same keys back
  tokens      app tokens are sealed with that key and used from here; they are never returned
  receipts    anything the persona decides is signed in here, so a receipt proves it came from this code
  rules       the owner's rules (spend limit, apps, what needs a nod) are enforced here, not in a prompt
  memory      the persona's memory is sealed and opened here with a key of its own that never leaves
  wallet      the persona's Concordium testnet account key; a transfer is signed only for a spend the
              owner approved with a passkey, for the exact payee and amount they saw, and only once
  off switch  a wipe deletes the persona's tokens, rules and wallet; after it the persona cannot act

The whole program is this one file. It is placed in the compose file that defines the VM, so its
hash is part of the measurement in the hardware attestation: whoever checks the quote knows which
code holds their tokens. docs/HOSTING.md, "The vault", has the operating notes.

Routes anyone may call:
  GET /health, GET /identity, GET /attestation?nonce=<hex>, GET /info
Routes only the persona API may call (header X-Vault-Key):
  POST /seal, GET /sealed/{persona}, POST /use, POST /sign, PUT /rules/{persona}, GET /rules/{persona},
  POST /decide, POST /wipe, POST /memory/seal, POST /memory/open, GET /wallet/{persona}, POST /wallet/bind,
  POST /wallet/import, POST /wallet/passkey, POST /wallet/limits, POST /wallet/sign, POST /wallet/agent-wallet-sign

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
import struct
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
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
# A sealed memory starts with this byte, so a later format can be told apart from this one.
_MEMORY_FORMAT = 1
# Memory notes are text. A megabyte is far above one, and keeps one call from filling the VM's memory.
_MEMORY_LIMIT = 1024 * 1024
# The one network the persona's wallet pays on in this build, as CAIP-2 names it (genesis hash prefix).
CONCORDIUM_TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27"
# A passkey per device the owner approves from; more than this is not one person's devices.
_MAX_PASSKEYS = 10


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
        # Roots for the per-persona keys below. Each persona's key is derived again on use and not kept.
        self._memory_root = self._derive(root, b"memory")
        self._wallet_root = self._derive(root, b"wallet")
        self.public_hex = self.signer.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        ).hex()

    @staticmethod
    def _derive(root: bytes, purpose: bytes) -> bytes:
        return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=b"playdeck-vault/" + purpose).derive(root)

    def memory_key(self, persona: str) -> bytes:
        """The AES-256 key for one persona's memory. It never leaves this process."""
        return self._derive(self._memory_root, b"memory/" + persona.encode())

    def wallet_key(self, persona: str) -> Ed25519PrivateKey:
        """One persona's Concordium account key, as derived here. The owner puts its public half on the account."""
        return Ed25519PrivateKey.from_private_bytes(self._derive(self._wallet_root, b"wallet/" + persona.encode()))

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
wallets = Store(DATA_DIR / "wallets.json")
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
    The off switch, vault half. Tokens, rules and the wallet go; the persona can neither act, pay, open its
    memory nor sign again.
    The API calls this once Concordium shows the owner revoked the persona, or the owner pressed stop.
    """
    persona = _persona(request.persona)
    gone = tokens.change(lambda data: len(data.pop(persona, {}) or {}))
    rules.change(lambda data: data.pop(persona, None))
    wallets.change(lambda data: data.pop(persona, None))
    receipt = {"persona": persona, "event": "wiped", "tokens_wiped": gone, "reason": request.reason, "at": now()}
    signed = {**receipt, **keys.sign(receipt)}
    wipes.change(lambda data: data.__setitem__(persona, signed))
    log.info("wiped persona %s: %d tokens", persona, gone)
    return signed


# ---------------------------------------------------------------- memory


class MemoryRequest(BaseModel):
    persona: str
    # Standard base64. Sealed or plain, the bytes are the API's; the vault only locks and unlocks them.
    data: str = Field(min_length=1, max_length=(_MEMORY_LIMIT * 4) // 3 + 64)


def _memory_aad(persona: str) -> bytes:
    # Binds a sealed memory to its persona: one persona's sealed bytes do not open as another's.
    return b"playdeck-memory|" + persona.encode()


def _decoded(data: str) -> bytes:
    try:
        return base64.b64decode(data, validate=True)
    except ValueError as error:
        raise HTTPException(status_code=400, detail="data must be base64") from error


def _awake(persona: str) -> None:
    if persona in wipes.read():
        raise HTTPException(status_code=410, detail="this persona was switched off")


@app.post("/memory/seal", dependencies=[Depends(api_only)])
def memory_seal(request: MemoryRequest):
    """Seal memory with the persona's own key. The key is derived here on each call and never returned."""
    persona = _persona(request.persona)
    _awake(persona)
    plain = _decoded(request.data)
    if len(plain) > _MEMORY_LIMIT:
        raise HTTPException(status_code=413, detail="memory is sealed in pieces of at most 1 MiB")
    nonce = os.urandom(_NONCE_BYTES)
    sealed = bytes([_MEMORY_FORMAT]) + nonce + AESGCM(keys.memory_key(persona)).encrypt(nonce, plain, _memory_aad(persona))
    return {"persona": persona, "data": base64.b64encode(sealed).decode()}


@app.post("/memory/open", dependencies=[Depends(api_only)])
def memory_open(request: MemoryRequest):
    """Open memory this vault sealed for this persona. After a wipe it opens no more."""
    persona = _persona(request.persona)
    _awake(persona)
    sealed = _decoded(request.data)
    if len(sealed) <= 1 + _NONCE_BYTES or sealed[0] != _MEMORY_FORMAT:
        raise HTTPException(status_code=400, detail="that is not memory this vault sealed")
    try:
        plain = AESGCM(keys.memory_key(persona)).decrypt(sealed[1 : 1 + _NONCE_BYTES], sealed[1 + _NONCE_BYTES :], _memory_aad(persona))
    except InvalidTag as error:
        raise HTTPException(status_code=422, detail="that memory does not open with this persona's key") from error
    return {"persona": persona, "data": base64.b64encode(plain).decode()}


# ---------------------------------------------------------------- wallet: Concordium addresses and transfers


_BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
# A Concordium account address is base58check of a version byte (1), the 32 address bytes and a 4-byte checksum.
_ADDRESS_VERSION = 1
_ADDRESS_BYTES = 1 + 32 + 4


def address_bytes(address: str) -> bytes:
    """The 32 bytes of a Concordium account address. ValueError when it is not one."""
    number = 0
    for char in address:
        digit = _BASE58.find(char)
        if digit < 0:
            raise ValueError("not a base58 address")
        number = number * 58 + digit
    try:
        raw = number.to_bytes(_ADDRESS_BYTES, "big")
    except OverflowError as error:
        raise ValueError("too long for an account address") from error
    body, checksum = raw[:-4], raw[-4:]
    if body[0] != _ADDRESS_VERSION or hashlib.sha256(hashlib.sha256(body).digest()).digest()[:4] != checksum:
        raise ValueError("the checksum does not hold")
    return body[1:]


def address_text(raw: bytes) -> str:
    body = bytes([_ADDRESS_VERSION]) + raw
    number = int.from_bytes(body + hashlib.sha256(hashlib.sha256(body).digest()).digest()[:4], "big")
    out = ""
    while number:
        number, digit = divmod(number, 58)
        out = _BASE58[digit] + out
    return out


# The layout below is Concordium's version 1 (sponsored) account transaction, as @concordium/web-sdk 12 writes and
# signs it (transactions/AccountTransactionV1.js). services/gateway/test/vault-transfer.test.ts checks a transfer
# made here against the SDK, so a drift shows up as a failing test, not a refused payment.
_TRANSFER_WITH_MEMO_TAG = 22
# Energy: 100 per signature (sender and sponsor), 1 per byte of header and payload, 300 for the transfer itself.
_ENERGY_PER_SIGNATURE = 100
_TRANSFER_WITH_MEMO_ENERGY = 300
_V0_HEADER_BYTES = 32 + 8 + 8 + 4 + 8
_HEADER_HAS_SPONSOR = 0x0001
# Prefixed to what is hashed for a signature, so a transaction signature can never pass as some other message's.
_SIGN_PREFIX = bytes(31) + b"\x01"
# A memo is at most 256 bytes on chain.
_MAX_MEMO_BYTES = 256


def _cbor_text(text: str) -> bytes:
    # A memo is CBOR so explorers and wallets show it as text: major type 3, with a one-byte length from 24 up.
    data = text.encode()
    if len(data) > 255:
        raise ValueError("memo text too long")
    return (bytes([0x60 + len(data)]) if len(data) < 24 else bytes([0x78, len(data)])) + data


# Protocol-level tokens (PLT) this wallet pays in, with their decimals. EUDemo is a test euro token on Concordium
# testnet, read from the node on 22 Nov 2026 (getTokenInfo): 6 decimals, allow list kept by its issuer. A wrong
# decimals value here fails safe: the facilitator compares the transfer's decimals with the chain's and refuses.
TOKENS = {"EUDemo": 6}
# The token update transaction (AccountTransactionType.TokenUpdate) and its energy: 300 for any token update and 100
# per transfer operation (web-sdk 12, accountTransactions.js TokenUpdateHandler.getBaseEnergyCost).
_TOKEN_UPDATE_TAG = 27
_TOKEN_TRANSFER_ENERGY = 300 + 100
# CBOR tags of a PLT transfer (CIS-7 / PLT token operations, as web-sdk 12 plt/ encodes them): 4 a decimal fraction,
# 24 an encoded CBOR item (the memo), 40307 a tagged account address, 40305 its coin info, 919 Concordium's coin type.
_CBOR_DECIMAL_FRACTION = 4
_CBOR_ENCODED_ITEM = 24
_CBOR_TAGGED_ADDRESS = 40307
_CBOR_COIN_INFO = 40305
_CONCORDIUM_COIN_TYPE = 919


def _cbor_head(major: int, value: int) -> bytes:
    # A CBOR item head in its shortest form: below 24 in the first byte, then 1, 2, 4 or 8 bytes after it.
    if value < 24:
        return bytes([major << 5 | value])
    for extra, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
        if value < 1 << (8 * size):
            return bytes([major << 5 | extra]) + value.to_bytes(size, "big")
    raise ValueError("too large for CBOR")


def _cbor_key(text: str) -> bytes:
    return _cbor_head(3, len(text.encode())) + text.encode()


def token_transfer_operations(*, to: str, amount: int, decimals: int, memo: bytes) -> bytes:
    """
    The CBOR list of one PLT transfer, byte for byte as web-sdk 12 writes it: map keys in canonical order (shorter
    first: memo, amount, recipient), the amount as a decimal fraction, the payee as a tagged Concordium address.
    """
    recipient = (
        _cbor_head(6, _CBOR_TAGGED_ADDRESS)
        + _cbor_head(5, 2)
        + _cbor_head(0, 1)
        + _cbor_head(6, _CBOR_COIN_INFO)
        + _cbor_head(5, 1)
        + _cbor_head(0, 1)
        + _cbor_head(0, _CONCORDIUM_COIN_TYPE)
        + _cbor_head(0, 3)
        + _cbor_head(2, 32)
        + address_bytes(to)
    )
    transfer = (
        _cbor_head(5, 3)
        + _cbor_key("memo")
        + _cbor_head(6, _CBOR_ENCODED_ITEM)
        + _cbor_head(2, len(memo))
        + memo
        + _cbor_key("amount")
        + _cbor_head(6, _CBOR_DECIMAL_FRACTION)
        + _cbor_head(4, 2)
        + _cbor_head(1, decimals - 1)
        + _cbor_head(0, amount)
        + _cbor_key("recipient")
        + recipient
    )
    return _cbor_head(4, 1) + _cbor_head(5, 1) + _cbor_key("transfer") + transfer


def _sponsored(*, sender: str, sponsor: str, nonce: int, expiry: int, payload: bytes, execution_energy: int) -> bytes:
    """The digest the sender signs for a version 1 transaction whose fee the sponsor pays."""
    energy = _ENERGY_PER_SIGNATURE * 2 + 2 + _V0_HEADER_BYTES + 32 + len(payload) + execution_energy
    header = (
        struct.pack(">H", _HEADER_HAS_SPONSOR)
        + address_bytes(sender)
        + struct.pack(">QQIQ", nonce, energy, len(payload), expiry)
        + address_bytes(sponsor)
    )
    return hashlib.sha256(_SIGN_PREFIX + header + payload).digest()


def _unsigned_header(*, sender: str, sponsor: str, nonce: int, expiry: int, execution_energy: int) -> dict:
    return {
        "sender": sender,
        "nonce": nonce,
        "expiry": expiry,
        "executionEnergyAmount": execution_energy,
        "numSignatures": 1,
        "sponsor": {"account": sponsor, "numSignatures": 1},
    }


def sponsored_token_transfer(*, sender: str, to: str, token: str, amount: int, memo: bytes, nonce: int, expiry: int, sponsor: str) -> tuple[bytes, dict]:
    """A PLT transfer with a memo whose fee the sponsor pays, in the same two forms as sponsored_transfer."""
    if token not in TOKENS:
        raise ValueError("not a token this wallet pays in")
    if len(memo) > _MAX_MEMO_BYTES:
        raise ValueError("memo too long")
    operations = token_transfer_operations(to=to, amount=amount, decimals=TOKENS[token], memo=memo)
    payload = bytes([_TOKEN_UPDATE_TAG, len(token.encode())]) + token.encode() + struct.pack(">I", len(operations)) + operations
    digest = _sponsored(sender=sender, sponsor=sponsor, nonce=nonce, expiry=expiry, payload=payload, execution_energy=_TOKEN_TRANSFER_ENERGY)
    unsigned = {
        "version": 1,
        "header": _unsigned_header(sender=sender, sponsor=sponsor, nonce=nonce, expiry=expiry, execution_energy=_TOKEN_TRANSFER_ENERGY),
        "payload": {"type": "tokenUpdate", "tokenId": token, "operations": operations.hex()},
    }
    return digest, unsigned


def sponsored_transfer(*, sender: str, to: str, micro_ccd: int, memo: bytes, nonce: int, expiry: int, sponsor: str) -> tuple[bytes, dict]:
    """
    A CCD transfer with a memo whose fee the sponsor pays. Returns the digest the sender signs and the
    transaction in the JSON form the x402 Concordium scheme sends (Transaction.toJSON, bigints as numbers).
    """
    if len(memo) > _MAX_MEMO_BYTES:
        raise ValueError("memo too long")
    payload = (
        bytes([_TRANSFER_WITH_MEMO_TAG])
        + address_bytes(to)
        + struct.pack(">H", len(memo))
        + memo
        + struct.pack(">Q", micro_ccd)
    )
    digest = _sponsored(sender=sender, sponsor=sponsor, nonce=nonce, expiry=expiry, payload=payload, execution_energy=_TRANSFER_WITH_MEMO_ENERGY)
    unsigned = {
        "version": 1,
        "header": _unsigned_header(sender=sender, sponsor=sponsor, nonce=nonce, expiry=expiry, execution_energy=_TRANSFER_WITH_MEMO_ENERGY),
        "payload": {
            "type": "transferWithMemo",
            "toAddress": to,
            "memo": (struct.pack(">H", len(memo)) + memo).hex(),
            "amount": str(micro_ccd),
        },
    }
    return digest, unsigned


# ---------------------------------------------------------------- wallet: passkey approvals


def _b64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# WebAuthn authenticator flags: the user was present (UP) and verified with a fingerprint, face or PIN (UV).
_FLAG_UP = 0x01
_FLAG_UV = 0x04


class Assertion(BaseModel):
    """What navigator.credentials.get() returned, as base64url text, exactly as the browser made it."""

    credential_id: str = Field(min_length=1, max_length=1024)
    client_data_json: str = Field(min_length=1, max_length=4096)
    authenticator_data: str = Field(min_length=1, max_length=4096)
    signature: str = Field(min_length=1, max_length=2048)


def check_assertion(passkeys: dict, challenge: bytes, assertion: Assertion) -> None:
    """
    The owner's passkey signed this challenge on a device they verified on. Raises 403 otherwise.

    The API checks the same assertion with a WebAuthn library first. It is checked again here because the
    API is the party this vault does not have to trust: without the owner's device there is no signature.
    """
    entry = passkeys.get(assertion.credential_id)
    if not entry:
        raise HTTPException(status_code=403, detail="that passkey is not one the owner added")
    try:
        client_raw = _b64url(assertion.client_data_json)
        client = json.loads(client_raw)
        auth = _b64url(assertion.authenticator_data)
        signature = _b64url(assertion.signature)
        given_challenge = _b64url(str(client.get("challenge", "")))
    except ValueError as error:
        raise HTTPException(status_code=400, detail="the passkey answer is not readable") from error
    if client.get("type") != "webauthn.get" or not hmac.compare_digest(given_challenge, challenge):
        raise HTTPException(status_code=403, detail="the passkey signed something other than this spend")
    if client.get("origin") not in entry["origins"]:
        raise HTTPException(status_code=403, detail="the passkey was used on a site other than Playdeck")
    if len(auth) < 37 or auth[:32] != hashlib.sha256(entry["rp_id"].encode()).digest():
        raise HTTPException(status_code=403, detail="the passkey belongs to another site")
    if auth[32] & (_FLAG_UP | _FLAG_UV) != (_FLAG_UP | _FLAG_UV):
        raise HTTPException(status_code=403, detail="the device did not verify the owner")
    signed = auth + hashlib.sha256(client_raw).digest()
    public = serialization.load_der_public_key(base64.b64decode(entry["public_key"]))
    try:
        if isinstance(public, ec.EllipticCurvePublicKey):
            public.verify(signature, signed, ec.ECDSA(hashes.SHA256()))
        elif isinstance(public, Ed25519PublicKey):
            public.verify(signature, signed)
        elif isinstance(public, rsa.RSAPublicKey):
            public.verify(signature, signed, padding.PKCS1v15(), hashes.SHA256())
        else:
            raise HTTPException(status_code=403, detail="that kind of passkey is not taken")
    except InvalidSignature as error:
        raise HTTPException(status_code=403, detail="the passkey signature does not check") from error


# ---------------------------------------------------------------- wallet: routes


def _wallet(persona: str) -> dict:
    return wallets.read().get(persona) or {}


def _signing_key(persona: str, wallet: dict) -> Ed25519PrivateKey:
    if wallet.get("imported"):
        return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(keys.unlock(wallet["imported"], bound_to=f"{persona}|wallet")))
    return keys.wallet_key(persona)


def _raw_public(key: Ed25519PrivateKey) -> str:
    return key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()


def _address(value: str, what: str) -> str:
    try:
        address_bytes(value)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=f"{what} is not a Concordium account address") from error
    return value


@app.get("/wallet/{persona}", dependencies=[Depends(api_only)])
def wallet(persona: str):
    """The persona's account and the public half of its key. Nothing here is secret."""
    persona = _persona(persona)
    entry = _wallet(persona)
    return {
        "persona": persona,
        "account": entry.get("account"),
        "public_key": _raw_public(_signing_key(persona, entry)),
        "key_source": "imported" if entry.get("imported") else "derived",
        "network": CONCORDIUM_TESTNET,
        "no_tap_micro_ccd": int(entry.get("no_tap_micro_ccd", 0)),
        "token_limits": entry.get("token_limits") or {},
        "passkeys": [{"credential_id": cid, "rp_id": p["rp_id"], "added_at": p["added_at"]} for cid, p in (entry.get("passkeys") or {}).items()],
        "spends": len(entry.get("spent") or {}),
    }


class BindRequest(BaseModel):
    persona: str
    account: str = Field(min_length=40, max_length=60)


@app.post("/wallet/bind", dependencies=[Depends(api_only)])
def wallet_bind(request: BindRequest):
    """
    Name the testnet account whose key is the one derived here. Naming the wrong account gives nothing:
    the chain takes a transfer only with that account's own keys.
    """
    persona = _persona(request.persona)
    _awake(persona)
    account = _address(request.account, "account")

    def bind(data: dict) -> None:
        entry = data.setdefault(persona, {})
        entry["account"] = account
        entry.pop("imported", None)

    wallets.change(bind)
    return wallet(persona)


class ImportRequest(BaseModel):
    persona: str
    account: str = Field(min_length=40, max_length=60)
    # 64 hex characters. The length bounds stand in for an end anchor: the source rides in the compose file, where a
    # dollar sign would be read as a variable.
    sign_key: str = Field(pattern=r"^[0-9a-fA-F]{64}", min_length=64, max_length=64)
    verify_key: str = Field(pattern=r"^[0-9a-fA-F]{64}", min_length=64, max_length=64)


@app.post("/wallet/import", dependencies=[Depends(api_only)])
def wallet_import(request: ImportRequest):
    """
    Keep the key of a testnet account the owner made in their own wallet. It is sealed like a token, used
    only by /wallet/sign and never returned.
    """
    persona = _persona(request.persona)
    _awake(persona)
    account = _address(request.account, "account")
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(request.sign_key))
    # A key that does not give the public key the wallet export names is a paste gone wrong.
    if _raw_public(key) != request.verify_key.lower():
        raise HTTPException(status_code=400, detail="the sign key does not belong to the verify key")
    sealed = keys.lock(request.sign_key.lower(), bound_to=f"{persona}|wallet")

    def keep(data: dict) -> None:
        entry = data.setdefault(persona, {})
        entry["account"] = account
        entry["imported"] = sealed

    wallets.change(keep)
    return wallet(persona)


class PasskeyRequest(BaseModel):
    persona: str
    credential_id: str = Field(min_length=1, max_length=1024)
    # The passkey's public key as DER SubjectPublicKeyInfo, standard base64.
    public_key: str = Field(min_length=1, max_length=2048)
    rp_id: str = Field(min_length=1, max_length=253)
    origins: list[str] = Field(min_length=1, max_length=8)


@app.post("/wallet/passkey", dependencies=[Depends(api_only)])
def wallet_passkey(request: PasskeyRequest):
    """Add a device the owner approves spends from. The API registered it with the browser first."""
    persona = _persona(request.persona)
    _awake(persona)
    try:
        serialization.load_der_public_key(base64.b64decode(request.public_key))
    except ValueError as error:
        raise HTTPException(status_code=400, detail="public_key is not a DER public key") from error

    def add(data: dict) -> None:
        passkeys = data.setdefault(persona, {}).setdefault("passkeys", {})
        if request.credential_id not in passkeys and len(passkeys) >= _MAX_PASSKEYS:
            raise HTTPException(status_code=409, detail=f"at most {_MAX_PASSKEYS} passkeys")
        passkeys[request.credential_id] = {
            "public_key": request.public_key,
            "rp_id": request.rp_id,
            "origins": sorted(set(request.origins)),
            "added_at": now(),
        }

    wallets.change(add)
    return wallet(persona)


class TokenLimits(BaseModel):
    # A spend at or below this, in the token's smallest unit, may be signed without a passkey tap.
    no_tap: int = Field(default=0, ge=0)
    # The most one spend may be, in the token's smallest unit: the owner's largest active budget in that token.
    # Zero: nothing is paid in it.
    max_spend: int = Field(default=0, ge=0)


class LimitsRequest(BaseModel):
    persona: str
    # A spend at or below this may be signed without a passkey tap. Zero: every spend needs one.
    no_tap_micro_ccd: int = Field(default=0, ge=0)
    # The same, and a ceiling, for each token in TOKENS. A token left out pays nothing.
    tokens: dict[str, TokenLimits] = {}


@app.post("/wallet/limits", dependencies=[Depends(api_only)])
def wallet_limits(request: LimitsRequest):
    persona = _persona(request.persona)
    _awake(persona)
    unknown = sorted(set(request.tokens) - set(TOKENS))
    if unknown:
        raise HTTPException(status_code=400, detail=f"this wallet pays in no token named {unknown[0]}")

    def set_limits(data: dict) -> None:
        entry = data.setdefault(persona, {})
        entry["no_tap_micro_ccd"] = request.no_tap_micro_ccd
        entry["token_limits"] = {name: limits.model_dump() for name, limits in request.tokens.items()}

    wallets.change(set_limits)
    return wallet(persona)


class TransferTerms(BaseModel):
    """What the seller's facilitator sets: who sponsors the fee, the account's next nonce, when it expires."""

    sponsor: str = Field(min_length=40, max_length=60)
    nonce: int = Field(ge=1)
    expiry: int = Field(ge=1)


class WalletSignRequest(BaseModel):
    persona: str
    spend_id: str = Field(min_length=1, max_length=64)
    # sha256 of the canonical spend request, in hex: what the owner's passkey signed.
    spend_hash: str = Field(pattern=r"^[0-9a-f]{64}", min_length=64, max_length=64)
    request: dict
    assertion: Assertion | None = None
    # The hash of the receipt that records the approval. It goes on chain in the memo.
    receipt_hash: str = Field(pattern=r"^[0-9a-f]{64}", min_length=64, max_length=64)
    transfer: TransferTerms


# The longest a payment may wait for its facilitator, as the x402 Concordium facilitator allows it.
_MAX_TRANSFER_SECONDS = 600


@app.post("/wallet/sign", dependencies=[Depends(api_only)])
def wallet_sign(request: WalletSignRequest):
    """
    Sign one transfer from the persona's account, in CCD or EUDemo, for one spend the owner approved.

    The payee, amount and unit come from the spend request the passkey signed, never from the caller. The spend is
    used up here, so the same approval cannot pay twice. The vault's own limits apply on top: for CCD the rules'
    spend limit and the no-tap limit, for EUDemo its own ceiling and no-tap limit from /wallet/limits.
    """
    persona = _persona(request.persona)
    _awake(persona)
    spend = request.request
    if hashlib.sha256(canonical(spend)).hexdigest() != request.spend_hash:
        raise HTTPException(status_code=400, detail="the spend request does not match its hash")
    if spend.get("persona") != persona or spend.get("id") != request.spend_id:
        raise HTTPException(status_code=403, detail="that spend is not this persona's")
    asset = spend.get("asset")
    if (asset != "CCD" and asset not in TOKENS) or spend.get("network") != CONCORDIUM_TESTNET:
        raise HTTPException(status_code=403, detail="this wallet pays CCD or EUDemo on testnet only")
    amount_text = str(spend.get("amount_micro_ccd", ""))
    if not amount_text.isdigit() or int(amount_text) <= 0:
        raise HTTPException(status_code=400, detail="the spend has no amount")
    amount = int(amount_text)
    payee = _address(str(spend.get("payee", "")), "payee")
    sponsor = _address(request.transfer.sponsor, "sponsor")
    try:
        expires = datetime.fromisoformat(str(spend.get("expires_at", "")))
    except ValueError as error:
        raise HTTPException(status_code=400, detail="the spend has no expiry") from error
    moment = datetime.now(timezone.utc)
    if expires <= moment:
        raise HTTPException(status_code=410, detail="the approval for this spend has expired")
    seconds = int(moment.timestamp())
    if not seconds < request.transfer.expiry <= seconds + _MAX_TRANSFER_SECONDS:
        raise HTTPException(status_code=400, detail="the transfer must expire within ten minutes")

    entry = _wallet(persona)
    if asset == "CCD":
        current = rules.read().get(persona)
        if not current:
            raise HTTPException(status_code=403, detail="no rules were set, so nothing may be paid")
        if amount > current["max_spend_micro_ccd"]:
            raise HTTPException(status_code=403, detail=f"over the spend limit of {current['max_spend_micro_ccd']} micro CCD")
        no_tap = int(entry.get("no_tap_micro_ccd", 0))
    else:
        limits = (entry.get("token_limits") or {}).get(asset) or {}
        if amount > int(limits.get("max_spend", 0)):
            raise HTTPException(status_code=403, detail=f"over the largest {asset} budget, {int(limits.get('max_spend', 0))} in its smallest unit")
        no_tap = int(limits.get("no_tap", 0))
    account = entry.get("account")
    if not account:
        raise HTTPException(status_code=409, detail="the persona has no account yet")
    if sponsor == account:
        raise HTTPException(status_code=400, detail="the persona cannot sponsor its own payment")
    if request.assertion is not None:
        check_assertion(entry.get("passkeys") or {}, bytes.fromhex(request.spend_hash), request.assertion)
    elif amount > no_tap:
        raise HTTPException(status_code=403, detail="this spend needs the owner's passkey")

    memo = _cbor_text(f"playdeck receipt {request.receipt_hash}")
    terms = {"sender": account, "to": payee, "memo": memo, "nonce": request.transfer.nonce, "expiry": request.transfer.expiry, "sponsor": sponsor}
    if asset == "CCD":
        digest, unsigned = sponsored_transfer(micro_ccd=amount, **terms)
    else:
        digest, unsigned = sponsored_token_transfer(token=asset, amount=amount, **terms)

    def use_up(data: dict) -> None:
        spent = data.setdefault(persona, {}).setdefault("spent", {})
        if request.spend_hash in spent:
            raise HTTPException(status_code=409, detail="this spend was already signed")
        spent[request.spend_hash] = {"spend_id": request.spend_id, "asset": asset, "amount": amount, "at": now()}

    wallets.change(use_up)
    signature = _signing_key(persona, entry).sign(digest).hex()
    record = {
        "persona": persona,
        "event": "spend_signed",
        "spend_id": request.spend_id,
        "spend_hash": request.spend_hash,
        "account": account,
        "payee": payee,
        "asset": asset,
        # In the asset's smallest unit: micro CCD, or a millionth of an EUDemo.
        "amount": amount,
        "approved_by": request.assertion.credential_id if request.assertion else None,
        "receipt_hash": request.receipt_hash,
        # The memo as it goes on chain, CBOR text: a token transfer carries it inside its operations, not as a field.
        "memo": memo.hex(),
        "at": now(),
    }
    return {
        **record,
        "signed_transaction": {**unsigned, "signatures": {"sender": {"0": {"0": signature}}}},
        "proof": keys.sign(record),
    }


# ---------------------------------------------------------------- wallet: CIS-8004 agentWallet proof

# The CIS-8004 setAgentWallet signed message (CIS-8004 spec, "setAgentWallet signed message"): the domain tag (26
# ASCII bytes), token id (u64 LE), owner (32), new wallet (32), wallet-set nonce (u64 LE), deadline (u64 LE, ms),
# registry contract address (index u64 LE, subindex u64 LE) and the chain's genesis hash (32): 162 bytes in all.
# The new wallet signs it with plain ed25519, no message prefix. A transaction is signed over a 32-byte hash, so
# a signature over exactly this shape can never be replayed as one.
_AGENT_WALLET_TAG = b"CIS-8004/v1/setAgentWallet"
_AGENT_WALLET_MESSAGE = struct.Struct("<26sQ32s32sQQQQ32s")
# The Concordium Agent Registry (CIS-8004) on testnet. The persona's account proves itself to no other contract.
_AGENT_REGISTRY = (12802, 0)
# The furthest ahead a proof may be dated. The owner signs the call right after it is made.
_MAX_PROOF_MS = 60 * 60 * 1000


class AgentWalletSignRequest(BaseModel):
    persona: str
    token_id: str = Field(pattern=r"^[0-9]{1,20}", min_length=1, max_length=20)
    owner: str = Field(min_length=40, max_length=60)
    # The 162-byte message as hex. The length bounds stand in for an end anchor, as for ImportRequest.
    message: str = Field(pattern=r"^[0-9a-f]{324}", min_length=324, max_length=324)


@app.post("/wallet/agent-wallet-sign", dependencies=[Depends(api_only)])
def wallet_agent_wallet_sign(request: AgentWalletSignRequest):
    """
    Prove to the Agent Registry that the persona's own account agrees to receive the persona's payments.

    Signs one CIS-8004 setAgentWallet message and nothing else: the tag, the registry, the network, the token and
    the owner must be the ones named, and the new wallet must be this persona's own account. The owner still has to
    send the call from their account; this signature alone changes nothing on chain.
    """
    persona = _persona(request.persona)
    _awake(persona)
    owner = _address(request.owner, "owner")
    account = _wallet(persona).get("account")
    if not account:
        raise HTTPException(status_code=409, detail="the persona has no account yet")
    message = bytes.fromhex(request.message)
    tag, token_id, owner_raw, wallet_raw, nonce, deadline, index, subindex, genesis = _AGENT_WALLET_MESSAGE.unpack(message)
    if tag != _AGENT_WALLET_TAG:
        raise HTTPException(status_code=403, detail="that is not a CIS-8004 setAgentWallet message")
    if (index, subindex) != _AGENT_REGISTRY:
        raise HTTPException(status_code=403, detail="the message is for another contract than the Agent Registry")
    if not genesis.hex().startswith(CONCORDIUM_TESTNET.removeprefix("ccd:")):
        raise HTTPException(status_code=403, detail="the message is for another network than Concordium testnet")
    if str(token_id) != request.token_id:
        raise HTTPException(status_code=403, detail="the message names another agent")
    if owner_raw != address_bytes(owner):
        raise HTTPException(status_code=403, detail="the message names another owner")
    if wallet_raw != address_bytes(account):
        raise HTTPException(status_code=403, detail="the message names another wallet than this persona's account")
    moment_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    if not moment_ms < deadline <= moment_ms + _MAX_PROOF_MS:
        raise HTTPException(status_code=400, detail="the message must expire within the hour")

    key = _signing_key(persona, _wallet(persona))
    record = {
        "persona": persona,
        "event": "agent_wallet_signed",
        "token_id": request.token_id,
        "owner": owner,
        "account": account,
        "wallet_set_nonce": nonce,
        "deadline_ms": deadline,
        "message_hash": hashlib.sha256(message).hexdigest(),
        "at": now(),
    }
    return {**record, "signature": key.sign(message).hex(), "public_key": _raw_public(key), "proof": keys.sign(record)}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="info")
