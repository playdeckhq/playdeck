"""
The API's client for the agent's remote browser (agent/browser_client.py). The body is a fake that stands in for httpx,
so every request is seen as it would go out and nothing leaves the machine.
"""

from __future__ import annotations

import re
from pathlib import Path

import httpx
import pytest

import config
from agent import body_client, browser_client

URL = "https://agents.example"
KEY = "body-key-for-tests"
BASE = "/internal/agents/ada/browser"

PAGE = {
    "name": "ada",
    "url": "https://news.example/today",
    "page": {"untrusted": True, "title": "Today", "text": "Hello", "text_truncated": False, "elements": []},
}
READING = "5b0f7c2e-6a1d-4a43-9d0e-2f9c3e8b7a61"
PREVIEW = {
    "name": "ada",
    "url": "https://shop.example/cart",
    "reading": READING,
    "preview": {
        "untrusted": True,
        "title": "Cart",
        "target": {"found": True, "sign_in": False, "tag": "button", "type": "", "label": "Pay"},
    },
}
HANDOFF = {
    "name": "ada",
    "live_view_url": "https://live.browser.run/ui/view?mode=tab&jwt=abc",
    "expires_at": 1764720300000,
    "idle_limit_ms": 600000,
}


class _Body:
    def __init__(self):
        self.sent: list[dict] = []
        self.answers: dict[str, httpx.Response | Exception] = {}

    def request(self, method, url, **kwargs):
        path = url.removeprefix(URL)
        self.sent.append({"method": method, "path": path, **kwargs})
        answer = self.answers.get(path, httpx.Response(404))
        if isinstance(answer, Exception):
            raise answer
        return answer


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", KEY)
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    return fake


def _policy_source() -> str:
    path = Path(__file__).resolve().parents[3] / "services" / "agents" / "src" / "browser-policy.ts"
    return path.read_text(encoding="utf-8")


def test_the_limits_are_the_bodys_own():
    source = _policy_source()

    def constant(name: str) -> str:
        # Matches "export const NAME = value;" and captures the value, with "_" digit separators as TypeScript allows.
        found = re.search(rf"export const {name} = ([^;]+);", source)
        assert found is not None, f"browser-policy.ts no longer names {name}"
        return found.group(1).strip()

    assert int(constant("MAX_URL_LENGTH").replace("_", "")) == browser_client.MAX_URL_CHARS
    assert int(constant("MAX_TARGET_CHARS").replace("_", "")) == browser_client.MAX_TARGET_CHARS
    assert int(constant("MAX_VALUE_CHARS").replace("_", "")) == browser_client.MAX_VALUE_CHARS
    assert int(constant("MAX_LABEL_CHARS").replace("_", "")) == browser_client.MAX_LABEL_CHARS
    assert int(constant("MAX_READING_ID_CHARS").replace("_", "")) == browser_client.MAX_READING_ID_CHARS
    assert constant("MAX_PAGE_URL_CHARS") == "MAX_URL_LENGTH * 2"
    assert browser_client.MAX_PAGE_URL_CHARS == 2 * browser_client.MAX_URL_CHARS
    assert constant("LIVE_VIEW_HOST") == f'"{browser_client.LIVE_VIEW_HOST}"'
    # Matches the action list as written: BROWSER_ACTIONS = ["click", ...] as const.
    actions = re.search(r"BROWSER_ACTIONS = \[([^\]]+)\] as const", source)
    assert actions is not None
    assert tuple(part.strip().strip('"') for part in actions.group(1).split(",")) == browser_client.ACTIONS


def test_open_sends_the_address_with_the_key_and_follows_no_redirect(body):
    body.answers[f"{BASE}/open"] = httpx.Response(200, json=PAGE)
    assert browser_client.open_page("ada", "https://news.example/today") == PAGE
    [sent] = body.sent
    assert sent["method"] == "POST" and sent["path"] == f"{BASE}/open"
    assert sent["json"] == {"url": "https://news.example/today"}
    assert sent["headers"] == {"Authorization": f"Bearer {KEY}"}
    assert sent["follow_redirects"] is False
    # The body re-checks the level with this API and may start a browser and load a page: it gets time for that.
    assert sent["timeout"].read >= 60


