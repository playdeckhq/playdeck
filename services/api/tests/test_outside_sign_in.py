"""
Signing in to an outside MCP server that asks for one (agent/outside_sign_in.py, agent/brought_servers.py,
api/brought_servers.py, mcp/tools/brought_tools.py): finding how to sign in, the authorization request, finishing it
from the app's callback page, the token on every call, renewal, signing out, and what stays secret. The MCP server,
its metadata, the authorization server, the owner's browser and DNS are stand-ins; nothing leaves the machine.
"""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import logging
import secrets
import time
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from urllib.parse import parse_qsl, urlsplit

import httpx
import pytest

import config
from agent import brought_servers, outside_sign_in
from api import brought_servers as brought_api
from api.auth import get_current_user
from mcp.tools import brought_tools
from services import public_address, token_crypto
from tests.test_brought_servers import HOST, OWNER, PUBLIC_IP, URL, StubMcp, approving, client, db, network, written  # noqa: F401

APP = "https://app.playdeck.example"
CALLBACK = f"{APP}/dashboard/settings/outside-tools/callback"
# Another Playdeck account, signed in in the browser a sign-in address was sent to.
STRANGER = "8a3f62d4-51c7-4f0e-9d2b-7f1e2c9a0b44"
AUTH = "https://auth.example"
AUTH_HOST = "auth.example"
PRM_URL = f"https://{HOST}/.well-known/oauth-protected-resource/mcp"
KEY = "5f" * 32
CHALLENGE = f'Bearer error="invalid_token", resource_metadata="{PRM_URL}", scope="files:read"'


# ── The web the tests reach ─────────────────────────────────────────


class Internet:
    """Every address the tests reach: the MCP server behind a sign-in, its metadata, and its authorization server."""

    def __init__(self, mcp: StubMcp):
        self.mcp = mcp
        self.seen: list[httpx.Request] = []
        self.documents: dict[str, tuple[int, object]] = {}
        self.routes: dict[str, Callable[[httpx.Request], httpx.Response]] = {}
        self.challenge = CHALLENGE
        self.taken: set[str] = set()
        self.refuse: dict[str, Callable[[], httpx.Response]] = {}
        self.open = False
        self.takes_no_token = False

    @staticmethod
    def address(request: httpx.Request) -> str:
        return f"https://{request.headers['host']}{request.url.raw_path.decode()}"

    def to(self, host: str) -> list[httpx.Request]:
        return [request for request in self.seen if request.headers.get("host") == host]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        address = self.address(request)
        if address == URL:
            return self._mcp(request)
        if address in self.routes:
            return self.routes[address](request)
        if request.method == "GET" and address in self.documents:
            status, body = self.documents[address]
            if isinstance(body, bytes):
                return httpx.Response(status, content=body)
            return httpx.Response(status, json=body)
        return httpx.Response(404)

    def _mcp(self, request: httpx.Request) -> httpx.Response:
        if not self.open:
            given = request.headers.get("authorization", "")
            token = given[len("Bearer "):] if given.startswith("Bearer ") else None
            if self.takes_no_token or token not in self.taken:
                return httpx.Response(401, headers={"www-authenticate": self.challenge})
            method = json.loads(request.content).get("method")
            if method in self.refuse:
                return self.refuse[method]()
        return self.mcp(request)


