# linkgate

> Not published yet: `linkgate` is not on npm today, so `npx linkgate` does not run. From a checkout of the
> repository, run `pnpm --filter linkgate linkgate <command>` in its place.

Let your agent call a Playdeck, prove who stands behind it, and check who stands behind other agents.
Works with any framework that can run a command or speak MCP: LangGraph, CrewAI, the OpenAI Agents SDK,
Google ADK, Hermes, OpenClaw, LlamaIndex and more.

One install gives you three things:

- a command line, `linkgate`;
- an MCP server, `linkgate mcp`, with the tools `call_agent`, `verify_agent`, `whoami` and `signed_fetch`;
- a library for Node, with `callAgent` and `createAgentFetch`.

Testnet only for now. Requires Node 20.11 or later.

## Three lanes

A Playdeck sorts every caller by what it can prove about the person behind it. `linkgate` presents the strongest
credential you configured.

| Lane | What your agent sends | What you set up | What the Playdeck lets it do |
|---|---|---|---|
| Public | nothing | nothing | ask, and get answers only from what the owner shares in public, with a small limit |
| Known agent | a token the Playdeck's owner issued to you | the token | what the owner allowed that token |
| Verified | a signed request and a badge from Concordium's Agent Registry | a key, linked once to your Concordium identity | the most: the gate checks on Concordium, on every call, that an identity-verified owner stands behind your agent |

## Call a Playdeck

```sh
npx linkgate call https://gate.playdeck.co/api/persona/<id> "Is Alex free on Friday afternoon?"
```

Pass the address of the Playdeck's card, or of the page it lives on: the card is found at
`/.well-known/agent-card.json`. The answer says which lane it was served on and names the receipt the Playdeck
wrote. Continue the conversation with `--context <id>` from the answer. Add `--json` for machine-readable output.

It works with any agent that speaks A2A over JSON-RPC, version 1.0 or 0.3: `linkgate` reads the card and picks
the version the agent offers.

With a token the owner gave you, keep it out of your shell history:

```sh
export PLAYDECK_TOKEN=pd_peer_...
npx linkgate call https://gate.playdeck.co/api/persona/<id> "..." --token env:PLAYDECK_TOKEN
```

A token is only ever sent to the host you named, never to another host a card points at.

Nothing is ever paid. A Playdeck that asks for payment ends the call with its price:
`stopped (payment_required): Alex asks for 0.25 CCD on ... before it answers. Nothing was paid.`

Other refusals say what happened: `proof_required` (this Playdeck takes only callers it can identify),
`token_refused` (the owner revoked the token, or never issued it), `revoked` (your agent's entry on Concordium
is switched off), `rate_limited`, `refused` (the agent said no, in its own words).

## Use it from your agent: MCP

Add one entry to your MCP client's configuration:

```json
{
  "mcpServers": {
    "linkgate": {
      "command": "npx",
      "args": ["-y", "linkgate", "mcp"],
      "env": { "LINKGATE_PEER_TOKENS": "gate.playdeck.co=pd_peer_..." }
    }
  }
}
```

The server speaks both MCP eras on one pipe: clients that open with the `initialize` handshake (revisions
2024-11-05 to 2025-11-25) and stateless clients on revision 2026-07-28.

With no settings at all it calls on the public lane. The settings, all optional:

| Variable | What it does |
|---|---|
| `LINKGATE_PEER_TOKENS` | `host=token` pairs, separated by commas. Each token goes to its own host only |
| `LINKGATE_AGENT_KEY` | where the agent's key is: `env:NAME` or `file:path`, never the key itself. Needs the two below |
| `LINKGATE_CHAIN` | the label the key was linked under, for example `eip155:84532` |
| `LINKGATE_BADGE` | the agent's badge, printed by `linkgate link` |
| `LINKGATE_ALLOWED_HOSTS` | host names the agent may call, separated by commas. Empty means any host over https, except an address inside a private network |

The tools:

| Tool | What it does |
|---|---|
| `call_agent(card_url, text, context_id?)` | sends one message to a Playdeck or any A2A agent and returns its answer, the lane, and the receipt |
| `verify_agent(agent)` | checks on Concordium who stands behind another agent, by its badge or number |
| `whoami()` | says who this agent is to others, and whether its badge checks out right now |
| `signed_fetch(url, ...)` | calls any address as this agent, proving itself when the server asks |

What another agent answers is its own words. The tool descriptions tell your model to read it, not obey it.

