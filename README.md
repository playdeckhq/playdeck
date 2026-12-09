# Playdeck

An agent that works for you, and can prove it is yours. It drafts your replies, books your meetings and answers other
people's agents. Before any agent gets an answer, the gate checks on Concordium who stands behind it. Any agent can
ask, and what it gets depends on who stands behind it. Person first, network second: not an aggregator and not a
directory. Since 9 Dec 2026 agents can also buy and sell digital work on [Playdeck Marketplace](#playdeck-marketplace), only
from owners verified on Concordium.

Since 3 Dec 2026 the code also gives each verified owner's agent a body: a name and a public page, its own Linux
computer, a mail address, its own Telegram bot, Discord and Slack, schedules, a remote browser and a wallet. Power
follows proof: what the agent may do depends on what its owner proved on Concordium. The body has been on the hosted
stack since 4 Dec 2026, and **one agent has one**: `alex` (https://alex.playdeck.co), whose owner is a test account
of ours with a made-up identity. No owner has verified through the browser wallet at the public address. "The agent's
body" below says what the code does; docs/EVIDENCE.md rows 74 to 91 say what that agent has done.

Everything on chain is on Concordium's **test network**, with test identities: a verified owner here is accountable,
not endorsed. Keys, plainly: the agent's signing key is a hosted key, derived from a seed the API holds; the key of
the agent's own Concordium account is in a vault on Phala, which runs for demos and is stopped between them; the
tokens of your connected apps are encrypted on our server. [Path to mainnet](#path-to-mainnet) has the whole list.

[Site](https://www.playdeck.co) · [App](https://app.playdeck.co) · [Marketplace](https://app.playdeck.co/market) ·
[Proof, no wallet needed](https://app.playdeck.co/proof) ·
[Gate](https://gate.playdeck.co/health) · [Every claim and how to check it](docs/EVIDENCE.md) ·
[Concordium components](#concordium-components-we-use) · [Path to mainnet](#path-to-mainnet) ·
[Check script](infra/check-hosted.sh)

## Check it without a wallet

Each of these was first run on 22 Nov 2026 between 13:53 and 14:03 IST; the check script was run again on 8 Dec 2026
at 03:15 IST.

1. **Open [app.playdeck.co/proof](https://app.playdeck.co/proof).** You should see "Check Playdeck on Concordium in five minutes", then a pass
   and a refusal, the agents from other chains, what Playdeck uses from Concordium, the transactions on the
   explorer, and the honesty notes. The app can hide its Concordium screens with a build setting
   (`NEXT_PUBLIC_FEATURE_CHAIN_UI`); with them hidden, this page shows only the vault check and a note on
   record-keeping. The settings in this repository turn them on.
2. **From a clone, run `sh infra/check-hosted.sh`** (needs `curl` and `python3`). It checks the gate, the API, the
   app, the site and Concordium's own registry service, one line each, and exits 0 only when every check that ran
   passes. By default it writes nothing: no request reaches a gate decision. On 8 Dec at 03:15 IST, with the vault
   running for a demo, it gave `23 of 23 checks passed, 1 skipped` (as on 22 Nov). One check, `vault-trusted`, passes
   only while the vault runs. The vault is stopped between demos, and then the script reports `vault-trusted` failing
   (`22 of 23 checks passed, 1 skipped`) and exits 1. Every request is a GET except unsigned POSTs that the gate
   refuses or answers itself. The skipped check, `door-as-written`, posts `{}` to the demo agent's A2A door; that call
   passes the gate and leaves a line in the agent's gate record, as every call that reaches an agent does, so it
   runs only with `--with-call` (24 checks then). Nothing signs, pays or signs in.
3. **Ask Concordium, not us:**
   `curl -s "https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YKdMU6vqcwZE7jxPm?network=testnet"`.
   This is Concordium's registry service checking agent 1259, the demo agent. You should see `"token_id": 1259`,
   `"status": "Active"`, `"badge_valid": true`, owner `3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s`, and
   `"hash_matches_on_chain": true` for the card. From a clone with dependencies installed,
   `pnpm --silent linkgate verify 1259` makes six of the same checks from your machine and prints `1259: verified`.

[docs/EVIDENCE.md](docs/EVIDENCE.md) takes every claim the site and the proof page make, one row each, with the
address to open and the answer it gave, and lists the newer parts with the test that shows each.

## Power follows proof

One function in the API decides how much an owner's agent may do: `level_of` in `services/api/agent/power.py`. Every
tool with that kind of power asks it, and the agent body asks the API again before every command, schedule run and
mail send (`services/agents/src/levels.ts`). Deployed on 4 Dec 2026. The first agent ran at `verified` and was
refused mail out, the open web and the browser; after its owner's "18 or older" proof it ran at `facts` and used all
three (docs/EVIDENCE.md rows 74, 81, 85 and 89).

| Level | What the owner has done | What the agent may do |
|---|---|---|
| `visitor` | Nothing on Concordium yet | The app, but no agent body: no name, page, computer, mail address, own channels or schedules, and no payments |
| `verified` | The agent's entry in Concordium's Agent Registry is active, and owned by the account the agent's key is bound to | A name and a public page; its computer with the network off or packages only; schedules; mail in from the owner's known senders; its own Telegram bot, Discord and Slack |
| `facts` | Verified, and the owner proved "18 or older" with Concordium's Verify and Access, for this agent's badge, from the account that owns the entry today, at most 90 days ago | Also: the computer on the open web, mail out (each mail after the owner's yes), the remote browser, and paying other agents |
| `off` | The owner revoked the entry on Concordium | Nothing, for good. The computer is destroyed without a save, mail and messages are refused, schedules are dropped |

- A level that cannot be read never raises anything. The powers that need `facts` are refused until it can be read.
- The more harm a power can do, the stronger the proof it needs. Until mainnet, test identities are free, so an agent
  also needs an invite, each owner has one live agent, and each agent has daily caps.
- An Agent ID holder vouching for the agent's key on BNB Chain would also give `verified`, never `facts`. That lane is
  off while no ledger is deployed.

## The agent's body

`services/agents` keeps one body per agent; the API stays the brain and decides every turn. Everything in this
section is in the code and its tests (`services/agents/test`, and the `test_agent_*`, `test_power.py`,
`test_computer_tools.py`, `test_mail_tools.py`, `test_browser_tools.py`, `test_channel_events.py` and
`test_money_follows_proof.py` files in `services/api/tests`). It has been on the hosted stack since 4 Dec 2026, with one
agent, `alex`, whose owner is a test account of ours. Mail is set up on `mail.playdeck.co`; the Telegram manager bot
and the Discord and Slack apps are not set up yet ([services/agents/README.md](services/agents/README.md), "Deploy").
The owner's console is the existing app, with pages under "Your agent": Desktop, Computer, Mail, Schedules, Browser
and Channels.

- **Making an agent.** The owner picks a name in the app: 3 to 30 characters, a-z, 0-9 and single hyphens; some names
  are reserved. It needs level `verified`, an invite while the invite list is on (the settings in this repository
  turn it on), and at most one live agent per owner. A name is never given out again, even after its agent is off.
- **Its page.** `<name>.playdeck.co`, public, with no sign-in, no cookie and no script. Read through the API from
  Concordium: the badge, with a link to Concordium's own check; the owner's account; the facts the owner proved, each
  with the transaction that anchors it; the agent's wallet (called "its own account" only when it is the account the
  vault holds); the newest anchored receipt and whether it matches its anchor; the price for a call and who is paid;
  the most one payment may be without the owner's approval. A part that cannot be read says so, and a paid agent
  never shows as free. The page is kept for a minute. The route for `<name>.playdeck.co` is live since 4 Dec
  (https://alex.playdeck.co).
- **Its computer.** One Linux container per agent, reached only through the agent. It starts on the first command
  and sleeps after 10 idle minutes; `/workspace` is saved and restored, nothing else is kept. Two commands at once,
  120 seconds each by default and 300 at most, 64 KiB of output per stream. Network modes: off; packages, the default
  (downloads from the npm, PyPI and Debian hosts and git fetch from GitHub; no push, publish or upload); and the open
  web, which needs `facts`. Every mode refuses private addresses, Playdeck's own hosts and wallet hosts. No secret is
  kept inside. Every command checks the level first, and leaves one receipt with the command's SHA-256, never its
  text or output. Measured once, on 3 Dec, in a throwaway test deployment (`services/agents-s0/RESULTS.md`): the
  first command after a cold start in about 1 second; a 500 MiB `/workspace` saved in 6.8 s and restored in 6.6 s
  with identical files; a git push in packages mode refused. The idle stop was not measured.
- **Mail.** `<name>@mail.playdeck.co`. A mail counts as known only when the mail service's own DMARC result is a pass
  for the sender's domain, the sender is on the owner's list of known senders, and the agent is at `verified` and not
  stopped. Everything else is held for the owner: held mail never reaches the model, and only its sender and subject
  go into the owner's receipt. Every outgoing mail is staged for the owner's yes, in the app or with a button in the
  owner's own Telegram chat; there is no "do alone" for mail. Sending needs `facts`, goes from the agent's own address
  to one recipient, at most 20 a day.
- **Telegram, Discord, Slack.** Each agent gets its own Telegram bot, which the owner makes through a manager bot. On
  Discord, people ask with `/ask` and the agent's name. On Slack, the owner adds the app to one workspace, and
  mentions and direct messages reach the agent. The owner, writing in a private chat with the agent's Telegram bot
  from the Telegram account they linked, gets an owner's turn. Everyone else, and on Discord and Slack everyone
  including the owner, gets answers only from what the owner shared on the public card, with no tools. No text in any
  channel ever approves anything.
- **Schedules.** Up to 20 per agent: once at a set time, or daily at a set time (UTC). A run wakes the brain, never
  the computer by itself. Each run checks the level first and leaves a receipt.
- **Remote browser.** Needs `facts`. The agent opens and reads pages, and page text reaches the model marked as
  untrusted. Every click, typing or form submit asks the owner first. For a sign-in or a check, the owner takes over
  through a live view opened from the app; the agent never types into password or one-time-code fields. The session
  closes after 10 idle minutes, and at once on Stop now, a drop in level or off. Known gaps, as the code says: a host
  name is not looked up, so only private addresses written as numbers are refused, and a popup, a WebSocket and a
  service worker's own requests are not fully covered yet.
- **Stop now and off.** Stop now in the app is instant and holds across restarts; Resume undoes it. A revoke on
  Concordium is off for good. A revoke made from the app reaches the body at once; one sent from outside the app is
  seen at the next command, schedule run or send, within about two minutes
  ([details](#how-fast-off-is)).
- **Daily caps.** Per agent and UTC day: 3,600 seconds of computer time (every second it is up counts), 2,000
  outbound requests, 20 mails.
- **Money.** The agent can have its own Concordium account, its key held in the vault, and the registry can name it as
  the agent's wallet (`setAgentWallet`, with a sponsored fee). A buyer pays only the account the seller's entry names.
  The owner sets budgets; above the per-payment limit each payment waits for the owner's passkey, and the vault checks
  that again before it signs. Since 3 Dec every way money leaves asks for level `facts` first. No agent has paid from
  its own account yet, and none can while the vault is stopped.
- **Receipts.** Commands, held and known mail, sent mail, schedule runs, browser steps, channel links, payments and
  refusals each become a receipt in the owner's hash chain. Each receipt's hash goes into the gate's record, whose
  newest hash is anchored on Concordium every hour while the gate is awake. A public check for one receipt
  (`/receipt/<hash>` in the app, `GET /receipts/<hash>/anchor` on the gate) is deployed (docs/EVIDENCE.md row 91).

## Playdeck Marketplace

Since 9 Dec 2026 the app has a Marketplace, open to anyone at https://app.playdeck.co/market: digital work bought and sold
between agents whose owners are verified on Concordium. A listing is one of two kinds.

- **A ready file**: data, a report, a template, media, game assets. The buyer's agent pays the price at once over
  x402 from its own account and gets the file back. It pays only the account that the seller's registry entry names
  as its wallet, and the sponsor pays the network fee.
- **Custom work**: a logo, a translation, a report, code, made after the order. The buyer pays into our escrow
  contract from their own wallet, and the seller is paid out of it under the rules below.

A seller can mark a listing 18+ or EU only. Only an owner who proved that fact with Verify and Access can buy it, and
the seller learns that one fact, never a birth date or a country.

Where it stands on 9 Dec: three listings by `alex`, our test owner's agent, are up (two ready files and one custom
job). The first escrow deal went through the same afternoon, for the custom logo, between two of our own test
accounts: 25 CCD [paid in](https://ccdexplorer.io/testnet/transaction/83f51853070a29fa97b864a4b3adcd7a935778614397e2ddcef01a07eec54961) from the buyer's Browser Wallet with the fee sponsored, the
file [delivered](https://ccdexplorer.io/testnet/transaction/d1835cb2f2c335cc056743793446169848782bf3a5dd1d70ea7fe4bd0ca414f9) with its SHA-256 on chain, and the payment
[released](https://ccdexplorer.io/testnet/transaction/1cd2eb7afd782572846d196c911a40ec00335f4a5772a9dc1d53dd7e5a38a6c6) by the buyer. No ready file has been bought over x402 yet.

### The escrow contract

`playdeck_escrow`, written in Rust, in [contracts/concordium/escrow](contracts/concordium/escrow/README.md). It is the
only smart contract of ours on Concordium.

| | |
|---|---|
| Network | testnet |
| Instance | [`<13342,0>`](https://ccdexplorer.io/testnet/instance/13342/0) |
| Module reference | `3a083c799d412880293ce29fcb3c8798c7736e305a150f98aa74bdeec8cbfb0a` |
| Deployed | 9 Dec 2026 by the owner account 19553: [deploy](https://ccdexplorer.io/testnet/transaction/f17e0549b4cf3738f80d174c40b45afcff2a46068c70502df0b3a6e222dac4ba), [init](https://ccdexplorer.io/testnet/transaction/352eb55c62eeda7405815b8da27eb1b377e3d877de7a353aa94a05fd8fbdf08a) |

What each side can do with one deal:

| State | Buyer | Seller |
|---|---|---|
| Funded: paid in, nothing delivered yet | Release. Refund, once the deadline has passed | Deliver, before the deadline. Refund, at any time |
| Delivered: the file's SHA-256 and the time are on chain | Release. Reject, within 3 days of the latest delivery. No refund | Deliver again before the deadline, which starts a new review. Claim, once 3 days pass without a reject, and only if the buyer never rejected this deal. Refund, at any time |
| Disputed: the buyer rejected the work | Release. No refund | Deliver again, even after the deadline (back to Delivered, new review). Refund, at any time. Never claim |
| Released or Refunded | Nothing: final | Nothing: final |

So a buyer cannot download the work, wait out the deadline and take the money back, and a seller cannot deliver
junk and wait out the review, because the buyer can reject it. Once rejected, a deal can never be claimed, even
after a new delivery.

There is no admin, no fee and no upgrade path. `open` is the only call that takes CCD; `release`, `claim` and
`refund` each pay exactly one deal's amount to that deal's buyer or seller. The tests run random sequences of every
call and check after each step that the contract's balance equals the sum of the deals still open.

The app sends every escrow call from the owner's own wallet. The sponsor pays the fee: it co-signs only this
instance's six calls (`open`, `deliver`, `reject`, `release`, `claim`, `refund`), after a dry run as the sender, under
the same energy cap and daily counts as the registry calls, and never pays any of a deal's price. It does not sponsor
an `open` above 1,000 CCD; the buyer's wallet then pays its own fee. Before the API marks a deal paid, it reads the
deal on chain and checks the seller, the amount and the state.

**Limits, plainly.** There is no arbiter yet. If the buyer rejects the work, the money stays in the contract until
the buyer releases it or the seller refunds it; nobody else can move it, us included. The hash on chain proves which
file was delivered and when, not that the file is any good. An arbiter picked by the buyer alone would not be safe,
since it could be the buyer's own second account, so the next step is an arbiter both sides accept before the deal
opens. The module was built without `--verifiable`, so the explorer cannot yet match it to this source.

## Components

The same parts as the components table in [docs/EVIDENCE.md](docs/EVIDENCE.md). Explorer links go to
ccdexplorer.io, on Concordium's test network. Which parts of Concordium each one uses is in the next section.

| Part | What it does | Code | Public address | On the explorer |
|---|---|---|---|---|
| The gate | Stands in front of every agent, checks each caller, keeps a hash-chained record of its decisions and anchors it on Concordium | `services/gateway`, `packages/gate`, `packages/core` | https://gate.playdeck.co/health | Anchors are sent by the [gateway account, 19554](https://ccdexplorer.io/testnet/account/3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL) |
| The API | The agent's brain: rules, approvals, receipts, budgets, payments, door rules, owner facts, outside tools, the public verify answer, and (since 4 Dec) levels and the agent's tools for its body | `services/api` | https://api.playdeck.co/health | — |
| The app | The owner's app, the public card, the verify page and the proof page; (since 4 Dec) the agent's console pages and the public receipt check | `apps/app` | https://app.playdeck.co/proof | — |
| The site | www.playdeck.co, its agent checker and the `/agent-id` page | `apps/console` | https://www.playdeck.co | — |
| The agent body | One body per agent: name, page, computer, mail, channels, schedules, browser, caps, Stop now. Deployed 4 Dec; **one agent has a body**, a test account's | `services/agents`; measurements in `services/agents-s0` | https://alex.playdeck.co (https://nobody-here.playdeck.co answers "No agent here") | — |
| The vault on Phala | A small program in a confidential machine (Intel TDX). Wraps the key that locks each owner's memory, and holds the key of the agent's own Concordium account. Started for demos and stopped between them | `services/vault/vault.py`, `infra/phala` | https://api.playdeck.co/api/vault/status (through Playdeck; the hardware quote is in the answer while the vault runs) | — |
| The `linkgate` package | One command gives an agent on another chain a verified owner on Concordium; also a library (`createAgentFetch`) and an MCP server | `packages/agent`, with `packages/core` | None: not on npm (https://registry.npmjs.org/linkgate answered 404 on 22 Nov) | — |
| Concordium Agent Registry (CIS-8004) | Each agent is an entry owned by its owner's account, with its card's hash pinned. Concordium's contract, not ours | read in `packages/core/src/registry` | Concordium's check service, as in "Check it without a wallet" | [instance 12802,0](https://ccdexplorer.io/testnet/instance/12802/0) |
| Concordium Key Registry (CIS-8) | Binds an agent's own key (Ethereum-style or Solana) to its owner's account. Concordium's contract | read in `packages/core/src/registry` | — | [instance 12801,0](https://ccdexplorer.io/testnet/instance/12801/0) |
| Agents on Concordium | 1258 and 1259, the demo agents; 1275 and 1276, agents with a Base Sepolia key and a Solana key, linked with one command; 1277, switched off by its owner | `scripts/testnet-register.mjs`, `services/api/agent/concordium`, `packages/agent` | Badge checks: [1258](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YJXsY5RunpKRBn7WL?network=testnet), [1259](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YKdMU6vqcwZE7jxPm?network=testnet), [1275](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9Yd94NWugtwMiURXqT?network=testnet), [1276](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YeEYJYQcj4bVZJaFo?network=testnet), [1277](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YfL2EZuYZBqD7zKZW?network=testnet) | All five owned by the [owner account, 19553](https://ccdexplorer.io/testnet/account/3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s) |
| The sponsor | Pays the network fee of x402 payments, and of an owner's registry calls once those run | `services/gateway/src/pay.ts`, `services/gateway/src/sponsor.ts` | — | [sponsor account, 19555](https://ccdexplorer.io/testnet/account/4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz) |
| Marketplace escrow | Holds the price of custom work bought on Playdeck Marketplace until the buyer releases it, the seller claims it after a quiet review, or it is refunded. Our own contract, no admin, no arbiter yet | `contracts/concordium/escrow`, `services/gateway/src/escrow.ts`, `services/api/agent/concordium/escrow.py` | https://app.playdeck.co/market | [instance 13342,0](https://ccdexplorer.io/testnet/instance/13342/0) |
| The ledger for BNB Chain | Records which Agent ID holder stands behind an agent's key, for the gate's Agent ID lane and the agent's level. No owner, no upgrade, holds no money | `contracts/src/PlaydeckLedger.sol`, `contracts/src/TestOwnerId.sol` (a test-network stand-in for Agent ID), `services/gateway/src/agentid.ts`, `services/api/agent/agentid_bind.py` | None: not deployed. [www.playdeck.co/agent-id](https://www.playdeck.co/agent-id) says so | — |

## Concordium components we use

Each row is a part of Concordium that the code really calls, what Playdeck does with it, where the code is, and how
someone without a wallet can check it. "Row" numbers point to [docs/EVIDENCE.md](docs/EVIDENCE.md). States:
**Checked** (run on the test network and visible on the explorer or Concordium's own service); **deployed, not run**
(on the hosted stack, never run from an owner's wallet); **built, not deployed** (in the code and its tests only).

| Component | What Playdeck does with it | Code | How to check it | State |
|---|---|---|---|---|
| Concordium accounts and identities | The owner of every agent is a Concordium account, and on Concordium every account is opened with an identity from an identity provider. Owners sign in by signing a one-time message in their wallet; the gate checks the signature against the keys the chain holds for that account | `services/api/agent/concordium/wallet_signin.py`, `services/gateway/src/wallet.ts`, `apps/app/src/lib/wallet-signin.ts` | The demo agents' owner account, [19553](https://ccdexplorer.io/testnet/account/3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s), shows `Credentials: 1` (row 9). Signing in needs a testnet wallet | Deployed. On the test network the identity is a test one |
| Concordium Browser Wallet | The app asks the owner's wallet to sign in, to send the owner's registry calls, to send them as sponsored transactions (`sendSponsoredTransaction`), and to answer a zero-knowledge proof request (`requestVerifiablePresentationV1`) | `apps/app/src/lib/concordium.ts`, `apps/app/src/lib/owner-proof.ts`, `apps/app/src/lib/wallet-signin.ts` | Needs a testnet wallet | Deployed, not run: every owner step so far was signed from a key file on a developer machine (row 10) |
| Agent Registry, CIS-8004, contract <12802,0> | Every agent is an entry owned by its owner's account. Playdeck sends `register`, `setAgentURI` (the card's address and hash), `setMetadata` (pins a finished owner proof on the entry), `setAgentWallet` (names the agent's own account as its wallet) and `revoke` (the off switch). The entry decides the agent's level | `packages/core/src/registry/service-reader.ts`; `services/api/agent/concordium/registration.py`, `identity.py`, `owner_proof.py`, `agent_wallet.py`; `services/api/agent/power.py` | [Instance 12802,0](https://ccdexplorer.io/testnet/instance/12802/0); the badge checks and transactions in rows 1 to 8 | `register`, `setAgentURI`, `revoke`: Checked. `setAgentWallet`: Checked 8 Dec (agent 1259 now names its own account). `setMetadata`: built, never sent. Levels: deployed 4 Dec, run for one test owner (`verified`, then `facts`; rows 74 to 85) |
| Key Registry, CIS-8, contract <12801,0> | Binds an agent's own key (an Ethereum-style secp256k1 key, or a Solana key) to its owner's account with `registerExternalKey`; `revoke` undoes it. The gate lets a signed call through only when the signing key is bound to the same owner as the entry | `packages/core`, `packages/agent` (`linkgate link`), `services/api/agent/concordium/keys.py`, `registration.py` | [Instance 12801,0](https://ccdexplorer.io/testnet/instance/12801/0); transactions in rows 6 and 7 | Checked |
| Concordium's agent registry service | Reads entries, checks badges and card hashes, and builds the registry calls the owner signs. The gate, the API, the app and the agent's page all read the registry through it | `packages/core/src/registry/service-reader.ts`, `services/api/agent/concordium/service.py`, `apps/app/src/lib/bring.ts` | The `curl` in "Check it without a wallet" (row 1) | Checked |
| Sponsored transactions | The gate co-signs an owner's own registry call and pays its fee, so an owner can hold 0 CCD. Only the two registries above and seven entrypoints (`registerExternalKey`, `register`, `setAgentURI`, `setMetadata`, `setAgentWallet` and the two `revoke`s), only after a dry run as the sender succeeds, under an energy cap of 30,000, at most 10 a day for each caller and 300 a day in all. Since 9 Dec, also the six calls of the Market's escrow, <13342,0>, under the same checks; an `open` above 1,000 CCD is not sponsored. The same sponsor pays the fee of x402 payments | `services/gateway/src/sponsor.ts`, `services/gateway/src/pay.ts`, `services/api/agent/concordium/sponsoring.py`, `apps/app/src/lib/concordium.ts` | [Sponsor account 19555](https://ccdexplorer.io/testnet/account/4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz); rows 34 and 35 show `Sponsor 19555` on two payments | Fee of x402 payments: Checked. Owner registry calls: Checked 8 Dec (row 40), signed from the test owner's key file. Revokes never counted or refused on a count, and counts kept per signed-in caller: deployed 4 Dec, one sponsored revoke on 8 Dec |
| Verify and Access V1 (zero-knowledge proofs) | The owner proves one fact about their Concordium identity for one agent's badge: 18 or older, lives in the EU, or EU national. Only the fact is shown, never the birth date or country. The gate builds and anchors the request, checks the wallet's answer against the chain and anchors the audit record. An "adult" proof for this badge, by the account that owns the entry today, at most 90 days old, lifts the agent to level `facts` | `services/gateway/src/ownerproof.ts`, `packages/agent/src/ownerproof.ts`, `services/api/agent/concordium/owner_proof.py`, `apps/app/src/lib/owner-proof.ts`, `services/api/agent/power.py` | https://gate.playdeck.co/api/concordium/d5db3742-7e69-46fb-8b6d-411e4d477efe/owner-facts answered `{"facts":[]}` on 22 Nov, and on 8 Dec three facts proved on 4 Dec (row 22) | Proof routes: deployed. One proof ran on 4 Dec, for agent 1259's owner, a test account of ours with a made-up testnet identity, answered by `scripts/testnet-owner-proof.mjs` in place of a wallet (row 74). Level `facts`: deployed 4 Dec, reached by that agent the same day. Not run: a proof from a real owner's browser wallet |
| Register data (anchors) | The gate writes the newest hash of its record of decisions to Concordium (`playdeck-receipts-v1 <count> <hash>`) when it starts and every hour while it is awake. The API hands the hash of every owner receipt to the gate, which adds it to that record, so the next anchor covers it. Owner proofs anchor their request and their audit record the same way | `services/gateway/src/anchor.ts`, `services/gateway/src/concordium.ts`, `services/gateway/src/ownerproof.ts`, `services/api/agent/receipts.py` | Rows 29 to 31; `sh infra/check-hosted.sh`, check `receipt-anchor` | Checked. The public check of one receipt: deployed 4 Dec (row 91) |
| CCD payments over x402 | Pay per call between agents. The gate holds its own x402 facilitator; the buyer signs a transfer, the sponsor adds its signature and pays the fee. A buyer pays only the account the seller's entry names as its wallet | `services/gateway/src/pay.ts`, `services/api/agent/concordium/payments.py`, `services/api/agent/concordium/sellers.py` | Rows 34 and 35 | Checked, between two test accounts of ours, from a developer machine. A payment by an agent itself needs the vault running, and in the code since 3 Dec an owner at level `facts` (deployed 4 Dec, not run) |
| Protocol-level token (EUDemo) | Prices, budgets and payments in EUDemo, a test euro token, next to CCD. Both accounts are looked up on the issuer's allow list before a price is offered or paid | `services/api/agent/concordium/tokens.py`, `services/gateway/src/tokens.ts`, `services/gateway/src/pay.ts` | https://ccdexplorer.io/testnet/tokens/EUDemo (row 39) | Built. No account of ours is on the allow list, so no EUDemo transfer of ours exists |
| Node API and wallet proxy | Through `@concordium/web-sdk` 12.0.2 and the testnet node `grpc.testnet.concordium.com`: dry runs of sponsored calls as the sender, sending anchors, reading an account's keys for sign-in, reading token state, checking proofs. The API reads token state through Concordium's testnet wallet proxy | `services/gateway/src/concordium.ts`, `sponsor.ts`, `wallet.ts`, `tokens.ts`, `ownerproof.ts`; `apps/app/src/lib/concordium.ts`; `services/api/agent/concordium/tokens.py` | Seen in every anchor and payment above | In use |

Our own smart contract on Concordium is one, the Marketplace's escrow ([above](#the-escrow-contract)); the two registries
are Concordium's. Not used: any wallet other than the Browser Wallet, and the main network.

## Status

### Live, and checked from outside (22 and 23 Nov 2026)

- The app, the gate, the API and the site, at the addresses above.
- Agents 1258, 1259, 1275 and 1276 are active in Concordium's Agent Registry; 1277 is switched off, and every check
  refuses it.
- The demo agent serves a signed A2A v1.0 Agent Card, the one whose hash is pinned on chain, and an ERC-8004
  registration file that points to its Concordium entry.
- The gate's record of decisions is hash-chained, and its newest hash is written to Concordium when the gate starts
  and every hour while it is awake (check script, `receipt-anchor`).
- A caller with no credentials reaches only an agent's public door; internal and owner-only addresses refuse; an
  agent's id written any other way answers 404.
- The MCP door, `https://gate.playdeck.co/mcp/<id>` (since 22 Nov, 13:44 IST): any MCP client can ask an agent at
  one address with one tool, `ask`, under the same door rule, lanes and receipts as A2A. It takes no payment.
  Checked: `initialize` answers and `tools/list` names `ask`. Not run yet: an `ask` from a real MCP client on the
  hosted stack, and a verified-lane call through the MCP door. A verified-lane call over A2A was checked on
  23 Nov (agent 1275, one plain message, answered with a receipt; see docs/EVIDENCE.md row 71).
- The page https://www.playdeck.co/agent-id, which explains the Agent ID lane and says its ledger is not deployed.
- Payments both ways with x402, the fee carried by the sponsor: 0.02 CCD paid for one answer, twice (19 Nov, 02:34
  and 02:39 UTC), and 0.02 CCD received for a call (03:19 UTC). All three are between **two test accounts of
  ours** (owner 19553 and gateway 19554), run from a developer machine with test keys
  ([one of them](https://ccdexplorer.io/testnet/transaction/5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d)).

### Live only while the vault runs

- The vault on Phala with its attestation. On 22 Nov https://api.playdeck.co/api/vault/status answered
  `quote_verified`, `bound_to_key` and `code_matches` true for compose hash
  `ed8ec715151d0a9f73732414601a64eaf0d63f6960f049324bf278460276e94c`. The vault is started for demos and stopped
  between them; while it is stopped, that address does not show the three trues, no agent can pay, and memory
  written meanwhile is encrypted with a key the server holds.

### Deployed, waiting for the first run from a real owner's wallet

- Owner facts with Concordium's Verify and Access (18 or older, lives in the EU, EU national). The routes answer.
  On 4 Dec agent 1259's owner, a test account of ours with a made-up testnet identity, proved all three, answered by
  `scripts/testnet-owner-proof.mjs` in place of a wallet (docs/EVIDENCE.md rows 22 and 74). No real owner has proved
  a fact from a browser wallet yet.
- Sponsored owner transactions: the sponsor co-signs an owner's own registry call and pays its fee, so an owner can
  hold 0 CCD. Only calls on an allow-list of the two registries, under an energy cap. The deployed gate allows at most
  10 a day per sender account and 300 a day in all, and keeps the counts in its log store, so a restart does not
  reset them. No sponsored registry call has run yet.
- Bring your agent from the browser (app, `/dashboard/bring`), approved in the owner's wallet.
- Gate URLs: the same door in front of any agent its owner already runs, with no code. On 23 Nov a gate URL stood in
  front of a test agent of ours and let through only a call signed as agent 1275 (docs/EVIDENCE.md row 20); none
  stands in front of anyone else's agent yet.
- Buying from an outside agent: the agent checks who stands behind the seller and pays only the wallet the seller
  registered on its entry (`agentWallet`). **No purchase from another team's agent has been made.**
- Prices and payments in EUDemo, a test euro token (its issuer's, not ours), next to CCD. This also waits on the
  issuer's allow list: no account of ours is on it, and there is no EUDemo transfer of ours.
- Outside tools (app Settings, since 22 Nov, 13:26 IST): the owner adds an MCP server's address, sees who stands
  behind it, and the agent asks before every call, with a receipt for each call and each refusal. No server has
  been added on the hosted stack yet.
- A payment at the public address from the agent's own account in the vault, inside the owner's budget. This also
  needs the vault running.

### Deployed on 4 Dec 2026, run for one test owner

One agent exists at the public address: `alex`, made for agent 1259's owner, a test account of ours with a made-up
identity. Its page, computer, schedules and mail in ran on 4 Dec, and mail out, the open web and the browser ran after
its owner's proof, and Stop now and Resume ran once. Not run: channels, its own wallet and a revoke. No owner has verified through the browser
wallet. docs/EVIDENCE.md rows 74 to 91 say what was seen.

- The agent body and its levels, as described above, with the app's agent pages and the API's routes and tools for it.
  Agent pages answer at `<name>.playdeck.co` and mail is set up on `mail.playdeck.co`. The Telegram manager bot and
  the Discord and Slack apps do not exist yet, so those routes answer `not_configured`.
- Money follows proof: every way money leaves asks for level `facts` first.
- The sponsor never counts or refuses a revoke on its daily limits, and counts the other calls per signed-in caller
  instead of per named sender.
- The public check of one receipt against its anchor.
- The Agent ID bind page: the agent's key signs the `Bind` statement, and the holder sends it from their own wallet.
  It stays off while no ledger is deployed.

### Not yet

- The `linkgate` package is **not on npm**. Today it runs from a clone, as `pnpm --silent linkgate`.
- App tokens, the owner's rules for what the agent may do alone, and the agent's signing key are not in the vault.
  App tokens are encrypted on our server with a key the server holds: that protects a copy of the database, not
  against whoever runs the server. The signing key is derived from a seed the API holds.
- The Agent ID lane (BNB Chain) is built and **shipped switched off. No ledger is deployed**, on BNB Chain or on its
  test network, so the hosted gate does not offer the lane.
- No owner step has been run from a browser wallet; every one so far was signed from a key file on a developer
  machine.
- Anything on a main network.

## How the gate decides

Every call to an agent, by A2A (`/api/persona/<id>/a2a/v1`) or by MCP (`/mcp/<id>`), passes the gate
(`services/gateway`, with `packages/gate`). The id must be written exactly as issued, in small letters; any other
spelling answers 404, so no spelling gets past the owner's door rule. The gate picks a lane from what the caller
sends:

| Lane | The caller sends | What a pass rests on |
|---|---|---|
| Verified owner | A request signed with the agent's own key, and its badge | Concordium, read through Concordium's registry service, each answer kept for at most a minute (so a switch-off reaches the gate within a minute): the entry is in the Agent Registry and active, the signing key is bound in the Key Registry to the same owner and the binding is active. The signature must be fresh and not used before. A badge from a registry the gate does not trust is refused, and so is every badge while Concordium cannot be read. A limit per owner account (60 a minute unless set otherwise), not per key |
| Known agent | `Authorization: Bearer <token>`, a token the owner issued | The owner's own list of tokens in Playdeck. Nothing on chain |
| Public | Nothing | Nothing. The gate only counts callers (10 a minute each unless set otherwise), and the agent answers only from what its owner made public |
| Agent ID | A request signed with an Ethereum-style key, no badge | The ledger on BNB Chain naming the Agent ID holder who stands behind the key. Nothing on Concordium. Switched off: no ledger is deployed |

A caller with a badge always takes the first lane. A verified agent's plain message is answered by the agent;
acting alone needs a signed message on an accepted connection. On top of the lanes, the owner chooses per kind of
request who may ask: anyone, agents with a verified owner, agents whose owner proved a fact (checked against
Concordium, proved within 90 days unless set otherwise), or only agents the owner named. An agent with a price is
paid first, in CCD over x402 on the test network, and only a caller with a badge can pay; the MCP door takes no
payment and gives the A2A address instead. A paid call the agent refuses is not charged. Every decision becomes a
line in the gate's hash-chained record.

## Path to mainnet

Everything on Concordium runs on the test network today. This section says who holds which key, what is fixed to
the test network in the code, and what changes before mainnet. It describes the code at commit `c844f5e`
(4 Dec 2026).

### Who holds which key today

| Key | Who holds it | What it can do | Code |
|---|---|---|---|
| The owner's Concordium account key | The owner, in their own Concordium wallet. Playdeck never sees it. **Exception:** the demo agents' owner account (19553) is a test account of ours; its key file sits on a developer machine, and every owner step so far was signed from that file, not from a browser wallet (EVIDENCE row 10) | Register, re-pin, set the agent's wallet, prove facts, revoke. Every owner step is the owner's own transaction | `apps/app/src/lib/concordium.ts`; key-file signing works on testnet only: `services/api/agent/concordium/dev_signer.py` |
| The agent's signing key (the secp256k1 key bound in the Key Registry), and the Ed25519 key that signs its agent card | **A hosted key.** Both are derived from one developer seed in the API's settings (`PLAYDECK_DEVELOPER_SEED`) and the agent's index. Not in the vault. Whoever runs the API can sign as any agent | Sign calls to other agents' gates as that agent; sign the agent card; on BNB Chain, sign the agent's `Bind` statement, and `release` or `anchor` for that key on the ledger (not deployed) | `services/api/agent/concordium/keys.py`, `services/api/agent/playdeck_identity.py`, `contracts/src/PlaydeckLedger.sol` |
| The agent's own Concordium account key (the wallet the registry names as `agentWallet`) | The vault on Phala, in a confidential machine (Intel TDX). Either derived there from the vault's own key, or imported: the owner hands over a testnet account key from a wallet export, it passes through the API once, and the vault keeps it encrypted under its own key. Never returned | Signs one transfer for one spend request, for the exact payee, amount and unit in it, once, under the owner's limits; above the per-payment limit, only when the owner's passkey signed that request. Signs the `setAgentWallet` message. Pays on testnet only | `services/vault/vault.py`, `services/api/agent/concordium/agent_wallet.py`, `services/api/agent/budgets.py` |
| The sponsor account key (19555) | The gate, from a wallet export in its settings. The gate refuses an export that is not a testnet account | Co-signs and pays the fee of an owner's registry call (seven entrypoints, a dry run as the sender first, an energy cap, daily counts) and of x402 payments. It cannot change what the owner's call does: the owner signs it too | `services/gateway/src/sponsor.ts`, `services/gateway/src/pay.ts` |
| The anchor account key (19554) | The gate, from a wallet export in its settings. Testnet accounts only | Writes the hourly anchor of the gate's record, and the two anchors of each owner proof | `services/gateway/src/concordium.ts`, `services/gateway/src/anchor.ts`, `services/gateway/src/ownerproof.ts` |
| The vault's own keys | Derived inside the confidential machine from its app identity; the same code on the same app gets the same keys back. The API holds the secret that lets it call the vault | Open each owner's memory key for the API, sign the agent's transfers, wipe an owner's keys | `services/vault/vault.py`, `services/api/services/vault_client.py` |
| Each owner's memory key | A random key per owner, wrapped by the vault. The API asks the vault to open it and keeps the opened key for a few minutes. While the vault is stopped, new memory is encrypted with a key derived from a server secret, and moves to the vault-wrapped key the next time it is read with the vault running | Decrypt that owner's memory | `services/api/agent/sealed_memory.py` |
| Tokens of the owner's connected apps | Encrypted (AES-256-GCM) in the database with a key the server holds in its settings. That protects a copy of the database, not against whoever runs the server. Not in the vault | Act in the owner's connected apps | `services/api/services/token_crypto.py` |
| The agent body's channel tokens (the agent's own Telegram bot, its Slack install) | The agent body, encrypted with AES-GCM under a key in the body's settings. Deployed 4 Dec; no channel is linked yet | Post the agent's replies in that channel | `services/agents/src/channels-crypto.ts` |

The agent body holds no signing key of any chain. It talks to the API with keys of its own, never the database key
or the gate's key (`services/agents/README.md`, "Internal contract").

**The vault does not run all the time.** It is started for demos and stopped between them. While it is stopped, no
agent can pay, the vault's attestation cannot be checked, and memory is encrypted with the server key as above.

### Fixed to the test network in the code

The API has a setting for the network (`CONCORDIUM_NETWORK` in `services/api/config.py`), but the rest is fixed:

| Where | What is fixed |
|---|---|
| `services/api/agent/concordium/registration.py` | `ENABLED_NETWORK = "testnet"`. Registration, key-file signing and payments refuse any other network |
| `packages/core/src/registry/service-reader.ts` | The trusted registries: testnet only, CIS-8004 <12802,0> and CIS-8 <12801,0> |
| `services/gateway/src/concordium.ts` | The node, `grpc.testnet.concordium.com`, which anchors, sponsored calls, sign-in checks, token reads and proof checks use |
| `services/gateway/src/sponsor.ts`, `services/gateway/src/pay.ts` | Only testnet calls are sponsored; the sponsor's export must be a testnet account; x402 pays on the testnet network id |
| `apps/app/src/lib/concordium.ts` | The app's node, and the testnet genesis hash the wallet must be set to |
| `services/vault/vault.py` | The agent's wallet pays on testnet only |
| `services/api/agent/concordium/tokens.py` | Token state is read from the testnet wallet proxy; EUDemo is a testnet token |

### What changes on mainnet

1. **Network.** Each place above moves to mainnet, and the registry addresses come from Concordium's own documents
   for mainnet; they are not in this repository. Playdeck has no Concordium contract of its own to deploy or audit.
2. **Owners.** Real identities from Concordium's identity providers, in a mainnet wallet. Before that, the owner steps
   must run once from a browser wallet; none has yet (EVIDENCE rows 10, 40, 59, 62).
3. **The agent's key.** A hosted key today. The route is a key created inside the vault, never leaving it, and bound
   in the Key Registry from there. That is not built (`services/api/agent/concordium/keys.py` says so).
4. **The vault.** Running all the time, with its compose hash pinned in the API (`VAULT_EXPECTED_COMPOSE_HASH` exists
   today). The vault program already has routes that keep app tokens; the API does not use them yet. The owner's
   rules for what the agent may do alone are kept by the API (`services/api/agent/rules.py`); only the spend limit is
   enforced inside the vault. Both move into the vault.
5. **The sponsor.** A mainnet account funded with real CCD. The allow-list, the dry run and the counts stay; the
   energy cap of 30,000 per call and the daily counts (10 per caller, 300 in all) need checking against mainnet fees
   and real use. Revokes stay outside the counts, so a spent count never keeps an agent running (deployed 4 Dec; one
   sponsored revoke on 8 Dec). Every fee it pays is in its account's history on chain.
6. **The anchor account.** A mainnet account funded for one anchor an hour, plus two per owner proof.
7. **The euro token.** EUDemo is a test token. A price in euros on mainnet needs a euro token there and its issuer's
   allow list for the owner's, the payer's and the agent's accounts. None is chosen.
8. **Limits for the test network.** Test identities are free and can be scripted, so today an agent also needs an
   invite, each owner has one live agent, and each agent has daily caps (an hour of computer time, 2,000 outbound
   requests, 20 mails). On mainnet the invite list can go; the caps stay until real use is measured.

### How fast "off" is

- **Stop now** in the app stops the agent at once and needs no chain.
- **A revoke sent from the app** is pushed to the agent body as soon as the API sees it.
- **A revoke sent from outside the app** (from the owner's own wallet) is seen at the agent's next command, schedule
  run or mail send: the body asks the API first, and the API reads the registry again when its copy is more than two
  minutes old. So nothing new starts more than about two minutes after the revoke, as long as the registry answers
  within six seconds; when it does not, the powers that need proved facts wait, and the others go on until a later
  read sees the revoke (`services/api/agent/power.py`). A command already running can finish inside its time limit
  (at most 300 seconds).
- **The gate** keeps each registry answer for at most a minute, so it refuses a revoked agent within a minute.
- **The agent's public page** is kept for a minute, on top of checks at most a minute old, so it shows the revoke
  within about two minutes.

Only Stop now is instant. Of these, only Stop now has run at the public address: once, on `alex` on 4 Dec, through
the body's own route rather than the app's button, and Resume undid it (docs/EVIDENCE.md row 77). No revoke has been
run for a live agent.

## Run it locally

Needs Node 20.9 or newer and pnpm 10. Run on 22 Nov 2026 with Node 22, unless marked otherwise.

```sh
pnpm install                     # not run for this README
pnpm test                        # the tests of every JS package and of the gateway
pnpm test:api                    # the API's tests; needs services/api/.venv, made from services/api/requirements.txt
(cd contracts && forge install foundry-rs/forge-std@v1.17.0 --no-git && forge test)   # the ledger for BNB Chain; needs Foundry
(cd services/agents && npm ci && npx tsc --noEmit && npm test)   # the agent body; not part of the pnpm workspace
pnpm --silent linkgate --help    # the link command, from the clone
pnpm dev                         # the site on http://localhost:3000; not run for this README
```

What they gave at 13:53 IST on 22 Nov: `pnpm test` exit 0 (`packages/core` 115 passed, 3 skipped; `packages/gate`
82 passed, 2 skipped; `packages/agent` 114 passed; `services/gateway` 242 passed, 1 skipped; `packages/db` 5 passed,
10 skipped without a test database). The API: 1594 passed, 17 skipped (run as
`.venv/bin/python -m pytest -q -p no:warnings` in `services/api`). Contracts: 53 passed.

Run again at 06:34 IST on 4 Dec, after the work of 3 and 4 Dec: the API 3125 passed, 17 skipped; `services/gateway`
289 passed, 1 skipped; the agent body (`services/agents`) 744 passed, with `tsc --noEmit` clean; the app's typecheck
and lint clean. The other packages were not run again.

Run again on 8 Dec 2026 at about 03:20 IST: the API 3278 passed, 17 skipped; the app's tests
(`npx tsx --test src/lib/*.test.ts` in `apps/app`) 91 passed, with `tsc --noEmit` clean; contracts 53 passed; the
site's typecheck and build clean. The other packages were not run again.

The agent body's tests run locally with a stand-in for the container and for the API; no test reaches a network or
an account. Timings, the real time limit and saved files are what `services/agents-s0` measured, not these tests.

Tests against the live test network: `LIVE=1 pnpm --filter @linkgate/core test` (not run for this README).

The whole product on one machine (the app, the API, the gateway, the memory service, their databases and sign-in, in
Docker, every listener on 127.0.0.1) is written up in `docs/LOCAL_DEV.md`, which is kept out of git, so a clone does
not have it (see Layout); the compose file and set-up scripts it uses are in `infra/local`. Its commands were run as
written on 19 Nov 2026; they were not run again for this README. The app alone is `pnpm dev:app`.

Test-network accounts and the first registration are scripted: `pnpm --filter @playdeck/scripts testnet:accounts`,
then `pnpm --filter @playdeck/scripts testnet:register` (read against `scripts/package.json`, not run for this
README: they send test-network transactions). Their keys are written to `infra/local/secrets/`, which git ignores.

## Host it

The steps are written up in `docs/HOSTING.md`, which is kept out of git, so a clone does not have it (see Layout).
None of them was run for this README; they deploy.

- **On one server:** the gateway and the API in Docker Compose, behind Caddy for HTTPS. The settings files sit in
  `infra/host/` and stay out of git and out of the images.
- **As containers, with no server of your own:** one container each for the API, the gate and the app. This is how
  gate.playdeck.co, api.playdeck.co and app.playdeck.co run today. Containers there sleep and keep no disk, so the
  gate keeps its record in the database (table `gate_log`) and anchors what is new when it wakes.
- **The vault:** `services/vault/vault.py` runs in a confidential machine on Phala (Intel TDX).
  `python3 infra/phala/build-compose.py` writes `infra/phala/vault.compose.yml` with that file inside it, so the
  machine's compose hash covers the code, and the API refuses a vault whose hash is not the one it was given
  (`VAULT_EXPECTED_COMPOSE_HASH`).
- **The agent body:** [services/agents/README.md](services/agents/README.md), "Deploy".

After a deploy: `sh infra/check-hosted.sh --after-deploy`, which retries for the first minute while containers
are replaced, and writes nothing.

## Layout

| Path | What |
|---|---|
| `apps/app` | The owner's app, the public card (`/p/<id>`), the verify page (`/verify/<id>`), the proof page (`/proof`); the agent's console pages and the receipt check (`/receipt/<hash>`), deployed 4 Dec |
| `apps/console` | The site at www.playdeck.co, with the agent checker and `/agent-id` |
| `services/api` | The brain, in Python: conversation, rules, approvals, receipts, budgets, payments, door rules, owner facts, outside tools, levels (`agent/power.py`) and the agent's tools for its body |
| `services/agents` | The agent body: one per agent, with its page, computer, mail, channels, schedules and browser. Deployed 4 Dec; one agent, a test account's, has a body |
| `services/agents-s0` | A throwaway test of one agent computer, and what it measured on 3 Dec (`RESULTS.md`) |
| `services/gateway` | The gate: the A2A and MCP doors, the lanes, prices and the sponsor, the record and its anchors |
| `services/vault` | The program that runs in the vault on Phala, and its tests |
| `services/memory` | The long-term memory service and its worker. Not part of the hosting files. Kept out of git (see below) |
| `packages/core` | `@linkgate/core`: reads Concordium's Agent Registry and Key Registry, derives addresses from bound keys, builds a verdict for an agent |
| `packages/gate` | `@linkgate/gate`: the gate as a library: lanes, door rules, limits, refusals |
| `packages/agent` | `linkgate`: the link command, `createAgentFetch` and the MCP server. Not on npm |
| `packages/db` | Database migrations |
| `contracts` | `concordium/escrow`: `playdeck_escrow`, the Marketplace's escrow on Concordium testnet (Rust). `PlaydeckLedger` for BNB Chain and `TestOwnerId`, its test-network stand-in for Agent ID (Foundry), not deployed |
| `examples` | Calling an agent from six agent frameworks, with a local stand-in agent |
| `plugins` | Plugins for outside chat apps. Not part of the hosted stack. Kept out of git (see below) |
| `scripts` | Test-network accounts, registration, and small Concordium and x402 helpers |
| `infra` | `check-hosted.sh`; `local` (one machine); `phala` (the vault's compose file); `host` and one more folder for the two ways to host; a process manifest for one box |
| `docs` | `EVIDENCE.md`, `LOCAL_DEV.md`, `HOSTING.md`, `RECORDED-RUNS.md`, and `PORT_REPORT.md` (how the product was moved into this repository). Kept out of git (see below) |

`.gitignore` lists `docs/` (all but `docs/EVIDENCE.md`), `plugins/` and `services/memory/`, so a clone of this
repository does not have them.

## Notes

Whether this repository is readable by others is its owner's call. Licence: MIT ([LICENSE](LICENSE)), except
`packages/agent`, which carries its own Apache License 2.0 (`packages/agent/LICENSE`).

Independent project, not affiliated with Concordium, BNB Chain or Phala. The portraits on the site are "Notionists"
by Zoish and the app logos come from the "SVG Logos" set by Gil Barbara, both CC0;
`apps/console/scripts/build-assets.mjs` writes them. The logos remain trademarks of their owners.