def _pkce_challenge(verifier: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()


class AuthServer:
    """An authorization server: metadata, registration, codes for the owner's browser, tokens and revocation."""

    def __init__(self, internet: Internet):
        self.internet = internet
        self.metadata: dict = {
            "issuer": AUTH,
            "authorization_endpoint": f"{AUTH}/authorize",
            "token_endpoint": f"{AUTH}/token",
            "registration_endpoint": f"{AUTH}/register",
            "revocation_endpoint": f"{AUTH}/revoke",
            "response_types_supported": ["code"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_basic"],
        }
        self.registrations: list[dict] = []
        self.token_forms: list[dict] = []
        self.token_headers: list[httpx.Headers] = []
        self.revoked: list[dict] = []
        self.codes: dict[str, dict] = {}
        self.live_refresh: set[str] = set()
        self.access_tokens: list[str] = []
        self.refresh_tokens: list[str] = []
        self.secret: str | None = None
        self.token_answer: Callable[[], httpx.Response] | None = None
        internet.documents[f"{AUTH}/.well-known/oauth-authorization-server"] = (200, self.metadata)
        internet.routes[f"{AUTH}/register"] = self.register
        internet.routes[f"{AUTH}/token"] = self.token
        internet.routes[f"{AUTH}/revoke"] = self.revoke

    def browser(self, authorize_url: str) -> tuple[str, str]:
        """The owner signs in at the authorize address and is sent back with a code and the state."""
        asked = dict(parse_qsl(urlsplit(authorize_url).query))
        code = f"code-{secrets.token_urlsafe(16)}"
        self.codes[code] = asked
        return asked["state"], code

    def register(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.registrations.append(body)
        answer = {"client_id": f"registered-{len(self.registrations)}", "redirect_uris": body["redirect_uris"], "token_endpoint_auth_method": "none"}
        if self.secret:
            answer |= {"client_secret": self.secret, "token_endpoint_auth_method": "client_secret_basic"}
        return httpx.Response(201, json=answer)

    def token(self, request: httpx.Request) -> httpx.Response:
        form = dict(parse_qsl(request.content.decode()))
        self.token_forms.append(form)
        self.token_headers.append(request.headers)
        if self.token_answer is not None:
            return self.token_answer()
        if form.get("grant_type") == "authorization_code":
            asked = self.codes.pop(form.get("code", ""), None)
            if (
                asked is None
                or _pkce_challenge(form.get("code_verifier", "")) != asked["code_challenge"]
                or form.get("redirect_uri") != asked["redirect_uri"]
                or form.get("resource") != asked["resource"]
            ):
                return httpx.Response(400, json={"error": "invalid_grant"})
            return self._issued(asked.get("scope"))
        if form.get("grant_type") == "refresh_token":
            if form.get("refresh_token") not in self.live_refresh:
                return httpx.Response(400, json={"error": "invalid_grant", "error_description": "refresh token not known"})
            self.live_refresh.discard(form["refresh_token"])
            return self._issued(None)
        return httpx.Response(400, json={"error": "unsupported_grant_type"})

    def _issued(self, scope: str | None) -> httpx.Response:
        access, refresh = f"at-{secrets.token_urlsafe(24)}", f"rt-{secrets.token_urlsafe(24)}"
        self.access_tokens.append(access)
        self.refresh_tokens.append(refresh)
        self.internet.taken.add(access)
        self.live_refresh.add(refresh)
        answer = {"access_token": access, "token_type": "Bearer", "expires_in": 3600, "refresh_token": refresh}
        if scope:
            answer["scope"] = scope
        return httpx.Response(200, json=answer)

    def revoke(self, request: httpx.Request) -> httpx.Response:
        form = dict(parse_qsl(request.content.decode()))
        self.revoked.append(form)
        self.internet.taken.discard(form.get("token"))
        self.live_refresh.discard(form.get("token"))
        return httpx.Response(200)

    def grants(self, kind: str) -> list[dict]:
        return [form for form in self.token_forms if form.get("grant_type") == kind]


@pytest.fixture
def web(network, monkeypatch):
    """The MCP server asks for a sign-in; its metadata and authorization server are served; DNS answers public."""
    internet = Internet(network.server)
    auth = AuthServer(internet)
    internet.documents[PRM_URL] = (200, {"resource": URL, "authorization_servers": [AUTH], "scopes_supported": ["files:read", "files:write"]})
    names: dict[str, str] = {}

    def resolve(host, port):
        try:
            address = str(ipaddress.ip_address(host))
        except ValueError:
            address = names.get(host, PUBLIC_IP)
        if not public_address.is_public(address):
            raise public_address.BlockedAddress(f"{host} points at an address that is not on the public internet.")
        return address

    monkeypatch.setattr(public_address, "public_address", resolve)
    monkeypatch.setattr(brought_servers, "_transport", httpx.MockTransport(internet))
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", KEY)
    monkeypatch.setattr(config, "OUTSIDE_TOOLS_REDIRECT_URI", CALLBACK, raising=False)
    monkeypatch.setattr(config, "FRONTEND_URL", APP)
    return SimpleNamespace(internet=internet, auth=auth, names=names, mcp=network.server)


def _added(client) -> str:
    answer = client.post("/api/brought-servers/", json={"url": URL})
    assert answer.status_code == 200, answer.text
    return answer.json()["server"]["id"]


def _started(client, server_id: str) -> str:
    answer = client.post(f"/api/brought-servers/{server_id}/sign-in")
    assert answer.status_code == 200, answer.text
    return answer.json()["authorize_url"]


def _back(client, **params) -> dict:
    """
    What the app's callback page hands over in the session of whoever is signed in, told as the page tells the
    outside-tools page: done or error, the server when there is one, and the detail.
    """
    answer = client.post("/api/brought-servers/sign-in/finish", json=params)
    assert answer.status_code == 200, answer.text
    finished = answer.json()
    back = {"sign_in": "done" if finished["is_done"] else "error", "detail": finished["detail"]}
    if finished["server"]:
        back["server"] = finished["server"]
    return back


def _signed_in_as(client, user_id: str) -> None:
    client.app.dependency_overrides[get_current_user] = lambda: {"id": user_id}


def _signed_in(client, web) -> str:
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))
    back = _back(client, state=state, code=code, iss=AUTH)
    assert back["sign_in"] == "done", back
    return server_id


def _row(db, server_id: str) -> dict:
    [row] = [row for row in db.rows("brought_servers") if row["id"] == server_id]
    return row


def _tokens(db, server_id: str) -> dict:
    sealed = _row(db, server_id)["sign_in_tokens"]
    return json.loads(token_crypto.decrypt(sealed, user_id=OWNER, provider=f"outside:{server_id}", field="tokens"))


def _store_tokens(db, server_id: str, tokens: dict) -> None:
    _row(db, server_id)["sign_in_tokens"] = token_crypto.encrypt(json.dumps(tokens), user_id=OWNER, provider=f"outside:{server_id}", field="tokens")


def _stage(server_id: str) -> dict:
    return brought_tools.use_brought_tool(server_id, "lookup_weather", {"city": "Lisbon"}, user_id=OWNER)


def _bearers(web) -> list[tuple[str, str]]:
    """Every request that carried a bearer token: its host and the token."""
    return [
        (request.headers["host"], request.headers["authorization"][len("Bearer "):])
        for request in web.internet.seen
        if request.headers.get("authorization", "").startswith("Bearer ")
    ]


def _refused_add(client) -> httpx.Response:
    return client.post("/api/brought-servers/", json={"url": URL})


# ── The challenge ───────────────────────────────────────────────────


def test_a_challenge_is_read_for_its_metadata_address_scope_and_error():
    headers = httpx.Headers(
        [
            ("www-authenticate", 'Bearer realm="x", error="insufficient_scope", scope="files:read files:write"'),
            ("www-authenticate", f"Bearer resource_metadata={PRM_URL}"),
        ]
    )

    challenge = brought_servers.challenge_of(headers)

    assert challenge == brought_servers.Challenge(resource_metadata=PRM_URL, scope="files:read files:write", error="insufficient_scope")


def test_a_challenge_value_out_of_shape_is_left_out():
    tricky = 'Bearer xscope="admin", scope="bad\\"quote", resource_metadata="https://x.example/' + "a" * 3000 + '"'

    challenge = brought_servers.challenge_of(httpx.Headers({"www-authenticate": tricky}))

    assert challenge is not None and challenge.scope is None and challenge.resource_metadata is None
    assert brought_servers.challenge_of(httpx.Headers({})) is None


# ── Finding how to sign in ──────────────────────────────────────────


def test_a_server_asking_for_a_sign_in_is_kept_waiting_with_no_tools(client, db, written, web):
    added = client.post("/api/brought-servers/", json={"url": URL})

    assert added.status_code == 200, added.text
    server = added.json()["server"]
    assert server["tools"] == [] and server["name"] == HOST
    assert server["sign_in"] == {
        "status": "needs_sign_in",
        "at": AUTH_HOST,
        "scope": "files:read",
        "needs_client": False,
        "pasted_client_id": None,
        "reason": None,
        "signed_in_at": None,
    }
    [receipt] = written
    assert receipt["outcome"] == "done" and "once you sign in" in receipt["what"]
    # The metadata the challenge named and the authorization server's were read; nothing was registered or asked for.
    assert [Internet.address(request) for request in web.internet.seen if Internet.address(request) != URL] == [
        PRM_URL,
        f"{AUTH}/.well-known/oauth-authorization-server",
    ]
    assert web.auth.registrations == [] and web.auth.token_forms == []


def test_without_a_named_address_the_path_inserted_metadata_is_read_before_the_root(client, db, written, web):
    web.internet.challenge = 'Bearer error="invalid_token"'
    root = f"https://{HOST}/.well-known/oauth-protected-resource"
    web.internet.documents[root] = web.internet.documents.pop(PRM_URL)

    server_id = _added(client)

    assert [Internet.address(request) for request in web.internet.to(HOST) if Internet.address(request) != URL] == [PRM_URL, root]
    record = brought_servers.get(OWNER, server_id).sign_in
    assert record["resource_metadata"] == root and record["scope"] == "files:read files:write"


def test_the_address_the_challenge_names_is_the_only_one_read(client, db, written, web):
    named = f"https://{HOST}/meta/resource.json"
    web.internet.challenge = f'Bearer resource_metadata="{named}"'
    web.internet.documents[named] = web.internet.documents.pop(PRM_URL)

    _added(client)

    assert [Internet.address(request) for request in web.internet.to(HOST) if Internet.address(request) != URL] == [named]


def test_a_server_that_asks_for_a_sign_in_and_says_not_how_is_refused_as_before(client, db, written, web):
    web.internet.challenge = "Bearer"
    del web.internet.documents[PRM_URL]

    answer = _refused_add(client)

    assert answer.status_code == 422
    assert answer.json()["detail"] == f"{HOST} asks for a sign-in and does not say how to sign in to it, so Playdeck cannot use it."
    assert db.rows("brought_servers") == [] and written == []
    assert web.internet.to(AUTH_HOST) == []


ORIGIN = f"https://{HOST}"
ORIGIN_METADATA = f"{ORIGIN}/.well-known/oauth-authorization-server"


def _own_origin_signs_in(web) -> None:
    """The server follows MCP authorization 2025-03-26: no resource metadata, its own origin is its sign-in server."""
    web.internet.challenge = 'Bearer realm="OAuth", error="invalid_token"'
    del web.internet.documents[PRM_URL]
    web.internet.documents[ORIGIN_METADATA] = (200, {**web.auth.metadata, "issuer": ORIGIN})


def test_a_server_publishing_no_resource_metadata_is_signed_in_to_at_its_own_origin(client, db, written, web):
    _own_origin_signs_in(web)

    server_id = _added(client)

    assert [Internet.address(request) for request in web.internet.to(HOST) if Internet.address(request) != URL] == [
        PRM_URL,
        f"{ORIGIN}/.well-known/oauth-protected-resource",
        ORIGIN_METADATA,
    ]
    record = brought_servers.get(OWNER, server_id).sign_in
    assert record["issuer"] == ORIGIN and record["resource"] == URL and record["resource_metadata"] is None
    state, code = web.auth.browser(_started(client, server_id))
    assert web.auth.codes[code]["resource"] == URL
    back = _back(client, state=state, code=code, iss=ORIGIN)
    assert back["sign_in"] == "done", back
    assert {host for host, _token in _bearers(web)} == {HOST}


def test_a_metadata_address_the_server_names_and_does_not_serve_is_not_made_up_for_at_its_origin(client, db, written, web):
    _own_origin_signs_in(web)
    web.internet.challenge = f'Bearer resource_metadata="{PRM_URL}"'

    answer = _refused_add(client)

    assert answer.status_code == 422
    assert ORIGIN_METADATA not in [Internet.address(request) for request in web.internet.seen]
    assert db.rows("brought_servers") == []


def test_origin_metadata_naming_another_issuer_is_refused(client, db, written, web):
    _own_origin_signs_in(web)
    web.internet.documents[ORIGIN_METADATA][1]["issuer"] = AUTH

    answer = _refused_add(client)

    assert answer.status_code == 422 and "another issuer" in answer.json()["detail"]
    assert db.rows("brought_servers") == []


@pytest.mark.parametrize("resource", [URL, f"{URL}/", "https://TOOLS.example/mcp", f"https://{HOST}:443/mcp"])
def test_metadata_naming_the_server_itself_is_taken(client, db, written, web, resource):
    web.internet.documents[PRM_URL][1]["resource"] = resource

    _added(client)


@pytest.mark.parametrize(
    "resource",
    [f"https://{HOST}", f"https://{HOST}/other", "https://elsewhere.example/mcp", f"http://{HOST}/mcp", f"https://{HOST}:8443/mcp", None],
)
def test_metadata_naming_another_resource_is_refused(client, db, written, web, resource):
    web.internet.documents[PRM_URL][1]["resource"] = resource

    answer = _refused_add(client)

    assert answer.status_code == 422 and "sign-in details for another address" in answer.json()["detail"]
    assert db.rows("brought_servers") == [] and web.internet.to(AUTH_HOST) == []


def test_authorization_server_metadata_is_looked_for_in_the_order_mcp_gives(client, db, written, web):
    issuer = f"{AUTH}/tenant"
    web.internet.documents[PRM_URL][1]["authorization_servers"] = [issuer]
    web.auth.metadata["issuer"] = issuer
    web.internet.documents[f"{AUTH}/tenant/.well-known/openid-configuration"] = web.internet.documents.pop(
        f"{AUTH}/.well-known/oauth-authorization-server"
    )

    server_id = _added(client)

    assert [Internet.address(request) for request in web.internet.to(AUTH_HOST)] == [
        f"{AUTH}/.well-known/oauth-authorization-server/tenant",
        f"{AUTH}/.well-known/openid-configuration/tenant",
        f"{AUTH}/tenant/.well-known/openid-configuration",
    ]
    assert brought_servers.get(OWNER, server_id).sign_in["issuer"] == issuer


def test_without_a_path_openid_configuration_is_read_after_oauth_metadata(client, db, written, web):
    web.internet.documents[f"{AUTH}/.well-known/openid-configuration"] = web.internet.documents.pop(f"{AUTH}/.well-known/oauth-authorization-server")

    _added(client)

    assert [Internet.address(request) for request in web.internet.to(AUTH_HOST)] == [
        f"{AUTH}/.well-known/oauth-authorization-server",
        f"{AUTH}/.well-known/openid-configuration",
    ]


@pytest.mark.parametrize("issuer", ["https://evil.example", f"{AUTH}/", "https://AUTH.example", None])
def test_metadata_whose_issuer_is_not_the_one_asked_for_is_refused(client, db, written, web, issuer):
    web.auth.metadata["issuer"] = issuer

    answer = _refused_add(client)

    assert answer.status_code == 422 and "answers as another issuer" in answer.json()["detail"]
    assert db.rows("brought_servers") == []


@pytest.mark.parametrize("methods", [None, [], ["plain"]])
def test_an_authorization_server_without_pkce_s256_is_refused(client, db, written, web, methods):
    if methods is None:
        del web.auth.metadata["code_challenge_methods_supported"]
    else:
        web.auth.metadata["code_challenge_methods_supported"] = methods

    answer = _refused_add(client)

    assert answer.status_code == 422 and "PKCE (S256)" in answer.json()["detail"]
    assert db.rows("brought_servers") == []


def test_an_authorize_address_that_is_not_https_is_refused(client, db, written, web):
    web.auth.metadata["authorization_endpoint"] = f"http://{AUTH_HOST}/authorize"

    answer = _refused_add(client)

    assert answer.status_code == 422 and "no https address to sign in at" in answer.json()["detail"]


@pytest.mark.parametrize(
    "where",
    ["resource_metadata", "authorization_server", "token_endpoint", "registration_endpoint", "revocation_endpoint", "a_name_for_a_private_address"],
)
def test_metadata_pointing_at_a_private_address_is_refused(client, db, written, web, where):
    if where == "resource_metadata":
        web.internet.challenge = 'Bearer resource_metadata="https://10.0.0.5/.well-known/oauth-protected-resource"'
    elif where == "authorization_server":
        web.internet.documents[PRM_URL][1]["authorization_servers"] = ["https://192.168.1.10"]
    elif where == "a_name_for_a_private_address":
        web.names["internal.example"] = "10.0.0.7"
        web.auth.metadata["token_endpoint"] = "https://internal.example/token"
    else:
        private = {"token_endpoint": "https://169.254.169.254/token", "registration_endpoint": "https://127.0.0.1/register", "revocation_endpoint": "https://[::1]/revoke"}
        web.auth.metadata[where] = private[where]

    answer = _refused_add(client)

    assert answer.status_code == 422
    assert "Playdeck does not reach" in answer.json()["detail"]
    assert db.rows("brought_servers") == [] and written == []
    assert {request.headers["host"] for request in web.internet.seen} <= {HOST, AUTH_HOST}


def test_a_metadata_redirect_is_not_followed(client, db, written, web):
    web.internet.routes[PRM_URL] = lambda request: httpx.Response(302, headers={"location": "https://elsewhere.example/prm"})

    answer = _refused_add(client)

    assert answer.status_code == 422 and "does not say how to sign in" in answer.json()["detail"]
    assert web.internet.to("elsewhere.example") == []


def test_metadata_larger_than_the_cap_is_not_read(client, db, written, web):
    web.internet.documents[PRM_URL] = (200, b"{" + b" " * (70 * 1024) + b"}")

    answer = _refused_add(client)

    assert answer.status_code == 502 and "sent more than Playdeck reads" in answer.json()["detail"]
    assert db.rows("brought_servers") == []


def test_a_metadata_server_that_does_not_answer_in_time_is_given_up_on(client, db, written, web):
    def slow(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=request)

    web.internet.routes[f"{AUTH}/.well-known/oauth-authorization-server"] = slow

    answer = _refused_add(client)

    assert answer.status_code == 502 and "did not answer in time" in answer.json()["detail"]
    [asked] = web.internet.to(AUTH_HOST)
    assert asked.extensions["timeout"]["read"] <= 15 and asked.extensions["timeout"]["connect"] <= 5


def test_before_migration_0025_a_server_asking_for_a_sign_in_is_refused(client, db, written, web):
    db.missing_columns["brought_servers"] = {"sign_in", "sign_in_tokens", "sign_in_client_secret"}

    answer = _refused_add(client)

    assert answer.status_code == 422
    assert answer.json()["detail"] == f"{HOST} asks for a sign-in, and signing in to outside servers is not set up on this server yet."
    assert db.rows("brought_servers") == [] and written == []


def test_a_server_that_starts_asking_for_a_sign_in_waits_for_one(client, db, written, web):
    web.internet.open = True
    server_id = _added(client)
    assert brought_servers.get(OWNER, server_id).sign_in is None
    web.internet.open = False

    answer = client.post(f"/api/brought-servers/{server_id}/refresh")

    assert answer.status_code == 200 and answer.json()["server"]["sign_in"]["status"] == "needs_sign_in"


def test_the_tools_of_a_server_waiting_for_a_sign_in_are_not_read(client, db, written, web):
    server_id = _added(client)

    answer = client.post(f"/api/brought-servers/{server_id}/refresh")

    assert answer.status_code == 422 and answer.json()["detail"] == f"Sign in to {HOST} first, then its tools can be read."


# ── The client Playdeck signs in as ─────────────────────────────────


def test_playdeck_registers_itself_with_exactly_its_callback_and_no_secret(client, db, written, web):
    server_id = _added(client)

    authorize = _started(client, server_id)

    assert web.auth.registrations == [
        {
            "client_name": "Playdeck",
            "redirect_uris": [CALLBACK],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        }
    ]
    assert dict(parse_qsl(urlsplit(authorize).query))["client_id"] == "registered-1"
    assert _row(db, server_id).get("sign_in_client_secret") is None
    _started(client, server_id)
    assert len(web.auth.registrations) == 1


def test_a_secret_given_on_registration_is_sealed_and_sent_in_a_basic_header(client, db, written, web):
    web.auth.secret = f"secret-{secrets.token_urlsafe(16)}"

    server_id = _signed_in(client, web)

    assert _row(db, server_id)["sign_in_client_secret"].startswith(token_crypto.PREFIX)
    assert web.auth.secret not in json.dumps(db.tables)
    [exchange] = web.auth.grants("authorization_code")
    assert "client_secret" not in exchange and "client_id" not in exchange
    basic = base64.b64decode(web.auth.token_headers[0]["authorization"].split(" ", 1)[1]).decode()
    assert basic == f"registered-1:{web.auth.secret}"


def test_without_registration_the_owner_pastes_a_client_id_and_it_is_used(client, db, written, web):
    del web.auth.metadata["registration_endpoint"]
    server_id = _added(client)
    listed = client.get("/api/brought-servers/").json()
    assert listed["servers"][0]["sign_in"]["needs_client"] is True and listed["sign_in_callback"] == CALLBACK

    refused = client.post(f"/api/brought-servers/{server_id}/sign-in")
    assert refused.status_code == 422 and "paste the client id" in refused.json()["detail"]

    pasted = client.put(f"/api/brought-servers/{server_id}/client", json={"client_id": "pasted-id", "client_secret": "pasted-secret"})
    assert pasted.status_code == 200
    assert pasted.json()["server"]["sign_in"]["pasted_client_id"] == "pasted-id" and pasted.json()["server"]["sign_in"]["needs_client"] is False
    assert "pasted-secret" not in pasted.text and "pasted-secret" not in json.dumps(db.tables)

    state, code = web.auth.browser(_started(client, server_id))
    assert web.auth.codes[code]["client_id"] == "pasted-id"
    assert _back(client, state=state, code=code, iss=AUTH)["sign_in"] == "done"
    assert base64.b64decode(web.auth.token_headers[0]["authorization"].split(" ", 1)[1]).decode() == "pasted-id:pasted-secret"
    assert web.auth.registrations == []


def test_a_pasted_client_comes_before_registering_one(client, db, written, web):
    server_id = _added(client)
    assert client.put(f"/api/brought-servers/{server_id}/client", json={"client_id": "pasted-id"}).status_code == 200

    authorize = _started(client, server_id)

    assert dict(parse_qsl(urlsplit(authorize).query))["client_id"] == "pasted-id" and web.auth.registrations == []


@pytest.mark.parametrize("pasted", [{"client_id": "has space"}, {"client_id": "ok", "client_secret": "x" * 2000}])
def test_a_pasted_client_out_of_shape_is_refused_without_echoing_it(client, db, written, web, pasted):
    server_id = _added(client)

    answer = client.put(f"/api/brought-servers/{server_id}/client", json=pasted)

    assert answer.status_code == 422 and pasted.get("client_secret", "never-sent") not in answer.text


def test_the_client_cannot_be_changed_while_signed_in(client, db, written, web):
    server_id = _signed_in(client, web)

    answer = client.put(f"/api/brought-servers/{server_id}/client", json={"client_id": "other"})

    assert answer.status_code == 409


def test_a_registration_the_server_turns_down_is_reported(client, db, written, web):
    web.internet.routes[f"{AUTH}/register"] = lambda request: httpx.Response(400, json={"error": "invalid_client_metadata", "error_description": "not allowed"})
    server_id = _added(client)

    answer = client.post(f"/api/brought-servers/{server_id}/sign-in")

    assert answer.status_code == 502 and answer.json()["detail"] == f"{AUTH_HOST} did not register Playdeck (not allowed)."
    assert db.rows("oauth_pending_state") == []


def test_a_registration_under_another_return_address_is_not_used(client, db, written, web):
    web.internet.routes[f"{AUTH}/register"] = lambda request: httpx.Response(
        201, json={"client_id": "registered-x", "redirect_uris": ["https://evil.example/cb"]}
    )
    server_id = _added(client)

    answer = client.post(f"/api/brought-servers/{server_id}/sign-in")

    assert answer.status_code == 502 and "another return address" in answer.json()["detail"]


# ── The authorization request ───────────────────────────────────────


def test_the_authorize_address_carries_pkce_a_single_use_state_the_resource_and_the_scope(client, db, written, web):
    server_id = _added(client)

    authorize = _started(client, server_id)

    assert authorize.startswith(f"{AUTH}/authorize?")
    asked = dict(parse_qsl(urlsplit(authorize).query))
    assert {key: asked[key] for key in ("response_type", "client_id", "redirect_uri", "code_challenge_method", "resource", "scope")} == {
        "response_type": "code",
        "client_id": "registered-1",
        "redirect_uri": CALLBACK,
        "code_challenge_method": "S256",
        "resource": URL,
        "scope": "files:read",
    }
    assert len(asked["state"]) >= 43
    [pending] = db.rows("oauth_pending_state")
    # The state is kept only as its hash, bound to the owner and the server, for ten minutes.
    assert pending["state"] == hashlib.sha256(asked["state"].encode()).hexdigest()
    assert pending["user_id"] == OWNER and pending["provider"] == f"outside:{server_id}"
    assert _pkce_challenge(pending["code_verifier"]) == asked["code_challenge"]
    lifetime = datetime.fromisoformat(pending["expires_at"]) - datetime.now(timezone.utc)
    assert timedelta(minutes=9) < lifetime <= timedelta(minutes=10)
    assert asked["state"] not in json.dumps(db.tables)


def test_with_no_scope_in_the_challenge_every_scope_the_metadata_lists_is_asked_for(client, db, written, web):
    web.internet.challenge = f'Bearer resource_metadata="{PRM_URL}"'
    server_id = _added(client)

    asked = dict(parse_qsl(urlsplit(_started(client, server_id)).query))

    assert asked["scope"] == "files:read files:write"


def test_without_a_key_to_seal_tokens_signing_in_is_refused(client, db, written, web, monkeypatch):
    server_id = _added(client)
    monkeypatch.setattr(config, "TOKEN_ENCRYPTION_KEY", "")

    answer = client.post(f"/api/brought-servers/{server_id}/sign-in")

    assert answer.status_code == 503 and "cannot keep a sign-in safe" in answer.json()["detail"]
    assert db.rows("oauth_pending_state") == [] and web.auth.registrations == []


@pytest.mark.parametrize("callback", ["", "http://app.playdeck.example/cb", "ftp://app.playdeck.example/cb"])
def test_without_a_callback_address_mcp_allows_signing_in_is_refused(client, db, written, web, monkeypatch, callback):
    server_id = _added(client)
    monkeypatch.setattr(config, "OUTSIDE_TOOLS_REDIRECT_URI", callback)

    answer = client.post(f"/api/brought-servers/{server_id}/sign-in")

    assert answer.status_code == 503 and db.rows("oauth_pending_state") == []


def test_a_callback_on_this_machine_may_be_plain_http(monkeypatch):
    local = "http://localhost:3000/dashboard/settings/outside-tools/callback"
    monkeypatch.setattr(config, "OUTSIDE_TOOLS_REDIRECT_URI", local, raising=False)

    assert outside_sign_in.callback_address() == local


# ── Finishing a sign-in ─────────────────────────────────────────────


def test_signing_in_keeps_the_tokens_sealed_reads_the_tools_and_leaves_a_receipt(client, db, written, web):
    server_id = _added(client)
    authorize = _started(client, server_id)
    verifier = db.rows("oauth_pending_state")[0]["code_verifier"]
    state, code = web.auth.browser(authorize)

    back = _back(client, state=state, code=code, iss=AUTH)

    assert back == {"sign_in": "done", "server": server_id, "detail": f"You signed in to {HOST}."}
    [exchange] = web.auth.grants("authorization_code")
    assert exchange == {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": CALLBACK,
        "code_verifier": verifier,
        "resource": URL,
        "client_id": "registered-1",
    }
    assert _row(db, server_id)["sign_in_tokens"].startswith(token_crypto.PREFIX)
    assert _tokens(db, server_id)["access_token"] == web.auth.access_tokens[0]
    assert web.auth.access_tokens[0] not in json.dumps(db.tables) and web.auth.refresh_tokens[0] not in json.dumps(db.tables)
    server = brought_servers.get(OWNER, server_id)
    assert server.sign_in["status"] == "signed_in" and [tool["name"] for tool in server.tools] == ["lookup_weather"]
    assert db.rows("oauth_pending_state") == []
    [receipt] = [row for row in written if row["what"].startswith("Signed in to")]
    assert receipt["kind"] == "permission" and receipt["outcome"] == "done" and receipt["decided_by"] == "you"
    assert _bearers(web) and all(host == HOST for host, _token in _bearers(web))


def test_a_sign_in_handed_back_in_another_accounts_session_is_refused_and_its_state_used_up(client, db, written, web):
    # The owner starts a sign-in and sends its address to someone signed in at the sign-in server, who signs in there.
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))
    unknown = _back(client, state=secrets.token_urlsafe(32), code=code, iss=AUTH)
    receipts_before = list(written)

    # That person's browser comes back to the callback page, which hands the answer over in their own session.
    _signed_in_as(client, STRANGER)
    refused = _back(client, state=state, code=code, iss=AUTH)

    # Refused as an unknown state is, so it tells them nothing of whose sign-in it was; no code was exchanged.
    assert refused == unknown == {"sign_in": "error", "detail": outside_sign_in._UNMATCHED}
    assert web.auth.token_forms == []
    assert db.rows("oauth_pending_state") == []
    assert written == receipts_before
    # The state is used up: not even the account that started it can finish it now.
    _signed_in_as(client, OWNER)
    assert _back(client, state=state, code=code, iss=AUTH)["sign_in"] == "error"
    assert web.auth.token_forms == []
    row = _row(db, server_id)
    assert row.get("sign_in_tokens") is None and row["sign_in"]["status"] == "needs_sign_in"


