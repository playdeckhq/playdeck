"""
Signing in to an outside MCP server that asks for one, as MCP authorization (revision 2025-11-25) describes it.

An owner adds a server (agent/brought_servers.py). When it answers 401, it is kept only if it says how to sign in:
1. its protected resource metadata (RFC 9728), read from the address its WWW-Authenticate header names or else from
   the well-known addresses, names the server itself as the resource, and an authorization server; a server that
   names no metadata address and publishes none is signed in to at its own origin, as MCP authorization 2025-03-26
   has it, when that origin publishes authorization server metadata;
2. that authorization server's metadata (RFC 8414, or OpenID Connect discovery) carries the issuer it was read for,
   and takes PKCE with S256.
The owner then signs in from the outside-tools page:
3. `start` picks the client Playdeck signs in as (one the owner pasted, one registered before, or one registered now
   under RFC 7591), keeps a PKCE verifier under a single-use state for ten minutes, and returns the address the
   owner's browser goes to;
4. the sign-in server sends the owner's browser to the app's callback page, which hands its answer to `finish` in the
   owner's own Playdeck session. `finish` goes on only for the account that started the sign-in, checks the state
   and the issuer (RFC 9207), exchanges the code with the verifier and the resource (RFC 8707), keeps the tokens
   sealed (services/token_crypto.py) on the server's row, and reads the server's tools.
A call to the server is still made only on the owner's yes (mcp/tools/brought_tools.py). It carries the access token
in its Authorization header, to that server only (`_Bearer`), renewed before it runs out and once on a 401. A sign-in
the server no longer takes asks the owner to sign in again. Signing out, or removing the server, deletes the tokens
and asks the authorization server to revoke them (RFC 7009).

Every address fetched here (metadata, registration, token, revocation) goes through the public-address rules the MCP
server's own address does (brought_servers.request): the checked IP only, no redirect followed, a size cap and a
timeout. Tokens and secrets go into no log line, no API answer and nothing the persona reads.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import re
import secrets
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import quote, urlencode, urlsplit, urlunsplit

import httpx

import config
from agent import brought_servers, receipts
from agent.brought_servers import SIGN_IN_AGAIN, SIGN_IN_NEEDED, SIGNED_IN, BroughtServer, Challenge, McpError
from services import public_address, token_crypto

logger = logging.getLogger(__name__)

_PENDING = "oauth_pending_state"
_PROVIDER_PREFIX = "outside:"
# A started sign-in is good for ten minutes: time enough to sign in, and soon useless to anyone who sees its state.
_STATE_LIFETIME = timedelta(minutes=10)
# An access token this close to running out is renewed before it is sent.
_RENEW_BEFORE_SECONDS = 60
# The longest token lifetime taken from a server (a year), so its number cannot push a date out of range.
_MAX_LIFETIME_SECONDS = 365 * 24 * 3600

_METADATA_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
_TOKEN_TIMEOUT = httpx.Timeout(15.0, connect=5.0)
_REVOKE_TIMEOUT = httpx.Timeout(8.0, connect=4.0)
_MAX_METADATA_BYTES = 64 * 1024
_MAX_TOKEN_BYTES = 64 * 1024
_MAX_REVOKE_BYTES = 16 * 1024

MAX_CLIENT_ID = 512
MAX_CLIENT_SECRET = 1024
_MAX_TOKEN = 8192
_MAX_CODE = 2048
_MAX_SCOPE = 1000
_MAX_SAID = 200

# An access token as RFC 6750 §2.1 writes one (b64token). Nothing else is put in an Authorization header.
_ACCESS_TOKEN = re.compile(r"^[A-Za-z0-9\-._~+/]+=*$")
# Visible ASCII, no space: a refresh token, client id, client secret or code (RFC 6749 Appendix A).
_VISIBLE = re.compile(r"^[\x21-\x7e]+$")
# A state as `start` makes one (secrets.token_urlsafe).
_STATE = re.compile(r"^[A-Za-z0-9_-]{20,128}$")
# One scope token (RFC 6749 §3.3): visible ASCII but '"' and '\'.
_SCOPE_TOKEN = re.compile(r"^[\x21\x23-\x5b\x5d-\x7e]{1,200}$")
# What is taken out of a sign-in server's error text before an owner reads it: anything but printable ASCII.
_NOT_PRINTABLE = re.compile(r"[^\x20-\x7e]")
_SECRET_METHODS = ("client_secret_basic", "client_secret_post")
# The values of a token request that are secrets, kept out of any error text shown to the owner.
_SECRET_FIELDS = ("code", "code_verifier", "refresh_token", "client_secret")

_CANNOT_SEAL = "This server cannot keep a sign-in safe yet, so it does not sign in to outside servers."
_UNMATCHED = "This sign-in does not match one you started, or it took longer than ten minutes. Start it again."
_REMOVED = "[sign-in removed]"


class SignInUnavailable(RuntimeError):
    """This server cannot sign in to outside servers: no key to seal tokens with, or no callback address."""


class SignInConflict(ValueError):
    """What was asked does not fit where the sign-in stands."""


@dataclass(frozen=True)
class Found:
    """How to sign in to one server, read from its metadata and its authorization server's, every check passed."""

    resource: str
    # None for a server signed in to at its own origin, which publishes no protected resource metadata.
    resource_metadata: str | None
    supported_scope: str | None
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    registration_endpoint: str | None
    revocation_endpoint: str | None
    token_auth_methods: list[str] | None
    iss_required: bool

    def as_record(self) -> dict[str, Any]:
        return {
            "resource": self.resource,
            "resource_metadata": self.resource_metadata,
            "issuer": self.issuer,
            "authorization_endpoint": self.authorization_endpoint,
            "token_endpoint": self.token_endpoint,
            "registration_endpoint": self.registration_endpoint,
            "revocation_endpoint": self.revocation_endpoint,
            "token_auth_methods": self.token_auth_methods,
            "iss_required": self.iss_required,
        }


