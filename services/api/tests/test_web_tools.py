"""The persona's open-web tools: switched off without a key, what they send to Parallel, and what they hand back."""

from __future__ import annotations

import httpx

import config
from mcp.tools import web


def _answering(monkeypatch, answer: dict) -> list[tuple[str, dict]]:
    sent: list[tuple[str, dict]] = []

    def post(path, body):
        sent.append((path, body))
        return answer

    monkeypatch.setattr(config, "PARALLEL_API_KEY", "key")
    monkeypatch.setattr(web, "_post", post)
    return sent


def test_without_a_key_nothing_is_sent(monkeypatch):
    monkeypatch.setattr(config, "PARALLEL_API_KEY", "")
    monkeypatch.setattr(web, "_post", lambda *_args: (_ for _ in ()).throw(AssertionError("sent")))

    assert web.search_web("Who leads Acme?", ["Acme CEO"])["success"] is False
    assert web.read_web_page(["https://acme.example"])["success"] is False


def test_search_sends_the_objective_and_at_most_three_queries(monkeypatch):
    sent = _answering(monkeypatch, {"results": [
        {"url": "https://acme.example/team", "title": "Team", "publish_date": None, "excerpts": ["a" * 5000]},
    ]})

    answer = web.search_web("Who leads Acme?", ["one", "two", "three", "four"], max_results=50)

    path, body = sent[0]
    assert path == "search"
    assert body["search_queries"] == ["one", "two", "three"]
    assert body["advanced_settings"] == {"max_results": 10}
    assert answer["results"][0]["url"] == "https://acme.example/team"
    assert len(answer["results"][0]["excerpt"]) == web._EXCERPT_CHARS


def test_a_single_query_string_is_taken_as_one_query(monkeypatch):
    sent = _answering(monkeypatch, {"results": []})

    web.search_web("Who leads Acme?", "Acme CEO")

    assert sent[0][1]["search_queries"] == ["Acme CEO"]


def test_reading_skips_anything_that_is_not_a_web_address(monkeypatch):
    sent = _answering(monkeypatch, {"results": [], "errors": [{"url": "https://private.example"}]})

    answer = web.read_web_page(["file:///etc/passwd", "https://private.example"], objective="pricing")

    assert sent[0][1]["urls"] == ["https://private.example"]
    assert sent[0][1]["objective"] == "pricing"
    assert answer["unreadable"] == ["https://private.example"]
    assert web.read_web_page(["javascript:alert(1)"])["success"] is False


def test_a_failed_call_says_so_without_the_query(monkeypatch, caplog):
    def broken(_path, _body):
        request = httpx.Request("POST", "https://api.parallel.ai/v1/search")
        raise httpx.HTTPStatusError("bad", request=request, response=httpx.Response(429, request=request))

    monkeypatch.setattr(config, "PARALLEL_API_KEY", "key")
    monkeypatch.setattr(web, "_post", broken)

    answer = web.search_web("my secret plan", ["secret plan"])

    assert answer["success"] is False
    assert "secret" not in caplog.text


def test_only_the_owner_has_the_web_tools():
    from agent.orchestrator import EXTERNAL_DEFAULT_ALLOWED, EXTERNAL_PERMISSION_GATES

    reachable = set(EXTERNAL_DEFAULT_ALLOWED).union(*EXTERNAL_PERMISSION_GATES.values())
    assert not {"search_web", "read_web_page"} & reachable


def test_reading_asks_for_a_fresh_copy_of_the_page(monkeypatch):
    sent = _answering(monkeypatch, {"results": [], "errors": []})
    web.read_web_page(["https://www.playdeck.co"])
    _path, body = sent[0]
    assert body["advanced_settings"]["fetch_policy"]["max_age_seconds"] <= 3600