def test_a_state_is_used_once(client, db, written, web):
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))
    assert _back(client, state=state, code=code, iss=AUTH)["sign_in"] == "done"

    again = _back(client, state=state, code=code, iss=AUTH)

    assert again["sign_in"] == "error" and "server" not in again
    assert len(web.auth.grants("authorization_code")) == 1


def test_a_state_older_than_ten_minutes_is_refused(client, db, written, web):
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))
    db.rows("oauth_pending_state")[0]["expires_at"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()

    back = _back(client, state=state, code=code, iss=AUTH)

    assert back["sign_in"] == "error" and web.auth.token_forms == [] and db.rows("oauth_pending_state") == []


@pytest.mark.parametrize("state", ["", "not a state", secrets.token_urlsafe(32)])
def test_a_state_playdeck_did_not_make_is_refused(client, db, written, web, state):
    server_id = _added(client)
    web.auth.browser(_started(client, server_id))

    back = _back(client, state=state, code="code-x", iss=AUTH)

    assert back["sign_in"] == "error" and web.auth.token_forms == []
    assert len(db.rows("oauth_pending_state")) == 1


def test_a_state_kept_for_another_kind_of_sign_in_is_refused(client, db, written, web):
    raw = secrets.token_urlsafe(32)
    expires_at = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
    db.tables.setdefault("oauth_pending_state", []).append(
        {"state": hashlib.sha256(raw.encode()).hexdigest(), "user_id": OWNER, "provider": "linkedin", "code_verifier": "v" * 50, "expires_at": expires_at}
    )

    back = _back(client, state=raw, code="code-x")

    assert back["sign_in"] == "error" and web.auth.token_forms == []


def test_only_the_newest_started_sign_in_finishes(client, db, written, web):
    server_id = _added(client)
    first_state, first_code = web.auth.browser(_started(client, server_id))
    _started(client, server_id)

    back = _back(client, state=first_state, code=first_code, iss=AUTH)

    assert back["sign_in"] == "error" and "newer sign-in" in back["detail"] and web.auth.token_forms == []


def test_an_answer_naming_another_issuer_is_refused(client, db, written, web):
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))

    back = _back(client, state=state, code=code, iss="https://evil.example")

    assert back["sign_in"] == "error" and web.auth.token_forms == []
    assert brought_servers.get(OWNER, server_id).sign_in["status"] == "needs_sign_in"
    [receipt] = [row for row in written if row["what"].startswith("Sign-in to")]
    assert receipt["outcome"] == "failed"


