"""
Tests for agent/concordium/request_proof.py: a persona signing its outgoing requests.

The reference vectors below were signed by @slicekit/erc8128 0.4.1, the library the gate
verifies with, using the first account of the standard development mnemonic (a public test
key that holds nothing) and a fixed time and nonce. This module has to produce the same
headers byte for byte: the two sides are written in different languages, and a signature
either matches exactly or not at all.
"""

from __future__ import annotations

import base64

import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from eth_keys import keys as eth_keys

from agent.concordium.keys import PersonaKey
from agent.concordium.request_proof import RequestProof, content_digest

SECRET = bytes.fromhex("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
BADGE = "JyP9YJXsY5RunpKRBn7WL"
CREATED = 1792544874
NONCE = "bm9uY2UtZm9yLXRlc3Q"
USER = "3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
RPC_BODY = b'{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"id":"x"}}'

_PARAMS = f';created={CREATED};expires={CREATED + 60};nonce="{NONCE}";keyid="eip155:84532:{ADDRESS.lower()}";tag="erc8128"'

VECTORS = [
    {
        "name": "a POST with a JSON body",
        "method": "POST",
        "url": f"https://api.example.com/api/persona/{USER}/a2a/v1",
        "headers": {"Content-Type": "application/json", "Agent-Badge": BADGE},
        "body": RPC_BODY,
        "digest": "sha-256=:rvVYxSO+ntyzOO7Xi6oP30chZJTlAZ1yImAbQfyjnMo=:",
        "input": 'request=("@scheme" "@authority" "@method" "@path" "@query" "content-digest" "content-type")' + _PARAMS,
        "signature": "request=:gPcTCe1yrRyhDKJnEuPB38jM64j6GK98RYhc+c7qEYhGPGt5y2oQx3ypnfVbukbbfxx3pJD8o6DB9mMo3oAPShs=:",
    },
    {
        "name": "a GET with a query",
        "method": "GET",
        "url": "https://api.example.com/v1/report?week=47&q=a%20b",
        "headers": {"Agent-Badge": BADGE},
        "body": b"",
        "digest": None,
        "input": 'request=("@scheme" "@authority" "@method" "@path" "@query")' + _PARAMS,
        "signature": "request=:i6IlFqHdkjDkXrs7wR8U658yXlDU1K2X24i/qWCTHJgIUC7B3qXDrQz8jmXieHpo8fM3sdUj1XXV4mIGOcOw2xw=:",
    },
    {
        "name": "a POST with no body, to an address with a port",
        "method": "POST",
        "url": f"http://127.0.0.1:8010/api/persona/push/{USER}",
        "headers": {"Content-Type": "application/json"},
        "body": b"",
        "digest": None,
        "input": 'request=("@scheme" "@authority" "@method" "@path" "@query" "content-type")' + _PARAMS,
        "signature": "request=:gXWf4ic7+r9mJH7smh/WqD3/jWAq6yfZAcWxqT5SJXsDEzjzMsgPk608uXkjq1bNXjxS2cRyhHGC8afkXqDYuxw=:",
    },
]


@pytest.fixture
def proof() -> RequestProof:
    public = eth_keys.PrivateKey(SECRET).public_key
    key = PersonaKey(
        namespace="eip155:84532",
        address=public.to_checksum_address(),
        public_key_hex="04" + public.to_bytes().hex(),
        _private_key=SECRET,
    )
    assert key.address == ADDRESS
    return RequestProof(key=key, badge=BADGE)


@pytest.mark.parametrize("vector", VECTORS, ids=[vector["name"] for vector in VECTORS])
def test_headers_match_the_reference_library_byte_for_byte(proof, vector):
    signed = proof.headers(vector["method"], vector["url"], vector["headers"], vector["body"], created=CREATED, nonce=NONCE)
    assert signed["Signature-Input"] == vector["input"]
    assert signed["Signature"] == vector["signature"]
    assert signed.get("Content-Digest") == vector["digest"]
    assert signed["Agent-Badge"] == BADGE


def test_the_signature_is_the_keys_own(proof):
    url = f"https://api.example.com/api/persona/{USER}/a2a/v1"
    signed = proof.headers("POST", url, {"Content-Type": "application/json"}, RPC_BODY)
    params = signed["Signature-Input"].removeprefix("request=")
    base = "\n".join(
        [
            '"@scheme": https',
            '"@authority": api.example.com',
            '"@method": POST',
            f'"@path": /api/persona/{USER}/a2a/v1',
            '"@query": ?',
            f'"content-digest": {content_digest(RPC_BODY)}',
            '"content-type": application/json',
            f'"@signature-params": {params}',
        ]
    ).encode()
    signature = base64.b64decode(signed["Signature"].removeprefix("request=:").removesuffix(":"))
    assert Account.recover_message(encode_defunct(primitive=base), signature=signature) == ADDRESS


def test_each_request_gets_its_own_nonce_and_a_short_life(proof):
    url = "https://api.example.com/v1/report"
    first = proof.headers("GET", url, {})["Signature-Input"]
    second = proof.headers("GET", url, {})["Signature-Input"]
    assert first != second

    fixed = proof.headers("GET", url, {}, created=CREATED)["Signature-Input"]
    assert f"created={CREATED};expires={CREATED + 60};" in fixed


def test_a_changed_body_changes_what_is_signed(proof):
    url = f"https://api.example.com/api/persona/{USER}/a2a/v1"
    one = proof.headers("POST", url, {}, b'{"pay":1}', created=CREATED, nonce=NONCE)
    other = proof.headers("POST", url, {}, b'{"pay":100}', created=CREATED, nonce=NONCE)
    assert one["Content-Digest"] != other["Content-Digest"]
    assert one["Signature"] != other["Signature"]


def test_the_default_port_is_left_out_and_any_other_is_kept(proof):
    def authority_signed(url: str) -> str:
        # Two addresses that the receiving side sees as the same must sign the same.
        return proof.headers("GET", url, {}, created=CREATED, nonce=NONCE)["Signature"]

    assert authority_signed("https://API.example.com:443/x") == authority_signed("https://api.example.com/x")
    assert authority_signed("https://api.example.com:8443/x") != authority_signed("https://api.example.com/x")


@pytest.mark.parametrize("url", ["/api/persona/x/a2a/v1", "ftp://example.com/file", "api.example.com/x"])
def test_only_an_absolute_web_address_can_be_signed(proof, url):
    with pytest.raises(ValueError):
        proof.headers("POST", url, {}, b"{}")


def test_a_key_from_another_kind_of_chain_is_refused(proof):
    other = RequestProof(key=PersonaKey("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", proof.key.address, proof.key.public_key_hex, SECRET), badge=BADGE)
    with pytest.raises(ValueError):
        other.headers("GET", "https://api.example.com/x", {})