@dataclass(frozen=True)
class Finished:
    """How a sign-in handed back from the callback page ended. `detail` is for the owner and holds no token."""

    is_done: bool
    server_id: str | None
    detail: str


# ── Small parts ──────────────────────────────────────────────────────


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _host_of(url: Any) -> str:
    host = urlsplit(url).hostname if isinstance(url, str) else None
    return host or "the sign-in server"


def _provider(server_id: str) -> str:
    """What a server's sealed values are bound to (token_crypto) and its pending sign-ins are filed under."""
    return f"{_PROVIDER_PREFIX}{server_id}"


def _object(body: bytes) -> dict | None:
    try:
        value = json.loads(body)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _said(answer: dict, hidden: tuple[str, ...] = ()) -> str:
    """What a sign-in server said in an error answer, cleaned for the owner to read, or nothing."""
    text = answer.get("error_description") or answer.get("error")
    if not isinstance(text, str):
        return ""
    # Security: a server can echo what it was sent; a code, verifier, refresh token or secret is not shown back.
    for value in hidden:
        text = text.replace(value, _REMOVED)
    clean = " ".join(_NOT_PRINTABLE.sub(" ", text).split())[:_MAX_SAID]
    return f" ({clean})" if clean else ""


def _scope_ok(scope: Any) -> bool:
    return isinstance(scope, str) and len(scope) <= _MAX_SCOPE and all(_SCOPE_TOKEN.match(part) for part in scope.split(" "))


def callback_address() -> str | None:
    """Where a sign-in server sends the owner back to, or None when it is not set or not an address MCP allows."""
    # Read with a default: the setting is added to config.py apart from this module.
    address = str(getattr(config, "OUTSIDE_TOOLS_REDIRECT_URI", "") or "").strip()
    if not address:
        return None
    parts = urlsplit(address)
    # MCP authorization (Communication Security): a redirect address is https, or http on this machine.
    on_this_machine = parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1", "::1")
    if not (parts.scheme == "https" or on_this_machine) or not parts.hostname or parts.fragment:
        return None
    return address


# ── Finding how to sign in ───────────────────────────────────────────


def _document(url: str, host: str) -> dict | None:
    """The JSON object at a public https address, or None when there is none there. Raises McpError."""
    try:
        status, _headers, body = brought_servers.request(
            "GET", url, headers={"Accept": "application/json"}, body=None, timeout=_METADATA_TIMEOUT, max_bytes=_MAX_METADATA_BYTES
        )
    except McpError as error:
        if error.code == "blocked":
            raise McpError("blocked", f"{host} points its sign-in at an address Playdeck does not reach. {error}") from error
        raise
    return _object(body) if status == 200 else None


def _resource_metadata_addresses(url: str) -> list[str]:
    """Where a server's protected resource metadata may be: the path-inserted address first, then the root (RFC 9728 §3.1)."""
    parts = urlsplit(url)
    root = urlunsplit(("https", parts.netloc, "/.well-known/oauth-protected-resource", "", ""))
    path = "" if parts.path == "/" else parts.path
    if not path and not parts.query:
        return [root]
    return [urlunsplit(("https", parts.netloc, f"/.well-known/oauth-protected-resource{path}", parts.query, "")), root]


def _authorization_server_addresses(issuer: str) -> list[str]:
    """Where an authorization server's metadata may be, in the order MCP authorization gives (RFC 8414 §3.1, OIDC)."""
    parts = urlsplit(issuer)
    origin = f"https://{parts.netloc}"
    path = parts.path.rstrip("/")
    if not path:
        return [f"{origin}/.well-known/oauth-authorization-server", f"{origin}/.well-known/openid-configuration"]
    return [
        f"{origin}/.well-known/oauth-authorization-server{path}",
        f"{origin}/.well-known/openid-configuration{path}",
        f"{origin}{path}/.well-known/openid-configuration",
    ]


def _canonical(url: str) -> str:
    """
    A resource identifier as compared here (RFC 8707 §2, MCP's canonical server URI): https, the host in lower case,
    no default port, no trailing slash. Raises ValueError for anything that is not one.
    """
    parts = urlsplit(url)
    port = parts.port
    if parts.scheme.lower() != "https" or not parts.hostname or parts.username is not None or parts.password is not None or parts.fragment:
        raise ValueError("not a resource identifier")
    host = parts.hostname
    netloc = f"[{host}]" if ":" in host else host
    if port not in (None, 443):
        netloc = f"{netloc}:{port}"
    return urlunsplit(("https", netloc, parts.path.rstrip("/"), parts.query, ""))


def _same_resource(resource: str, url: str) -> bool:
    try:
        return _canonical(resource) == _canonical(url)
    except ValueError:
        return False


def _is_issuer(issuer: str) -> bool:
    """An issuer identifier as RFC 8414 §2 allows one: https, a host, no query and no fragment."""
    if len(issuer) > brought_servers.MAX_URL or issuer != issuer.strip() or "?" in issuer or "#" in issuer:
        return False
    try:
        public_address.checked_url(issuer)
    except public_address.BlockedAddress:
        return False
    return True


def _supported_scope(metadata: dict) -> str | None:
    """Every scope the server's metadata lists (MCP scope selection, when its challenge names none), or None."""
    listed = metadata.get("scopes_supported")
    if not isinstance(listed, list):
        return None
    scope = " ".join(dict.fromkeys(item for item in listed if isinstance(item, str) and _SCOPE_TOKEN.match(item)))
    return scope if scope and len(scope) <= _MAX_SCOPE else None


def _browser_address(value: Any, issuer_host: str) -> str:
    """The authorization endpoint. Only the owner's browser goes there, so it needs https and no fragment (RFC 6749 §3.1)."""
    if not isinstance(value, str) or len(value) > brought_servers.MAX_URL or "#" in value or value != value.strip():
        raise McpError("sign_in_unsupported", f"{issuer_host} names no https address to sign in at.")
    try:
        public_address.checked_url(value)
    except public_address.BlockedAddress as error:
        raise McpError("sign_in_unsupported", f"{issuer_host} names no https address to sign in at.") from error
    return value