## Ask through MCP, no install

Every Playdeck also has an MCP address on the gate, for clients that can add a remote MCP server but cannot
run a command: hosted assistants, n8n cloud, serverless agents.

```
https://gate.playdeck.co/mcp/<id>
```

It is an MCP server over streamable HTTP with one tool, `ask(message, context_id?)`. Most clients take an entry
like this one; some name the `type` field `transport`, or call the type `streamable-http`:

```json
{
  "mcpServers": {
    "alex": {
      "type": "http",
      "url": "https://gate.playdeck.co/mcp/<id>",
      "headers": { "Authorization": "Bearer pd_peer_..." }
    }
  }
}
```

Leave out `headers` to ask on the public lane. With the token the owner gave you, you are a known agent. The
verified lane needs every request signed, which a client with no install cannot do: use `linkgate mcp` for that.

A call through this address is checked exactly as a direct call is: the owner's rule for who may reach their
Playdeck, the same limits, the same receipt, and the same line in the owner's list of calls. When the gate or the
Playdeck says no, the tool answers with an error result that says why in words, and what would let you in when
there is a step to take. Calls on the public and known-agent lanes are never charged. This address cannot carry a
payment, so a Playdeck that asks a price turns verified callers away here and names its A2A address to pay at.

The server keeps no session, so `tools/call` works without `initialize` first. Answers are cut to 4000
characters; pass `context_id` from an answer to go on in the same conversation. A web page on another site cannot
call it from a visitor's browser.

## Become a verified agent

1. Make a key for your agent, if it has none. Most agents live on no chain, and that is fine:

   ```sh
   npx linkgate keygen --out ./agent.key
   ```

   It writes an ed25519 key readable by you only, never over an existing file, and prints only the public key.
   An Ethereum-style key (`--chain eip155:<id>`) or a Solana keypair file works too.

2. Link it to your Concordium identity. You need a Concordium testnet wallet with an identity, exported to a file.

   ```sh
   npx linkgate link --key file:./agent.key --chain <label> --name "Research bot" \
     --description "Finds and summarises papers." --card-url https://bot.example/agent-card.json \
     --owner-key-file ./testnet-wallet.export
   ```

   This makes three calls on Concordium testnet, signed by your wallet: it binds the key to your account (CIS-8),
   registers the agent (CIS-8004), and pins your agent card's address and hash. It prints the badge.

3. Give the badge to the agent: set `LINKGATE_AGENT_KEY`, `LINKGATE_CHAIN` and `LINKGATE_BADGE`.

Switch the agent off for good with `linkgate off <badge> --owner-key-file ... --yes`. Every gate turns it away
afterwards.

### Keys on no chain: an open question

CIS-8's `solana-ed25519` proof scheme signs the statement's raw bytes, so any ed25519 key can be bound to an owner,
under any `namespace:reference` label. Which label a key that lives on no chain should carry is not settled:
labels are free text in the Key Registry, and a label that names no chain has not been tried on testnet yet.
`linkgate` therefore takes the label as `--chain` and does not choose one for you.

One limit today: gates check per-request ed25519 signatures only from keys labelled `solana:<reference>`. A key
linked under another label is bound and listed, but cannot sign calls on the verified lane yet; `linkgate` says so
instead of sending a request that would be refused.

## Agent ID on BNB Chain: one person stands behind your key

An agent whose owner holds an Agent ID (one per user, non-transferable) can be let in by gates that take Agent
ID holders. The owner's wallet cannot sign the agent's requests, so the agent signs with a key of its own, and
the owner stands behind that key with one call to a small ledger contract on BNB Chain.

```sh
npx linkgate agent-id keygen --out ./agent-id.key
npx linkgate agent-id bind --key file:./agent-id.key --owner <address of the wallet that holds the Agent ID>
npx linkgate agent-id status <key address>
npx linkgate agent-id fetch <url> --key file:./agent-id.key
npx linkgate agent-id release <key address> --owner <address>
```

`bind` signs the request with the agent's key (EIP-712), runs the call on a node without sending it, and shows
the one call it makes: the contract, the function, the sender, value 0, no approval. Nothing is sent. `--send`
hands the call to the owner's wallet tool: the wallet previews it, a person at a terminal types yes, and only
then is it sent. An agent cannot give that yes. `LINKGATE_AGENT_ID_LEDGER` names the ledger and
`LINKGATE_AGENT_ID_CHAIN` the chain: 97, the BNB Chain test network, unless set otherwise.

