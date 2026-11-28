"""
A2A transport policy + dispatcher.

Picks the right A2A method (`message/send`, `message/stream`, push-mode
send-with-callback, `tasks/get`) based on the peer's advertised
capabilities and the caller's intent.

Decision rules — applied in order:

1. **Service-declared override.** If the peer's card sets
   ``x-playdeck.requiresPushNotification = true``, the transport is forced
   to PUSH regardless of intent. Service authors set this to opt out
   of synchronous calls (e.g., human-in-the-loop services that always
   take longer than an HTTP timeout).

2. **Caller override.** ``TransportHints(force=...)`` lets the call
   site pin a transport — used when a tool wants to stream a long
   response or poll a task it already kicked off.

3. **Intent default.**

   - ``AGENT_TO_AGENT``: prefer PUSH (other persona may be in human
     mode, peer's user has to type a reply by hand). Fall back to
     SEND if the peer doesn't advertise ``capabilities.pushNotifications``.

   - ``SERVICE_CALL``: prefer SEND (services are fast and synchronous).
     Fall back to PUSH only when the service's card forced it via #1.

The dispatcher wraps :class:`agent.a2a.client.A2AClient`, adds peer-card
caching, and (for PUSH transport) registers an outbound-callback row so
the eventual push notification can be correlated back to the originating
conversation.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from dataclasses import dataclass
from enum import Enum
from typing import Any, AsyncIterator, Awaitable, Callable, Optional, Protocol

import httpx

from agent import a2a_open, receipts
from agent.a2a import card as persona_card
from agent.a2a.client import A2AClient, A2AError

logger = logging.getLogger(__name__)


# ── Enums ────────────────────────────────────────────────────────────


class Intent(str, Enum):
    """Why the caller is reaching out — drives the default transport."""

    #: Persona reaching out to another persona. Default to PUSH because
    #: the peer's user may be in human mode and slow to reply.
    AGENT_TO_AGENT = "agent_to_agent"

    #: Persona calling a service entity (zns:svc:…). Default to SEND
    #: because services are expected to respond quickly.
    SERVICE_CALL = "service_call"


class Transport(str, Enum):
    SEND = "send"
    STREAM = "stream"
    PUSH = "push"
    GET = "get"


# Blocking SEND is the AGENT_TO_AGENT fallback when the peer's card doesn't
# declare push support — the caller holds a live chat turn open until the
# peer's persona finishes replying. The client's general-purpose 90s default
# is too long to block a user-facing turn on, so this path fails fast
# instead: a healthy reply finishes well within it, and a genuinely slow or
# dead peer surfaces sooner rather than freezing the chat for 90s.
AGENT_TO_AGENT_SEND_TIMEOUT_SEC = 35.0


# ── Hints / result types ─────────────────────────────────────────────


@dataclass
class TransportHints:
    """Caller-side overrides for the policy decision."""

    force: Optional[Transport] = None
    """Pin the transport regardless of intent or peer capabilities. Use
    sparingly — the intent default is usually correct."""


@dataclass
class DispatchResult:
    """What the dispatcher returns to the caller after a send.

    Exactly one of ``task`` or ``stream`` is populated for non-PUSH
    transports. PUSH always populates ``task`` (the receiver's initial
    Task ack) and additionally ``callback_id`` so the caller can
    correlate the eventual push payload back.
    """

    transport: Transport
    task: Optional[dict[str, Any]] = None
    stream: Optional[Any] = None  # AsyncIterator[dict] — typed loosely to keep import surface small
    callback_id: Optional[str] = None
    push_url: Optional[str] = None
    push_token: Optional[str] = None


# ── Card cache ────────────────────────────────────────────────────────

# Module-level peer-card cache. 5-min TTL keeps verification + transport
# decisions cheap on repeat sends without going stale during a long
# session. Purely best-effort — failures don't poison the cache.
_CARD_CACHE_TTL_SEC = 300
_card_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_card_cache_lock = asyncio.Lock()


async def _fetch_peer_card_cached(client: A2AClient, card_url: str) -> Optional[dict[str, Any]]:
    now = time.time()
    async with _card_cache_lock:
        hit = _card_cache.get(card_url)
        if hit and (now - hit[0]) < _CARD_CACHE_TTL_SEC:
            return hit[1]
    try:
        card = await client.fetch_card(card_url)
    except Exception as e:  # noqa: BLE001 — best effort
        logger.warning("transport.fetch_peer_card failed for %s: %s", card_url, e)
        return None
    async with _card_cache_lock:
        _card_cache[card_url] = (now, card)
    return card


def _is_deferred_push_ack(task: dict[str, Any]) -> bool:
    """True when the immediate response is a push-deferral ack rather than
    the real result. Indicators: any artifact part has delivery='push', or
    all artifact data parts have a null/empty shortlist alongside a taskId."""
    for art in task.get("artifacts") or []:
        for part in art.get("parts") or []:
            if not isinstance(part, dict):
                continue
            if part.get("kind") == "data":
                data = part.get("data") or {}
                if data.get("delivery") == "push":
                    return True
                if data.get("taskId") and not data.get("shortlist"):
                    return True
    return False


def _extract_reply_text_from_task(task: dict[str, Any]) -> Optional[str]:
    """Best-effort: pull readable reply text from an A2A Task — first
    `status.message.parts`, then the first artifact's parts. Returns
    None when neither is populated."""
    if not isinstance(task, dict):
        return None
    status = task.get("status") or {}
    msg = status.get("message")
    if isinstance(msg, dict):
        chunks = _join_text_parts(msg.get("parts"))
        if chunks:
            return chunks
    for art in task.get("artifacts") or []:
        if not isinstance(art, dict):
            continue
        chunks = _join_text_parts(art.get("parts"))
        if chunks:
            return chunks
    return None


def _join_text_parts(parts: Any) -> str:
    if not isinstance(parts, list):
        return ""
    out: list[str] = []
    for p in parts:
        if isinstance(p, dict) and p.get("kind") == "text":
            t = p.get("text")
            if isinstance(t, str) and t:
                out.append(t)
    return "\n".join(out)


def invalidate_card_cache(card_url: Optional[str] = None) -> None:
    """Drop a single card from the cache, or the whole cache if no key
    given. Useful after a peer rotates keys or upgrades their card."""
    if card_url is None:
        _card_cache.clear()
        return
    _card_cache.pop(card_url, None)


# ── Policy ────────────────────────────────────────────────────────────


def infer_intent(peer_entity_id: str) -> Intent:
    """Cheap heuristic: ``zns:svc:…`` → service, anything else → agent.
    Callers that know better can pass ``intent=`` explicitly to
    :func:`dispatch`."""
    if ":svc:" in peer_entity_id:
        return Intent.SERVICE_CALL
    return Intent.AGENT_TO_AGENT


def pick_transport(
    peer_card: Optional[dict[str, Any]],
    *,
    intent: Intent,
    hints: Optional[TransportHints] = None,
) -> Transport:
    """Apply the four-line policy. Falls through to SEND when the peer's
    card is unavailable — sync is the safest universally-supported
    fallback."""
    x_playdeck = (peer_card or {}).get("x-playdeck") or {}
    if x_playdeck.get("requiresPushNotification") is True:
        return Transport.PUSH

    if hints and hints.force is not None:
        return hints.force

    caps = (peer_card or {}).get("capabilities") or {}
    if intent == Intent.AGENT_TO_AGENT:
        if caps.get("pushNotifications") is True:
            return Transport.PUSH
        return Transport.SEND

    # SERVICE_CALL
    return Transport.SEND


# ── Callback registrar protocol ──────────────────────────────────────


class CallbackRegistrar(Protocol):
    """Plugged in by ``services.callbacks`` (Phase 3). The dispatcher
    needs ``mint_credentials`` + ``register_with_task`` (two-phase: generate
    credentials before the send, insert the row with the task ID after),
    ``mark_peer_task`` (fallback when task ID was unavailable at insert),
    and ``record_inline_result`` (synthesize a callback result when the peer
    completed inline rather than pushing — A2A permits both)."""

    def mint_credentials(self, user_id: str) -> tuple[str, str]:
        """Generate ``(push_url, push_token)`` without touching the DB."""
        ...

    async def register_with_task(
        self,
        *,
        user_id: str,
        thread_id: str,
        peer_agent_id: str,
        our_message_id: str,
        origin_kind: str,
        origin_ref: dict[str, Any],
        push_token: str,
        peer_a2a_url: Optional[str] = None,
        peer_task_id: Optional[str] = None,
    ) -> str:
        """Insert the callback row (with task ID already known). Returns callback_id."""
        ...

    async def register(
        self,
        *,
        user_id: str,
        thread_id: str,
        peer_agent_id: str,
        our_message_id: str,
        origin_kind: str,
        origin_ref: dict[str, Any],
        peer_a2a_url: Optional[str] = None,
    ) -> tuple[str, str, str]:
        """Legacy one-shot: insert before send. Returns ``(callback_id, push_url, push_token)``."""
        ...

    async def mark_peer_task(self, callback_id: str, peer_task_id: str) -> None:
        ...

    async def record_inline_result(
        self,
        callback_id: str,
        *,
        task: dict[str, Any],
        reply_text: Optional[str],
    ) -> None:
        """Treat an inline-completed task as if the peer had pushed it
        back. Writes a callback_results row so the frontend's realtime
        subscription picks it up."""
        ...


# Allow `dispatch()` to be called without a registrar — useful for unit
# tests and for the brief Phase 2 → Phase 3 interlude where the table
# doesn't exist yet. When PUSH is selected and no registrar is wired,
# the dispatcher transparently degrades to SEND and logs a warning.
_callback_registrar: Optional[CallbackRegistrar] = None


def configure_callback_registrar(reg: Optional[CallbackRegistrar]) -> None:
    """Wire (or unwire) the persistent callback registrar. Phase 3
    calls this at module import."""
    global _callback_registrar
    _callback_registrar = reg


# ── Main entry point ─────────────────────────────────────────────────


CardFetcher = Callable[[str], Awaitable[Optional[dict[str, Any]]]]


# How a receipt names the peer, by what it is: another Playdeck on a connection, an agent from the registry, or a
# service. Each holds the words for the sent receipt, the failed one, the one with no answer in time, and the label
# that starts the detail line. Every line names the peer's id: the network page ties a sent message to its receipt
# by that id (api/network.py _names_peer).
_PEER_WORDS = {
    "connection": (
        "Wrote to the Playdeck {peer} over A2A",
        "Message to the Playdeck {peer} did not go through",
        "No answer in time from the Playdeck {peer}",
        "connection",
    ),
    "agent": (
        "Called the agent {peer} over A2A",
        "Call to the agent {peer} did not go through",
        "No answer in time from the agent {peer}",
        "registry agent",
    ),
    "service": (
        "Called the service {peer} over A2A",
        "Call to the service {peer} did not go through",
        "No answer in time from the service {peer}",
        "service",
    ),
}


def _failure_code(error: BaseException) -> str:
    if isinstance(error, A2AError):
        return str(error.code)
    if isinstance(error, httpx.HTTPStatusError):
        return f"http {error.response.status_code}"
    if isinstance(error, httpx.TimeoutException):
        return "timeout"
    if isinstance(error, httpx.HTTPError):
        return "network"
    if isinstance(error, asyncio.CancelledError):
        return "cancelled"
    if isinstance(error, ValueError):
        return "not sent"
    return "error"


@dataclass
class _Sending:
    """
    The one receipt of one message this Playdeck sends, and the receipt that corrects it when the send fails, as
    agent/a2a_outbound.py writes them for outside agents. The tools that send leave their receipt to this.
    """

    user_id: str
    peer: str
    kind: str
    text: str
    data: Any
    decided_by: str
    hash: Optional[str] = None

    def _words(self, index: int) -> str:
        return _PEER_WORDS[self.kind][index].format(peer=self.peer)

    async def start(self) -> dict[str, Any]:
        """
        Writes the sent receipt and returns the extension data the message carries: that receipt and the "sent by"
        line. Called with nothing but the send itself left to do; raises when the receipt cannot be written, so
        nothing goes out unrecorded.
        """
        persona = await asyncio.to_thread(persona_card.active_persona, self.user_id)
        # What was sent, hashed: the receipt names the message without holding it.
        digest = hashlib.sha256(json.dumps({"data": self.data, "text": self.text}, sort_keys=True, default=str).encode("utf-8")).hexdigest()
        sent = await asyncio.to_thread(
            receipts.write,
            self.user_id,
            kind="action",
            decided_by=self.decided_by,
            outcome="done",
            what=self._words(0),
            detail=f"{_PEER_WORDS[self.kind][3]} · {self.peer} · message sha256:{digest}",
        )
        self.hash = sent.get("hash")
        return {
            a2a_open.RECEIPT_EXTENSION_URI: a2a_open.receipt_extension(sent, self.user_id),
            a2a_open.DISCLOSURE_EXTENSION_URI: a2a_open.disclosure(str((persona or {}).get("name") or "")),
        }

    def failed(self, error: BaseException, *, answer_late: bool = False) -> None:
        """
        The receipt that corrects the sent one. Written without awaiting, because it is also written while the task
        is being cancelled, where an await may never finish. receipts.record logs a receipt it cannot write, so the
        send's own error still goes on.
        """
        if answer_late:
            what, detail = self._words(2), f"timeout · our receipt {self.hash} · it was sent, and no answer came within the wait"
        else:
            what, detail = self._words(1), f"{_failure_code(error)} · our receipt {self.hash}"
        receipts.record(self.user_id, kind="action", decided_by="rule", outcome="failed", what=what, detail=detail)


async def _recorded_stream(open_stream: Callable[[dict[str, Any]], AsyncIterator[dict[str, Any]]], sending: _Sending) -> AsyncIterator[dict[str, Any]]:
    # The message of a stream leaves when the stream is first read, so its receipt is written then: a stream that is
    # never read sends nothing and records nothing.
    extensions = await sending.start()
    try:
        async for event in open_stream(extensions):
            yield event
    except GeneratorExit:
        # The reader stopped reading. The message went out; that is not a failed send.
        raise
    except BaseException as error:
        sending.failed(error)
        raise


async def dispatch(
    client: A2AClient,
    *,
    peer_entity_id: str,
    peer_a2a_url: str,
    peer_card_url: str,
    user_id: str,
    thread_id: str,
    context_id: str,
    text: str = "",
    data: Any = None,
    task_id: Optional[str] = None,
    intent: Optional[Intent] = None,
    hints: Optional[TransportHints] = None,
    origin_kind: str = "unknown",
    origin_ref: Optional[dict[str, Any]] = None,
    decided_by: str = "rule",
    peer_kind: Optional[str] = None,
) -> DispatchResult:
    """Send a message to a peer using the transport their card permits.

    The caller supplies routing identity (``user_id`` + ``thread_id``)
    so push-mode callbacks can be correlated back. ``origin_kind`` /
    ``origin_ref`` describe what triggered the send (e.g.
    ``"chat"`` + ``{"chat_message_id": ...}``) so the eventual reply
    can be routed to the right surface in the UI.

    Each message sent leaves one receipt, decided by ``decided_by`` and worded by ``peer_kind``: "agent" for an
    agent from the registry; otherwise a ``zns:svc:`` id is a service and anything else another Playdeck on a
    connection. A failed send adds the receipt that corrects it.
    """
    if intent is None:
        intent = infer_intent(peer_entity_id)

    peer_card = await _fetch_peer_card_cached(client, peer_card_url)
    transport = pick_transport(peer_card, intent=intent, hints=hints)
    kind = peer_kind or ("service" if ":svc:" in peer_entity_id else "connection")
    sending = _Sending(user_id=user_id, peer=peer_entity_id, kind=kind, text=text, data=data, decided_by=decided_by)

    if transport == Transport.STREAM:
        # Stream is caller-driven: we hand back the async iterator and
        # let them consume it (and write events into chat_messages or
        # a SSE proxy at their convenience).
        def open_stream(extensions: dict[str, Any]) -> AsyncIterator[dict[str, Any]]:
            return client.stream(
                peer_a2a_url,
                context_id=context_id,
                text=text,
                data=data,
                task_id=task_id,
                extensions=extensions,
            )

        return DispatchResult(transport=Transport.STREAM, stream=_recorded_stream(open_stream, sending))

    if transport == Transport.GET:
        # GET is only sensible when we already have a task_id.
        if not task_id:
            raise ValueError("Transport.GET requires task_id")
        task = await client.get_task(peer_a2a_url, task_id)
        return DispatchResult(transport=Transport.GET, task=task)

    if transport == Transport.PUSH:
        if _callback_registrar is None:
            logger.warning(
                "transport.dispatch: PUSH chosen but no callback registrar wired — "
                "downgrading to SEND. Wire services.callbacks.registrar."
            )
            transport = Transport.SEND
        else:
            # Row-first: create the callback row BEFORE the send so the push
            # URL + token exist in the DB before any inbound push can arrive.
            # The peer can push back at any point during the send (including
            # before message/send returns an ack) — if the row doesn't exist
            # yet, the push is dropped as uncorrelated.
            our_message_id = f"out-{int(time.time() * 1000)}"
            callback_id, push_url, push_token = await _callback_registrar.register(
                user_id=user_id,
                thread_id=thread_id,
                peer_agent_id=peer_entity_id,
                our_message_id=our_message_id,
                origin_kind=origin_kind,
                origin_ref=origin_ref or {},
                peer_a2a_url=peer_a2a_url,
            )
            print(
                f"[a2a dispatch] row created cb={callback_id} PUSH → {peer_a2a_url} | "
                f"push_url={push_url} token={push_token[:12]}..."
            )
            extensions = await sending.start()
            try:
                task = await client.send(
                    peer_a2a_url,
                    context_id=context_id,
                    text=text,
                    data=data,
                    task_id=task_id,
                    push_url=push_url,
                    push_token=push_token,
                    extensions=extensions,
                )
            # Listed before the catch-all on purpose: a read timeout here is a slow peer, not a failed send.
            except httpx.ReadTimeout as e:
                # The request reached the peer (connect + write succeeded)
                # but their orchestrator didn't finish within our client
                # timeout — this is NOT a delivery failure, just a slow
                # peer. The callback row is already registered (row-first,
                # above) with its push_token, so a push the peer sends
                # later still correlates correctly even though we never
                # learned their peer_task_id. Report pending, not failed.
                logger.info(
                    "transport.dispatch: PUSH send to %s read-timed-out after registering "
                    "cb=%s — peer likely still processing; leaving callback pending: %s",
                    peer_a2a_url, callback_id, e,
                )
                return DispatchResult(
                    transport=Transport.PUSH,
                    task=None,
                    callback_id=callback_id,
                    push_url=push_url,
                    push_token=push_token,
                )
            except BaseException as error:
                sending.failed(error)
                raise
            peer_task_id = task.get("id") if isinstance(task, dict) else None
            print(
                f"[a2a dispatch] peer ack: task_id={peer_task_id} "
                f"state={((task.get('status') or {}).get('state'))!r} "
                f"raw={str(task)[:300]}"
            )
            if peer_task_id:
                try:
                    await _callback_registrar.mark_peer_task(callback_id, peer_task_id)
                    print(f"[a2a dispatch] mark_peer_task done cb={callback_id} peer_task={peer_task_id}")
                except Exception as e:  # noqa: BLE001
                    logger.warning(
                        "transport.dispatch: mark_peer_task failed cb=%s peer_task=%s: %s",
                        callback_id, peer_task_id, e,
                    )

            # If the peer answered inline (terminal state with a real reply
            # in the immediate response), no push will ever come — synthesize
            # the result now so the frontend sees it via realtime.
            # Skip when the response is a deferred push ack: the agent sets
            # state=completed but shortlist=null and delivery="push", meaning
            # the real result is still coming via push/poll. Recording it now
            # would mark the callback "received" with null answer and the
            # poller would never run.
            inline_state = ((task.get("status") or {}).get("state")) if isinstance(task, dict) else None
            if inline_state in ("completed", "failed", "rejected", "canceled"):
                is_deferred = _is_deferred_push_ack(task)
                if is_deferred:
                    logger.info(
                        "transport.dispatch: cb=%s state=%s but deferred push ack — skipping inline record, waiting for push/poll",
                        callback_id, inline_state,
                    )
                else:
                    reply_text = _extract_reply_text_from_task(task)
                    try:
                        await _callback_registrar.record_inline_result(
                            callback_id,
                            task=task,
                            reply_text=reply_text,
                        )
                    except Exception as e:  # noqa: BLE001
                        logger.warning(
                            "transport.dispatch: record_inline_result failed cb=%s: %s",
                            callback_id, e,
                        )

            return DispatchResult(
                transport=Transport.PUSH,
                task=task,
                callback_id=callback_id,
                push_url=push_url,
                push_token=push_token,
            )

    # SEND (default & fallback). Only the AGENT_TO_AGENT fallback case gets
    # the shortened budget — SERVICE_CALL already defaults to SEND as its
    # fast path and services are expected to answer quickly regardless.
    send_timeout = AGENT_TO_AGENT_SEND_TIMEOUT_SEC if intent == Intent.AGENT_TO_AGENT else None
    extensions = await sending.start()
    try:
        task = await client.send(
            peer_a2a_url,
            context_id=context_id,
            text=text,
            data=data,
            task_id=task_id,
            timeout=send_timeout,
            extensions=extensions,
        )
    except httpx.ReadTimeout as error:
        # The request was written and the peer did not answer within the wait: the message most likely arrived.
        sending.failed(error, answer_late=True)
        raise
    except BaseException as error:
        sending.failed(error)
        raise
    return DispatchResult(transport=Transport.SEND, task=task)