@pytest.mark.parametrize(
    "url",
    [
        "",
        "news.example",
        "ftp://news.example/",
        "javascript:alert(1)",
        "https:///nohost",
        "https://owner:secret@news.example/",
        "https://news.example/ space",
        "https://news.example/\x00",
        "https://news.example/" + "a" * 2048,
        None,
        42,
    ],
)
def test_an_address_the_body_would_refuse_for_its_form_is_never_sent(body, url):
    with pytest.raises(ValueError):
        browser_client.open_page("ada", url)
    assert body.sent == []


def test_a_bad_agent_name_is_never_sent(body):
    with pytest.raises(ValueError):
        browser_client.open_page("../ada", "https://news.example/")
    assert body.sent == []


@pytest.mark.parametrize(
    ("args", "sent"),
    [
        (("click", "e12"), {"action": "click", "target": "e12"}),
        (("submit", "#form", ""), {"action": "submit", "target": "#form"}),
        (("type", "e3", "ada@example.com"), {"action": "type", "target": "e3", "value": "ada@example.com"}),
        (("type", "e3", ""), {"action": "type", "target": "e3", "value": ""}),
        (("select", "#plan", "pro"), {"action": "select", "target": "#plan", "value": "pro"}),
    ],
)
def test_an_action_is_sent_as_the_body_takes_it(body, args, sent):
    body.answers[f"{BASE}/act"] = httpx.Response(200, json=PAGE)
    browser_client.act("ada", *args)
    assert body.sent[0]["json"] == sent


@pytest.mark.parametrize(
    "args",
    [
        ("hover", "e1"),
        ("click", ""),
        ("click", "   "),
        ("click", "a" * 501),
        ("click", "e1\x00"),
        ("click", "e1", "value"),
        ("type", "e1"),
        ("type", "e1", None),
        ("select", "e1", "v" * 2001),
        ("type", 5, "x"),
    ],
)
def test_an_action_the_body_would_refuse_for_its_form_is_never_sent(body, args):
    with pytest.raises(ValueError):
        browser_client.act("ada", *args)
    assert body.sent == []


def test_a_preview_and_the_page_to_expect_are_sent_and_the_preview_is_read(body):
    body.answers[f"{BASE}/act"] = httpx.Response(200, json=PREVIEW)
    answer = browser_client.act("ada", "click", "e4", preview=True, expect_url="https://shop.example/cart")
    assert answer["preview"]["target"]["label"] == "Pay"
    assert answer["reading"] == READING
    assert body.sent[0]["json"] == {"action": "click", "target": "e4", "expect_url": "https://shop.example/cart", "preview": True}


def test_an_approved_step_is_sent_held_to_its_reading_and_its_element(body):
    body.answers[f"{BASE}/act"] = httpx.Response(200, json=PAGE)
    shown = {"tag": "button", "type": "", "label": "Pay"}
    browser_client.act("ada", "click", "e4", expect_url="https://shop.example/cart", expect_reading=READING, expect_target=shown)
    assert body.sent[0]["json"] == {
        "action": "click",
        "target": "e4",
        "expect_url": "https://shop.example/cart",
        "expect_reading": READING,
        "expect_target": shown,
    }


@pytest.mark.parametrize(
    "expect",
    [
        {"expect_reading": ""},
        {"expect_reading": 7},
        {"expect_reading": "r" * 65},
        {"expect_target": "Pay"},
        {"expect_target": {"tag": "button", "type": ""}},
        {"expect_target": {"tag": "button", "type": "", "label": "x" * 81}},
        {"expect_target": {"tag": "b" * 21, "type": "", "label": "Pay"}},
        {"expect_url": "https://shop.example/" + "a" * 4096},
    ],
)
def test_an_expectation_the_body_would_refuse_for_its_form_is_never_sent(body, expect):
    with pytest.raises(ValueError):
        browser_client.act("ada", "click", "e4", **expect)
    assert body.sent == []


def test_a_preview_without_its_reading_is_body_unavailable(body):
    # Without it an approval could not be held to the reading its ref came from.
    body.answers[f"{BASE}/act"] = httpx.Response(200, json={key: value for key, value in PREVIEW.items() if key != "reading"})
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.act("ada", "click", "e4", preview=True)


def test_a_page_whose_address_is_over_the_bodys_limit_is_body_unavailable(body):
    body.answers[f"{BASE}/open"] = httpx.Response(200, json={**PAGE, "url": "https://news.example/" + "a" * 4096})
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.open_page("ada", "https://news.example/")


