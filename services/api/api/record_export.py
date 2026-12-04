"""
The owner's record of decisions, in a form they can hand to someone else.

    GET /api/account/record.json   the receipt chain as one JSON file
    GET /api/account/record.html   the same record as a short page a person can read

Shaped for the logging article of the EU AI Act (Regulation (EU) 2024/1689, Article 12, "Record-keeping"):
every event with its time, who decided, what was decided and its outcome, and how anyone can check that
nothing was changed or dropped since. That article's duties for high-risk AI systems apply from 2 December
2027. The file claims nothing about compliance, and no text here may say the record is required today.

Safe to pass on: it holds what the receipts hold (one line per decision, its hash, its anchor) and the
calls other agents made. Nothing from memory, mail, chats or connected apps, and no token.

What is checked where: the chain of hashes is recomputed here, by Playdeck; whether the newest hash is
on Concordium is the anchoring transaction's to say, and each event links to it on an explorer.
"""

from __future__ import annotations

import asyncio
import html
import json
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Response

import config
from agent import receipts
from agent.concordium import gate, identity
from api import account_export
from api import receipts as receipts_api
from api.auth import get_current_user
from api.public_verify import explorer_url

logger = logging.getLogger(__name__)

router = APIRouter()

# 1.1 (22 Nov 2026): each call says which door the caller came to (`lane`, `let_in_by`, `peer_id`, `person`),
# and `integrity.calls_note` says what a call's hash covers. Nothing was removed or renamed since 1.
FORMAT = "playdeck-record/1.1"
SHAPED_FOR = "Article 12 (Record-keeping) of the EU AI Act, Regulation (EU) 2024/1689"
LEGAL_NOTE = (
    "Shaped for that article's logging, not a statement of compliance. "
    "Its duties for high-risk AI systems apply from 2 December 2027."
)
HOW_TO_CHECK = (
    "Each event's hash is SHA-256 of the previous hash followed by the JSON list "
    "[owner, at, kind, decided_by, outcome, what, detail, app] written without spaces; the first event's "
    "previous hash is 64 zeros. The newest hash is anchored on Concordium when the gate starts and every hour while it is awake, and each event "
    "names the transaction that covers it."
)
CALLS_NOTE = (
    "The calls are lines of the gate's own record, not of the chain of events above. A call's hash is the gate's: "
    "SHA-256 of the hash of the line before it followed by the JSON list [time, method, path, allowed, reason, badge, owner account], "
    "then the lane and the known agent's id when the caller came by a door other than the badge door, then the "
    "holder, key, chain, ledger and what it rests on when an Agent ID holder stood behind the caller. This file "
    "does not carry the method and the path, so a call's hash cannot be recomputed from it; the anchoring "
    "transaction is the check. A badge and its owner are read from Concordium. An Agent ID is read from BNB Chain "
    "and says nothing about Concordium. A known agent and a caller with no proof are Playdeck's word."
)
# Which part of Article 12 each field answers. Article 12(2): events that help identify risks,
# support monitoring after release, and let the deployer watch the system run (Article 26(5)).
ARTICLE_12_FIELDS = {
    "time": "when the event happened (12(1), automatic recording over the system's life)",
    "decided_by": "whether the owner or a rule the owner set made the decision (human oversight, Article 14)",
    "event, outcome, what": "what the system did or was refused (12(2)(a) and (c))",
    "hash, previous_hash, anchor_transaction": "that the record was not changed afterwards",
}

_DECIDERS = {"you": "the owner", "rule": "a rule the owner set"}


def _event(sequence: int, receipt: dict, network: str) -> dict:
    anchor = receipt.get("anchor")
    payment = receipt.get("payment")
    return {
        "sequence": sequence,
        "time": receipt["at"],
        "event": receipt["kind"],
        "decided_by": _DECIDERS.get(receipt["decided_by"], receipt["decided_by"]),
        "outcome": receipt["outcome"],
        "what": receipt["what"],
        "detail": receipt.get("detail"),
        "app": receipt.get("app"),
        "payment_transaction": payment,
        "hash": receipt["hash"],
        "previous_hash": receipt["previous"],
        "anchor_transaction": anchor,
        "anchor_url": explorer_url(anchor, network) if anchor else None,
    }


