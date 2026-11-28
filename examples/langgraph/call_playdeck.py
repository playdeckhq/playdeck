"""
LangGraph / LangChain: call a Playdeck on any of its three lanes.

Run on 22 Nov: langgraph 1.2.24, langchain-mcp-adapters 0.3.2, Python 3.12. Tool discovery through
langchain-mcp-adapters (4 tools) and a direct call_agent call against the local stub (../stub-playdeck.mjs) on
all three lanes, with linkgate from the packed tarball. The stub does not check signatures, so the verified lane
showed the request was signed, not that a gate accepted it. The create_react_agent lines were not run: no model key.

The agent gets the `call_agent` tool from `linkgate mcp` through langchain-mcp-adapters, the usual way a
LangGraph agent takes tools. The lane follows from what you set:

  public    nothing
  known     PLAYDECK_TOKEN, a token the Playdeck's owner issued to you (sent to that host only)
  verified  LINKGATE_AGENT_KEY, LINKGATE_CHAIN, LINKGATE_BADGE, after `npx linkgate keygen` and `npx linkgate link`

    pip install langgraph langchain-mcp-adapters
    PLAYDECK_CARD=https://gate.playdeck.co/api/persona/<id> python call_playdeck.py

To demand a verified owner from your own callers: put a Playdeck gate URL in front of your Agent Server's
/a2a/{assistant_id} and check the gate's header in @auth.authenticate (gate URL, lane S3: in build).
"""

import asyncio
import os
import shlex
from urllib.parse import urlsplit

from langchain_mcp_adapters.client import MultiServerMCPClient

CARD = os.environ["PLAYDECK_CARD"]
# Until linkgate is on npm, LINKGATE_COMMAND can point at a local build, e.g. "node /path/to/dist/cli.js".
LINKGATE = shlex.split(os.environ.get("LINKGATE_COMMAND", "npx -y linkgate"))


def linkgate_env() -> dict[str, str]:
    env = {"PATH": os.environ["PATH"]}
    if token := os.environ.get("PLAYDECK_TOKEN"):
        env["LINKGATE_PEER_TOKENS"] = f"{urlsplit(CARD).hostname}={token}"
    for name in ("LINKGATE_AGENT_KEY", "LINKGATE_CHAIN", "LINKGATE_BADGE"):
        if name in os.environ:
            env[name] = os.environ[name]
    return env


async def main() -> None:
    client = MultiServerMCPClient(
        {"linkgate": {"transport": "stdio", "command": LINKGATE[0], "args": [*LINKGATE[1:], "mcp"], "env": linkgate_env()}}
    )
    tools = await client.get_tools()
    print("tools:", sorted(tool.name for tool in tools))
    call_agent = next(tool for tool in tools if tool.name == "call_agent")

    # Direct call, no model needed. With a model, hand the same tools to an agent instead:
    #   from langgraph.prebuilt import create_react_agent
    #   agent = create_react_agent("<provider>:<model>", tools)
    #   await agent.ainvoke({"messages": [("user", f"Ask the Playdeck at {CARD} whether Alex is free on Friday")]})
    print(await call_agent.ainvoke({"card_url": CARD, "text": "Is Alex free on Friday afternoon?"}))


asyncio.run(main())
