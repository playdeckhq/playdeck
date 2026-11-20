"""Signing in with a Concordium wallet: the message, its one use, and who it signs in."""

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from postgrest.exceptions import APIError
from starlette.requests import Request
from supabase_auth.errors import AuthApiError

import config
from agent.concordium import dev_signer, gate, wallet_signin
from api import wallet_auth

# The fixture below stands in for the question to the gateway. The last tests here ask it for real.
_ask_the_gateway = gate.check_wallet_signature

ACCOUNT = "3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s"
OTHER_ACCOUNT = "4ZJBYQbVp3zVZyjCXfZAAYBVkJMyVj8UKUNj9ox5YqTCBdBq2M"
SIGNATURE = {"0": {"0": "ab" * 64}}
NONCE_NOBODY_GOT = "0" * 64


def _when(text: str) -> datetime:
    return datetime.fromisoformat(text)


class _Query:
    """One statement against a table held in memory, with the filters the sign-in uses."""

    def __init__(self, database: "_Database", name: str):
        self._database, self._name = database, name
        self._action, self._payload, self._tests = "select", None, []

    def select(self, _columns="*"):
        self._action = "select"
        return self

    def insert(self, row):
        self._action, self._payload = "insert", row
        return self

    def update(self, changes):
        self._action, self._payload = "update", changes
        return self

    def delete(self):
        self._action = "delete"
        return self

    def eq(self, column, value):
        self._tests.append(lambda row: row.get(column) == value)
        return self

    def is_(self, column, value):
        assert value == "null"
        self._tests.append(lambda row: row.get(column) is None)
        return self

    def gt(self, column, value):
        self._tests.append(lambda row: _when(row[column]) > _when(value))
        return self

    def lt(self, column, value):
        self._tests.append(lambda row: _when(row[column]) < _when(value))
        return self

    def limit(self, _count):
        return self

    def execute(self):
        rows = self._database.rows[self._name]
        if self._action == "insert":
            key = self._database.keys[self._name]
            if any(all(row[column] == self._payload[column] for column in key) for row in rows):
                raise APIError({"message": "duplicate key value", "code": "23505"})
            if self._database.fail_insert_into == self._name:
                raise APIError({"message": "the database is away", "code": "08006"})
            rows.append({"used_at": None, **self._payload} if self._name == wallet_signin.CHALLENGE_TABLE else dict(self._payload))
            return SimpleNamespace(data=[self._payload])
        matching = [row for row in rows if all(test(row) for test in self._tests)]
        if self._action == "update":
            for row in matching:
                row.update(self._payload)
        if self._action == "delete":
            self._database.rows[self._name] = [row for row in rows if row not in matching]
        return SimpleNamespace(data=[dict(row) for row in matching])


class _Admin:
    """Supabase's user administration, as far as the sign-in uses it."""

    def __init__(self):
        self.users: dict[str, dict] = {}
        self.deleted: list[str] = []
        self.links: list[str] = []
        # Called after a user is made. A test uses it to have another sign-in get in between.
        self.after_create = lambda: None

    def create_user(self, attributes):
        if any(user["email"] == attributes["email"] for user in self.users.values()):
            raise AuthApiError("A user with this email address has already been registered", 422, "email_exists")
        user_id = f"user-{len(self.users) + len(self.deleted) + 1}"
        self.users[user_id] = dict(attributes)
        self.after_create()
        return SimpleNamespace(user=SimpleNamespace(id=user_id))

    def get_user_by_id(self, user_id):
        return SimpleNamespace(user=SimpleNamespace(id=user_id, email=self.users[user_id]["email"]))

    def generate_link(self, params):
        assert params["type"] == "magiclink"
        self.links.append(params["email"])
        return SimpleNamespace(properties=SimpleNamespace(hashed_token=f"token-for-{params['email']}"))

    def delete_user(self, user_id):
        del self.users[user_id]
        self.deleted.append(user_id)


