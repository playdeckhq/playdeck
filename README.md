# Playdeck

An AI that works as you, and can prove it is yours. It drafts your replies, books your meetings and answers other
people's agents. Before any agent gets an answer, the gate checks on Concordium who stands behind it. The key that
locks its memory and its own Concordium account key sit in a vault on Phala that we cannot open; the tokens of your
connected apps are not in the vault yet, they are encrypted on our server. Any agent can ask, and what it gets
depends on who stands behind it. Person first, network second: not an aggregator, not a directory, not a
marketplace. Everything on chain is on Concordium's **test network**, with test identities: a verified owner here is
accountable, not endorsed.

[Site](https://www.playdeck.co) · [App](https://app.playdeck.co) · [Proof, no wallet needed](https://app.playdeck.co/proof) ·
[Gate](https://gate.playdeck.co/health) · [Every claim and how to check it](docs/EVIDENCE.md) ·
[Check script](infra/check-hosted.sh)

## Check it without a wallet

Each of these was run on 22 Nov 2026 between 13:53 and 14:03 IST.

1. **Open [app.playdeck.co/proof](https://app.playdeck.co/proof).** You should see "Check Playdeck on Concordium in five minutes", then a pass
   and a refusal, the agents from other chains, what Playdeck uses from Concordium, the transactions on the
   explorer, and the honesty notes.
2. **From a clone, run `sh infra/check-hosted.sh`** (needs `curl` and `python3`). It checks the gate, the API, the
   app, the site and Concordium's own registry service, one line each, and exits 0 only when every check that ran
   passes. By default it writes nothing: no request reaches a gate decision, and you should see
   `23 of 23 checks passed, 1 skipped`. Every request is a GET except unsigned POSTs that the gate refuses or
   answers itself. The skipped check, `door-as-written`, posts `{}` to the demo Playdeck's A2A door; that call
   passes the gate and leaves a line in the Playdeck's gate record, as every call that reaches a Playdeck does, so
   it runs only with `--with-call` (24 checks then). Nothing signs, pays or signs in.
3. **Ask Concordium, not us:**
   `curl -s "https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YKdMU6vqcwZE7jxPm?network=testnet"`.
   This is Concordium's registry service checking agent 1259, the demo Playdeck. You should see `"token_id": 1259`,
   `"status": "Active"`, `"badge_valid": true`, owner `3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s`, and
   `"hash_matches_on_chain": true` for the card. From a clone with dependencies installed,
   `pnpm --silent linkgate verify 1259` makes six of the same checks from your machine and prints `1259: verified`.

[docs/EVIDENCE.md](docs/EVIDENCE.md) takes every claim the site and the proof page make, one row each, with the
address to open and the answer it gave.

## Components

The same parts as the components table in [docs/EVIDENCE.md](docs/EVIDENCE.md). Explorer links go to
ccdexplorer.io, on Concordium's test network.

| Part | What it does | Code | Public address | On the explorer |
|---|---|---|---|---|
| The gate | Stands in front of every Playdeck, checks each caller, keeps a hash-chained record of its decisions and anchors it on Concordium | `services/gateway`, `packages/gate`, `packages/core` | https://gate.playdeck.co/health | Anchors are sent by the [gateway account, 19554](https://ccdexplorer.io/testnet/account/3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL) |
| The API | The Playdeck itself: rules, approvals, receipts, budgets, payments, door rules, owner facts, outside tools, the public verify answer | `services/api` | https://api.playdeck.co/health | — |
| The app | The owner's app, the public card, the verify page and the proof page | `apps/app` | https://app.playdeck.co/proof | — |
| The site | www.playdeck.co, its agent checker and the `/agent-id` page | `apps/console` | https://www.playdeck.co | — |
| The vault on Phala | A small program in a confidential machine (Intel TDX). Holds the key that locks each owner's memory and the Playdeck's own Concordium account key | `services/vault/vault.py`, `infra/phala` | https://api.playdeck.co/api/vault/status (through Playdeck; the hardware quote is in the answer) | — |
| The `linkgate` package | One command gives an agent on another chain a verified owner on Concordium; also a library (`createAgentFetch`) and an MCP server | `packages/agent`, with `packages/core` | None: not on npm (https://registry.npmjs.org/linkgate answers 404) | — |
| Concordium Agent Registry (CIS-8004) | Each Playdeck and each linked agent is an entry owned by its owner's account, with its card's hash pinned. Concordium's contract, not ours | read in `packages/core/src/registry` | Concordium's check service, as in "Check it without a wallet" | [instance 12802,0](https://ccdexplorer.io/testnet/instance/12802/0) |
| Concordium Key Registry (CIS-8) | Binds an agent's own key (Ethereum-style or Solana) to its owner's account. Concordium's contract | read in `packages/core/src/registry` | — | [instance 12801,0](https://ccdexplorer.io/testnet/instance/12801/0) |
| Agents on Concordium | 1258 and 1259, the demo Playdecks; 1275 and 1276, agents with a Base Sepolia key and a Solana key, linked with one command; 1277, switched off by its owner | `scripts/testnet-register.mjs`, `services/api/agent/concordium`, `packages/agent` | Badge checks: [1258](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YJXsY5RunpKRBn7WL?network=testnet), [1259](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YKdMU6vqcwZE7jxPm?network=testnet), [1275](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9Yd94NWugtwMiURXqT?network=testnet), [1276](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YeEYJYQcj4bVZJaFo?network=testnet), [1277](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YfL2EZuYZBqD7zKZW?network=testnet) | All five owned by the [owner account, 19553](https://ccdexplorer.io/testnet/account/3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s) |
| The sponsor | Pays the network fee of x402 payments, and of an owner's registry calls once those run | `services/gateway/src/pay.ts`, `services/gateway/src/sponsor.ts` | — | [sponsor account, 19555](https://ccdexplorer.io/testnet/account/4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz) |
| The ledger for BNB Chain | Records which Agent ID holder stands behind an agent's key, for the gate's Agent ID lane. No owner, no upgrade, holds no money | `contracts/src/PlaydeckLedger.sol`, `contracts/src/TestOwnerId.sol` (a test-network stand-in for Agent ID), `services/gateway/src/agentid.ts` | None: not deployed. [www.playdeck.co/agent-id](https://www.playdeck.co/agent-id) says so | — |

## Status

### Live, and checked from outside

- The app, the gate, the API and the site, at the addresses above.
- The vault on Phala with its attestation: https://api.playdeck.co/api/vault/status answers `quote_verified`,
  `bound_to_key` and `code_matches` true for compose hash
  `ed8ec715151d0a9f73732414601a64eaf0d63f6960f049324bf278460276e94c`.
- Agents 1258, 1259, 1275 and 1276 are active in Concordium's Agent Registry; 1277 is switched off, and every check
  refuses it.
- The demo Playdeck serves a signed A2A v1.0 Agent Card, the one whose hash is pinned on chain, and an ERC-8004
  registration file that points to its Concordium entry.
- The gate's record of decisions is hash-chained, and its newest hash is written to Concordium when the gate starts
  and every hour while it is awake (check script, `receipt-anchor`).
- A caller with no credentials reaches only a Playdeck's public door; internal and owner-only addresses refuse; a
  Playdeck's id written any other way answers 404.
- The MCP door, `https://gate.playdeck.co/mcp/<id>` (since 22 Nov, 13:44 IST): any MCP client can ask a Playdeck at
  one address with one tool, `ask`, under the same door rule, lanes and receipts as A2A. It takes no payment.
  Checked: `initialize` answers and `tools/list` names `ask`. Not run yet: an `ask` from a real MCP client on the
  hosted stack, and a verified-lane call through the MCP door. A verified-lane call over A2A was checked on
  23 Nov (agent 1275, one plain message, answered with a receipt; see docs/EVIDENCE.md row 71).
- The page https://www.playdeck.co/agent-id, which explains the Agent ID lane and says its ledger is not deployed.
- Payments both ways with x402, the fee carried by the sponsor: 0.02 CCD paid for one answer, twice (19 Nov, 02:34
  and 02:39 UTC), and 0.02 CCD received for a call (03:19 UTC). All three are between **two test accounts of
  ours** (owner 19553 and gateway 19554), run from a developer machine with test keys
  ([one of them](https://ccdexplorer.io/testnet/transaction/5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d)).

### Deployed, waiting for the first run from a real owner's wallet

- Owner facts with Concordium's Verify and Access (18 or older, lives in the EU, EU national). The routes answer;
  no fact has been proved yet.
- Sponsored owner transactions: the sponsor co-signs an owner's own registry call and pays its fee, so an owner can
  hold 0 CCD. Only calls on an allow-list of the two registries, under an energy cap, at most 10 a day per account
  and 300 a day in all. Since 22 Nov the counts are kept in the gate's log store, so a restart does not reset them.
  No sponsored registry call has run yet.
- Bring your agent from the browser (app, `/dashboard/bring`), approved in the owner's wallet.
- Gate URLs: the same door in front of any agent its owner already runs, with no code. The route answers in words;
  no gate stands in front of a real agent on the hosted stack yet.
- Buying from an outside agent: the Playdeck checks who stands behind the seller and pays only the wallet the
  seller registered on its entry (`agentWallet`). **No purchase from another team's agent has been made.**
- Prices and payments in EUDemo, a test euro token (its issuer's, not ours), next to CCD. This also waits on the
  issuer's allow list: no account of ours is on it, and there is no EUDemo transfer of ours.
- Outside tools (app Settings, since 22 Nov, 13:26 IST): the owner adds an MCP server's address, sees who stands
  behind it, and the Playdeck asks before every call, with a receipt for each call and each refusal. No server has
  been added on the hosted stack yet.
- A payment at the public address from the Playdeck's own account in the vault, inside the owner's budget.

### Not yet

- The `linkgate` package is **not on npm**. Today it runs from a clone, as `pnpm --silent linkgate`.
- App tokens, rules and the signing key in the vault. App tokens are encrypted on our server with a key the server
  holds: that protects a copy of the database, not against whoever runs the server.
- The Agent ID lane (BNB Chain) is built and **shipped switched off. No ledger is deployed**, on BNB Chain or on its
  test network, so the hosted gate does not offer the lane.
- Anything on a main network.

## How the gate decides

Every call to a Playdeck, by A2A (`/api/persona/<id>/a2a/v1`) or by MCP (`/mcp/<id>`), passes the gate
(`services/gateway`, with `packages/gate`). The id must be written exactly as issued, in small letters; any other
spelling answers 404, so no spelling gets past the owner's door rule. The gate picks a lane from what the caller
sends:

| Lane | The caller sends | What a pass rests on |
|---|---|---|
| Verified owner | A request signed with the agent's own key, and its badge | Concordium, read through Concordium's registry service, each answer kept for at most a minute (so a switch-off reaches the gate within a minute): the entry is in the Agent Registry and active, the signing key is bound in the Key Registry to the same owner and the binding is active. The signature must be fresh and not used before. A badge from a registry the gate does not trust is refused, and so is every badge while Concordium cannot be read. A limit per owner account (60 a minute unless set otherwise), not per key |
| Known agent | `Authorization: Bearer <token>`, a token the owner issued | The owner's own list of tokens in Playdeck. Nothing on chain |
| Public | Nothing | Nothing. The gate only counts callers (10 a minute each unless set otherwise), and the Playdeck answers only from what its owner made public |
| Agent ID | A request signed with an Ethereum-style key, no badge | The ledger on BNB Chain naming the Agent ID holder who stands behind the key. Nothing on Concordium. Switched off: no ledger is deployed |

A caller with a badge always takes the first lane. A verified agent's plain message is answered by the persona;
acting alone needs a signed message on an accepted connection. On top of the lanes, the owner chooses per kind of
request who may ask: anyone, agents with a verified owner, agents whose owner proved a fact (checked against
Concordium, proved within 90 days unless set otherwise), or only agents the owner named. A Playdeck with a price is
paid first, in CCD over x402 on the test network, and only a caller with a badge can pay; the MCP door takes no
payment and gives the A2A address instead. A paid call the Playdeck refuses is not charged. Every decision becomes a
line in the gate's hash-chained record.

## Run it locally

Needs Node 20.9 or newer and pnpm 10. Run on 22 Nov 2026 with Node 22, unless marked otherwise.

```sh
pnpm install                     # not run for this README
pnpm test                        # the tests of every JS package and of the gateway
pnpm test:api                    # the API's tests; needs services/api/.venv (docs/LOCAL_DEV.md)
(cd contracts && forge test)     # the ledger for BNB Chain; needs Foundry
pnpm --silent linkgate --help    # the link command, from the clone
pnpm dev                         # the site on http://localhost:3000; not run for this README
```

What they gave at 13:53 IST: `pnpm test` exit 0 (`packages/core` 115 passed, 3 skipped; `packages/gate` 82 passed,
2 skipped; `packages/agent` 114 passed; `services/gateway` 242 passed, 1 skipped; `packages/db` 5 passed, 10 skipped
without a test database; the plugin adapter 3 passed). The API: 1594 passed, 17 skipped (run as
`.venv/bin/python -m pytest -q -p no:warnings` in `services/api`). Contracts: 53 passed.

Tests against the live test network: `LIVE=1 pnpm --filter @linkgate/core test` (not run for this README).

The whole product on one machine (the app, the API, the gateway, the memory service, their databases and sign-in, in
Docker, every listener on 127.0.0.1) is in [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md). Its commands were run as written
on 19 Nov 2026, as it says; they were not run again for this README. The app alone is `pnpm dev:app`.

Test-network accounts and the first registration are scripted: `pnpm --filter @playdeck/scripts testnet:accounts`,
then `pnpm --filter @playdeck/scripts testnet:register` (read against `scripts/package.json`, not run for this
README: they send test-network transactions). Their keys are written to `infra/local/secrets/`, which git ignores.

## Host it

[docs/HOSTING.md](docs/HOSTING.md) has the steps. None of them was run for this README; they deploy.

- **On one server:** the gateway and the API in Docker Compose, behind Caddy for HTTPS. The settings files sit in
  `infra/host/` and stay out of git and out of the images.
- **As containers, with no server of your own:** one container each for the API, the gate and the app. This is how
  gate.playdeck.co, api.playdeck.co and app.playdeck.co run today. Containers there sleep and keep no disk, so the
  gate keeps its record in the database (table `gate_log`) and anchors what is new when it wakes.
- **The vault:** `services/vault/vault.py` runs in a confidential machine on Phala (Intel TDX).
  `python3 infra/phala/build-compose.py` writes `infra/phala/vault.compose.yml` with that file inside it, so the
  machine's compose hash covers the code, and the API refuses a vault whose hash is not the one it was given
  (`VAULT_EXPECTED_COMPOSE_HASH`).

After a deploy: `sh infra/check-hosted.sh --after-deploy`, which retries for the first minute while containers
are replaced, and writes nothing.

## Layout

| Path | What |
|---|---|
| `apps/app` | The owner's app, the public card (`/p/<id>`), the verify page (`/verify/<id>`) and the proof page (`/proof`) |
| `apps/console` | The site at www.playdeck.co, with the agent checker and `/agent-id` |
| `services/api` | The Playdeck itself, in Python: conversation, rules, approvals, receipts, budgets, payments, door rules, owner facts, outside tools |
| `services/gateway` | The gate: the A2A and MCP doors, the lanes, prices and the sponsor, the record and its anchors |
| `services/vault` | The program that runs in the vault on Phala, and its tests |
| `services/memory` | The long-term memory service and its worker. Not part of the hosting files |
| `packages/core` | `@linkgate/core`: reads Concordium's Agent Registry and Key Registry, derives addresses from bound keys, builds a verdict for an agent |
| `packages/gate` | `@linkgate/gate`: the gate as a library: lanes, door rules, limits, refusals |
| `packages/agent` | `linkgate`: the link command, `createAgentFetch` and the MCP server. Not on npm |
| `packages/db` | Database migrations |
| `contracts` | `PlaydeckLedger` for BNB Chain and `TestOwnerId`, its test-network stand-in for Agent ID (Foundry). Not deployed |
| `examples` | Calling a Playdeck from six agent frameworks, with a local stand-in Playdeck |
| `plugins` | Plugins for outside chat apps. Not part of the hosted stack |
| `scripts` | Test-network accounts, registration, and small Concordium and x402 helpers |
| `infra` | `check-hosted.sh`; `local` (one machine); `phala` (the vault's compose file); `host` and one more folder for the two ways to host; `persona-box` (a process manifest for one box) |
| `docs` | `EVIDENCE.md`, `LOCAL_DEV.md`, `HOSTING.md`, and `PORT_REPORT.md` (how the product was moved into this repository) |

## Notes

Whether this repository is readable by others is its owner's call. Licence: not chosen yet.

Independent project, not affiliated with Concordium, BNB Chain or Phala. The portraits on the site are "Notionists"
by Zoish and the app logos come from the "SVG Logos" set by Gil Barbara, both CC0;
`apps/console/scripts/build-assets.mjs` writes them. The logos remain trademarks of their owners.
