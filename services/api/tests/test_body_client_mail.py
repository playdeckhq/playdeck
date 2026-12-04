"""
The mail calls of the API's client for the agents' body (agent/body_client.py): the requests they send, the forms they
refuse before sending, and how the body's answers and refusals come back. httpx is a stand-in, so nothing leaves the
machine.
"""

from __future__ import annotations

import re
from pathlib import Path

import httpx
import pytest

import config
from agent import body_client

URL = "https://agents.example"
MAIL_ID = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f"
SEND_ID = "0b9f8e7d-6c5b-4a39-8281-7a6b5c4d3e2f"
AGENTS_SRC = Path(__file__).resolve().parents[3] / "services" / "agents" / "src"


class _Body:
    def __init__(self):
        self.sent: list[dict] = []
        self.reply: httpx.Response | Exception = httpx.Response(200, json={})

    def request(self, method, url, **kwargs):
        self.sent.append({"method": method, "path": url.removeprefix(URL), **kwargs})
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


@pytest.fixture
def body(monkeypatch) -> _Body:
    fake = _Body()
    monkeypatch.setattr(config, "AGENTS_BODY_URL", URL)
    monkeypatch.setattr(config, "AGENTS_BODY_KEY", "body-key-for-tests")
    monkeypatch.setattr(body_client.httpx, "request", fake.request)
    return fake


def _mailbox(**overrides) -> dict:
    return {"name": "ada", "address": "ada@mail.example", "held": 0, "mail": [], **overrides}


def _send(**overrides):
    fields = {
        "to": "dana@example.org",
        "subject": "The quote",
        "text": "Hi Dana",
        "in_reply_to": None,
        "send_id": SEND_ID,
        "sender": "ada@mail.example",
        **overrides,
    }
    return body_client.send_mail("ada", **fields)


# ── The address rule is the body's own ──────────────────────────────


def test_the_address_rule_is_the_bodys_own():
    source = (AGENTS_SRC / "mail.ts").read_text(encoding="utf-8")
    # Matches the body's rule as it is written, "const ADDRESS_PATTERN =\n  /^...$/;", capturing what is between the
    # anchors.
    found = re.search(r"const ADDRESS_PATTERN =\s*/\^(.+)\$/;", source)
    assert found is not None, "services/agents/src/mail.ts no longer names ADDRESS_PATTERN"
    # JavaScript's "$" closing the length lookahead is Python's "\Z" here: the very end, never before a final newline.
    assert found.group(1).replace("$)", r"\Z)") == body_client._ADDRESS.pattern


def test_the_limits_are_the_bodys_own():
    source = (AGENTS_SRC / "mail.ts").read_text(encoding="utf-8")
    for constant, value in (
        ("MAX_KNOWN_SENDERS", body_client.MAX_KNOWN_SENDERS),
        ("MAX_LIST_LIMIT", body_client.MAX_MAIL_LIMIT),
        ("MAX_SUBJECT_CHARS", body_client.MAX_MAIL_SUBJECT_CHARS),
        ("MAX_SEND_TEXT_CHARS", body_client.MAX_MAIL_TEXT_CHARS),
    ):
        # Matches "export const MAX_KNOWN_SENDERS = 100;" and the like, with an optional "_" between digits.
        found = re.search(rf"export const {constant} = ([\d_]+);", source)
        assert found is not None and int(found.group(1).replace("_", "")) == value, constant


@pytest.mark.parametrize(
    "address",
    ["Bob <bob@example.com>", "bob@example.com, eve@example.net", "a@b", "bob@localhost", "Kate@example.com",
     "böb@example.com", "bob@ex ample.com", "", None, ["bob@example.com"], ".bob@example.com", "bob..x@example.com"],
)
def test_anything_but_one_plain_address_is_refused(address):
    with pytest.raises(ValueError):
        body_client.mail_address(address)


def test_an_address_is_kept_lower_cased_and_trimmed():
    assert body_client.mail_address("  Bob.Smith+news@Example.COM ") == "bob.smith+news@example.com"


@pytest.mark.parametrize("subject", ["", "  ", "Hi\nBcc: eve@example.net", "Hi\r\n", "Two  spaces", " lead", "x" * 301, "tab\there"])
def test_a_subject_the_body_would_change_is_refused(subject):
    with pytest.raises(ValueError):
        body_client.mail_subject(subject)


