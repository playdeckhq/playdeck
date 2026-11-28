"""
Signing in with a passkey, driven by a passkey made of a real P-256 key, so the library's own checks run.
"""

import asyncio
import base64
import hashlib
import json
import secrets
import struct
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import HTTPException
from postgrest.exceptions import APIError
from webauthn.helpers import encode_cbor

import config
from agent import passkey_signin
from api import passkey_auth

ORIGIN = "https://app.playdeck.test"
RP_ID = "app.playdeck.test"


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


class _Query:
    """One statement against a table held in memory, with the filters the sign-in uses."""

    def __init__(self, database, name):
        self._database, self._name = database, name
        self._action, self._payload, self._tests, self._counted = "select", None, [], False

    def select(self, _columns="*", count=None):
        self._counted = count == "exact"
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

    def is_(self, column, _null):
        self._tests.append(lambda row: row.get(column) is None)
        return self

    def gt(self, column, value):
        self._tests.append(lambda row: datetime.fromisoformat(row[column]) > datetime.fromisoformat(value))
        return self

    def lt(self, column, value):
        self._tests.append(lambda row: datetime.fromisoformat(row[column]) < datetime.fromisoformat(value))
        return self

    def limit(self, _count):
        return self

    def execute(self):
        if self._database.missing:
            raise APIError({"message": "Could not find the table", "code": "PGRST205"})
        rows = self._database.rows.setdefault(self._name, [])
        if self._action == "insert":
            key = "credential_id" if self._name == passkey_signin.PASSKEY_TABLE else "challenge_hash"
            if any(row[key] == self._payload[key] for row in rows):
                raise APIError({"message": "duplicate key value", "code": "23505"})
            rows.append({"used_at": None, "created_at": datetime.now(timezone.utc).isoformat(), **self._payload})
            return SimpleNamespace(data=[self._payload], count=None)
        matching = [row for row in rows if all(test(row) for test in self._tests)]
        if self._action == "update":
            for row in matching:
                row.update(self._payload)
        if self._action == "delete":
            self._database.rows[self._name] = [row for row in rows if row not in matching]
        return SimpleNamespace(data=[dict(row) for row in matching], count=len(matching) if self._counted else None)


class _Supabase:
    def __init__(self):
        self.rows, self.missing, self.users, self.deleted = {}, False, {}, []
        self.auth = SimpleNamespace(admin=self)

    def table(self, name):
        return _Query(self, name)

    def create_user(self, attributes):
        user_id = f"user-{len(self.users) + 1}"
        self.users[user_id] = attributes
        return SimpleNamespace(user=SimpleNamespace(id=user_id))

    def get_user_by_id(self, user_id):
        return SimpleNamespace(user=SimpleNamespace(email=self.users[user_id]["email"]))

    def generate_link(self, params):
        return SimpleNamespace(properties=SimpleNamespace(hashed_token=f"token-for-{params['email']}"))

    def delete_user(self, user_id):
        self.deleted.append(user_id)
        del self.users[user_id]


class _Device:
    """A passkey on a device: makes one, and answers questions with it."""

    def __init__(self):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.id = secrets.token_bytes(32)
        self.count = 0

    def _client_data(self, kind, options, origin):
        return json.dumps({"type": kind, "challenge": options["challenge"], "origin": origin, "crossOrigin": False}).encode()

    def _authenticator_data(self, rp_id, verified, attested=b""):
        # Flags, from WebAuthn section 6.1: user present 0x01, user verified 0x04, attested credential data 0x40.
        flags = 0x01 | (0x04 if verified else 0) | (0x40 if attested else 0)
        return hashlib.sha256(rp_id.encode()).digest() + bytes([flags]) + struct.pack(">I", self.count) + attested

    def make(self, options, origin=ORIGIN, rp_id=RP_ID, verified=True):
        numbers = self.key.public_key().public_numbers()
        # A COSE key: type EC2, algorithm ES256, curve P-256, then the point.
        public = encode_cbor({1: 2, 3: -7, -1: 1, -2: numbers.x.to_bytes(32, "big"), -3: numbers.y.to_bytes(32, "big")})
        attested = bytes(16) + struct.pack(">H", len(self.id)) + self.id + public
        attestation = encode_cbor({"fmt": "none", "attStmt": {}, "authData": self._authenticator_data(rp_id, verified, attested)})
        return {
            "id": _b64(self.id),
            "rawId": _b64(self.id),
            "type": "public-key",
            "response": {"clientDataJSON": _b64(self._client_data("webauthn.create", options, origin)), "attestationObject": _b64(attestation)},
        }

    def answer(self, options, origin=ORIGIN, rp_id=RP_ID, verified=True):
        self.count += 1
        client_data = self._client_data("webauthn.get", options, origin)
        authenticator_data = self._authenticator_data(rp_id, verified)
        signature = self.key.sign(authenticator_data + hashlib.sha256(client_data).digest(), ec.ECDSA(hashes.SHA256()))
        return {
            "id": _b64(self.id),
            "rawId": _b64(self.id),
            "type": "public-key",
            "response": {"clientDataJSON": _b64(client_data), "authenticatorData": _b64(authenticator_data), "signature": _b64(signature)},
        }


