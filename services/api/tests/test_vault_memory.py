"""
The API's half of sealed memory (services/vault_client.memory_seal / memory_open).

The vault is stood in for by a function that seals the way the vault does: the test checks what the
client sends and that bytes come back as bytes, not the cryptography, which services/vault/test_vault.py covers.
"""

from __future__ import annotations

import base64

import httpx
import pytest

from services import vault_client


@pytest.fixture()
def vault(monkeypatch):
    sent: list[dict] = []
    monkeypatch.setattr(vault_client, "check", lambda force=False: vault_client.VaultStatus(configured=True, reachable=True, quote_verified=True, bound_to_key=True, code_matches=True))
    monkeypatch.setattr(vault_client.config, "VAULT_URL", "https://vault.test")
    monkeypatch.setattr(vault_client.config, "VAULT_API_SECRET", "s")

    def fake_request(method, url, headers=None, timeout=None, json=None):
        sent.append({"method": method, "url": url, "json": json, "key": headers.get("X-Vault-Key")})
        data = base64.b64decode(json["data"])
        # A stand-in for sealing: the bytes reversed, so a round trip is visible and nothing is in the clear.
        if json["persona"] == "wiped":
            return httpx.Response(410, json={"detail": "this persona was switched off"}, request=httpx.Request(method, url))
        if url.endswith("/memory/open") and json["persona"] != "p1":
            return httpx.Response(422, json={"detail": "that memory does not open with this persona's key"}, request=httpx.Request(method, url))
        return httpx.Response(200, json={"persona": json["persona"], "data": base64.b64encode(data[::-1]).decode()}, request=httpx.Request(method, url))

    monkeypatch.setattr(vault_client.httpx, "request", fake_request)
    return sent


def test_memory_goes_to_the_vault_as_base64_and_comes_back_as_bytes(vault):
    sealed = vault_client.memory_seal("p1", b"likes long walks")
    opened = vault_client.memory_open("p1", sealed)
    assert opened == b"likes long walks" and sealed != opened
    assert [(call["method"], call["url"], call["key"]) for call in vault] == [
        ("POST", "https://vault.test/memory/seal", "s"),
        ("POST", "https://vault.test/memory/open", "s"),
    ]


def test_memory_that_does_not_open_is_an_error_not_empty_bytes(vault):
    with pytest.raises(vault_client.VaultUnavailable, match="does not open"):
        vault_client.memory_open("p2", b"sealed for someone else")


def test_memory_is_not_sent_to_an_untrusted_vault(vault, monkeypatch):
    monkeypatch.setattr(vault_client, "check", lambda force=False: vault_client.VaultStatus(configured=True, reachable=True, fake=True, problem="the vault is not running on confidential hardware"))
    with pytest.raises(vault_client.VaultUnavailable):
        vault_client.memory_seal("p1", b"x")
    assert vault == []


def test_a_wiped_persona_is_told_apart_from_a_vault_that_is_down(vault):
    with pytest.raises(vault_client.VaultWiped, match="switched off"):
        vault_client.memory_seal("wiped", b"x")
    # Callers that only know VaultUnavailable still catch it.
    assert issubclass(vault_client.VaultWiped, vault_client.VaultUnavailable)
    with pytest.raises(vault_client.VaultUnavailable) as raised:
        vault_client.memory_open("p2", b"x")
    assert not isinstance(raised.value, vault_client.VaultWiped)
