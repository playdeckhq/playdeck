"""A message one Playdeck starts to another over a connection carries its receipt and the "sent by" line, signed."""

from __future__ import annotations

import asyncio
import copy

import httpx
import pytest

from agent import a2a_open, receipts
from agent.a2a import PlaydeckAuthError, card, transport, verify_message
from agent.a2a.auth import _entity_id_prefix
from agent.a2a.client import A2AClient, A2AError
from agent.playdeck_identity import keypair_from_seed
from api import network

SENDER = "5e0d3b62-6a1c-4c7e-9f3b-1d2c3b4a5f60"
KEYS = keypair_from_seed(bytes([7] * 32))
AGENT = f"zns:{_entity_id_prefix(KEYS.public_key_string)}"
PEER_URL = "https://other.example/api/persona/p/a2a/v1"
# Taken at import, before conftest switches receipts.record off: these tests are about the receipts it writes.
RECORD = receipts.record
OURS = {"receiptHash": "c" * 64, "prevHash": "d" * 64, "verifyUrl": "https://app.example/verify/x"}


def _blocks() -> dict:
    return {a2a_open.RECEIPT_EXTENSION_URI: dict(OURS), a2a_open.DISCLOSURE_EXTENSION_URI: {"sentBy": "Sent by Sam's persona"}}


def test_the_blocks_are_inside_what_is_signed():
    message = A2AClient(KEYS, AGENT)._build_signed_message(text="Is Tuesday free?", data=None, context_id="ctx-1", task_id=None, extensions=_blocks())

    assert message["metadata"][a2a_open.RECEIPT_EXTENSION_URI] == OURS
    assert message["metadata"][a2a_open.DISCLOSURE_EXTENSION_URI] == {"sentBy": "Sent by Sam's persona"}
    assert message["extensions"] == [a2a_open.RECEIPT_EXTENSION_URI, a2a_open.DISCLOSURE_EXTENSION_URI]
    assert verify_message(copy.deepcopy(message), mode="strict", verify_developer_proof=False)["signed"]

    changed = copy.deepcopy(message)
    changed["metadata"][a2a_open.RECEIPT_EXTENSION_URI]["receiptHash"] = "e" * 64
    with pytest.raises(PlaydeckAuthError):
        verify_message(changed, mode="strict", verify_developer_proof=False)


def test_without_blocks_the_message_is_as_before():
    message = A2AClient(KEYS, AGENT)._build_signed_message(text="hi", data=None, context_id="ctx-1", task_id=None)
    assert set(message["metadata"]) == {"x-playdeck-auth"}
    assert "extensions" not in message


class _Client:
    """Stands in for A2AClient: records what each send was given, and when, and fails as told."""

    def __init__(self, events: list, fails: Exception | None = None):
        self.events = events
        self.fails = fails

    async def send(self, url, **kwargs):
        self.events.append(("send", url, kwargs))
        if self.fails is not None:
            raise self.fails
        return {"id": "t1", "status": {"state": "completed"}}

    async def _events(self):
        yield {"kind": "status-update", "final": False}
        if self.fails is not None:
            raise self.fails
        yield {"kind": "status-update", "final": True}

    def stream(self, url, **kwargs):
        self.events.append(("send", url, kwargs))
        return self._events()


class _Registrar:
    def __init__(self, events: list | None = None, fails: Exception | None = None):
        self.events = events if events is not None else []
        self.fails = fails

    async def register(self, **_kwargs):
        if self.fails is not None:
            raise self.fails
        self.events.append(("register",))
        return "cb-1", "https://api.example/push", "push-token"

    async def mark_peer_task(self, *_args):
        return None

    async def record_inline_result(self, *_args, **_kwargs):
        return None