def _fetched_address(value: Any, what: str, issuer_host: str, *, required: bool = False) -> str | None:
    """An endpoint this server calls: https on a public address, checked here and again on every request to it."""
    if value is None and not required:
        return None
    if not isinstance(value, str) or len(value) > brought_servers.MAX_URL or "#" in value or value != value.strip():
        raise McpError("sign_in_unsupported", f"{issuer_host} names no {what} address Playdeck can use.")
    try:
        public_address.pinned(value)
    except public_address.BlockedAddress as error:
        raise McpError("blocked", f"{issuer_host} names a {what} address Playdeck does not reach. {error}") from error
    return value


def _authorization_server(issuer: str, host: str) -> dict[str, Any] | None:
    """The endpoints an authorization server's metadata names, every check passed; None when it publishes none."""
    issuer_host = _host_of(issuer)
    for address in _authorization_server_addresses(issuer):
        metadata = _document(address, host)
        if metadata is None:
            continue
        # Security (RFC 8414 §3.3): metadata read for one issuer that names another is how a mix-up attack starts.
        if metadata.get("issuer") != issuer:
            raise McpError("sign_in_unsupported", f"The sign-in server for {host} answers as another issuer than {issuer_host}, so Playdeck does not sign in there.")
        methods = metadata.get("code_challenge_methods_supported")
        # MCP authorization: with no PKCE S256 named, a client must not go on.
        if not isinstance(methods, list) or "S256" not in methods:
            raise McpError("sign_in_unsupported", f"{issuer_host} does not say it protects sign-ins with PKCE (S256), so Playdeck does not sign in there.")
        response_types = metadata.get("response_types_supported")
        if isinstance(response_types, list) and "code" not in response_types:
            raise McpError("sign_in_unsupported", f"{issuer_host} does not offer the sign-in Playdeck uses (an authorization code).")
        auth_methods = metadata.get("token_endpoint_auth_methods_supported")
        return {
            "authorization_endpoint": _browser_address(metadata.get("authorization_endpoint"), issuer_host),
            "token_endpoint": _fetched_address(metadata.get("token_endpoint"), "token", issuer_host, required=True),
            "registration_endpoint": _fetched_address(metadata.get("registration_endpoint"), "registration", issuer_host),
            "revocation_endpoint": _fetched_address(metadata.get("revocation_endpoint"), "revocation", issuer_host),
            "token_auth_methods": [item for item in auth_methods if isinstance(item, str)][:20] if isinstance(auth_methods, list) else None,
            "iss_required": metadata.get("authorization_response_iss_parameter_supported") is True,
        }
    return None


def _found(url: str, host: str, address: str, metadata: dict) -> Found:
    resource = metadata.get("resource")
    # Security (RFC 9728 §3.3, §7.3): metadata naming another resource would have Playdeck sign in for that one.
    if not isinstance(resource, str) or not _same_resource(resource, url):
        raise McpError("sign_in_unsupported", f"{host} publishes sign-in details for another address, so Playdeck does not sign in to it.")
    servers = metadata.get("authorization_servers")
    issuer = servers[0] if isinstance(servers, list) and servers and isinstance(servers[0], str) else None
    if issuer is None or not _is_issuer(issuer):
        raise McpError("sign_in_unsupported", f"{host} names no sign-in server Playdeck can use.")
    endpoints = _authorization_server(issuer, host)
    if endpoints is None:
        raise McpError("sign_in_unsupported", f"{_host_of(issuer)}, where {host} signs in, does not publish how to sign in there.")
    return Found(resource=resource, resource_metadata=address, supported_scope=_supported_scope(metadata), issuer=issuer, **endpoints)


def _found_at_origin(url: str, host: str) -> Found | None:
    """
    How to sign in to a server that is its own authorization server and publishes no protected resource metadata, as
    MCP authorization 2025-03-26 has it (Atlassian's server is one). None when its origin publishes no metadata.
    """
    # Security: only the server's own origin is trusted this way. Another authorization server must be named in
    # protected resource metadata, whose resource is checked.
    issuer = f"https://{urlsplit(url).netloc}"
    if not _is_issuer(issuer):
        return None
    endpoints = _authorization_server(issuer, host)
    if endpoints is None:
        return None
    return Found(resource=url, resource_metadata=None, supported_scope=None, issuer=issuer, **endpoints)


def discover(url: str, challenge: Challenge | None) -> Found:
    """
    How to sign in to the server at `url`, from what it said in refusing a request. Raises McpError: needs_sign_in
    when it publishes no way to sign in, sign_in_unsupported when what it publishes fails a check, blocked when it
    points at an address off the public internet.
    """
    host = urlsplit(url).hostname or url
    named = challenge.resource_metadata if challenge is not None else None
    # MCP authorization: the address the challenge names is the one used; the well-known ones only when it names none.
    for address in [named] if named else _resource_metadata_addresses(url):
        metadata = _document(address, host)
        if metadata is not None:
            return _found(url, host, address, metadata)
    # A metadata address the server named and does not serve is a broken server, not one of the older kind.
    found = None if named else _found_at_origin(url, host)
    if found is not None:
        return found
    raise McpError("needs_sign_in", f"{host} asks for a sign-in and does not say how to sign in to it, so Playdeck cannot use it.")


def record_for_new_server(url: str, challenge: Challenge | None) -> dict:
    """
    How to sign in to a server being added, kept with it until the owner signs in (brought_servers.add). It holds no
    secret. Raises McpError as `discover` does.
    """
    found = discover(url, challenge)
    asked = challenge.scope if challenge is not None else None
    return {
        "status": SIGN_IN_NEEDED,
        **found.as_record(),
        "scope_asked": asked,
        "scope": asked or found.supported_scope,
        "client": None,
        "needs_client": found.registration_endpoint is None,
        "reason": None,
        "flow": None,
    }


