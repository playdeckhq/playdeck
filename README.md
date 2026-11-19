# Playdeck

An AI persona that works as you, sealed from us.

Playdeck gives a person an AI persona that reads their mail, keeps their calendar and answers for them. The persona's
tokens are meant to live in a vault inside a trusted execution environment, so the developers cannot read them, and
each persona is registered on Concordium to an identity-verified owner, so anyone it talks to can check that an
accountable human stands behind it. Everything here runs on Concordium **testnet**.

## Layout

| Path | What |
|---|---|
| `packages/core` | `@linkgate/core`: reads Concordium's Agent Registry and Key Registry, derives addresses from bound keys, builds a verdict for an agent |
| `apps/console` | The website at playdeck.co, with the live agent checker (`/api/check?id=<agent number or badge>`) |

## Run it

Needs Node 20.9 or newer and pnpm.

```sh
pnpm install
pnpm test        # unit tests for the core package
pnpm dev         # website on http://localhost:3000
```

Live tests against testnet: `LIVE=1 pnpm --filter @linkgate/core test`.

## Status

Live: the agent checker, the registry reader, and two personas registered on Concordium testnet (agents 1258 and
1259, their keys bound in the Key Registry, badges valid). Agent 1259 is the app's own test persona, registered from
inside the app: Concordium has taken the place of the agent registry the app used before.

Built and tested, running on a developer's machine:

- request proofs (`packages/core`) and the gate that checks who is calling (`packages/gate`);
- the gateway in front of a persona (`services/gateway`): it checks every caller, keeps a hash-chained record of
  its decisions and anchors that record on Concordium every hour;
- persona registration in the app (`services/api/agent/concordium`, screen "Verified owner"), signed by the owner's
  wallet or by a local test key;
- receipts for what the owner decides (`services/api/agent/receipts.py`), vouched for by hash in the same record;
- the directory: any agent on Concordium found by number, by badge, or by what its pinned card says
  (`services/api/agent/concordium/directory.py`, `card_index.py`), its card checked against the pinned hash;
- payments, both ways, with x402 on testnet and the fee carried by a sponsor: a persona buys from a paid agent
  service inside the owner's limit (`services/api/agent/concordium/payments.py`), and an owner can put a price on
  calls to their persona, paid straight to their Concordium account before the gateway passes the call on
  (`services/gateway/src/pay.ts`, `services/api/agent/concordium/pricing.py`);
- receipts for what the persona does without asking (`services/api/agent/action_receipts.py`), and a check of any
  receipt against the chain from the app;
- the off switch: one call from the owner's account revokes a persona, and every gate refuses it from then on
  (Settings, "Verified owner" in the app, or `pnpm linkgate off`);
- deleting an account erases the persona's long-term memory first (`services/memory/app/services/erase.py`);
- app tokens are encrypted in the database with a key the server holds (`services/api/services/token_crypto.py`).
  That protects a copy of the database, not against whoever runs the server: the sealed vault is still to come.

- the one-command link (`packages/agent`, `pnpm linkgate link`): an agent that lives on another chain gets a
  verified owner on Concordium in three calls, and `createAgentFetch` lets it prove itself to any gate. Works for
  Ethereum-style and Solana keys on testnet, with the owner signing from a testnet key file. `pnpm linkgate mcp`
  serves the same as three tools for any agent that speaks MCP: who am I, verify an agent, and a signed call.

The persona app itself (`apps/app`, `services/`) runs locally; see `docs/LOCAL_DEV.md`. To put the API and the
gateway on a server, see `docs/HOSTING.md`. In build: approving a link in the owner's wallet. Designed, not built: wallet sign-in, the sealed vault, payments in a stablecoin, owner facts.

Testnet setup is scripted: `pnpm --filter @playdeck/scripts testnet:accounts`, then `testnet:register`. Keys are
written to `infra/local/secrets/`, which git ignores.

Independent project, not affiliated with Concordium. The portraits on the website are "Notionists" by Zoish and the
app logos come from the "SVG Logos" set by Gil Barbara, both CC0; `apps/console/scripts/build-assets.mjs` writes them.
The logos remain trademarks of their owners.