@pytest.fixture
def supabase(monkeypatch):
    fake = _Supabase()
    monkeypatch.setattr(config, "get_supabase", lambda: fake)
    monkeypatch.setattr(config, "FRONTEND_URL", f"{ORIGIN}/")
    monkeypatch.setattr(config, "PASSKEY_NEW_USERS_PER_DAY", 5)
    passkey_auth._hits.clear()
    passkey_auth._new_hits.clear()
    return fake


def _join(device):
    return passkey_signin.finish(device.make(passkey_signin.start("new")))


def _refused(action, *arguments):
    with pytest.raises(passkey_signin.PasskeyError) as refusal:
        action(*arguments)
    return refusal.value.status


def test_a_new_passkey_makes_a_user_and_signs_in_again_as_the_same_one(supabase):
    device = _Device()
    joined = _join(device)
    assert joined["new"] is True
    assert list(supabase.users) == ["user-1"]
    assert supabase.users["user-1"]["app_metadata"] == {"signed_up_with": "passkey"}
    back = passkey_signin.finish(device.answer(passkey_signin.start("enter")))
    assert back == {"token_hash": joined["token_hash"], "new": False}
    assert list(supabase.users) == ["user-1"]


def test_the_device_is_asked_for_a_kept_passkey_and_its_unlock(supabase):
    options = passkey_signin.start("new")
    assert options["rp"] == {"name": "Playdeck", "id": RP_ID}
    assert options["authenticatorSelection"]["residentKey"] == "required"
    assert options["authenticatorSelection"]["userVerification"] == "required"
    entering = passkey_signin.start("enter")
    assert entering["rpId"] == RP_ID and not entering.get("allowCredentials")


def test_two_devices_are_two_users(supabase):
    assert _join(_Device())["token_hash"] != _join(_Device())["token_hash"]
    assert len(supabase.users) == 2


def test_an_answer_works_once(supabase):
    device = _Device()
    _join(device)
    answer = device.answer(passkey_signin.start("enter"))
    passkey_signin.finish(answer)
    assert _refused(passkey_signin.finish, answer) == 401


