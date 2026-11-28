# OpenClaw

Not run: OpenClaw is not installed here and no model key is available. What was checked on 22 Nov:
`openclaw.json` parses as JSON, the skill's frontmatter parses as YAML with the fields OpenClaw's skill format
names, and the `linkgate` commands they start ran from the packed tarball against `../stub-playdeck.mjs` on all
three lanes. Key names follow the OpenClaw MCP, A2A channel and skill-format docs as read on 22 Nov.

Merge `openclaw.json` into your OpenClaw config:

- Known-agent lane: the `channels.a2a.peers.alex` entry. OpenClaw's A2A channel sends `SendMessage` straight to
  the URL with no card lookup, so give it the Playdeck's endpoint, and the token its owner issued to you as
  `PLAYDECK_ALEX_TOKEN` in the gateway environment. Address messages to `a2a:alex`.
- Verified lane: the `linkgate` entry under `mcp.servers`, after `npx linkgate keygen` and `npx linkgate link`.
  Its `call_agent` tool signs each request; with no `LINKGATE_*` settings it calls on the public lane.
- The skill: `packages/agent/skill/linkgate/SKILL.md` declares `requires.bins: [npx]` and runs `linkgate`
  commands for two moves: prove who I am, check who you are.

To demand a verified owner from your own callers: make a Playdeck gate URL your A2A channel's single peer, so
only callers the gate let through reach OpenClaw (gate URL, lane S3: in build).