# ── Sealed values ────────────────────────────────────────────────────


def _sealed(user_id: str, server_id: str, field: str, value: str) -> str:
    sealed = token_crypto.encrypt(value, user_id=user_id, provider=_provider(server_id), field=field)
    if sealed is None or sealed == value:
        raise SignInUnavailable(_CANNOT_SEAL)
    return sealed


def _opened(user_id: str, server_id: str, field: str, stored: str | None) -> str | None:
    """A sealed value, opened. Raises token_crypto.TokenUnreadable."""
    if stored is None:
        return None
    # Only sealed values are written to these columns. Anything else there was not written by Playdeck.
    if not stored.startswith(token_crypto.PREFIX):
        raise token_crypto.TokenUnreadable("a sign-in column holds a value that is not sealed")
    return token_crypto.decrypt(stored, user_id=user_id, provider=_provider(server_id), field=field)


def _client_secret(user_id: str, server_id: str) -> str | None:
    """Raises token_crypto.TokenUnreadable."""
    return _opened(user_id, server_id, "client_secret", brought_servers.sealed_sign_in(user_id, server_id)["sign_in_client_secret"])


def _stored_tokens(user_id: str, server_id: str) -> dict | None:
    """The owner's tokens for a server, or None when none are kept. Raises token_crypto.TokenUnreadable."""
    opened = _opened(user_id, server_id, "tokens", brought_servers.sealed_sign_in(user_id, server_id)["sign_in_tokens"])
    if opened is None:
        return None
    try:
        tokens = json.loads(opened)
    except ValueError as error:
        raise token_crypto.TokenUnreadable("a sign-in's tokens are not in the shape they were written in") from error
    if not isinstance(tokens, dict) or not isinstance(tokens.get("access_token"), str):
        raise token_crypto.TokenUnreadable("a sign-in's tokens are not in the shape they were written in")
    return tokens


def _readable_tokens(user_id: str, server: BroughtServer) -> dict | None:
    """The tokens to revoke on the way out, or None when none can be read; they are deleted either way."""
    try:
        return _stored_tokens(user_id, server.id)
    except token_crypto.TokenUnreadable as error:
        logger.warning("[outside-sign-in] the sign-in to %s cannot be read to revoke it: %s", server.host, error)
        return None


# ── Talking to the authorization server ─────────────────────────────


def _client_auth(client: dict, secret: str | None) -> tuple[dict[str, str], dict[str, str]]:
    """The form fields and headers that name Playdeck as the client (RFC 6749 §2.3.1, §3.2.1)."""
    client_id = str(client.get("id") or "")
    if client.get("auth") == "client_secret_basic" and secret:
        pair = f"{quote(client_id, safe='')}:{quote(secret, safe='')}"
        return {}, {"Authorization": "Basic " + base64.b64encode(pair.encode()).decode()}
    if client.get("auth") == "client_secret_post" and secret:
        return {"client_id": client_id, "client_secret": secret}, {}
    return {"client_id": client_id}, {}