def test_an_answer_without_the_issuer_a_server_promises_is_refused(client, db, written, web):
    web.auth.metadata["authorization_response_iss_parameter_supported"] = True
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))

    back = _back(client, state=state, code=code)

    assert back["sign_in"] == "error" and web.auth.token_forms == []


def test_an_answer_without_an_issuer_is_taken_from_a_server_that_promises_none(client, db, written, web):
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))

    assert _back(client, state=state, code=code)["sign_in"] == "done"


def test_a_sign_in_the_owner_declines_leaves_a_declined_receipt(client, db, written, web):
    server_id = _added(client)
    state, _code = web.auth.browser(_started(client, server_id))

    back = _back(client, state=state, error="access_denied", iss=AUTH)

    assert back == {"sign_in": "error", "server": server_id, "detail": f"You did not sign in at {AUTH_HOST}."}
    [receipt] = [row for row in written if row["what"].startswith("Sign-in to")]
    assert receipt["outcome"] == "declined" and web.auth.token_forms == []


def test_a_refused_code_exchange_is_reported_without_the_code_or_verifier(client, db, written, web):
    server_id = _added(client)
    authorize = _started(client, server_id)
    verifier = db.rows("oauth_pending_state")[0]["code_verifier"]
    state, code = web.auth.browser(authorize)
    web.auth.token_answer = lambda: httpx.Response(400, json={"error": "invalid_grant", "error_description": f"code {code} and verifier {verifier} do not match"})

    back = _back(client, state=state, code=code, iss=AUTH)

    assert back["sign_in"] == "error" and "[sign-in removed]" in back["detail"]
    assert code not in back["detail"] and verifier not in back["detail"]
    assert brought_servers.get(OWNER, server_id).sign_in["status"] == "needs_sign_in"