# By which door a call was let in, in the words the app's receipts page uses for it (apps/app/src/lib/receipts.ts,
# wordsFor and callDoor), said about the owner instead of to them. Kept in step with that file by hand.
_LET_IN_BY = {
    "verified": "verified owner on Concordium",
    # The app says "a token you issued". This file must stay free of the word, which its tests treat as a leak.
    "peer": "known agent, added by the owner",
    "public": "no proof asked: the owner's door asks for none",
    # Only for a call the gate let in while naming no door at all, which it does only when it is set to stay open
    # with Concordium unreachable.
    "unchecked": "unchecked: Concordium was unreachable",
    "unknown": "the record does not say by which door",
}
# Agent ID exists on BNB Chain only. On the test network the ledger checks a stand-in, never called an Agent ID.
_AGENT_ID_RULE = {
    "eip155:56": "Agent ID holders, read from BNB Chain",
    "eip155:97": "a test stand-in for Agent ID, read from the BNB Chain test network",
}


def _let_in_by(call: dict) -> str:
    """The door a call that was let in came through, from what the gate recorded and nothing else."""
    if call.get("agent"):
        return _LET_IN_BY["verified"]
    person = call.get("person")
    if person:
        return _AGENT_ID_RULE.get(person["chain"], "a ledger this file does not know")
    lane = call.get("lane")
    if lane in ("peer", "public"):
        return _LET_IN_BY[lane]
    return _LET_IN_BY["unchecked" if lane is None else "unknown"]


def _call(call: dict, network: str) -> dict:
    anchor = call.get("anchor")
    agent = call.get("agent") or {}
    return {
        "time": call.get("at"),
        "event": "call",
        "allowed": call.get("allowed"),
        "reason": call.get("reason"),
        # The door as the gate named it: "verified", "peer", "public", "agent-id", or null when it named none.
        "lane": call.get("lane"),
        # In words, for a call that was let in. A refusal has its `reason` instead.
        "let_in_by": _let_in_by(call) if call.get("allowed") else None,
        "caller_badge": agent.get("badge"),
        "caller_owner_account": agent.get("owner_account"),
        # The known agent's id, on the lane "peer".
        "peer_id": call.get("peer"),
        # Who stood behind the caller's key on the lane "agent-id", as the gate read it from BNB Chain. Such a
        # caller has no badge and no verified owner on Concordium.
        "person": call.get("person"),
        "hash": call.get("hash"),
        "anchor_transaction": anchor,
        "anchor_url": explorer_url(anchor, network) if anchor else None,
    }


def build_record(user_id: str) -> dict:
    rows = account_export._own_receipts(user_id)
    try:
        gate_record = gate.record_of(user_id)
    except gate.GateUnavailable as error:
        # The receipts are in this database and all go in the file; only which anchor covers each one
        # is the gateway's to say, so those stay empty and `anchors_read` says why.
        logger.warning("[record] the gate did not answer for %s: %s", user_id, error)
        gate_record = None
    witnessed = gate_record.witnessed if gate_record else {}
    on_chain = identity.of_user(user_id)
    network = on_chain.network if on_chain else config.CONCORDIUM_NETWORK
    own = [receipts_api._from_row(row, witnessed) for row in rows]

    return {
        "format": FORMAT,
        "shaped_for": SHAPED_FOR,
        "legal_note": LEGAL_NOTE,
        "exported_at": receipts.canonical_time(datetime.now(timezone.utc)),
        "system": {
            "name": "Playdeck",
            "owner_user_id": user_id,
            "concordium": None
            if on_chain is None
            else {
                "network": on_chain.network,
                "agent_id": on_chain.agent_id,
                "badge": on_chain.badge,
                "owner_account": on_chain.owner_account,
                "agent_registry": on_chain.agent_registry,
                "switched_off": on_chain.revoked,
            },
        },
        "period": {"first": own[0]["at"] if own else None, "last": own[-1]["at"] if own else None},
        "integrity": {
            # Recomputed by Playdeck from the stored rows. Anyone holding this file can repeat it.
            "chain_holds": receipts.holds(rows),
            "how_to_check": HOW_TO_CHECK,
            # False when no gateway anchors this record or it did not answer: every anchor below is then empty.
            "anchors_read": gate_record is not None,
            "calls_note": CALLS_NOTE,
        },
        "article_12_fields": ARTICLE_12_FIELDS,
        "events": [_event(position, receipt, network) for position, receipt in enumerate(own, start=1)],
        "calls_to_your_playdeck": [
            _call(receipts_api._from_call(call), network) for call in (gate_record.calls if gate_record else [])
        ],
    }