@pytest.fixture
def sender(monkeypatch):
    events: list = []

    def write(user_id, **fields):
        events.append(("receipt", user_id, fields))
        # The first receipt is "aaa…", the second "bbb…": each names a different hash.
        written = sum(1 for event in events if event[0] == "receipt")
        return {"hash": format(9 + written, "x") * 64, "prev_hash": "b" * 64}

    monkeypatch.setattr(receipts, "write", write)
    monkeypatch.setattr(receipts, "record", RECORD)
    monkeypatch.setattr(card, "active_persona", lambda uid: {"name": "Sam", "agent_id": AGENT} if uid == SENDER else None)

    async def no_card(_client, _url):
        return None

    monkeypatch.setattr(transport, "_fetch_peer_card_cached", no_card)
    return events


def _dispatch(events, force, decided_by="you", fails=None, peer="zns:peer", **extra):
    return asyncio.run(
        transport.dispatch(
            _Client(events, fails),
            peer_entity_id=peer,
            peer_a2a_url=PEER_URL,
            peer_card_url="https://other.example/card.json",
            user_id=SENDER,
            thread_id="thread-1",
            context_id="thread-1",
            text="Is Tuesday free?",
            hints=transport.TransportHints(force=force),
            decided_by=decided_by,
            **extra,
        )
    )


@pytest.mark.parametrize("force", [transport.Transport.SEND, transport.Transport.PUSH])
def test_a_message_to_another_playdeck_is_recorded_before_it_leaves_and_carries_both_blocks(sender, monkeypatch, force):
    monkeypatch.setattr(transport, "_callback_registrar", _Registrar())
    _dispatch(sender, force)

    assert len(sender) == 2
    (first, user, fields), (second, url, sent) = sender
    assert (first, second, user, url) == ("receipt", "send", SENDER, PEER_URL)
    assert fields["decided_by"] == "you" and fields["outcome"] == "done" and fields["kind"] == "action"
    assert fields["what"] == "Wrote to the Playdeck zns:peer over A2A"
    # The network page ties the message to this receipt by the peer's id in its line.
    assert network._names_peer(fields["what"], "zns:peer", [])
    assert fields["detail"].startswith("connection · zns:peer · message sha256:")
    blocks = sent["extensions"]
    assert blocks[a2a_open.RECEIPT_EXTENSION_URI] == {"receiptHash": "a" * 64, "prevHash": "b" * 64, "verifyUrl": blocks[a2a_open.RECEIPT_EXTENSION_URI]["verifyUrl"]}
    assert blocks[a2a_open.RECEIPT_EXTENSION_URI]["verifyUrl"].endswith(f"/verify/{SENDER}")
    assert blocks[a2a_open.DISCLOSURE_EXTENSION_URI] == {"sentBy": "Sent by Sam's persona"}


def test_nothing_leaves_when_its_receipt_cannot_be_written(sender, monkeypatch):
    def broken(_user_id, **_fields):
        raise RuntimeError("the record is away")

    monkeypatch.setattr(receipts, "write", broken)
    with pytest.raises(RuntimeError):
        _dispatch(sender, transport.Transport.SEND)
    assert sender == []


def _receipts(events) -> list[dict]:
    return [fields for kind, _user, fields in (event for event in events if event[0] == "receipt")]


@pytest.mark.parametrize(
    ("force", "fails", "code"),
    [
        (transport.Transport.SEND, A2AError(-32001, "Not taking messages from you."), "-32001"),
        (transport.Transport.SEND, httpx.ConnectError("refused"), "network"),
        (transport.Transport.PUSH, httpx.ConnectTimeout("slow"), "timeout"),
        (transport.Transport.PUSH, A2AError(-32603, "Broke."), "-32603"),
    ],
)
def test_a_send_that_fails_leaves_a_second_receipt_naming_the_first(sender, monkeypatch, force, fails, code):
    monkeypatch.setattr(transport, "_callback_registrar", _Registrar())
    with pytest.raises(type(fails)):
        _dispatch(sender, force, fails=fails)

    sent, failed = _receipts(sender)
    assert sent["outcome"] == "done"
    assert failed == {
        "kind": "action",
        "decided_by": "rule",
        "outcome": "failed",
        "what": "Message to the Playdeck zns:peer did not go through",
        "detail": f"{code} · our receipt {'a' * 64}",
    }