class _Database:
    def __init__(self):
        self.rows = {wallet_signin.CHALLENGE_TABLE: [], wallet_signin.ACCOUNTS_TABLE: []}
        self.keys = {wallet_signin.CHALLENGE_TABLE: ["nonce"], wallet_signin.ACCOUNTS_TABLE: ["network", "account"]}
        self.fail_insert_into: str | None = None
        self.auth = SimpleNamespace(admin=_Admin())

    def table(self, name):
        return _Query(self, name)


class _Gate:
    """The gateway's answer about a signature. Says yes for the account that was asked about, unless told otherwise."""

    def __init__(self):
        self.asked: list[tuple[str, str, dict]] = []
        self.answer = None
        self.failure: Exception | None = None

    def __call__(self, account, message, signature):
        self.asked.append((account, message, signature))
        if self.failure is not None:
            raise self.failure
        return self.answer if self.answer is not None else gate.WalletSignature(valid=True, account=account)


@pytest.fixture
def world(monkeypatch):
    """A database, a gateway that can be reached, and this server set up for testnet with no test key."""
    database, checker = _Database(), _Gate()
    # A developer's own settings may hold a test key. These tests say for themselves when there is one.
    monkeypatch.setattr(dev_signer, "can_sign_messages", lambda: False)
    monkeypatch.setattr(config, "get_supabase", lambda: database)
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "http://gateway.internal:8010")
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "the-gate-key-for-these-tests")
    monkeypatch.setattr(config, "CONCORDIUM_NETWORK", "testnet")
    monkeypatch.setattr(config, "FRONTEND_URL", "https://app.example.com/")
    monkeypatch.setattr(gate, "check_wallet_signature", checker)
    return SimpleNamespace(database=database, gate=checker, admin=database.auth.admin)


def _refused(action, *arguments) -> wallet_signin.WalletSignInError:
    with pytest.raises(wallet_signin.WalletSignInError) as caught:
        action(*arguments)
    return caught.value


# ── The message ───────────────────────────────────────────────────────


def test_the_message_says_who_where_and_what_signing_does(world):
    handed = wallet_signin.challenge(ACCOUNT)
    lines = handed["message"].split("\n")
    assert lines[0] == wallet_signin.FIRST_LINE
    assert lines[1] == ACCOUNT
    assert "It sends no transaction and costs nothing." in handed["message"]
    assert "Site: https://app.example.com" in lines
    assert "Network: Concordium testnet" in lines
    assert f"Nonce: {handed['nonce']}" in lines
    assert len(handed["nonce"]) == 64

    [row] = world.database.rows[wallet_signin.CHALLENGE_TABLE]
    assert (row["account"], row["message"], row["used_at"]) == (ACCOUNT, handed["message"], None)
    lifetime = _when(row["expires_at"]) - datetime.now(timezone.utc)
    assert timedelta(minutes=4) < lifetime <= timedelta(minutes=5)


def test_no_two_messages_are_the_same(world):
    first, second = wallet_signin.challenge(ACCOUNT), wallet_signin.challenge(ACCOUNT)
    assert first["nonce"] != second["nonce"]
    assert first["message"] != second["message"]


@pytest.mark.parametrize("given", ["", "not-an-address", ACCOUNT[:-1], ACCOUNT + "1", ACCOUNT[:-1] + "0", ACCOUNT[:-1] + "\n"])
def test_a_message_is_written_only_for_something_shaped_like_an_account(world, given):
    assert _refused(wallet_signin.challenge, given).status == 400
    assert world.database.rows[wallet_signin.CHALLENGE_TABLE] == []