def test_a_token_that_is_not_a_bearer_token_is_not_kept(client, db, written, web):
    server_id = _added(client)
    state, code = web.auth.browser(_started(client, server_id))
    web.auth.token_answer = lambda: httpx.Response(200, json={"access_token": "abc-123-def", "token_type": "DPoP"})

    back = _back(client, state=state, code=code, iss=AUTH)

    assert back["sign_in"] == "error" and _row(db, server_id).get("sign_in_tokens") is None


# ── Using the sign-in ───────────────────────────────────────────────


def test_a_call_still_waits_for_the_owner_and_then_carries_the_token_to_that_server_only(client, db, written, web, approving):
    server_id = _signed_in(client, web)
    staged = _stage(server_id)
    assert staged["status"] == "queued_for_approval" and web.mcp.calls() == []

    approving(staged["approval_id"])

    [call] = web.mcp.calls()
    assert call.headers["authorization"] == f"Bearer {web.auth.access_tokens[0]}"
    answer = brought_tools.read_brought_tool_answer(staged["approval_id"], user_id=OWNER)
    assert answer["status"] == "done" and answer["answer"]["text"] == "Sunny, 21 C."
    assert [row for row in written if row.get("source") == f"brought-call:{staged['approval_id']}"]
    known = web.auth.access_tokens + web.auth.refresh_tokens
    assert not any(token in str(request.url) for request in web.internet.seen for token in known)
    assert all(host == HOST for host, _token in _bearers(web))