def _short(value: str | None) -> str:
    return f"{value[:10]}…" if value and len(value) > 12 else (value or "")


def _anchor_cell(event: dict) -> str:
    if not event["anchor_url"]:
        return "Not anchored yet"
    return f'<a href="{html.escape(event["anchor_url"])}">{html.escape(_short(event["anchor_transaction"]))}</a>'


def render_page(record: dict) -> str:
    """The record as one page with no outside files, so it opens anywhere it is sent."""
    rows = "\n".join(
        "<tr>"
        f"<td>{html.escape(event['time'])}</td>"
        f"<td>{html.escape(event['decided_by'])}</td>"
        f"<td>{html.escape(event['what'])}</td>"
        f"<td>{html.escape(event['outcome'])}</td>"
        f"<td><code>{html.escape(_short(event['hash']))}</code></td>"
        f"<td>{_anchor_cell(event)}</td>"
        "</tr>"
        for event in reversed(record["events"])
    )
    concordium = record["system"]["concordium"]
    who = (
        f"Agent {concordium['agent_id']} on Concordium {html.escape(concordium['network'])}, "
        f"owner account <code>{html.escape(concordium['owner_account'])}</code>."
        if concordium
        else "This Playdeck is not registered on Concordium."
    )
    integrity = record["integrity"]
    holds = "The chain of hashes holds from the first event to the last." if integrity["chain_holds"] else (
        "The chain of hashes does not hold: an event was changed or removed after it was written."
    )
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Playdeck record</title>
<style>
body{{font:15px/1.5 system-ui,sans-serif;color:#101114;max-width:960px;margin:32px auto;padding:0 16px}}
h1{{font-size:26px;margin:0 0 8px}} p{{margin:6px 0;color:#4c4f57}} code{{font-size:13px}}
table{{width:100%;border-collapse:collapse;margin-top:20px;font-size:14px}}
th,td{{text-align:left;padding:8px 10px;border-bottom:1px solid #e6e7eb;vertical-align:top}}
th{{font-weight:600;color:#4c4f57}}
</style></head><body>
<h1>Record of decisions</h1>
<p>{who}</p>
<p>Exported {html.escape(record['exported_at'])}. {len(record['events'])} events. {holds}</p>
<p>{html.escape(record['shaped_for'])}. {html.escape(record['legal_note'])}</p>
<p>{html.escape(record['integrity']['how_to_check'])}</p>
<table><thead><tr><th>When</th><th>Who decided</th><th>What</th><th>Outcome</th><th>Hash</th><th>Anchor on Concordium</th></tr></thead>
<tbody>
{rows}
</tbody></table>
</body></html>
"""


async def _gather(user_id: str) -> dict:
    try:
        return await asyncio.to_thread(build_record, user_id)
    except Exception as error:
        logger.exception("[record] gathering the record of %s failed", user_id)
        raise HTTPException(status_code=500, detail="Your record could not be gathered. Try again in a minute.") from error


async def _note_export(user_id: str, form: str) -> None:
    await asyncio.to_thread(
        receipts.record,
        user_id,
        kind="action",
        decided_by="you",
        outcome="done",
        what="Exported your record of decisions",
        # The app shows an action's detail after the word "You".
        detail=f"downloaded it as {form}",
    )


def _download(content: str, media_type: str, extension: str) -> Response:
    filename = f"playdeck-record-{datetime.now(timezone.utc).date().isoformat()}.{extension}"
    return Response(
        content=content,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"},
    )


@router.get("/record.json")
async def export_record_json(user: dict = Depends(get_current_user)):
    record = await _gather(user["id"])
    await _note_export(user["id"], "a JSON file")
    return _download(json.dumps(record, ensure_ascii=False, indent=2), "application/json", "json")


@router.get("/record.html")
async def export_record_page(user: dict = Depends(get_current_user)):
    record = await _gather(user["id"])
    await _note_export(user["id"], "a page")
    return _download(render_page(record), "text/html; charset=utf-8", "html")