def test_messages_nobody_signed_are_cleared_when_the_next_one_is_written(world):
    wallet_signin.challenge(ACCOUNT)
    world.database.rows[wallet_signin.CHALLENGE_TABLE][0]["expires_at"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    fresh = wallet_signin.challenge(ACCOUNT)
    assert [row["nonce"] for row in world.database.rows[wallet_signin.CHALLENGE_TABLE]] == [fresh["nonce"]]


def test_without_a_gateway_no_message_is_handed_out(world, monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "")
    assert wallet_signin.available() is False
    with pytest.raises(wallet_signin.WalletSignInUnavailable):
        wallet_signin.challenge(ACCOUNT)


def test_the_test_key_signs_exactly_the_messages_this_module_writes():
    script = Path(__file__).resolve().parents[3] / "scripts" / "concordium-sign-message.mjs"
    assert f"const FIRST_LINE = '{wallet_signin.FIRST_LINE}';" in script.read_text(encoding="utf-8")


# ── Signing in ────────────────────────────────────────────────────────


def test_a_signed_message_signs_the_account_in_as_a_user_of_its_own(world):
    handed = wallet_signin.challenge(ACCOUNT)
    signed_in = wallet_signin.sign_in(handed["nonce"], SIGNATURE)

    assert world.gate.asked == [(ACCOUNT, handed["message"], SIGNATURE)]
    [(user_id, user)] = world.admin.users.items()
    assert signed_in == {"token_hash": f"token-for-{user['email']}", "account": ACCOUNT}
    assert user["email"].endswith(f"@{config.WALLET_SIGNIN_EMAIL_DOMAIN}")
    assert len(user["email"].split("@")[0]) <= 64
    assert user["email_confirm"] is True
    assert user["app_metadata"] == {"concordium_account": ACCOUNT, "concordium_network": "testnet"}
    assert user["user_metadata"] == {"name": "3fNm…Ua9s", "concordium_account": ACCOUNT}
    assert world.database.rows[wallet_signin.ACCOUNTS_TABLE] == [{"network": "testnet", "account": ACCOUNT, "user_id": user_id}]


def test_the_same_account_is_the_same_user_every_time(world):
    first = wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    again = wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    assert first == again
    assert len(world.admin.users) == 1


def test_two_accounts_are_two_users(world):
    wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    wallet_signin.sign_in(wallet_signin.challenge(OTHER_ACCOUNT)["nonce"], SIGNATURE)
    assert len(world.admin.users) == 2
    assert len({row["user_id"] for row in world.database.rows[wallet_signin.ACCOUNTS_TABLE]}) == 2


def test_a_person_keeps_their_user_when_its_address_changes(world):
    wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    [(user_id, user)] = world.admin.users.items()
    user["email"] = "someone@example.com"
    again = wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    assert again["token_hash"] == "token-for-someone@example.com"
    assert list(world.admin.users) == [user_id]


def test_a_signed_message_works_once(world):
    handed = wallet_signin.challenge(ACCOUNT)
    wallet_signin.sign_in(handed["nonce"], SIGNATURE)
    assert _refused(wallet_signin.sign_in, handed["nonce"], SIGNATURE).status == 401
    assert len(world.gate.asked) == 1
    assert len(world.admin.links) == 1


def test_a_message_that_has_run_out_signs_nobody_in(world):
    handed = wallet_signin.challenge(ACCOUNT)
    world.database.rows[wallet_signin.CHALLENGE_TABLE][0]["expires_at"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    assert _refused(wallet_signin.sign_in, handed["nonce"], SIGNATURE).status == 401
    assert world.gate.asked == []


@pytest.mark.parametrize("nonce", [NONCE_NOBODY_GOT, "", "abc", "A" * 64, "0" * 63 + "\n"])
def test_a_nonce_this_site_did_not_hand_out_signs_nobody_in(world, nonce):
    wallet_signin.challenge(ACCOUNT)
    assert _refused(wallet_signin.sign_in, nonce, SIGNATURE).status in (400, 401)
    assert world.gate.asked == []
    assert world.admin.users == {}


@pytest.mark.parametrize(
    ("reason", "words"),
    [
        ("not_signed_by_account", "not from that account"),
        ("no_such_account", "no such account"),
        ("not_the_account_address", "own address"),
        ("something_new", "not from that account"),
    ],
)
def test_a_signature_the_chain_does_not_bear_out_signs_nobody_in(world, reason, words):
    world.gate.answer = gate.WalletSignature(valid=False, reason=reason)
    handed = wallet_signin.challenge(ACCOUNT)
    refusal = _refused(wallet_signin.sign_in, handed["nonce"], SIGNATURE)
    assert refusal.status == 401
    assert words in str(refusal)
    assert world.admin.users == {}
    # The message is spent all the same: one try for each message.
    assert _refused(wallet_signin.sign_in, handed["nonce"], SIGNATURE).status == 401
    assert len(world.gate.asked) == 1


def test_the_account_is_the_one_the_chain_names_not_the_one_the_browser_named(world):
    world.gate.answer = gate.WalletSignature(valid=True, account=OTHER_ACCOUNT)
    signed_in = wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    assert signed_in["account"] == OTHER_ACCOUNT
    assert [row["account"] for row in world.database.rows[wallet_signin.ACCOUNTS_TABLE]] == [OTHER_ACCOUNT]


def test_nobody_is_signed_in_on_a_guess_when_the_chain_cannot_be_asked(world):
    world.gate.failure = gate.GateUnavailable("The gate could not be reached (ConnectError).")
    with pytest.raises(wallet_signin.WalletSignInUnavailable):
        wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    assert world.admin.users == {}


def test_what_is_not_a_signature_is_said_to_be_so(world):
    world.gate.failure = gate.BadWalletSignature("The gate does not read that as a signature.")
    assert _refused(wallet_signin.sign_in, wallet_signin.challenge(ACCOUNT)["nonce"], {"0": "nothing"}).status == 400
    assert world.admin.users == {}


def test_someone_sitting_on_the_placeholder_address_gets_nothing_and_stops_nobody(world):
    squatter = world.admin.create_user({"email": wallet_signin._placeholder_email(ACCOUNT), "password": "theirs"}).user.id
    signed_in = wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)

    [row] = world.database.rows[wallet_signin.ACCOUNTS_TABLE]
    assert row["user_id"] != squatter
    assert signed_in["token_hash"] == f"token-for-{world.admin.users[row['user_id']]['email']}"
    assert "app_metadata" not in world.admin.users[squatter]
    assert world.admin.deleted == []


def test_two_first_sign_ins_at_once_end_as_one_user(world):
    def another_sign_in_gets_there_first():
        world.admin.after_create = lambda: None
        world.admin.users["user-first"] = {"email": "ccd-first@wallet.example"}
        world.database.rows[wallet_signin.ACCOUNTS_TABLE].append({"network": "testnet", "account": ACCOUNT, "user_id": "user-first"})

    world.admin.after_create = another_sign_in_gets_there_first
    signed_in = wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)

    assert signed_in["token_hash"] == "token-for-ccd-first@wallet.example"
    assert list(world.admin.users) == ["user-first"]
    assert len(world.admin.deleted) == 1