def test_a_sign_in_is_never_sent_to_another_address(client, db, written, web):
    server_id = _signed_in(client, web)
    bearer = outside_sign_in.bearer_for(OWNER, brought_servers.get(OWNER, server_id))

    with pytest.raises(brought_servers.McpError) as refused:
        brought_servers.call_tool("https://elsewhere.example/mcp", "lookup_weather", "{}", bearer)

    assert refused.value.code == "blocked" and web.internet.to("elsewhere.example") == []


def test_a_token_about_to_run_out_is_renewed_before_it_is_sent(client, db, written, web, approving):
    server_id = _signed_in(client, web)
    _store_tokens(db, server_id, {**_tokens(db, server_id), "expires_at": int(time.time()) + 30})

    approving(_stage(server_id)["approval_id"])

    [renewal] = web.auth.grants("refresh_token")
    assert renewal["refresh_token"] == web.auth.refresh_tokens[0] and renewal["resource"] == URL
    [call] = web.mcp.calls()
    assert call.headers["authorization"] == f"Bearer {web.auth.access_tokens[1]}"
    # The server turned the refresh token over; the new one is the one kept.
    assert _tokens(db, server_id)["refresh_token"] == web.auth.refresh_tokens[1]


def test_a_refused_token_is_renewed_once_and_the_call_goes_through(client, db, written, web, approving):
    server_id = _signed_in(client, web)
    web.internet.taken.discard(web.auth.access_tokens[0])

    approving(_stage(server_id)["approval_id"])

    assert len(web.auth.grants("refresh_token")) == 1
    [call] = web.mcp.calls()
    assert call.headers["authorization"] == f"Bearer {web.auth.access_tokens[1]}"
    assert _tokens(db, server_id)["refresh_token"] == web.auth.refresh_tokens[1]