def test_a_push_the_peer_is_still_working_on_is_not_a_failure(sender, monkeypatch):
    monkeypatch.setattr(transport, "_callback_registrar", _Registrar())
    result = _dispatch(sender, transport.Transport.PUSH, fails=httpx.ReadTimeout("still thinking"))
    assert result.callback_id == "cb-1"
    assert [fields["outcome"] for fields in _receipts(sender)] == ["done"]


def test_a_stream_that_breaks_while_read_leaves_a_second_receipt(sender):
    result = _dispatch(sender, transport.Transport.STREAM, fails=A2AError(-32603, "Broke."))

    async def read():
        return [event async for event in result.stream]

    with pytest.raises(A2AError):
        asyncio.run(read())
    assert [(fields["outcome"], fields["detail"]) for fields in _receipts(sender)][1] == ("failed", f"-32603 · our receipt {'a' * 64}")


def test_a_stream_read_to_its_end_leaves_one_receipt(sender):
    result = _dispatch(sender, transport.Transport.STREAM)

    async def read():
        return [event async for event in result.stream]

    assert len(asyncio.run(read())) == 2
    assert len(_receipts(sender)) == 1


def test_the_send_error_goes_on_when_the_failure_receipt_cannot_be_written(sender, monkeypatch, caplog):
    write = receipts.write

    def first_only(user_id, **fields):
        if fields["outcome"] == "failed":
            raise RuntimeError("the record is away")
        return write(user_id, **fields)

    monkeypatch.setattr(receipts, "write", first_only)
    with pytest.raises(A2AError):
        _dispatch(sender, transport.Transport.SEND, fails=A2AError(-32001, "No."))
    assert [fields["outcome"] for fields in _receipts(sender)] == ["done"]
    assert "no receipt written" in caplog.text and "did not go through" in caplog.text


# ── One receipt per send, written once nothing but the send itself is left (review findings 8 and 9) ──


def test_a_push_is_recorded_after_its_callback_is_registered(sender, monkeypatch):
    monkeypatch.setattr(transport, "_callback_registrar", _Registrar(sender))
    _dispatch(sender, transport.Transport.PUSH)
    assert [event[0] for event in sender] == ["register", "receipt", "send"]


def test_nothing_is_recorded_when_the_push_cannot_be_registered(sender, monkeypatch):
    monkeypatch.setattr(transport, "_callback_registrar", _Registrar(sender, fails=RuntimeError("the callbacks table is away")))
    with pytest.raises(RuntimeError):
        _dispatch(sender, transport.Transport.PUSH)
    assert sender == []


def test_nothing_is_recorded_when_the_sender_cannot_be_read(sender, monkeypatch):
    def away(_user_id):
        raise RuntimeError("the personas table is away")

    monkeypatch.setattr(card, "active_persona", away)
    with pytest.raises(RuntimeError):
        _dispatch(sender, transport.Transport.SEND)
    assert sender == []


def test_a_send_cancelled_on_its_way_leaves_a_failed_receipt_and_stays_cancelled(sender):
    with pytest.raises(asyncio.CancelledError):
        _dispatch(sender, transport.Transport.SEND, fails=asyncio.CancelledError())
    sent, failed = _receipts(sender)
    assert failed["outcome"] == "failed"
    assert failed["detail"] == f"cancelled · our receipt {'a' * 64}"


def test_a_send_whose_answer_did_not_come_in_time_says_so(sender):
    with pytest.raises(httpx.ReadTimeout):
        _dispatch(sender, transport.Transport.SEND, fails=httpx.ReadTimeout("slow"))
    sent, late = _receipts(sender)
    assert late == {
        "kind": "action",
        "decided_by": "rule",
        "outcome": "failed",
        "what": "No answer in time from the Playdeck zns:peer",
        "detail": f"timeout · our receipt {'a' * 64} · it was sent, and no answer came within the wait",
    }


def test_a_stream_that_is_never_read_sends_nothing_and_records_nothing(sender):
    result = _dispatch(sender, transport.Transport.STREAM)
    assert result.stream is not None
    assert sender == []