def _form_post(url: str, form: dict[str, str], headers: dict[str, str], timeout: httpx.Timeout, max_bytes: int) -> tuple[int, dict]:
    """A form POST under the public-address rules, and the JSON object it answered ({} for none). Raises McpError."""
    sent = {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", **headers}
    status, _headers, reply = brought_servers.request("POST", url, headers=sent, body=urlencode(form).encode(), timeout=timeout, max_bytes=max_bytes)
    return status, _object(reply) or {}


class _TokenRefused(Exception):
    """The token endpoint turned a request down (RFC 6749 §5.2). `said` is cleaned for the owner to read."""

    def __init__(self, error: str, said: str):
        super().__init__(error)
        self.error = error
        self.said = said


def _tokens_from(answer: dict, keep_refresh: str | None, issuer_host: str) -> tuple[dict, str | None]:
    access = answer.get("access_token")
    if not isinstance(access, str) or len(access) > _MAX_TOKEN or not _ACCESS_TOKEN.match(access):
        raise McpError("sign_in_failed", f"{issuer_host} sent no access token Playdeck can use.")
    kind = answer.get("token_type")
    # Only bearer tokens are sent here. A DPoP-bound one needs a proof with every request, which Playdeck does not make.
    if kind is not None and (not isinstance(kind, str) or kind.lower() != "bearer"):
        raise McpError("sign_in_failed", f"{issuer_host} sent a kind of token Playdeck does not use.")
    refresh = answer.get("refresh_token")
    if refresh is not None and not (isinstance(refresh, str) and len(refresh) <= _MAX_TOKEN and _VISIBLE.match(refresh)):
        logger.warning("[outside-sign-in] %s sent a refresh token out of shape; it is not kept", issuer_host)
        refresh = None
    lifetime = answer.get("expires_in")
    if isinstance(lifetime, str) and lifetime.isdigit():
        lifetime = int(lifetime)
    expires_at = None
    if isinstance(lifetime, int) and not isinstance(lifetime, bool) and lifetime >= 0:
        expires_at = int(time.time()) + min(lifetime, _MAX_LIFETIME_SECONDS)
    granted = answer.get("scope")
    tokens = {"access_token": access, "refresh_token": refresh or keep_refresh, "expires_at": expires_at}
    return tokens, granted if _scope_ok(granted) else None


def _token_request(record: dict, secret: str | None, form: dict[str, str], keep_refresh: str | None = None) -> tuple[dict, str | None]:
    """
    Tokens from the token endpoint, with the resource they are for (RFC 8707): the access token, the refresh token
    (the one in hand when the server sends none back) and when the access token runs out, and the scope granted.
    Raises _TokenRefused or McpError.
    """
    client = record.get("client") if isinstance(record.get("client"), dict) else {}
    fields, headers = _client_auth(client, secret)
    sent = {**form, "resource": str(record.get("resource") or ""), **fields}
    status, answer = _form_post(str(record.get("token_endpoint") or ""), sent, headers, _TOKEN_TIMEOUT, _MAX_TOKEN_BYTES)
    if status != 200:
        hidden = tuple(value for key, value in sent.items() if key in _SECRET_FIELDS and value)
        error = answer.get("error")
        raise _TokenRefused(error if isinstance(error, str) else f"status {status}", _said(answer, hidden + ((secret,) if secret else ())))
    return _tokens_from(answer, keep_refresh, _host_of(record.get("issuer")))


def _secret_method(methods: list[str] | None, issuer_host: str) -> str:
    """How a client secret is sent: in a Basic header, RFC 8414 §2's default, unless the server names only the form."""
    if methods is None or "client_secret_basic" in methods:
        return "client_secret_basic"
    if "client_secret_post" in methods:
        return "client_secret_post"
    raise McpError("sign_in_unsupported", f"{issuer_host} takes client secrets in a way Playdeck does not use.")


def _registered(user_id: str, server_id: str, found: Found, redirect_uri: str) -> tuple[dict, dict[str, str | None]]:
    """Register Playdeck with the authorization server (RFC 7591): the client, and the sealed secret column to keep."""
    issuer_host = _host_of(found.issuer)
    body = json.dumps(
        {
            "client_name": "Playdeck",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        }
    ).encode()
    status, _headers, reply = brought_servers.request(
        "POST",
        str(found.registration_endpoint),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        body=body,
        timeout=_TOKEN_TIMEOUT,
        max_bytes=_MAX_TOKEN_BYTES,
    )
    answer = _object(reply) or {}
    if status not in (200, 201):
        raise McpError("sign_in_failed", f"{issuer_host} did not register Playdeck{_said(answer)}.")
    client_id = answer.get("client_id")
    if not isinstance(client_id, str) or len(client_id) > MAX_CLIENT_ID or not _VISIBLE.match(client_id):
        raise McpError("sign_in_failed", f"{issuer_host} registered Playdeck without a client id Playdeck can use.")
    listed = answer.get("redirect_uris")
    if isinstance(listed, list) and redirect_uri not in listed:
        raise McpError("sign_in_failed", f"{issuer_host} registered Playdeck with another return address.")
    secret = answer.get("client_secret")
    if secret is not None and not (isinstance(secret, str) and len(secret) <= MAX_CLIENT_SECRET and _VISIBLE.match(secret)):
        raise McpError("sign_in_failed", f"{issuer_host} gave Playdeck a client secret it cannot use.")
    if secret:
        method = answer.get("token_endpoint_auth_method")
        auth = method if method in _SECRET_METHODS else _secret_method(found.token_auth_methods, issuer_host)
        sealed: str | None = _sealed(user_id, server_id, "client_secret", secret)
    else:
        auth, sealed = "none", None
    client = {"id": client_id, "source": "registered", "auth": auth, "issuer": found.issuer, "redirect_uri": redirect_uri}
    return client, {"sign_in_client_secret": sealed}


def _revoked(user_id: str, server: BroughtServer, record: dict, tokens: dict) -> str:
    """Ask the authorization server to end the sign-in (RFC 7009), best effort. Returns what the receipt says of it."""
    issuer_host = _host_of(record.get("issuer"))
    endpoint = record.get("revocation_endpoint")
    client = record.get("client") if isinstance(record.get("client"), dict) else None
    if not isinstance(endpoint, str) or client is None:
        return f"{issuer_host} publishes no way to end a sign-in early, so it ends when it runs out."
    try:
        secret = _client_secret(user_id, server.id)
    except token_crypto.TokenUnreadable as error:
        logger.warning("[outside-sign-in] the client secret for %s cannot be read to revoke with: %s", server.host, error)
        secret = None
    fields, headers = _client_auth(client, secret)
    confirmed = True
    # The refresh token first: ending it ends the access tokens made from it at most servers (RFC 7009 §2.1).
    for kind in ("refresh_token", "access_token"):
        token = tokens.get(kind)
        if not isinstance(token, str) or not token:
            continue
        try:
            status, _answer = _form_post(endpoint, {"token": token, "token_type_hint": kind, **fields}, headers, _REVOKE_TIMEOUT, _MAX_REVOKE_BYTES)
        except McpError as error:
            logger.warning("[outside-sign-in] %s did not take the revocation for %s: %s", issuer_host, server.host, error.code)
            confirmed = False
            continue
        confirmed = confirmed and status == 200
    if confirmed:
        return f"{issuer_host} was asked to end it, and did."
    return f"{issuer_host} did not confirm it ended the sign-in, so it ends when it runs out."


# ── The owner's sign-in, sent with every call ───────────────────────

# One lock per owner and server, so two calls in this process do not both spend one refresh token.
_LOCKS: dict[tuple[str, str], threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _lock(user_id: str, server_id: str) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault((user_id, server_id), threading.Lock())


def _expiring(tokens: dict) -> bool:
    expires_at = tokens.get("expires_at")
    return isinstance(expires_at, int) and expires_at - time.time() < _RENEW_BEFORE_SECONDS


class _Bearer:
    """The owner's sign-in to one server (brought_servers.Bearer), read from its sealed column when first used."""

    def __init__(self, user_id: str, server: BroughtServer):
        self.url = server.url
        self._user_id = user_id
        self._server_id = server.id
        self._host = server.host
        self._record = server.sign_in or {}
        self._tokens: dict | None = None
        self._known: list[str] = []

    def token(self) -> str:
        tokens = self._current()
        if _expiring(tokens) and tokens.get("refresh_token"):
            return self.renewed()
        return tokens["access_token"]

    def renewed(self) -> str:
        used = self._current()
        with _lock(self._user_id, self._server_id):
            stored = self._stored()
            # Another call may have renewed the sign-in while this one waited for the lock: its token is used.
            if stored is not None and stored["access_token"] != used["access_token"] and not _expiring(stored):
                self._keep(stored)
                return stored["access_token"]
            refresh_token = (stored or used).get("refresh_token")
            if not isinstance(refresh_token, str) or not refresh_token:
                raise self._ended(f"Your sign-in to {self._host} ran out. Sign in again on the outside-tools page.")
            try:
                tokens, _granted = _token_request(
                    self._record, self._secret(), {"grant_type": "refresh_token", "refresh_token": refresh_token}, keep_refresh=refresh_token
                )
            except _TokenRefused as refused:
                if refused.error != "invalid_grant":
                    said = self.scrubbed(refused.said)
                    raise McpError("sign_in_failed", f"{_host_of(self._record.get('issuer'))} did not renew your sign-in to {self._host}{said}.") from refused
                # A server that turns refresh tokens over refuses the old one; another process may have just used it.
                latest = self._stored()
                if latest is not None and latest.get("refresh_token") != refresh_token:
                    self._keep(latest)
                    return latest["access_token"]
                raise self._ended(f"Your sign-in to {self._host} has ended. Sign in again on the outside-tools page.") from refused
            try:
                sealed = _sealed(self._user_id, self._server_id, "tokens", json.dumps(tokens))
            except SignInUnavailable as error:
                raise McpError("sign_in_failed", str(error)) from error
            brought_servers.save_sign_in(self._user_id, self._server_id, {"sign_in_tokens": sealed})
            self._keep(tokens)
            return tokens["access_token"]

    def lost(self, challenge: Challenge | None) -> McpError:
        if challenge is not None and challenge.error == "insufficient_scope":
            return self._ended(f"{self._host} asks for more access than your sign-in gives. Sign in again to give it.", challenge.scope)
        return self._ended(f"{self._host} no longer takes your sign-in. Sign in again on the outside-tools page.", challenge.scope if challenge else None)

    def scrubbed(self, text: str) -> str:
        for known in self._known:
            text = text.replace(known, _REMOVED)
        return text

    def _keep(self, tokens: dict) -> None:
        self._tokens = tokens
        for kind in ("access_token", "refresh_token"):
            value = tokens.get(kind)
            if isinstance(value, str) and value and value not in self._known:
                self._known.append(value)

    def _current(self) -> dict:
        if self._tokens is None:
            stored = self._stored()
            if stored is None:
                raise self._ended(f"Playdeck holds no sign-in to {self._host}. Sign in again on the outside-tools page.")
            self._keep(stored)
        return self._tokens or {}

    def _stored(self) -> dict | None:
        try:
            return _stored_tokens(self._user_id, self._server_id)
        except token_crypto.TokenUnreadable as error:
            logger.warning("[outside-sign-in] the sign-in to %s cannot be read: %s", self._host, error)
            raise self._ended(f"Playdeck can no longer read your sign-in to {self._host}. Sign in again on the outside-tools page.") from error

    def _secret(self) -> str | None:
        try:
            return _client_secret(self._user_id, self._server_id)
        except token_crypto.TokenUnreadable as error:
            raise self._ended(f"Playdeck can no longer read its client secret for {self._host}. Sign in again on the outside-tools page.") from error

    def _ended(self, reason: str, scope_asked: str | None = None) -> McpError:
        """Mark the sign-in for the owner to make again, unless it already changed, and say so."""
        server = brought_servers.get(self._user_id, self._server_id)
        if server is not None and server.sign_in is not None and server.sign_in.get("status") == SIGNED_IN:
            again = {**server.sign_in, "status": SIGN_IN_AGAIN, "reason": reason}
            if scope_asked:
                again["scope_asked"] = scope_asked
            brought_servers.save_sign_in(self._user_id, self._server_id, {"sign_in": again})
        return McpError("sign_in_again", reason)


def bearer_for(user_id: str, server: BroughtServer) -> brought_servers.Bearer | None:
    """The owner's sign-in to send with calls to a server that asked for one; None for a server that did not."""
    return _Bearer(user_id, server) if server.sign_in is not None else None


# ── What the owner does ──────────────────────────────────────────────


def _record_of(server: BroughtServer) -> dict:
    if server.sign_in is None:
        raise SignInConflict(f"{server.host} takes no sign-in.")
    return server.sign_in


def _client_for(user_id: str, server: BroughtServer, record: dict, found: Found, redirect_uri: str) -> tuple[dict, dict[str, str | None]]:
    """
    The client Playdeck signs in as, in the order MCP authorization gives: one the owner pasted, one registered before
    for this issuer and callback, one registered now. Returns it and the columns to write with it. Raises McpError.
    """
    client = record.get("client") if isinstance(record.get("client"), dict) else None
    issuer_host = _host_of(found.issuer)
    if client is not None and client.get("source") == "pasted":
        if client.get("issuer") == found.issuer:
            return client, {}
        reason = f"The client id you pasted was made for {_host_of(client.get('issuer'))}, and {server.host} now signs in at {issuer_host}. Paste a client id made there."
    elif client is not None and client.get("issuer") == found.issuer and client.get("redirect_uri") == redirect_uri:
        return client, {}
    elif found.registration_endpoint is not None:
        return _registered(user_id, server.id, found, redirect_uri)
    else:
        reason = f"{issuer_host} does not let Playdeck register itself. Register Playdeck there with the return address shown here, then paste the client id it gives you."
    brought_servers.save_sign_in(user_id, server.id, {"sign_in": {**record, **found.as_record(), "needs_client": True, "reason": reason}})
    raise McpError("needs_client", reason)


def _remember(state_hash: str, user_id: str, server_id: str, verifier: str) -> None:
    """Keep a started sign-in's verifier under its state's hash, so a copy of the table cannot finish it."""
    now = datetime.now(timezone.utc)
    pending = config.get_supabase()
    pending.table(_PENDING).delete().lt("expires_at", now.isoformat()).execute()
    pending.table(_PENDING).insert(
        {
            "state": state_hash,
            "user_id": user_id,
            "provider": _provider(server_id),
            "code_verifier": verifier,
            "expires_at": (now + _STATE_LIFETIME).isoformat(),
        }
    ).execute()


def _with_query(address: str, params: dict[str, str]) -> str:
    parts = urlsplit(address)
    added = urlencode(params)
    return urlunsplit(parts._replace(query=f"{parts.query}&{added}" if parts.query else added))


def start(user_id: str, server_id: str) -> str | None:
    """
    Begin the owner's sign-in to a server: the address their browser goes to, or None when there is no such server.
    Raises SignInUnavailable, SignInConflict or McpError.
    """
    redirect_uri = callback_address()
    if redirect_uri is None:
        raise SignInUnavailable(brought_servers.SIGN_IN_NOT_SET_UP)
    if not token_crypto.enabled():
        raise SignInUnavailable(_CANNOT_SEAL)
    server = brought_servers.get(user_id, server_id)
    if server is None:
        return None
    record = _record_of(server)
    # Read again at every start: endpoints move, and each check is made on what is used now.
    found = discover(server.url, Challenge(record.get("resource_metadata"), None, None))
    client, columns = _client_for(user_id, server, record, found, redirect_uri)
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(32)
    state_hash = _digest(state)
    _remember(state_hash, user_id, server_id, verifier)
    scope = record.get("scope_asked") or found.supported_scope
    started = {
        **record,
        **found.as_record(),
        "scope": scope,
        "client": client,
        "needs_client": False,
        "flow": {"state_sha256": state_hash, "redirect_uri": redirect_uri, "started_at": _now()},
    }
    brought_servers.save_sign_in(user_id, server_id, {"sign_in": started, **columns})
    params = {
        "response_type": "code",
        "client_id": str(client["id"]),
        "redirect_uri": redirect_uri,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": found.resource,
    }
    if scope:
        params["scope"] = scope
    return _with_query(found.authorization_endpoint, params)


def _taken(state_hash: str) -> tuple[str, str, str] | None:
    """The owner, server and verifier a started sign-in was kept for, deleted as it is read, or None."""
    # One delete that returns what it deleted: of two hand-overs with one state, only one gets the row.
    rows = config.get_supabase().table(_PENDING).delete().eq("state", state_hash).execute().data or []
    if not rows:
        return None
    row = rows[0]
    provider = str(row.get("provider") or "")
    verifier = row.get("code_verifier")
    try:
        expires_at = datetime.fromisoformat(str(row.get("expires_at")).replace("Z", "+00:00"))
    except ValueError:
        return None
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if not provider.startswith(_PROVIDER_PREFIX) or not isinstance(verifier, str) or not verifier or expires_at <= datetime.now(timezone.utc):
        return None
    return str(row["user_id"]), provider[len(_PROVIDER_PREFIX):], verifier


def _failed(user_id: str, server: BroughtServer, record: dict, state_hash: str, reason: str, outcome: str = "failed") -> Finished:
    brought_servers.save_sign_in(user_id, server.id, {"sign_in": {**record, "flow": None, "reason": reason}})
    receipts.record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome=outcome,
        what=f"Sign-in to {server.host} at {_host_of(record.get('issuer'))} did not finish",
        detail=reason,
        source=f"brought-sign-in:{server.id}:{state_hash[:16]}",
    )
    return Finished(False, server.id, reason)


def finish(
    user_id: str, state: str | None, code: str | None, iss: str | None, error: str | None, error_description: str | None
) -> Finished:
    """
    Take back a sign-in the owner `user_id` handed over from the app's callback page: check it, exchange its code and
    keep the tokens sealed. The state is used up whatever the outcome. Once the state matches the newest sign-in this
    owner started for a server, every outcome leaves a receipt.
    """
    if not state or not _STATE.match(state):
        return Finished(False, None, _UNMATCHED)
    state_hash = _digest(state)
    pending = _taken(state_hash)
    if pending is None:
        return Finished(False, None, _UNMATCHED)
    started_by, server_id, verifier = pending
    # Security: the state proves which sign-in this is, not whose browser came back with it. Without this check,
    # anyone could start a sign-in, send its address to someone signed in at the sign-in server, and have that
    # person's account land on their own outside server. So it finishes only in a session of the account that started
    # it; any other account gets the answer an unknown state gets, and the state is used up all the same.
    if not hmac.compare_digest(started_by.encode(), user_id.encode()):
        logger.warning("[outside-sign-in] a sign-in was handed back in another account's session than the one that started it; refused")
        return Finished(False, None, _UNMATCHED)
    server = brought_servers.get(user_id, server_id)
    if server is None or server.sign_in is None:
        return Finished(False, None, "The server was removed before the sign-in finished.")
    record = server.sign_in
    flow = record.get("flow") if isinstance(record.get("flow"), dict) else {}
    if not hmac.compare_digest(str(flow.get("state_sha256") or ""), state_hash):
        return Finished(False, server.id, "A newer sign-in to this server was started. Finish that one, or start again.")
    issuer_host = _host_of(record.get("issuer"))
    if error:
        if error == "access_denied":
            return _failed(user_id, server, record, state_hash, f"You did not sign in at {issuer_host}.", "declined")
        said = _said({"error": error, "error_description": error_description})
        return _failed(user_id, server, record, state_hash, f"{issuer_host} did not sign you in{said}.")
    # Security (RFC 9207): an answer that names another issuer than the one the owner was sent to is a mix-up attack.
    if (iss is not None and iss != record.get("issuer")) or (iss is None and record.get("iss_required") is True):
        return _failed(user_id, server, record, state_hash, f"The sign-in came back from somewhere other than {issuer_host}, so Playdeck did not use it.")
    if not code or len(code) > _MAX_CODE or not _VISIBLE.match(code):
        return _failed(user_id, server, record, state_hash, f"{issuer_host} sent back no sign-in code Playdeck can use.")
    form = {"grant_type": "authorization_code", "code": code, "redirect_uri": str(flow.get("redirect_uri") or ""), "code_verifier": verifier}
    try:
        tokens, granted = _token_request(record, _client_secret(user_id, server.id), form)
        sealed = _sealed(user_id, server.id, "tokens", json.dumps(tokens))
    except _TokenRefused as refused:
        return _failed(user_id, server, record, state_hash, f"{issuer_host} did not finish the sign-in{refused.said}.")
    except (McpError, SignInUnavailable) as failure:
        return _failed(user_id, server, record, state_hash, str(failure))
    except token_crypto.TokenUnreadable:
        return _failed(user_id, server, record, state_hash, f"Playdeck can no longer read its client secret for {server.host}. Paste it again.")
    signed_in = {**record, "status": SIGNED_IN, "reason": None, "flow": None, "granted_scope": granted, "signed_in_at": _now()}
    saved = brought_servers.save_sign_in(user_id, server.id, {"sign_in": signed_in, "sign_in_tokens": sealed})
    if saved is None:
        return Finished(False, None, "The server was removed before the sign-in finished.")
    receipts.record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Signed in to {server.host} at {issuer_host}, so your persona can use its tools, asking you before every call",
        detail=f"Access: {granted or record.get('scope') or 'what the server gives by default'}. The sign-in is kept sealed and sent only to {server.host}.",
        source=f"brought-sign-in:{server.id}:{state_hash[:16]}",
    )
    try:
        brought_servers.relist(user_id, server.id, _Bearer(user_id, saved))
    except McpError as failure:
        return Finished(True, server.id, f"You signed in to {server.host}. Its tools could not be read yet: {failure}")
    return Finished(True, server.id, f"You signed in to {server.host}.")