def test_a_user_made_for_nothing_is_not_left_behind(world):
    world.database.fail_insert_into = wallet_signin.ACCOUNTS_TABLE
    with pytest.raises(APIError):
        wallet_signin.sign_in(wallet_signin.challenge(ACCOUNT)["nonce"], SIGNATURE)
    assert world.admin.users == {}
    assert len(world.admin.deleted) == 1


# ── The test key, on a developer's own machine ────────────────────────


@pytest.fixture
def test_key(world, monkeypatch):
    """A machine with a test key whose account is ACCOUNT. The signing itself is stood in for."""
    signed: list[str] = []
    monkeypatch.setattr(dev_signer, "can_sign_messages", lambda: True)
    monkeypatch.setattr(dev_signer, "owner_account", lambda: ACCOUNT)
    monkeypatch.setattr(dev_signer, "sign_message", lambda message: signed.append(message) or SIGNATURE)
    return signed


def test_the_test_key_signs_a_waiting_message_for_its_own_account(world, test_key):
    handed = wallet_signin.challenge(ACCOUNT)
    assert wallet_signin.dev_signature(handed["nonce"]) == SIGNATURE
    assert test_key == [handed["message"]]
    # Signing does not use the message up. Signing in with it does.
    assert wallet_signin.sign_in(handed["nonce"], SIGNATURE)["account"] == ACCOUNT