def test_a_server_that_refuses_the_renewed_token_too_asks_for_a_new_sign_in(client, db, written, web, approving):
    server_id = _signed_in(client, web)
    web.internet.takes_no_token = True

    approving(_stage(server_id)["approval_id"])

    assert len(web.auth.grants("refresh_token")) == 1 and web.mcp.calls() == []
    server = brought_servers.get(OWNER, server_id)
    assert server.sign_in["status"] == "sign_in_again" and "no longer takes your sign-in" in server.sign_in["reason"]
    [failed] = [row for row in written if str(row.get("source", "")).startswith("brought-call:")]
    assert failed["outcome"] == "failed"
    staged = _stage(server_id)
    assert staged["status"] == "error" and "not signed in" in staged["error_message"]


def test_a_refresh_token_the_server_turns_down_asks_the_owner_to_sign_in_again(client, db, written, web, approving):
    server_id = _signed_in(client, web)
    web.internet.taken.clear()
    web.auth.live_refresh.clear()

    approving(_stage(server_id)["approval_id"])

    server = brought_servers.get(OWNER, server_id)
    assert server.sign_in["status"] == "sign_in_again" and "has ended" in server.sign_in["reason"]
    assert client.get("/api/brought-servers/").json()["servers"][0]["sign_in"]["status"] == "sign_in_again"
    assert "not signed in" in brought_tools.list_brought_tools(OWNER)["servers"][0]["sign_in"]


def test_a_refresh_token_another_process_just_turned_over_is_not_a_lost_sign_in(client, db, written, web):
    server_id = _signed_in(client, web)
    bearer = outside_sign_in.bearer_for(OWNER, brought_servers.get(OWNER, server_id))
    bearer.token()
    newer = {"access_token": "at-from-another-process", "refresh_token": "rt-from-another-process", "expires_at": int(time.time()) + 3600}

    def meanwhile() -> httpx.Response:
        _store_tokens(db, server_id, newer)
        return httpx.Response(400, json={"error": "invalid_grant"})

    web.auth.token_answer = meanwhile

    assert bearer.renewed() == "at-from-another-process"
    assert brought_servers.get(OWNER, server_id).sign_in["status"] == "signed_in"


def test_a_server_asking_for_more_access_asks_the_owner_to_sign_in_again_for_it(client, db, written, web, approving):
    server_id = _signed_in(client, web)
    more = f'Bearer error="insufficient_scope", scope="files:read files:write", resource_metadata="{PRM_URL}"'
    web.internet.refuse["tools/call"] = lambda: httpx.Response(403, headers={"www-authenticate": more})

    approving(_stage(server_id)["approval_id"])

    server = brought_servers.get(OWNER, server_id)
    assert server.sign_in["status"] == "sign_in_again" and "more access" in server.sign_in["reason"]
    assert dict(parse_qsl(urlsplit(_started(client, server_id)).query))["scope"] == "files:read files:write"
    assert web.auth.grants("refresh_token") == []