def sign_out(user_id: str, server_id: str) -> BroughtServer | None:
    """
    End the owner's sign-in to a server: ask its authorization server to revoke it, delete it, and leave a receipt.
    None when there is no such server. Raises SignInConflict for a server that takes no sign-in.
    """
    server = brought_servers.get(user_id, server_id)
    if server is None:
        return None
    record = _record_of(server)
    tokens = _readable_tokens(user_id, server)
    if tokens is None and record.get("status") == SIGN_IN_NEEDED:
        return server
    ended = _revoked(user_id, server, record, tokens) if tokens else ""
    signed_out = {**record, "status": SIGN_IN_NEEDED, "reason": None, "flow": None, "granted_scope": None, "signed_in_at": None}
    saved = brought_servers.save_sign_in(user_id, server_id, {"sign_in": signed_out, "sign_in_tokens": None})
    receipts.record(
        user_id,
        kind="permission",
        decided_by="you",
        outcome="done",
        what=f"Signed out of {server.host}; your persona cannot use its tools until you sign in again",
        detail=" ".join(part for part in ("Your sign-in was deleted from Playdeck.", ended) if part),
    )
    return saved


def remove(user_id: str, server_id: str) -> bool:
    """Remove a server; a sign-in to it is revoked where its authorization server allows, and deleted with the row."""
    server = brought_servers.get(user_id, server_id)
    if server is None:
        return False
    detail = None
    if server.sign_in is not None:
        tokens = _readable_tokens(user_id, server)
        ended = _revoked(user_id, server, server.sign_in, tokens) if tokens else ""
        detail = " ".join(part for part in ("Your sign-in to it was deleted from Playdeck.", ended) if part)
    return brought_servers.remove(user_id, server_id, detail)