def test_the_test_key_signs_for_no_other_account_and_no_spent_message(world, test_key):
    assert _refused(wallet_signin.dev_signature, wallet_signin.challenge(OTHER_ACCOUNT)["nonce"]).status == 403
    spent = wallet_signin.challenge(ACCOUNT)
    wallet_signin.sign_in(spent["nonce"], SIGNATURE)
    assert _refused(wallet_signin.dev_signature, spent["nonce"]).status == 401
    assert _refused(wallet_signin.dev_signature, NONCE_NOBODY_GOT).status == 401
    assert test_key == []


def test_without_a_test_key_there_is_nothing_to_sign_with(world):
    assert wallet_signin.dev_account() is None
    assert _refused(wallet_signin.dev_signature, wallet_signin.challenge(ACCOUNT)["nonce"]).status == 404


# ── The routes ────────────────────────────────────────────────────────


def _request(peer: str = "127.0.0.1", forwarded_for: str | None = None) -> Request:
    headers = [] if forwarded_for is None else [(b"x-forwarded-for", forwarded_for.encode())]
    return Request({"type": "http", "method": "POST", "path": "/", "headers": headers, "client": (peer, 50000)})


@pytest.fixture(autouse=True)
def _nobody_has_asked_yet():
    wallet_auth._challenge_hits.clear()
    wallet_auth._verify_hits.clear()


def _status(call) -> int:
    with pytest.raises(HTTPException) as caught:
        asyncio.run(call)
    return caught.value.status_code


def test_the_routes_hand_out_a_message_and_take_it_back_signed(world):
    handed = asyncio.run(wallet_auth.wallet_challenge(wallet_auth.ChallengeRequest(account=f" {ACCOUNT} "), _request()))
    signed_in = asyncio.run(wallet_auth.wallet_verify(wallet_auth.VerifyRequest(nonce=handed["nonce"], signature=SIGNATURE), _request()))
    assert signed_in["account"] == ACCOUNT
    assert signed_in["token_hash"].startswith("token-for-ccd-")


def test_the_routes_answer_a_refusal_and_an_outage_differently(world):
    assert _status(wallet_auth.wallet_challenge(wallet_auth.ChallengeRequest(account="nonsense"), _request())) == 400
    assert _status(wallet_auth.wallet_verify(wallet_auth.VerifyRequest(nonce=NONCE_NOBODY_GOT, signature=SIGNATURE), _request())) == 401

    world.gate.failure = gate.GateUnavailable("The gate could not be reached (ConnectError).")
    handed = asyncio.run(wallet_auth.wallet_challenge(wallet_auth.ChallengeRequest(account=ACCOUNT), _request()))
    assert _status(wallet_auth.wallet_verify(wallet_auth.VerifyRequest(nonce=handed["nonce"], signature=SIGNATURE), _request())) == 503


def test_one_caller_cannot_ask_without_end(world):
    ask = lambda peer: wallet_auth.wallet_challenge(wallet_auth.ChallengeRequest(account=ACCOUNT), _request(peer))  # noqa: E731
    for _ in range(wallet_auth._MAX_PER_WINDOW):
        asyncio.run(ask("203.0.113.9"))
    assert _status(ask("203.0.113.9")) == 429
    # Someone else is not held up by it.
    assert asyncio.run(ask("203.0.113.10"))["nonce"]


def test_the_page_is_told_whether_the_wallet_can_be_offered(world, monkeypatch):
    assert wallet_auth.wallet_config(_request()) == {"available": True, "network": "testnet", "dev_account": None}
    monkeypatch.setattr(config, "CONCORDIUM_GATE_KEY", "")
    assert wallet_auth.wallet_config(_request())["available"] is False