def test_an_open_says_it_was_confirmed_only_when_the_owner_said_yes(body):
    body.answers[f"{BASE}/open"] = httpx.Response(200, json=PAGE)
    browser_client.open_page("ada", "https://news.example/today")
    browser_client.open_page("ada", "https://news.example/today", confirmed=True)
    assert [sent["json"] for sent in body.sent] == [
        {"url": "https://news.example/today"},
        {"url": "https://news.example/today", "confirmed": True},
    ]


@pytest.mark.parametrize(
    "answer",
    [
        {"name": "ada", "url": "https://x.example/"},
        {"name": "ada", "url": "https://x.example/", "page": {"title": "t", "text": "x", "text_truncated": False, "elements": []}},
        {"name": "ada", "url": "https://x.example/", "page": {"untrusted": "yes", "title": "t", "text": "x", "text_truncated": False, "elements": []}},
        {"name": "ada", "url": "https://x.example/", "page": {"untrusted": True, "title": "t", "text": 5, "text_truncated": False, "elements": []}},
        {"name": "ada", "url": "https://x.example/", "page": {"untrusted": True, "title": "t", "text": "x", "text_truncated": False}},
        {"name": "ada", "page": PAGE["page"]},
    ],
)
def test_a_page_answer_not_in_the_agreed_form_is_body_unavailable(body, answer):
    # Above all, a page that is not marked untrusted never reaches a caller as if it were safe to read.
    body.answers[f"{BASE}/open"] = httpx.Response(200, json=answer)
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.open_page("ada", "https://x.example/")


@pytest.mark.parametrize(
    ("status", "code", "error"),
    [
        (403, "url_refused", browser_client.BodyRefused),
        (403, "level", browser_client.BodyRefused),
        (409, "page_failed", browser_client.BodyRefused),
        (409, "no_session", browser_client.BodyRefused),
        (409, "not_ready", browser_client.AgentNotReady),
        (410, "off", browser_client.AgentOff),
        (423, "stopped", browser_client.AgentStopped),
        (429, "busy", browser_client.BodyRefused),
        (429, "cap", browser_client.OverCap),
        (503, "browser_unavailable", browser_client.BodyUnavailable),
        (503, "browser_not_configured", browser_client.BodyUnavailable),
    ],
)
def test_the_bodys_refusals_come_back_as_the_errors_they_mean(body, status, code, error):
    body.answers[f"{BASE}/open"] = httpx.Response(status, json={"error": code})
    with pytest.raises(error) as raised:
        browser_client.open_page("ada", "https://x.example/")
    if isinstance(raised.value, browser_client.BodyRefused):
        assert raised.value.code == code


def test_a_body_that_cannot_be_reached_is_body_unavailable(body):
    body.answers[f"{BASE}/open"] = httpx.ReadTimeout("slow")
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.open_page("ada", "https://x.example/")


def test_the_handoff_link_is_passed_on_only_when_it_is_the_live_views_own(body):
    body.answers[f"{BASE}/handoff"] = httpx.Response(200, json=HANDOFF)
    assert browser_client.handoff("ada") == HANDOFF
    assert body.sent[0]["method"] == "GET"


@pytest.mark.parametrize(
    "link",
    [
        "https://evil.example/ui/view?jwt=abc",
        "http://live.browser.run/ui/view?jwt=abc",
        "https://live.browser.run.evil.example/ui",
        "https://user:pw@live.browser.run/ui",
        "devtools://devtools/bundled/inspector.html",
        None,
    ],
)
def test_any_other_handoff_link_is_body_unavailable(body, link):
    body.answers[f"{BASE}/handoff"] = httpx.Response(200, json={**HANDOFF, "live_view_url": link})
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.handoff("ada")


def test_a_handoff_without_its_times_is_body_unavailable(body):
    body.answers[f"{BASE}/handoff"] = httpx.Response(200, json={**HANDOFF, "expires_at": True})
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.handoff("ada")


def test_close_says_whether_it_closed_anything(body):
    body.answers[f"{BASE}/close"] = httpx.Response(200, json={"name": "ada", "closed": False})
    assert browser_client.close("ada")["closed"] is False
    body.answers[f"{BASE}/close"] = httpx.Response(200, json={"name": "ada"})
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.close("ada")


def test_without_a_body_nothing_is_sent(body, monkeypatch):
    monkeypatch.setattr(config, "AGENTS_BODY_URL", "")
    with pytest.raises(browser_client.BodyUnavailable):
        browser_client.open_page("ada", "https://x.example/")
    assert body.sent == []