def refresh(user_id: str, server_id: str) -> BroughtServer | None:
    """
    Read who stands behind a server and its tools again, with the owner's sign-in when it asked for one. A server
    that took no sign-in before and asks for one now is kept, waiting for the owner's sign-in. Raises McpError.
    """
    server = brought_servers.get(user_id, server_id)
    if server is None:
        return None
    if server.sign_in is None:
        try:
            return brought_servers.refresh(user_id, server_id)
        except McpError as error:
            if error.code != "needs_sign_in":
                raise
            return brought_servers.save_sign_in(user_id, server_id, {"sign_in": record_for_new_server(server.url, error.challenge)})
    if server.needs_sign_in:
        raise McpError("needs_sign_in", f"Sign in to {server.host} first, then its tools can be read.")
    return brought_servers.refresh(user_id, server_id, _Bearer(user_id, server))


def set_client(user_id: str, server_id: str, client_id: str, client_secret: str | None) -> BroughtServer | None:
    """
    Keep a client the owner registered with the authorization server themselves, its secret sealed. None when there
    is no such server. Raises ValueError, SignInConflict, SignInUnavailable or McpError.
    """
    client_id = client_id.strip()
    secret = (client_secret or "").strip() or None
    if not client_id or len(client_id) > MAX_CLIENT_ID or not _VISIBLE.match(client_id):
        raise ValueError("That is not a client id a sign-in server gives out.")
    if secret is not None and (len(secret) > MAX_CLIENT_SECRET or not _VISIBLE.match(secret)):
        raise ValueError("That is not a client secret a sign-in server gives out.")
    server = brought_servers.get(user_id, server_id)
    if server is None:
        return None
    record = _record_of(server)
    if record.get("status") == SIGNED_IN:
        raise SignInConflict(f"Sign out of {server.host} first, then change the client Playdeck signs in as.")
    auth = _secret_method(record.get("token_auth_methods"), _host_of(record.get("issuer"))) if secret else "none"
    sealed = _sealed(user_id, server_id, "client_secret", secret) if secret else None
    client = {"id": client_id, "source": "pasted", "auth": auth, "issuer": record.get("issuer"), "redirect_uri": None}
    changes = {"sign_in": {**record, "client": client, "needs_client": False, "flow": None, "reason": None}, "sign_in_client_secret": sealed}
    return brought_servers.save_sign_in(user_id, server_id, changes)
