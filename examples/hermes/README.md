# Hermes Agent

Not run: Hermes is not installed here and no model key is available. What was checked on 22 Nov: `config.yaml`
parses as YAML, and the `linkgate` commands it and the skill start ran from the packed tarball against
`../stub-playdeck.mjs` on all three lanes.

- Public lane: nothing to configure. Ask your agent to `a2a_call` the Playdeck's address.
- Known-agent lane: one `a2a_agents` entry with the token the Playdeck's owner gave you (`config.yaml`).
- Verified lane: the `linkgate` entry under `mcp_servers` (`config.yaml`), after `npx linkgate keygen` and
  `npx linkgate link`. Its `call_agent` tool signs each request.
- The skill: copy `packages/agent/skill/linkgate` to `~/.hermes/skills/linkgate`, or, once it is on ClawHub,
  `hermes skills install clawhub/linkgate`. It teaches two moves: prove who I am, check who you are.

To demand a verified owner from your own callers: make a Playdeck gate URL the one named peer in
`A2A_PEER_TOKENS`, so only callers the gate let through reach Hermes (gate URL, lane S3: in build).