@pytest.mark.parametrize(
    ("peer", "forwarded_for", "offered"),
    [
        ("127.0.0.1", None, True),
        ("::1", None, True),
        # A proxy in front means the caller is somewhere else, whatever a header says.
        ("172.18.0.5", None, False),
        ("203.0.113.9", None, False),
        ("203.0.113.9", "127.0.0.1", False),
    ],
)
def test_the_test_key_is_offered_on_this_machine_only(world, test_key, peer, forwarded_for, offered):
    request = _request(peer, forwarded_for)
    assert wallet_auth.wallet_config(request)["dev_account"] == (ACCOUNT if offered else None)

    handed = wallet_signin.challenge(ACCOUNT)
    sign = wallet_auth.wallet_dev_sign(wallet_auth.DevSignRequest(nonce=handed["nonce"]), request)
    if offered:
        assert asyncio.run(sign) == {"signature": SIGNATURE}
    else:
        assert _status(sign) == 404
        assert test_key == []


def test_the_test_key_route_does_not_exist_on_a_server_without_one(world):
    handed = wallet_signin.challenge(ACCOUNT)
    assert _status(wallet_auth.wallet_dev_sign(wallet_auth.DevSignRequest(nonce=handed["nonce"]), _request())) == 404


# ── The question to the gateway ───────────────────────────────────────


@pytest.fixture
def gateway(world, monkeypatch):
    """A gateway that records what it was asked and answers as the test says."""
    asked: list[dict] = []
    said = SimpleNamespace(status=200, body={"valid": True, "account": ACCOUNT}, failure=None)

    def post(url, *, headers, json, timeout):
        asked.append({"url": url, "headers": headers, "json": json})
        if said.failure is not None:
            raise said.failure
        return httpx.Response(said.status, json=said.body)

    monkeypatch.setattr(httpx, "post", post)
    return SimpleNamespace(asked=asked, said=said)


def test_the_gateway_is_asked_with_the_gate_key_and_its_yes_names_the_account(gateway):
    assert _ask_the_gateway(ACCOUNT, "the message", SIGNATURE) == gate.WalletSignature(valid=True, account=ACCOUNT)
    assert gateway.asked == [
        {
            "url": "http://gateway.internal:8010/internal/wallet-signature",
            "headers": {"X-Gate-Key": "the-gate-key-for-these-tests"},
            "json": {"account": ACCOUNT, "message": "the message", "signature": SIGNATURE},
        }
    ]


def test_the_gateways_no_comes_with_its_reason(gateway):
    gateway.said.body = {"valid": False, "reason": "not_signed_by_account"}
    assert _ask_the_gateway(ACCOUNT, "the message", SIGNATURE) == gate.WalletSignature(valid=False, reason="not_signed_by_account")


def test_without_a_gateway_there_is_nobody_to_ask(gateway, monkeypatch):
    monkeypatch.setattr(config, "CONCORDIUM_GATEWAY_URL", "")
    assert _ask_the_gateway(ACCOUNT, "the message", SIGNATURE) is None
    assert gateway.asked == []


def test_what_the_gateway_cannot_read_as_a_signature_is_a_bad_signature(gateway):
    gateway.said.status, gateway.said.body = 400, {"error": "bad_wallet_signature"}
    with pytest.raises(gate.BadWalletSignature):
        _ask_the_gateway(ACCOUNT, "the message", {"0": "nothing"})


@pytest.mark.parametrize(
    ("status", "body"),
    [
        (503, {"error": "chain_unavailable"}),
        (401, {"error": "gate_key_required"}),
        (200, {"valid": "yes"}),
        (200, ["valid"]),
        # A yes that names nobody is not a yes.
        (200, {"valid": True}),
        (200, {"valid": True, "account": ""}),
    ],
)
def test_anything_else_from_the_gateway_is_not_an_answer(gateway, status, body):
    gateway.said.status, gateway.said.body = status, body
    with pytest.raises(gate.GateUnavailable):
        _ask_the_gateway(ACCOUNT, "the message", SIGNATURE)


def test_a_gateway_that_cannot_be_reached_is_not_an_answer(gateway):
    gateway.said.failure = httpx.ConnectError("connection refused")
    with pytest.raises(gate.GateUnavailable):
        _ask_the_gateway(ACCOUNT, "the message", SIGNATURE)
