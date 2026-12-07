"""Voice notes are read by whichever backend the server has: Groq by its own key, or the chat model's account."""

from __future__ import annotations

import asyncio
import base64
import io
import json

import httpx
import pytest
from fastapi import HTTPException, UploadFile

import config
from api import transcribe

ACCOUNT_BASE = "https://api.cloudflare.com/client/v4/accounts/" + "a" * 32 + "/ai/v1"


def _upload(data: bytes = b"opus-bytes") -> UploadFile:
    return UploadFile(file=io.BytesIO(data), filename="voice.webm")


def _run(handler, monkeypatch) -> dict:
    transport = httpx.MockTransport(handler)
    real_client = httpx.AsyncClient
    monkeypatch.setattr(transcribe.httpx, "AsyncClient", lambda **kw: real_client(transport=transport, **kw))
    return asyncio.run(transcribe.transcribe(file=_upload(), _user={"id": "u1"}))


def test_without_any_backend_voice_is_switched_off(monkeypatch):
    # given a server with no voice key and no chat model account
    monkeypatch.setattr(config, "GROQ_API_KEY", "")
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", "http://localhost:1234/v1")
    with pytest.raises(HTTPException) as caught:
        asyncio.run(transcribe.transcribe(file=_upload(), _user={"id": "u1"}))
    # then the person is told plainly
    assert caught.value.status_code == 503


def test_the_chat_model_account_reads_the_recording(monkeypatch):
    # given only the chat model's account
    monkeypatch.setattr(config, "GROQ_API_KEY", "")
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", ACCOUNT_BASE)
    monkeypatch.setattr(config, "CUSTOM_LLM_API_KEY", "k")
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["audio"] = base64.b64decode(json.loads(request.content)["audio"])
        return httpx.Response(200, json={"success": True, "result": {"text": " Find me an hour. "}})

    # when a recording comes in
    result = _run(handler, monkeypatch)
    # then it goes to the speech model on the same account, as base64, and the text comes back trimmed
    assert seen["url"].endswith("/ai/run/@cf/openai/whisper-large-v3-turbo")
    assert seen["audio"] == b"opus-bytes"
    assert result == {"text": "Find me an hour."}


def test_the_model_relay_reads_the_recording(monkeypatch):
    # given the chat model reached through the API Worker's own relay
    monkeypatch.setattr(config, "GROQ_API_KEY", "")
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", "https://api.example.test/model-relay/ai/v1")
    monkeypatch.setattr(config, "CUSTOM_LLM_API_KEY", "k")
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"success": True, "result": {"text": "Hello"}})

    # when a recording comes in
    result = _run(handler, monkeypatch)
    # then the speech model is asked through the same relay
    assert seen["url"] == "https://api.example.test/model-relay/ai/run/@cf/openai/whisper-large-v3-turbo"
    assert result == {"text": "Hello"}


def test_a_refusal_from_the_backend_stays_in_the_log(monkeypatch):
    monkeypatch.setattr(config, "GROQ_API_KEY", "")
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", ACCOUNT_BASE)
    monkeypatch.setattr(config, "CUSTOM_LLM_API_KEY", "k")

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"success": False, "errors": [{"message": "bad audio"}]})

    with pytest.raises(HTTPException) as caught:
        _run(handler, monkeypatch)
    assert caught.value.status_code == 502
    assert "bad audio" not in caught.value.detail


def test_groq_is_used_when_its_key_is_set(monkeypatch):
    monkeypatch.setattr(config, "GROQ_API_KEY", "g")
    monkeypatch.setattr(config, "CUSTOM_LLM_BASE_URL", ACCOUNT_BASE)
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["host"] = request.url.host
        return httpx.Response(200, json={"text": "hello"})

    assert _run(handler, monkeypatch) == {"text": "hello"}
    assert seen["host"] == "api.groq.com"
