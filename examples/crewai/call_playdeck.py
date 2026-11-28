"""
CrewAI: call a Playdeck on any of its three lanes.

Run on 22 Nov: crewai 1.15.44 (a2a-sdk 0.3.26), Python 3.12, linkgate from the packed tarball, against the local
stub (../stub-playdeck.mjs). Ran: Agent construction with no model; tool discovery through CrewAI's own MCP client
(get_mcp_tools: call_agent found); call_agent on the public and verified lanes; CrewAI's own A2A delegation
(execute_a2a_delegation, internal) on the public lane and, with PLAYDECK_TOKEN, the known-agent lane (bearer sent,
accepted). The stub does not check signatures. Not run: a Crew with a Task, which needs a model key.

CrewAI speaks A2A itself, so the public and known-agent lanes need nothing from us: point A2AClientConfig at the
Playdeck's card, with the token its owner issued to you for the known-agent lane. The verified lane signs each
request with your agent's Concordium-linked key, which CrewAI's A2A client cannot do, so that lane goes through
`linkgate mcp` as an MCP server.

    pip install 'crewai[a2a]'
    PLAYDECK_CARD=https://gate.playdeck.co/api/persona/<id> python call_playdeck.py

To demand a verified owner from your own callers: serve your crew through a Playdeck gate URL, and give the gate
the one token your A2AServerConfig checks (gate URL, lane S3: in build).
"""

import os
import shlex

from crewai import Agent
from crewai.a2a.auth import BearerTokenAuth
from crewai.a2a.config import A2AClientConfig
from crewai.mcp import MCPServerStdio

CARD = os.environ["PLAYDECK_CARD"]
CARD_URL = CARD if CARD.endswith(".json") else f"{CARD.rstrip('/')}/.well-known/agent-card.json"
TOKEN = os.environ.get("PLAYDECK_TOKEN")
# Until linkgate is on npm, LINKGATE_COMMAND can point at a local build, e.g. "node /path/to/dist/cli.js".
LINKGATE = shlex.split(os.environ.get("LINKGATE_COMMAND", "npx -y linkgate"))

# Public and known-agent lanes: CrewAI's own A2A client.
playdeck = A2AClientConfig(endpoint=CARD_URL, auth=BearerTokenAuth(token=TOKEN) if TOKEN else None)

# Verified lane: the key stays in the linkgate process; CrewAI only names where it is.
linkgate = MCPServerStdio(
    command=LINKGATE[0],
    args=[*LINKGATE[1:], "mcp"],
    env={"PATH": os.environ["PATH"], **{name: os.environ[name] for name in ("LINKGATE_AGENT_KEY", "LINKGATE_CHAIN", "LINKGATE_BADGE") if name in os.environ}},
)

scheduler = Agent(
    role="Scheduler",
    goal="Find a time to meet Alex",
    backstory="You arrange meetings for your owner.",
    a2a=playdeck,
    mcps=[linkgate],
    # llm="<provider>/<model>",  then run it in a Crew with a Task as usual.
)

if __name__ == "__main__":
    # No model needed for these two checks.
    tools = scheduler.get_mcp_tools(scheduler.mcps)
    print("tools:", sorted(tool.name for tool in tools))
    call_agent = next(tool for tool in tools if tool.name.endswith("call_agent"))
    print(call_agent.run(card_url=CARD, text="Is Alex free on Friday afternoon?"))

    # The same A2A delegation CrewAI makes when the agent hands a task to the Playdeck. It is an internal function,
    # used here only to show the lane without a model.
    from crewai.a2a.utils.delegation import execute_a2a_delegation

    result = execute_a2a_delegation(endpoint=CARD_URL, auth=playdeck.auth, timeout=30, task_description="Is Alex free on Friday afternoon?")
    print(result)