def test_a_question_runs_out(supabase):
    device = _Device()
    _join(device)
    options = passkey_signin.start("enter")
    for row in supabase.rows[passkey_signin.CHALLENGE_TABLE]:
        row["expires_at"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    assert _refused(passkey_signin.finish, device.answer(options)) == 401


def test_a_question_nobody_asked_is_refused(supabase):
    assert _refused(passkey_signin.finish, _Device().answer({"challenge": _b64(bytes(32))})) == 401


def test_an_answer_to_one_kind_of_question_is_not_good_for_the_other(supabase):
    device = _Device()
    _join(device)
    assert _refused(passkey_signin.finish, _Device().make(passkey_signin.start("enter"))) == 401
    assert _refused(passkey_signin.finish, device.answer(passkey_signin.start("new"))) == 401
    assert len(supabase.users) == 1


@pytest.mark.parametrize("wrong", [{"origin": "https://evil.test"}, {"rp_id": "evil.test"}, {"verified": False}])
def test_another_site_or_no_unlock_is_refused(supabase, wrong):
    assert _refused(passkey_signin.finish, _Device().make(passkey_signin.start("new"), **wrong)) == 401
    device = _Device()
    _join(device)
    assert _refused(passkey_signin.finish, device.answer(passkey_signin.start("enter"), **wrong)) == 401


def test_another_key_under_a_known_id_is_refused(supabase):
    device, thief = _Device(), _Device()
    _join(device)
    thief.id = device.id
    assert _refused(passkey_signin.finish, thief.answer(passkey_signin.start("enter"))) == 401


def test_a_copied_passkey_that_counts_backwards_is_refused(supabase):
    device = _Device()
    device.count = 9
    _join(device)
    device.count = 3
    assert _refused(passkey_signin.finish, device.answer(passkey_signin.start("enter"))) == 401


def test_an_unknown_passkey_is_refused_and_makes_nobody(supabase):
    assert _refused(passkey_signin.finish, _Device().answer(passkey_signin.start("enter"))) == 401
    assert supabase.users == {}


def test_a_passkey_already_here_leaves_no_second_user(supabase):
    device = _Device()
    _join(device)
    assert _refused(passkey_signin.finish, device.make(passkey_signin.start("new"))) == 409
    assert list(supabase.users) == ["user-1"] and supabase.deleted == ["user-2"]


def test_new_users_stop_at_the_days_limit_and_old_ones_still_get_in(supabase):
    first = _Device()
    _join(first)
    waiting = _Device(), passkey_signin.start("new")
    for _ in range(4):
        _join(_Device())
    assert _refused(passkey_signin.start, "new") == 429
    assert _refused(passkey_signin.finish, waiting[0].make(waiting[1])) == 429
    assert len(supabase.users) == 5
    assert passkey_signin.finish(first.answer(passkey_signin.start("enter")))["new"] is False


def test_the_count_is_of_the_last_day_only(supabase):
    for _ in range(5):
        _join(_Device())
    for row in supabase.rows[passkey_signin.PASSKEY_TABLE]:
        row["created_at"] = (datetime.now(timezone.utc) - timedelta(days=1, minutes=1)).isoformat()
    assert _join(_Device())["new"] is True


@pytest.mark.parametrize(
    "credential",
    [{}, {"response": None}, {"response": {"clientDataJSON": 5}}, {"response": {"clientDataJSON": "%%%"}}, {"response": {"clientDataJSON": _b64(b"[]")}}],
)
def test_nonsense_is_refused_in_words(supabase, credential):
    assert _refused(passkey_signin.finish, credential) == 400


def test_nonsense_under_a_real_question_is_refused_in_words(supabase):
    client_data = _b64(json.dumps({"challenge": passkey_signin.start("new")["challenge"]}).encode())
    assert _refused(passkey_signin.finish, {"id": "x", "rawId": "x", "type": "public-key", "response": {"clientDataJSON": client_data}}) == 401


def test_it_is_not_offered_until_the_tables_are_there(supabase):
    assert passkey_auth.passkey_config() == {"available": True, "rp_id": RP_ID}
    supabase.missing = True
    assert passkey_auth.passkey_config()["available"] is False


def _request(peer="203.0.113.9"):
    return SimpleNamespace(client=SimpleNamespace(host=peer), headers={})


def _status(call):
    with pytest.raises(HTTPException) as refusal:
        asyncio.run(call)
    return refusal.value.status_code


def test_the_routes_hand_out_a_question_and_take_the_answer(supabase):
    device = _Device()
    options = asyncio.run(passkey_auth.passkey_start(passkey_auth.StartRequest(purpose="new"), _request()))
    made = asyncio.run(passkey_auth.passkey_finish(passkey_auth.FinishRequest(credential=device.make(options)), _request()))
    assert made["new"] is True
    assert _status(passkey_auth.passkey_finish(passkey_auth.FinishRequest(credential={}), _request())) == 400


def test_one_address_makes_only_so_many_users_an_hour(supabase, monkeypatch):
    monkeypatch.setattr(config, "PASSKEY_NEW_USERS_PER_DAY", 1000)
    ask = lambda peer: passkey_auth.passkey_start(passkey_auth.StartRequest(purpose="new"), _request(peer))  # noqa: E731
    for _ in range(passkey_auth._MAX_NEW_PER_WINDOW):
        asyncio.run(ask("203.0.113.1"))
    assert _status(ask("203.0.113.1")) == 429
    asyncio.run(ask("203.0.113.2"))
