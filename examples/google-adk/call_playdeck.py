"""
Google ADK: call a Playdeck on any of its three lanes.

Run on 22 Nov: google-adk 2.15.0 (a2a-sdk 1.3.1, mcp 2.3.0), Python 3.12, linkgate from the packed tarball,
against the local stub (../stub-playdeck.mjs). Ran: RemoteA2aAgent as the root agent of an InMemoryRunner (ADK's
own A2A client, no model) on the public lane and, with PLAYDECK_TOKEN, the known-agent lane; McpToolset tool
discovery (4 tools) and call_agent on the public and verified lanes. The stub does not check signatures.
Not run: an LlmAgent using these tools, which needs a model key.

ADK speaks A2A itself, so the public lane is one line: RemoteA2aAgent pointed at the Playdeck's card. The
known-agent lane adds the owner's token through an httpx client used for this Playdeck only. The verified lane
signs each request with your agent's Concordium-linked key, which ADK's A2A client cannot do, so it goes through
`linkgate mcp` as an McpToolset.

    pip install google-adk 'a2a-sdk[http-server]' mcp
    PLAYDECK_CARD=https://gate.playdeck.co/api/persona/<id> python call_playdeck.py

To demand a verified owner from your own callers: put a Playdeck gate URL in front of the app `to_a2a` returns,
and let requests through only with the gate's header (gate URL, lane S3: in build).
"""

import asyncio
import os
import shlex

import httpx
from google.adk.agents.remote_a2a_agent import RemoteA2aAgent
from google.adk.runners import InMemoryRunner
from google.adk.tools.mcp_tool import McpToolset, StdioConnectionParams
from google.genai import types
from mcp import StdioServerParameters

CARD = os.environ["PLAYDECK_CARD"]
CARD_URL = CARD if CARD.endswith(".json") else f"{CARD.rstrip('/')}/.well-known/agent-card.json"
TOKEN = os.environ.get("PLAYDECK_TOKEN")
# Until linkgate is on npm, LINKGATE_COMMAND can point at a local build, e.g. "node /path/to/dist/cli.js".
LINKGATE = shlex.split(os.environ.get("LINKGATE_COMMAND", "npx -y linkgate"))

# Public lane, and the known-agent lane when PLAYDECK_TOKEN is set. This client carries the token, so it is used
# for this one Playdeck and nothing else.
alex = RemoteA2aAgent(
    name="alex_playdeck",
    agent_card=CARD_URL,
    description="Alex's Playdeck: ask it about Alex's time and preferences.",
    httpx_client=httpx.AsyncClient(headers={"Authorization": f"Bearer {TOKEN}"}, timeout=60) if TOKEN else None,
)

# Verified lane: give an LlmAgent these tools (LlmAgent(model=..., tools=[linkgate])).
linkgate = McpToolset(
    connection_params=StdioConnectionParams(
        server_params=StdioServerParameters(
            command=LINKGATE[0],
            args=[*LINKGATE[1:], "mcp"],
            env={"PATH": os.environ["PATH"], **{name: os.environ[name] for name in ("LINKGATE_AGENT_KEY", "LINKGATE_CHAIN", "LINKGATE_BADGE") if name in os.environ}},
        ),
        timeout=60,
    )
)


async def main() -> None:
    # ADK's own A2A client, run as the root agent: no model is involved.
    runner = InMemoryRunner(agent=alex, app_name="call_playdeck")
    session = await runner.session_service.create_session(app_name="call_playdeck", user_id="me")
    question = types.Content(role="user", parts=[types.Part(text="Is Alex free on Friday afternoon?")])
    async for event in runner.run_async(user_id="me", session_id=session.id, new_message=question):
        if event.content and event.content.parts:
            print("A2A:", " ".join(part.text or "" for part in event.content.parts))

    tools = await linkgate.get_tools()
    print("tools:", sorted(tool.name for tool in tools))
    call_agent = next(tool for tool in tools if tool.name == "call_agent")
    print(await call_agent.run_async(args={"card_url": CARD, "text": "Is Alex free on Friday afternoon?"}, tool_context=None))
    await linkgate.close()


asyncio.run(main())
