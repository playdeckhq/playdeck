"""
Encryption for app tokens at rest.

A token that lets a persona act in someone's mail or calendar is written to the database
encrypted, with a key this server holds in its settings (TOKEN_ENCRYPTION_KEY). That protects
the tokens in a copy of the database: a backup, a dump, a look through the database's own
console. It does not protect them from whoever runs this server, who has the key. Keeping
tokens where nobody at Playdeck can read them is the sealed vault's job, and that is not built.

Each value is encrypted with AES-256-GCM and bound to the user, the app and the column it
belongs to. A value moved to another row, by someone who can write to the database but has no
key, does not decrypt there.

With the setting empty nothing is encrypted, as on a developer's machine with no secrets.
"""

from __future__ import annotations

import base64
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import config

# What an encrypted value starts with. Anything else in the column is a token stored before
# encryption was switched on, and is read as it is.
PREFIX = "enc:v1:"

_KEY_BYTES = 32
# The nonce size AES-GCM is specified for. A fresh random one is made for every value.
_NONCE_BYTES = 12


class TokenKeyError(RuntimeError):
    """TOKEN_ENCRYPTION_KEY is set and is not a key."""


class TokenUnreadable(RuntimeError):
    """A stored token cannot be decrypted: wrong key, or the value was changed or moved."""


def _key() -> bytes | None:
    text = (config.TOKEN_ENCRYPTION_KEY or "").strip()
    if not text:
        return None
    try:
        key = bytes.fromhex(text)
    except ValueError as error:
        raise TokenKeyError("TOKEN_ENCRYPTION_KEY is not written in hex. Make one with: openssl rand -hex 32") from error
    if len(key) != _KEY_BYTES:
        raise TokenKeyError("TOKEN_ENCRYPTION_KEY must be 32 bytes, which is 64 hex characters. Make one with: openssl rand -hex 32")
    return key


def enabled() -> bool:
    """True when tokens are encrypted before they are stored. Raises when the key is set and malformed."""
    return _key() is not None


def _bound_to(user_id: str, provider: str, field: str) -> bytes:
    return f"{user_id}|{provider}|{field}".encode()


def encrypt(value: str | None, *, user_id: str, provider: str, field: str) -> str | None:
    """The value as it is stored. Unchanged when there is no key, or nothing to encrypt."""
    key = _key()
    if key is None or value is None or value == "":
        return value
    nonce = os.urandom(_NONCE_BYTES)
    sealed = AESGCM(key).encrypt(nonce, value.encode(), _bound_to(user_id, provider, field))
    return PREFIX + base64.urlsafe_b64encode(nonce + sealed).decode()


def decrypt(stored: str | None, *, user_id: str, provider: str, field: str) -> str | None:
    """The token behind a stored value. A value stored before encryption is returned as it is."""
    if stored is None or not stored.startswith(PREFIX):
        return stored
    key = _key()
    if key is None:
        raise TokenUnreadable("a token is stored encrypted and TOKEN_ENCRYPTION_KEY is not set")
    try:
        raw = base64.urlsafe_b64decode(stored[len(PREFIX):])
        return AESGCM(key).decrypt(raw[:_NONCE_BYTES], raw[_NONCE_BYTES:], _bound_to(user_id, provider, field)).decode()
    except (InvalidTag, ValueError) as error:
        raise TokenUnreadable("a stored token does not decrypt with this key, in this row") from error