def test_a_stream_is_recorded_when_it_is_first_read_and_carries_that_receipt(sender):
    result = _dispatch(sender, transport.Transport.STREAM)

    async def first():
        async for event in result.stream:
            return event
        return None

    assert asyncio.run(first()) == {"kind": "status-update", "final": False}
    (kind, _user, fields), (sent, _url, kwargs) = sender
    assert (kind, sent, fields["outcome"]) == ("receipt", "send", "done")
    assert kwargs["extensions"][a2a_open.RECEIPT_EXTENSION_URI]["receiptHash"] == "a" * 64
    # Stopping after the first event is the reader's choice, not a failed send.
    assert len(_receipts(sender)) == 1


@pytest.mark.parametrize(
    ("peer", "extra", "sent_words", "failed_words", "label"),
    [
        ("zns:peer", {}, "Wrote to the Playdeck zns:peer over A2A", "Message to the Playdeck zns:peer did not go through", "connection"),
        ("zns:research-bot", {"peer_kind": "agent"}, "Called the agent zns:research-bot over A2A", "Call to the agent zns:research-bot did not go through", "registry agent"),
        ("zns:svc:weather", {}, "Called the service zns:svc:weather over A2A", "Call to the service zns:svc:weather did not go through", "service"),
    ],
)
def test_each_receipt_says_what_was_called(sender, peer, extra, sent_words, failed_words, label):
    with pytest.raises(A2AError):
        _dispatch(sender, transport.Transport.SEND, fails=A2AError(-32001, "No."), peer=peer, **extra)
    sent, failed = _receipts(sender)
    assert (sent["what"], failed["what"]) == (sent_words, failed_words)
    assert sent["detail"].startswith(f"{label} · {peer} · message sha256:")


# ── The tools that send: they pass who decided, and leave the one receipt to the send ──


@pytest.fixture
def tools_dispatch(monkeypatch):
    from mcp.tools import playdeck_network

    seen: list[dict] = []

    async def fake_dispatch(_client, **kwargs):
        seen.append(kwargs)
        return transport.DispatchResult(transport=transport.Transport.SEND, task={"id": "t1", "status": {"state": "completed"}})

    monkeypatch.setattr(transport, "dispatch", fake_dispatch)
    monkeypatch.setattr(playdeck_network, "_persona_signer", lambda _user_id: (KEYS, AGENT, None))
    return seen


def test_a_message_the_owner_asked_for_in_chat_is_recorded_as_theirs(tools_dispatch):
    from mcp.tools import playdeck_network

    playdeck_network._send_via_a2a_v3(
        sender_agent_id=AGENT,
        sender_user_id=SENDER,
        target_agent_id="zns:peer",
        target_webhook_url="https://other.example/api/persona/p/a2a/v1",
        context_id="thread-1",
        message_text="Is Tuesday free?",
    )
    (sent,) = tools_dispatch
    assert sent["decided_by"] == "you"
    assert sent.get("peer_kind") is None


def test_a_call_to_a_registry_agent_is_recorded_as_one(tools_dispatch, monkeypatch):
    from mcp.tools import playdeck_network, playdeck_services

    monkeypatch.setattr(
        playdeck_services,
        "get_playdeck_service_card",
        lambda _eid: {"status": "success", "url": "https://bot.example/a2a/v1", "entity_id": "zns:research-bot"},
    )
    playdeck_network._dispatch_agent_call_bg("zns:research-bot", "Find papers on receipts.", None, SENDER)
    (sent,) = tools_dispatch
    assert (sent["decided_by"], sent["peer_kind"]) == ("you", "agent")


@pytest.mark.parametrize("tool", ["message_playdeck_agent", "call_playdeck_agent"])
def test_the_tool_leaves_its_receipt_to_the_send(monkeypatch, tool):
    from agent import action_receipts

    written: list = []
    monkeypatch.setattr(receipts, "record", lambda *args, **fields: written.append(fields) or {"hash": "x"})
    assert action_receipts.record(SENDER, tool, {"target_agent_id": "zns:peer", "entity_id": "zns:peer"}, {}, True) is False
    assert written == []