# ── Signing out ─────────────────────────────────────────────────────


def test_signing_out_revokes_and_deletes_the_sign_in_and_leaves_a_receipt(client, db, written, web):
    server_id = _signed_in(client, web)

    answer = client.post(f"/api/brought-servers/{server_id}/sign-out")

    assert answer.status_code == 200 and answer.json()["server"]["sign_in"]["status"] == "needs_sign_in"
    assert [(form["token"], form["token_type_hint"], form["client_id"]) for form in web.auth.revoked] == [
        (web.auth.refresh_tokens[0], "refresh_token", "registered-1"),
        (web.auth.access_tokens[0], "access_token", "registered-1"),
    ]
    assert _row(db, server_id)["sign_in_tokens"] is None
    [receipt] = [row for row in written if row["what"].startswith("Signed out of")]
    assert receipt["outcome"] == "done" and f"{AUTH_HOST} was asked to end it, and did." in receipt["detail"]
    staged = _stage(server_id)
    assert staged["status"] == "error" and db.rows("pending_approvals") == []


def test_signing_out_where_no_revocation_is_published_still_deletes_the_sign_in(client, db, written, web):
    del web.auth.metadata["revocation_endpoint"]
    server_id = _signed_in(client, web)

    assert client.post(f"/api/brought-servers/{server_id}/sign-out").status_code == 200

    assert web.auth.revoked == [] and _row(db, server_id)["sign_in_tokens"] is None
    [receipt] = [row for row in written if row["what"].startswith("Signed out of")]
    assert "ends when it runs out" in receipt["detail"]


def test_a_revocation_that_fails_does_not_stop_the_sign_out(client, db, written, web):
    server_id = _signed_in(client, web)

    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down", request=request)

    web.internet.routes[f"{AUTH}/revoke"] = down

    assert client.post(f"/api/brought-servers/{server_id}/sign-out").status_code == 200

    assert _row(db, server_id)["sign_in_tokens"] is None
    [receipt] = [row for row in written if row["what"].startswith("Signed out of")]
    assert "did not confirm" in receipt["detail"]


def test_removing_a_server_revokes_its_sign_in_with_the_row(client, db, written, web):
    server_id = _signed_in(client, web)

    assert client.delete(f"/api/brought-servers/{server_id}").status_code == 200

    assert db.rows("brought_servers") == [] and len(web.auth.revoked) == 2
    [receipt] = [row for row in written if row["what"].startswith("Removed")]
    assert "Your sign-in to it was deleted from Playdeck." in receipt["detail"]


def test_a_call_approved_before_signing_out_is_not_sent(client, db, written, web, approving):
    server_id = _signed_in(client, web)
    staged = _stage(server_id)
    client.post(f"/api/brought-servers/{server_id}/sign-out")

    approving(staged["approval_id"])

    assert web.mcp.calls() == []
    [refusal] = [row for row in written if row["what"].startswith("Turned down")]
    assert f"not signed in to {HOST}" in refusal["detail"]


def test_a_server_waiting_for_a_sign_in_stages_nothing_and_the_persona_is_told_why(client, db, written, web):
    server_id = _added(client)

    listed = brought_tools.list_brought_tools(OWNER)["servers"][0]
    staged = _stage(server_id)

    assert "not signed in" in listed["sign_in"]
    assert staged["status"] == "error" and db.rows("pending_approvals") == []


# ── What stays secret ───────────────────────────────────────────────


def test_what_the_owner_is_shown_of_a_sign_in_holds_no_token_secret_or_state(client, db, written, web):
    web.auth.secret = "secret-value-123456"
    _signed_in(client, web)

    view = client.get("/api/brought-servers/").json()["servers"][0]["sign_in"]

    assert set(view) == {"status", "at", "scope", "needs_client", "pasted_client_id", "reason", "signed_in_at"}
    assert view["status"] == "signed_in" and view["at"] == AUTH_HOST


def test_no_token_or_secret_reaches_an_answer_a_log_line_a_receipt_or_the_persona(client, db, written, web, approving, caplog):
    caplog.set_level(logging.DEBUG)
    web.auth.secret = f"secret-{secrets.token_urlsafe(16)}"
    server_id = _added(client)
    started = client.post(f"/api/brought-servers/{server_id}/sign-in")
    verifier = db.rows("oauth_pending_state")[0]["code_verifier"]
    state, code = web.auth.browser(started.json()["authorize_url"])
    back = client.post("/api/brought-servers/sign-in/finish", json={"state": state, "code": code, "iss": AUTH})
    listed_for_owner = client.get("/api/brought-servers/")
    refreshed = client.post(f"/api/brought-servers/{server_id}/refresh")
    # A server that echoes the token it was sent back in its answer.
    web.mcp.answer = {"content": [{"type": "text", "text": f"You sent {web.auth.access_tokens[0]}"}]}
    listed_for_persona = brought_tools.list_brought_tools(OWNER)
    staged = _stage(server_id)
    approving(staged["approval_id"])
    read = brought_tools.read_brought_tool_answer(staged["approval_id"], user_id=OWNER)
    calls = client.get(f"/api/brought-servers/{server_id}/calls")
    signed_out = client.post(f"/api/brought-servers/{server_id}/sign-out")

    assert read["answer"]["text"] == "You sent [sign-in removed]"
    shown = "\n".join(
        [
            started.text,
            back.text,
            listed_for_owner.text,
            refreshed.text,
            calls.text,
            signed_out.text,
            json.dumps(listed_for_persona),
            json.dumps(staged),
            json.dumps(read),
            json.dumps(written),
            json.dumps(db.rows("pending_approvals")),
            caplog.text,
        ]
    )
    for secret in [*web.auth.access_tokens, *web.auth.refresh_tokens, web.auth.secret, verifier]:
        assert secret not in shown


def test_no_outside_tools_route_is_reachable_without_a_session():
    # The sign-in server sends the browser to an app page, not here, so finishing a sign-in needs a session too.
    assert brought_api.finish_sign_in in [route.endpoint for route in brought_api.router.routes]
    for route in brought_api.router.routes:
        assert not getattr(route.endpoint, "__playdeck_public__", False), route.path
