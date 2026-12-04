"""The API's check of the vault: what makes it trusted, and what does not."""

from __future__ import annotations

import hashlib
import logging

import httpx
import pytest

import config
from services import vault_client

KEY = "ab" * 32
HASH = "cd" * 32


def _attestation(nonce: str, *, fake=False, quote="aa" * 100, key=KEY, report=None, compose=HASH):
    report = report or hashlib.sha256(bytes.fromhex(key) + bytes.fromhex(nonce)).hexdigest()
    return {"vault_key": key, "nonce": nonce, "report_data": report, "fake": fake, "quote": None if fake else quote, "compose_hash": compose, "app_id": "app"}


@pytest.fixture()
def vault(monkeypatch):
    # given a configured vault whose attestation and Phala's verifier are both stood in for
    monkeypatch.setattr(config, "VAULT_URL", "https://vault.test")
    monkeypatch.setattr(config, "VAULT_API_SECRET", "s")
    monkeypatch.setattr(config, "VAULT_EXPECTED_COMPOSE_HASH", HASH)
    monkeypatch.setattr(vault_client, "_cache", None)
    state = {"fake": False, "verified": True, "compose": HASH, "report_override": None, "last_nonce": ""}

    def fake_get(url, params=None, timeout=None):
        state["last_nonce"] = params["nonce"]
        att = _attestation(params["nonce"], fake=state["fake"], compose=state["compose"], report=state["report_override"])
        return httpx.Response(200, json=att, request=httpx.Request("GET", url))

    def fake_post(url, json=None, timeout=None):
        # Phala's verifier answers with the parsed quote at the top level; it echoes what it read in report data.
        reported = "0x" + hashlib.sha256(bytes.fromhex(KEY) + bytes.fromhex(state["last_nonce"])).hexdigest() + "00" * 32
        body = {"quote": {"verified": state["verified"], "header": {"tee_type": "TEE_TDX"}, "body": {"reportdata": reported}}, "checksum": "c", "proof_of_cloud": True}
        return httpx.Response(200, json=body, request=httpx.Request("POST", url))

    monkeypatch.setattr(vault_client.httpx, "get", fake_get)
    monkeypatch.setattr(vault_client.httpx, "post", fake_post)
    return state


def test_a_verified_quote_bound_to_the_key_on_the_expected_code_is_trusted(vault):
    # when the check runs
    status = vault_client.check(force=True)
    # then the vault is trusted
    assert status.trusted and status.problem is None


def test_a_fake_vault_is_never_trusted(vault):
    # given the vault runs without hardware
    vault["fake"] = True
    # when the check runs
    status = vault_client.check(force=True)
    # then it is reachable but not trusted, and says why
    assert (status.reachable, status.trusted, status.problem) == (True, False, "the vault is not running on confidential hardware")


def test_a_quote_the_verifier_rejects_is_not_trusted(vault):
    vault["verified"] = False
    status = vault_client.check(force=True)
    assert not status.trusted and "Intel" in status.problem


def test_other_code_than_expected_is_not_trusted(vault):
    # given the vault reports a different compose hash
    vault["compose"] = "ef" * 32
    status = vault_client.check(force=True)
    assert status.code_matches is False and not status.trusted


def test_a_quote_not_bound_to_our_nonce_is_not_trusted(vault):
    # given a report_data that was not made from our nonce
    vault["report_override"] = "00" * 32
    status = vault_client.check(force=True)
    assert status.bound_to_key is False and not status.trusted


def test_unconfigured_vault_reports_so_without_calling_anything(monkeypatch):
    # given no vault settings
    monkeypatch.setattr(config, "VAULT_URL", "")
    monkeypatch.setattr(config, "VAULT_API_SECRET", "")
    monkeypatch.setattr(vault_client, "_cache", None)
    # when the check runs
    status = vault_client.check(force=True)
    # then nothing is reachable and the problem names the settings
    assert (status.configured, status.reachable, "VAULT_URL" in status.problem) == (False, False, True)


def test_a_vault_that_does_not_answer_is_reported_not_raised(monkeypatch, caplog):
    monkeypatch.setattr(config, "VAULT_URL", "https://vault.test")
    monkeypatch.setattr(config, "VAULT_API_SECRET", "s")
    monkeypatch.setattr(vault_client, "_cache", None)

    def down(url, params=None, timeout=None):
        raise httpx.ConnectError("down", request=httpx.Request("GET", url))

    monkeypatch.setattr(vault_client.httpx, "get", down)
    with caplog.at_level(logging.WARNING, logger=vault_client.__name__):
        status = vault_client.check(force=True)
    # then people are told what happened in plain words, and the log keeps which error it was
    assert (status.reachable, status.problem) == (False, "the vault did not answer")
    assert "ConnectError" in caplog.text


def test_a_call_the_vault_does_not_answer_says_so_in_plain_words(monkeypatch, caplog):
    # given a vault that passed its check and then drops the connection
    monkeypatch.setattr(config, "VAULT_URL", "https://vault.test")
    monkeypatch.setattr(config, "VAULT_API_SECRET", "s")
    monkeypatch.setattr(vault_client, "check", lambda force=False: vault_client.VaultStatus(configured=True, reachable=True, quote_verified=True, bound_to_key=True, code_matches=True))

    def down(method, url, **kwargs):
        raise httpx.ReadTimeout("slow", request=httpx.Request(method, url))

    monkeypatch.setattr(vault_client.httpx, "request", down)
    # when a guarded call is made
    with caplog.at_level(logging.WARNING, logger=vault_client.__name__), pytest.raises(vault_client.VaultUnavailable) as raised:
        vault_client.wallet("p1")
    # then the message that travels to the screen names no error class; the log and the cause do
    assert str(raised.value) == "the vault did not answer"
    assert isinstance(raised.value.__cause__, httpx.ReadTimeout)
    assert "ReadTimeout" in caplog.text and "/wallet/p1" in caplog.text


def test_a_vault_that_does_not_answer_is_not_asked_again_for_a_minute(monkeypatch):
    # given a vault that is switched off, and a clock we control
    monkeypatch.setattr(config, "VAULT_URL", "https://vault.test")
    monkeypatch.setattr(config, "VAULT_API_SECRET", "s")
    monkeypatch.setattr(vault_client, "_cache", None)
    now = [1000.0]
    monkeypatch.setattr(vault_client.time, "monotonic", lambda: now[0])
    asked = []

    def down(url, params=None, timeout=None):
        asked.append(url)
        raise httpx.ConnectError("down", request=httpx.Request("GET", url))

    monkeypatch.setattr(vault_client.httpx, "get", down)
    # when three pages ask within the minute
    statuses = [vault_client.check() for _ in range(3)]
    # then the vault was asked once and nobody was told it can be trusted
    assert len(asked) == 1 and not any(status.reachable or status.trusted for status in statuses)
    # and a forced check, or the next minute, asks again
    vault_client.check(force=True)
    now[0] += vault_client._UNREACHABLE_TTL_SECONDS + 1
    vault_client.check()
    assert len(asked) == 3


def test_guarded_calls_refuse_when_the_vault_is_not_trusted(vault):
    vault["fake"] = True
    with pytest.raises(vault_client.VaultUnavailable):
        vault_client.sealed("p1")
