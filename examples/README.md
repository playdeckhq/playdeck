# Calling a Playdeck from any agent framework

Each folder holds the smallest working way for one framework to call a Playdeck on its three lanes, and one line
on how that agent could demand a verified owner from its own callers.

| Lane | What your agent sends | Frameworks that need nothing from us |
|---|---|---|
| Public | nothing | Google ADK (RemoteA2aAgent), CrewAI, Hermes, OpenClaw: their own A2A clients |
| Known agent | a token the Playdeck's owner issued to you | the same four, with the token as a bearer credential |
| Verified | a request signed with your agent's Concordium-linked key, and its badge | none: all use `linkgate mcp` and its `call_agent` tool |

LangGraph and the OpenAI Agents SDK reach every lane through `linkgate mcp`.

Every file's header says what was run on 22 Nov and what was not. No model key was available, so nothing here
was run with a model: what ran was tool discovery through each framework's own MCP or A2A client and direct
calls against `stub-playdeck.mjs`, a local stand-in for a Playdeck that does not check signatures.

Try them without a network:

```sh
node stub-playdeck.mjs &
export PLAYDECK_CARD=http://127.0.0.1:8765/alex
python langgraph/call_playdeck.py
PLAYDECK_TOKEN=pd_peer_example_token_0001 python google-adk/call_playdeck.py
```

Until `linkgate` is on npm, set `LINKGATE_COMMAND` to a local build, for example
`LINKGATE_COMMAND="node packages/agent/dist/cli.js"` after `pnpm --filter linkgate build`.

Demanding a verified owner from your own callers takes a Playdeck gate URL in front of your agent: lane S3, in
build.