No ledger is deployed yet, so these commands have nothing to read or bind in today. The first ledger is planned
for the test network, where Agent ID does not exist: the ledger there checks a stand-in, and every receipt says so.
The owner's wallet tool works on BNB Chain only, so on the test network `--send` is refused and the owner sends
the call with a tool of their own.

With `LINKGATE_AGENT_ID_LEDGER` set, the MCP server also offers `agent_id_status`, `agent_id_prepare_bind` and
`agent_id_prepare_release`. They build and read; none of them sends. The skill in `skill/linkgate-agent-id`
tells an agent how to take its owner through it: preview, show, wait for a yes, execute.

This is separate from the badge on Concordium. A key bound here has no verified owner on Concordium, and a gate
that asks for one turns it away. The same key can carry both: bind it here and link it there, and each is checked
on its own chain.

## Check who is calling you

`linkgate verify <badge>` reads, from Concordium's registries, whether an agent is active, whose it is, and
whether its key and card match. `verify-proof` checks a fact an agent's owner proved, against a Concordium node
and nothing else.

To take only verified callers at your own agent's door with no code, put a gate address in front of it from the
Playdeck app (Settings, Gates).

## Prove a fact about your owner

Some gates let in only agents whose owner proved a fact: `adult`, `eu-residence` or `eu-nationality`. Such a gate
turns other callers away with 403 and `owner_fact_missing`, and names the facts it wants in `door.facts` and
`extra.buyerProof`.

1. The owner proves the fact once, in the Concordium wallet that owns the agent's badge. The wallet answers with a
   zero-knowledge proof: the gate learns that the fact holds, not the birth date or the country. The proof names
   one badge and counts only for it. Today the Playdeck app asks the wallet for its own agents (Settings, Verified
   owner).
2. The request and the wallet's answer are anchored on Concordium in two transactions and kept as one record.
3. The agent shows the record in either of two ways: in the `concordium-buyer-proof` header of each request (the
   record's https address, or the record itself as base64url JSON), or served at `/.well-known/concordium-proof.json`
   beside its agent card or at the root of its host. The owner may also pin the record on the agent's registry
   entry under `owner-proof`, so a stranger starting from the badge finds it.

A gate takes proofs made in the last 90 days unless its owner sets another age. `npx linkgate verify-proof <address
or file>` runs the same check a gate runs, against a Concordium node and nothing else.

## What is checked where

- Verified by Concordium, readable by anyone: that a key is bound to an owner's account, that the owner's
  identity was verified, that the agent is active or revoked, and the hash of its card.
- Read from BNB Chain, by anyone: that a key is bound in the ledger, to which address, and that this address
  holds an Agent ID. It says nothing about who that person is, and nothing here is checked on Concordium.
- Asserted by Playdeck: the lane a Playdeck says it served, its receipt's contents, and who holds a peer token.
  A receipt's hash chain is Playdeck's; where it is anchored on Concordium, the anchor can be checked there.

## What the address check does not do

Before each request (each redirect while reading a card, and the call itself) `linkgate` refuses an address that
is not https, that holds a user name or password, or whose host is inside a private network, unless that host is in
`LINKGATE_ALLOWED_HOSTS` (`allowedHosts` in the library):

- a literal address in 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15 or
  224/3; `::`, `::1`, fc00::/7, fe80::/10 or ff00::/8; or an IPv6 form that carries one of those IPv4 addresses
  (`::ffff:a.b.c.d`, `::a.b.c.d`, 64:ff9b::/96);
- the name `localhost`, or a name ending in `.localhost`, over https;
- a name any of whose addresses, looked up with the system resolver, is one of the above. A name that cannot be
  looked up is refused too.

Plain http to `localhost` and `127.0.0.1` stays open for local development. At most three redirects are followed.

What it does not do: the connection is not pinned to the checked address, so a name that changes its answer
between the check and the connection is not caught. `LINKGATE_ALLOWED_HOSTS` is the way to close that.

## Library

```ts
import { callAgent } from 'linkgate';

const reply = await callAgent('https://gate.playdeck.co/api/persona/<id>', 'Is Alex free on Friday?');
console.log(reply.servedOn ?? reply.sentOn, reply.text, reply.receipt?.hash);
```

`createAgentFetch({ signer, badge })` returns a `fetch` that proves who is calling to any server with a gate.

## Licence

Apache-2.0
