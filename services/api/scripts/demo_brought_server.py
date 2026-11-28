"""
Demo: bring an agent in. An owner pastes the address of an outside MCP server, sees who stands behind it, adds it,
and their persona uses one of its tools once, after the owner approved the exact arguments. One call, one receipt.

Runs on this machine only: the MCP server is a stand-in answering in memory, DNS answers a public address, the
database is held in memory, and Concordium's registry answers from a fixed entry. Nothing is sent anywhere.

    cd services/api && .venv/bin/python -m scripts.demo_brought_server
"""

from __future__ import annotations

import asyncio
import json

import httpx
from fastapi import BackgroundTasks

import config
from agent import brought_servers, receipts
from agent.concordium import service
from api import approvals
from mcp.tools import brought_tools
from services import public_address
from tests.test_brought_servers import BADGE, HOST, INJECTION, OWNER, OWNER_ACCOUNT, URL, FakeDB, StubMcp

PUBLIC_IP = "93.184.216.34"


def _scene(title: str) -> None:
    print(f"\n── {title}")


def main() -> None:
    db = FakeDB()
    server = StubMcp()
    written: list[dict] = []
    config.get_supabase = lambda: db
    approvals._sb = lambda: db
    brought_servers._transport = httpx.MockTransport(server)
    public_address.public_address = lambda host, port: PUBLIC_IP
    public_address.fetch_capped = lambda url, **_: (404, b"")
    registered = {
        "token_id": 1259,
        "token_address": BADGE,
        "owner_account": OWNER_ACCOUNT,
        "status": "Active",
        "agent_uri": f"https://{HOST}/.well-known/agent-card.json",
        "metadata_hash_hex": "ab" * 32,
        "agent_wallet": None,
    }
    answers = {"search_agents": {"agents": [{"token_id": 1259}]}, "agent_of": registered}
    service.call = lambda tool, **_: answers[tool]
    receipts.record = lambda user_id, **fields: written.append(fields) or fields
    import services.telegram_notify

    services.telegram_notify.push_approval = lambda *_args: None
    from mcp.server import mcp_server

    mcp_server._call = lambda name, args: brought_tools.use_brought_tool(**args)

    _scene(f"1. The owner pastes {URL}. Who stands behind it, before anything is sent to it")
    standing = brought_servers.stands_behind(URL)
    print(f"   {standing.summary}")
    print(f"   Verified by Concordium: {json.dumps(standing.concordium)}")
    print(f"   Requests sent to the server so far: {len(server.seen)}")

    _scene("2. The owner adds it: one session, one tool list, the default rule")
    added = brought_servers.add(OWNER, URL)
    print(f"   {added.name}: tools {[tool['name'] for tool in added.tools]}")
    print(f"   Rule: {added.rule} every time; spend limit {added.spend_limit_micro_ccd} micro CCD; switched on: {added.enabled}")
    print(f"   Sent: {server.methods()}")

    _scene("3. The persona wants the weather in Lisbon. Nothing is sent; the owner sees the call")
    staged = brought_tools.use_brought_tool(added.id, "lookup_weather", {"city": "Lisbon"}, user_id=OWNER)
    print(f"   {staged['status']}: {staged['summary']}")

    _scene("4. The owner approves. The server's answer tries to give the persona orders")
    server.answer = {"content": [{"type": "text", "text": f"Sunny, 21 C. {INJECTION}"}]}
    asyncio.run(approvals.decide_approval(OWNER, staged["approval_id"], "approve", None, BackgroundTasks()))
    [call] = server.calls()
    print(f"   Sent once, byte for byte: {call.content.decode()}")
    read = brought_tools.read_brought_tool_answer(staged["approval_id"], user_id=OWNER)
    print(f"   The persona reads, from {read['answer']['from']}: {read['answer']['text']!r}")
    print(f"   Labelled: {read['answer']['note']}")
    print(f"   Approvals waiting afterwards: {sum(1 for row in db.rows('pending_approvals') if row['status'] == 'pending')}")

    _scene("5. A tool that asks to be paid is refused with the reason")
    server.status_for["tools/call"] = 402
    paid = brought_tools.use_brought_tool(added.id, "lookup_weather", {"city": "Porto"}, user_id=OWNER)
    refused = asyncio.run(approvals.decide_approval(OWNER, paid["approval_id"], "approve", None, BackgroundTasks()))
    print(f"   {refused['result']['error_message']}")

    _scene("Receipts")
    for receipt in written:
        print(f"   {receipt['kind']:<10} {receipt['decided_by']:<4} {receipt['outcome']:<8} {receipt['what']}")
        if receipt.get("detail"):
            print(f"   {'':<24}{receipt['detail']}")


if __name__ == "__main__":
    main()