@pytest.mark.parametrize("text", ["", "   ", "nul\0here", "x" * 10_001, "half \ud83d"])
def test_a_text_the_body_would_refuse_is_refused(text):
    with pytest.raises(ValueError):
        body_client.mail_text(text)


# ── The calls ────────────────────────────────────────────────────────


def test_list_mail_asks_for_the_agents_own_mailbox(body):
    body.reply = httpx.Response(200, json=_mailbox(held=2))
    assert body_client.list_mail("ada", limit=100, state="held")["held"] == 2
    [sent] = body.sent
    assert (sent["method"], sent["path"]) == ("GET", "/internal/agents/ada/mail?limit=100&state=held")
    assert sent["headers"] == {"Authorization": "Bearer body-key-for-tests"}
    assert sent["follow_redirects"] is False


@pytest.mark.parametrize("args", [{"limit": 0}, {"limit": 101}, {"limit": True}, {"state": "lost"}])
def test_a_list_the_body_would_refuse_is_never_sent(body, args):
    with pytest.raises(ValueError):
        body_client.list_mail("ada", **args)
    assert body.sent == []


@pytest.mark.parametrize(
    "answer", [{"mail": "none", "held": 0}, {"mail": [], "held": -1}, {"mail": [], "held": True}, {"mail": [1], "held": 0},
               {"mail": [], "held": 0, "address": 7}],
)
def test_a_mailbox_answer_not_in_the_agreed_form_is_not_used(body, answer):
    body.reply = httpx.Response(200, json=answer)
    with pytest.raises(body_client.BodyUnavailable):
        body_client.list_mail("ada")


def test_a_state_change_names_the_mail_and_returns_it(body):
    body.reply = httpx.Response(200, json={"name": "ada", "mail": {"id": MAIL_ID, "state": "done"}})
    assert body_client.set_mail_state("ada", MAIL_ID, "done")["state"] == "done"
    assert body.sent[0]["path"] == f"/internal/agents/ada/mail/{MAIL_ID}/state"
    assert body.sent[0]["json"] == {"state": "done"}


def test_a_missing_mail_is_a_refusal_never_no_such_agent(body):
    body.reply = httpx.Response(409, json={"error": "mail_not_found"})
    with pytest.raises(body_client.BodyRefused) as refused:
        body_client.set_mail_state("ada", MAIL_ID, "done")
    assert refused.value.code == "mail_not_found"
    assert not isinstance(refused.value, body_client.AgentNotReady)


def test_one_mail_is_asked_for_by_its_id(body):
    body.reply = httpx.Response(200, json={"name": "ada", "mail": {"id": MAIL_ID, "arrived_as": "known"}})
    assert body_client.get_mail("ada", MAIL_ID) == {"id": MAIL_ID, "arrived_as": "known"}
    assert (body.sent[0]["method"], body.sent[0]["path"]) == ("GET", f"/internal/agents/ada/mail/{MAIL_ID}")


def test_a_mail_the_body_does_not_keep_is_none_and_any_other_refusal_is_raised(body):
    body.reply = httpx.Response(409, json={"error": "mail_not_found"})
    assert body_client.get_mail("ada", MAIL_ID) is None
    body.reply = httpx.Response(409, json={"error": "not_ready"})
    with pytest.raises(body_client.AgentNotReady):
        body_client.get_mail("ada", MAIL_ID)
    body.reply = httpx.Response(404)
    with pytest.raises(body_client.NoAgent):
        body_client.get_mail("ada", MAIL_ID)


@pytest.mark.parametrize(
    "answer",
    [{"name": "ada"}, {"name": "ada", "mail": {"id": SEND_ID}}, {"name": "ada", "mail": [{"id": MAIL_ID}]}],
    ids=["no mail", "another mail", "a list"],
)
def test_an_answer_that_is_not_the_mail_asked_for_is_not_used(body, answer):
    body.reply = httpx.Response(200, json=answer)
    with pytest.raises(body_client.BodyUnavailable):
        body_client.get_mail("ada", MAIL_ID)


@pytest.mark.parametrize("mail_id", [MAIL_ID.upper(), "not-an-id", "../known-senders", 7])
def test_a_mail_id_not_in_the_bodys_form_is_never_sent(body, mail_id):
    with pytest.raises(ValueError):
        body_client.get_mail("ada", mail_id)
    assert body.sent == []


def test_known_senders_are_sent_once_each_lower_cased_and_sorted(body):
    body.reply = httpx.Response(200, json={"name": "ada", "known_senders": ["a@example.com", "bob@example.com"]})
    assert body_client.set_known_senders("ada", ["Bob@Example.com", "a@example.com", "bob@example.com"]) == [
        "a@example.com",
        "bob@example.com",
    ]
    [sent] = body.sent
    assert (sent["method"], sent["path"]) == ("PUT", "/internal/agents/ada/mail/known-senders")
    assert sent["json"] == {"known_senders": ["a@example.com", "bob@example.com"]}


def test_known_senders_that_are_not_plain_addresses_are_never_sent(body):
    with pytest.raises(ValueError):
        body_client.set_known_senders("ada", ["Bob <bob@example.com>"])
    with pytest.raises(ValueError):
        body_client.set_known_senders("ada", [f"p{n}@example.com" for n in range(101)])
    assert body.sent == []


def test_a_send_carries_exactly_one_recipient_the_approved_sender_and_its_send_id(body):
    body.reply = httpx.Response(200, json={"name": "ada", "sent": True, "message_id": "<m@x>", "from": "ada@mail.example"})
    _send(in_reply_to=MAIL_ID)
    [sent] = body.sent
    assert (sent["method"], sent["path"]) == ("POST", "/internal/agents/ada/mail/send")
    assert sent["json"] == {
        "to": "dana@example.org",
        "subject": "The quote",
        "text": "Hi Dana",
        "send_id": SEND_ID,
        "from": "ada@mail.example",
        "in_reply_to": MAIL_ID,
    }
    # The body re-checks the level with this API before it sends, so the wait is longer than a plain call's.
    assert sent["timeout"] == 30.0


@pytest.mark.parametrize(
    "change",
    [{"to": "dana@example.org, eve@example.net"}, {"to": ["dana@example.org"]}, {"subject": "a\nBcc: e@x.io"},
     {"text": ""}, {"send_id": "not-an-id"}, {"sender": "Ada <ada@mail.example>"}, {"in_reply_to": MAIL_ID.upper()}],
)
def test_a_send_the_body_would_refuse_is_never_sent(body, change):
    with pytest.raises(ValueError):
        _send(**change)
    assert body.sent == []


def test_a_send_whose_fate_is_unknown_says_so_and_is_not_a_reason_to_try_again(body):
    body.reply = httpx.Response(503, json={"error": "send_unknown"})
    with pytest.raises(body_client.MailFateUnknown) as unknown:
        _send()
    assert not isinstance(unknown.value, body_client.BodyUnavailable)


def test_a_body_with_no_mail_service_is_a_refusal(body):
    body.reply = httpx.Response(503, json={"error": "mail_not_configured"})
    with pytest.raises(body_client.BodyRefused) as refused:
        _send()
    assert refused.value.code == "mail_not_configured"
    assert not isinstance(refused.value, body_client.MailFateUnknown)


@pytest.mark.parametrize(
    ("reply", "error"),
    [
        (httpx.Response(429, json={"error": "cap", "kind": "mail_sent"}, headers={"Retry-After": "3600"}), body_client.OverCap),
        (httpx.Response(423, json={"error": "stopped"}), body_client.AgentStopped),
        (httpx.Response(410, json={"error": "off"}), body_client.AgentOff),
        (httpx.Response(403, json={"error": "level"}), body_client.BodyRefused),
        (httpx.Response(409, json={"error": "from_changed"}), body_client.BodyRefused),
        (httpx.Response(503, text="<html>bad gateway</html>"), body_client.BodyUnavailable),
        (httpx.ReadTimeout("slow"), body_client.BodyUnavailable),
    ],
)
def test_the_bodys_answers_to_a_send(body, reply, error):
    body.reply = reply
    with pytest.raises(error):
        _send()


def test_a_send_answer_that_does_not_say_it_went_is_not_taken_as_sent(body):
    body.reply = httpx.Response(200, json={"name": "ada"})
    with pytest.raises(body_client.BodyUnavailable):
        _send()
