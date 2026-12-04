# Playdeck: the evidence, line by line

Every claim the website (www.playdeck.co) and the proof page (app.playdeck.co/proof) make, with the address a
stranger opens to check it and what they should see. No wallet, no account and no key are needed for any row
marked **Checked**. A row that cannot be checked that way says so; nothing below is left looking proven.

Rows 1 to 73 were checked on 22 and 23 Nov 2026 and are kept as they were then, with notes where something changed
since. Rows 74 onward cover what was built on 3 and 4 Dec (the agent body, levels, money follows proof, the sponsor's
revoke rule, the public receipt check). None of that is deployed: each of those rows names the test that shows it,
and its live link says "after deploy" until a deploy exists.

- Checked on 22 Nov 2026, between 13:32 and 13:50 IST (08:02 to 08:20 UTC), with plain GET requests, except two
  rows run by the check script. At 13:32 the script still posted an empty body to the demo Playdeck's public door,
  which passes the gate and so left one line in that Playdeck's gate record; since 14:03 it sends that request only
  with `--with-call`, and by default nothing it sends reaches a gate decision. It signs and pays nothing either way.
- Everything on chain is on **Concordium testnet**. The owner account is a testnet account holding a test
  identity: a verified owner here is accountable, not endorsed.
- Times of transactions are UTC, as the explorer shows them.
- One explorer throughout: ccdexplorer.io. It serves each page from the server, so one GET shows the real page.
  (`apps/app/src/lib/explorer.ts` says why the other testnet explorer is not used.)

Marks used below:

| Mark | Meaning |
|---|---|
| Checked | Opened today with a GET; the answer is pasted |
| Not checkable without a wallet | Lives behind the owner's sign-in; a stranger needs a Concordium testnet wallet and an account in the app |
| Not checkable from outside | A statement about what sits on our side (where a key is kept). Nothing a stranger can open shows it either way |
| In build | Code is written, and most of it is deployed; the step that would make it checkable has not happened. The step is named |
| Deployed, no owner yet | On the hosted stack since 4 Dec 2026 (rows 74 to 91). What a stranger can open is pasted. The rest needs an agent with a verified owner at the public address, and none exists there yet |

## Links

| What | Address |
|---|---|
| Website | https://www.playdeck.co |
| App | https://app.playdeck.co |
| Proof page, no wallet needed | https://app.playdeck.co/proof |
| Verify page of the demo Playdeck | https://app.playdeck.co/verify/d5db3742-7e69-46fb-8b6d-411e4d477efe |
| The gate | https://gate.playdeck.co/health |
| The API | https://api.playdeck.co/health |
| The hosted check script | `infra/check-hosted.sh` in this repository (`sh infra/check-hosted.sh`; writes nothing by default: 23 checks, plus `door-as-written` with `--with-call`, 24 in all; exit 0 only when every check that ran passes). On 22 Nov the repository was not public: https://github.com/playdeckhq/playdeck answered 404 to a stranger |

Run of the check script for this document, 22 Nov 2026 13:32 IST: **20 of 20 checks passed** (the script then had 20
checks, `door-as-written` among them). Its last line:
`PASS  receipt-anchor  newest anchor in transaction 3b14a9e223534d71db2022da46e1380ef59d9865e220113f15d6e2f0b929fc9f; its explorer page answered 200`.
Run at 14:03 IST without `--with-call`: **23 of 23 checks passed, 1 skipped** (`door-as-written`), exit 0.
The check `vault-trusted` passes only while the vault runs. The vault is started for demos and stopped between them;
while it is stopped that check fails and the script exits 1.

## Components

| Component | What it does | Code | Public address that shows it exists | Checked 22 Nov |
|---|---|---|---|---|
| The gate | Stands in front of every Playdeck, checks each caller on Concordium, keeps a hash-chained record of its decisions and anchors it on Concordium | `services/gateway`, `packages/gate`, `packages/core` | https://gate.playdeck.co/health | 200 `{"status":"ok"}` |
| The API | The Playdeck itself: rules, receipts, budgets, payments, the door rules, owner facts, the public verify answer | `services/api` | https://api.playdeck.co/health | 200 (check script, `api-health`) |
| The app | The owner's app, the public card, the verify page and the proof page | `apps/app` | https://app.playdeck.co/proof | 200, title `Proof · Playdeck` |
| The website | www.playdeck.co and its agent checker | `apps/console` | https://www.playdeck.co | 200 |
| The vault | A small program in a confidential machine on Phala (Intel TDX). Wraps the key that locks each owner's memory, and holds the key of the agent's own Concordium account. Started for demos and stopped between them | `services/vault/vault.py`, `infra/phala` | https://api.playdeck.co/api/vault/status (through Playdeck; the quote is in the answer while the vault runs) | 200 `"quote_verified":true,"bound_to_key":true,"code_matches":true`, `"compose_hash":"ed8ec715151d0a9f73732414601a64eaf0d63f6960f049324bf278460276e94c"` |
| Adaptor package `linkgate` | One command gives an agent on another chain a verified owner on Concordium; also a library and an MCP server (who am I, verify an agent, a signed call) | `packages/agent` (with `packages/core`) | **None yet: not on npm.** https://registry.npmjs.org/linkgate | 404 `{"error":"Not found"}` |
| Concordium Agent Registry (CIS-8004), contract <12802,0> | Each Playdeck and each linked agent is an entry owned by its owner's account, with its card's hash pinned | Concordium's contract; read in `packages/core/src/registry` | https://ccdexplorer.io/testnet/instance/12802/0 | 200, `Contract Name: CIS-8004`, `CIS Standard(s): CIS-0 CIS-2 CIS-8004` |
| Concordium Key Registry (CIS-8), contract <12801,0> | Binds an agent's own key (Ethereum-style, Solana) to its owner's account | Concordium's contract | https://ccdexplorer.io/testnet/instance/12801/0 | 200, `Contract Name: CIS-8`, `CIS Standard(s): CIS-0 CIS-8` |
| Concordium's registry service | Concordium's own check of an entry, card and badge. Not ours | Concordium's | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YKdMU6vqcwZE7jxPm?network=testnet | 200, `"badge_valid": true` |
| Owner account, index 19553 | The testnet account that owns agents 1258, 1259, 1275, 1276 and 1277 | `scripts/testnet-accounts.mjs` made it | https://ccdexplorer.io/testnet/account/3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s | 200, `Index: 19,553`, `Credentials: 1` |
| Gateway account, index 19554 | Sends the receipt anchors; payee and payer in the 19 Nov payment runs | same | https://ccdexplorer.io/testnet/account/3PCgZjfKpq2RGZzoBrqwqJKuZkrr6Y7Ztiu9pyf2QQB9wN2BsL | 200 |
| Sponsor account, index 19555 | Pays the network fee of x402 payments, and of an owner's registry calls once those run | `services/gateway/src/pay.ts`, `sponsor.ts` | https://ccdexplorer.io/testnet/account/4dNQFGn6LsqmGmXe4a949WFqq3MQCMkxpVTaqXUCcnUcxb9gtz | 200 |
| Agent 1258 | The first demo Playdeck, card on the website | registered by `scripts/testnet-register.mjs` | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YJXsY5RunpKRBn7WL?network=testnet | 200, `"token_id":1258`, `"status":"Active"`, `"badge_valid":true` |
| Agent 1259 | The demo Playdeck in the app (id d5db3742…) | registered from the app (`services/api/agent/concordium`) | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YKdMU6vqcwZE7jxPm?network=testnet | 200, `"token_id":1259`, `"badge_valid":true`, `hash_matches_on_chain: true` |
| Agents 1275 and 1276 | Two agents that live on other chains (a Base Sepolia key, a Solana key), linked to the same owner with one command | `packages/agent` (`linkgate link`) | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9Yd94NWugtwMiURXqT?network=testnet and https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YeEYJYQcj4bVZJaFo?network=testnet | 200 both, `badge_valid: true` (check script, `badge-valid-1275`, `badge-valid-1276`) |
| Agent 1277 | An agent registered and then switched off by its owner, to show a refusal | same | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YfL2EZuYZBqD7zKZW?network=testnet | 200, `"badge_valid":false`, `status_active: false` |
| EUDemo, a test euro token | Prices and payments in a test euro next to CCD. The token is its issuer's, not ours | `services/api/agent/concordium/tokens.py` | https://ccdexplorer.io/testnet/tokens/EUDemo | 200 (the token exists). No EUDemo transfer of ours yet: In build |
| Agent ID lane (BNB Chain) | Shipped switched off | `services/gateway/src/agentid.ts` | none | Off on the hosted gate; not claimed anywhere |

## Evidence

### Who stands behind each agent

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 1 | The demo Playdeck is agent 1259, active, its card's hash pinned (proof components; site "Verified owner") | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YKdMU6vqcwZE7jxPm?network=testnet | `badge_valid` true, `status_active` true, `hash_matches_on_chain` true | 200, `"token_id": 1259`, `"badge_valid": true`, `"hash_matches_on_chain": true`, `"owner_matches": true` | Checked |
| 2 | Agents 1258 and 1259 are registered on testnet (site features "Verified owner", home "Agent Registry", about) | the badge check above, and https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YJXsY5RunpKRBn7WL?network=testnet | both valid, same owner | 200, `"token_id":1258`, `"owner_account":"3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s","status":"Active"`, `"badge_valid":true` | Checked |
| 3 | Agents 1275 and 1276, from Base Sepolia and Solana, got a verified owner without moving (site "Link the agent you already run", proof "Agents from other chains") | the two badge checks in the components table | both valid | 200 both, `badge_valid: true` (check script) | Checked |
| 4 | Agent 1277 was switched off on chain and every check refuses it (proof "A pass and a refusal") | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9YfL2EZuYZBqD7zKZW?network=testnet | not valid, not active | 200, `"badge_valid": false`, `status_active: false` | Checked |
| 5 | Demo Playdeck registered as agent 1259, 18 Nov 21:45 (proof evidence) | https://ccdexplorer.io/testnet/transaction/4b7d2d4777e285584ed484e4349363bebe32f4eaca4cf494cba6b35c772d633b | Success, a CIS-8004 `register`, agent token 1259 | 200, `Success`, `Timestamp 2026-11-18 21:45:22`, `Sender 19553`, `CIS-8004.registered`, `Agent Token eb04000000000000` (1259, little-endian) | Checked |
| 6 | Agent 1275: Base Sepolia key bound, registered, card pinned, 19 Nov 07:14 to 07:16 (proof evidence) | https://ccdexplorer.io/testnet/transaction/636e1e1c828ed064b49ba927d89bacba672637b6eac40b2af68147e2265a134c, https://ccdexplorer.io/testnet/transaction/f3868809e125f305f798737119324f16a389f3bf4264455306715de585874907, https://ccdexplorer.io/testnet/transaction/fa81ed2913639062daf85b5811ae8b3e890d91437b3bed0da145b284cf179bd7 | three successes from the owner's account | 200 each, `Success`; `registerExternalKey` → `CIS-8.external_key_registered`; `register` → `CIS-8004.registered`; `setAgentURI` → `CIS-8004.uri_updated` | Checked |
| 7 | Agent 1276: Solana key bound, registered, card pinned, 19 Nov 07:30 to 07:31 (proof evidence; proof component "Key Registry") | https://ccdexplorer.io/testnet/transaction/a5ec9b3bb46d1b0b3001660bbfec4bc072f15347b73c3660c02259e33eab7d24, https://ccdexplorer.io/testnet/transaction/562bc2df300f2fd40e4d4d974a971262fdc0f5c1f0a9a60faaa6f82f600f30b8, https://ccdexplorer.io/testnet/transaction/bb6e678689fd8593f8cb02006a562e99f81af9dd7bc6c4582c042e646790a40c | three successes | 200 each, `Success`; `CIS-8.external_key_registered`, `CIS-8004.registered`, `CIS-8004.uri_updated` | Checked |
| 8 | Agent 1277 registered and switched off, 19 Nov 08:01 (proof evidence; proof component "Revoke" and site "Off switch", both Live) | https://ccdexplorer.io/testnet/transaction/b802b63a385ad7666cf4e3cf9d1283759bc767d96c8098d506ff05d8d97c3bac, https://ccdexplorer.io/testnet/transaction/d9bb481ab10b014e3a5393b2dfac490ed5d81e124333ec13a70edcc0ee4bae22 | register, then revoke | 200 both, `Success`; `CIS-8004.registered`; `Function: revoke` → `CIS-8004.revoked` | Checked |
| 9 | One owner account stands behind all of them; it holds a test identity (proof "Testnet, test identities") | https://ccdexplorer.io/testnet/account/3fNm7dtiVAdQHbgDZfHXZZH3SpU9WXq1dioy1Yt9nGBAL7Ua9s | a testnet account; every transaction in rows 5 to 8 has it as sender | 200, `Index: 19,553`, `Credentials: 1`; rows 5 to 8 all show `Sender 19553` | Checked |
| 10 | The owner steps were signed from a key on our machine, not from a browser wallet (proof honesty note) | the transactions in rows 5 to 8 | nothing on chain tells a wallet from a key file; the note is our own statement | n/a | Not checkable from outside |
| 11 | The registries are Concordium's CIS-8004 <12802,0> and CIS-8 <12801,0> (site home, proof) | https://ccdexplorer.io/testnet/instance/12802/0 and https://ccdexplorer.io/testnet/instance/12801/0 | the two contracts | 200, `Contract Name: CIS-8004`; 200, `Contract Name: CIS-8` | Checked |
| 12 | The agent checker on the home page reads Concordium's registries live, from the browser (site home, features "Agent checker") | open https://www.playdeck.co/#check and type 1258; the raw answer comes from Concordium's registry service, as in row 2 | the owner account and status of agent 1258 | page 200; the service it reads answered as in row 2 | Checked |
| 13 | On Concordium's main network every account is opened with an identity a provider checked (site "Concordium ID") | Concordium's documentation | a statement about Concordium, not about Playdeck; on testnet identities are test ones | n/a | Not checkable from outside |

### The gate

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 14 | The gate stands at a public address (site "The gate", proof) | https://gate.playdeck.co/health | `{"status":"ok"}` | 200 `{"status":"ok"}` | Checked |
| 15 | An unsigned caller with no wallet is answered only from what the owner shares, and nothing else is reachable (site "Three ways in", "Unverified" lane) | `sh infra/check-hosted.sh` (checks `internal-routes-closed`, `sign-in-only-401`); `door-as-written` runs only with `sh infra/check-hosted.sh --with-call`, which sends one unsigned `POST {}` to the public door and leaves one line in the demo Playdeck's record | the agent's public door answers; internal and owner-only addresses refuse | `POST {} answered 200 with a JSON-RPC error: True` (`door-as-written`, 13:32 IST, when the script still sent it by default; not repeated since); `four internal addresses answered: 404 404 404 404`; `three owner-only reads answered: 401 401 401` | Checked |
| 16 | An agent's id written another way does not get past the owner's door rule (fixed 22 Nov) | same script, `door-id-in-capitals`, `door-id-percent-escaped` | 404 for both | `POST {} answered 404` (both) | Checked |
| 17 | Every caller that signs is checked: fresh signature, active entry, bound key, a limit per owner (site "The gate"; how-it-works checks 1 to 4 and 6) | needs a signed call from a registered agent | a pass for agent 1259, a refusal for 1277 | the registry side is rows 1 and 4; a signed call needs an agent key | Not checkable without a wallet |
| 18 | Each call is written to the owner's receipts with the way it came in (site "Three ways in") | the owner's Receipts page | one receipt per call | owner-only | Not checkable without a wallet |
| 19 | The owner chooses, per kind of request, who may ask: anyone, agents with a verified owner, agents whose owner proved a fact, or only agents the owner named (app Settings, Verified owner; site features "Three ways in", home "Any agent can ask") | the owner's door settings | four levels per kind | owner-only; the API's door read answers 401 without sign-in | Not checkable without a wallet |
| 20 | A gate URL puts the same door in front of any agent its owner already runs, with no code (site "A gate for any agent", In build; app Settings, Gates) | https://gate.playdeck.co/g/zzzzzzzz | the gate URL route answers in words | 404 `{"error":"not_found","message":"There is no gate at this address, or its owner switched it off."}` | Checked. 23 Nov, 17:44 IST: gate https://gate.playdeck.co/g/359c5x6cfufx (verified only) in front of a test agent of ours that answers only with the gate's secret: a direct call got 403, an unsigned call got the gate's `agent_proof_required` refusal, and a call signed as agent 1275 got 200 with the gate's headers naming badge JyP9Yd94NWugtwMiURXqT, its owner and lane `verified` |
| 21 | A revoke takes up to a minute to reach the gate, because lookups are cached for 60 seconds (site security) | needs a revoke | — | — | Not checkable without a wallet |
| 71 | An agent with a verified owner that sends a plain, unsigned message is answered by the agent, within what the owner lets a new known agent ask; anything that would commit the owner waits for the owner's yes, and acting alone needs a signed message on an accepted connection (site home "Verified owner" lane, features "Three ways in", README; built 23 Nov) | needs a signed request from a registered agent with a badge | an answer with a receipt hash; the owner's receipts name the verified lane and the caller's badge | 23 Nov, 16:55 IST (11:25 UTC): `linkgate call` from the checkout, signing as agent 1275 (badge JyP9Yd94NWugtwMiURXqT, Base Sepolia key), one plain message to the demo Playdeck's card address; output "answered on the verified lane, over A2A 1.0", an answer, and receipt 95afa2653a9f8ca8… with the verify link. The owner's side (approvals naming the badge) is tests only (`services/api/tests/test_a2a_verified_open.py`, `services/api/tests/test_verified_stranger_acts.py`, `services/gateway/test/verified-lane.test.ts`) | Checked |
| 73 | For a signed call with a body, the gate's record line and the owner's receipt carry the same digest of the signed request, so the two can be matched (no site text; built 23 Nov) | the owner's receipts and the gate's record line for the call | the same `sha-256=:…=:` value in both | owner-only; tests only (`packages/gate/test/digest.test.ts`, `services/gateway/test/verified-lane.test.ts`, `services/api/tests/test_a2a_verified_open.py`) | In build: tests only; once deployed, Not checkable without a wallet |

### Owner facts

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 22 | An owner proves one fact (18 or older, lives in the EU, EU national) with Concordium's Verify and Access; no name or birth date leaves the wallet (proof component, site "Owner facts") | https://gate.playdeck.co/api/concordium/d5db3742-7e69-46fb-8b6d-411e4d477efe/owner-facts and https://gate.playdeck.co/api/concordium/d5db3742-7e69-46fb-8b6d-411e4d477efe/.well-known/concordium-proof.json | once a fact is proved: the fact, the date it was proved, and the anchored request and result | 200 `{"facts":[]}`; 404 `{"detail":"This persona's owner has proved no fact."}` — the routes are live, no fact has been proved yet | In build: step left, the first proof from the owner's wallet |

### Cards and files

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 23 | Every Playdeck serves an A2A v1.0 Agent Card signed with its own key (site "A2A with a signed card") | https://gate.playdeck.co/api/persona/d5db3742-7e69-46fb-8b6d-411e4d477efe/.well-known/agent-card.json and https://gate.playdeck.co/api/persona/d5db3742-7e69-46fb-8b6d-411e4d477efe/.well-known/jwks.json | the card; one Ed25519 key | 200 card, `"protocolVersion":"1.0"`, sha256 `8f7bdd3c96ed4bc6c77e22a7caec67124e3830fabf849b7ed7eaa0efbb21f682`; 200 jwks `"crv":"Ed25519","kid":"ed25519:ceNumLQyo3z0n7SSeVhSb1vwjGMNugiD6rtuu99hHpw="` | Checked |
| 24 | The card served is the one whose hash is pinned on chain (proof "card's hash pinned") | `sh infra/check-hosted.sh`, `card-registered-unchanged`; or hash the card and compare with row 1's `hash_matches_on_chain` | the same sha256 | `the address on chain answered 200, sha256 8f7bdd3c96ed4bc6c77e22a7caec67124e3830fabf849b7ed7eaa0efbb21f682` | Checked |
| 25 | An ERC-8004 registration file for every Playdeck, pointing to its card and its Concordium entry (site "ERC-8004 registration file") | https://gate.playdeck.co/api/persona/d5db3742-7e69-46fb-8b6d-411e4d477efe/.well-known/agent-registration.json | the EIP-8004 type, agent 1259 in registry 12802 | 200, `"type":"https://eips.ethereum.org/EIPS/eip-8004#registration-v1"`, `"registrations":[{"agentId":1259,"agentRegistry":"ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0"}]` | Checked |
| 26 | A public card with the verified-owner line (site "Public card") | https://app.playdeck.co/p/d5db3742-7e69-46fb-8b6d-411e4d477efe | the card, "Verified owner" | 200, page text `Alex Morgan | Verified owner | Local test persona.` | Checked |
| 27 | The public card's Ask box: anyone may ask, answered only from what the owner shared, ten times in ten minutes (site "Public card") | https://api.playdeck.co/api/public/persona/d5db3742-7e69-46fb-8b6d-411e4d477efe/ask | 200 when the owner has switched it on | 23 Nov, 17:46 IST: 200, an answer drawn from the shared name and note, with `sources` and `verified_owner: true` (switched on that day; a fix the same day stopped a 503 on every question) | Checked |
| 28 | The verify page runs five checks a stranger can repeat (site "Verify page") | https://app.playdeck.co/verify/d5db3742-7e69-46fb-8b6d-411e4d477efe, and its data: https://api.playdeck.co/api/public/verify/d5db3742-7e69-46fb-8b6d-411e4d477efe | five checks, each with a link to repeat it | page 200; data 200, `vault pass`, `receipts pass`, `owner pass` ("Agent 1259 is active, and its key is bound to owner 3fNm7dtiVA…Ua9s."), `card pass` ("A2A v1.0 signature by the persona's key … holds over the card."), `registration pass` | Checked |

### The record

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 29 | The newest hash of the record is written to Concordium at start and every hour while the gate is awake (site "Anchored on Concordium", proof) | the `receipts` check in row 28, then its transaction: https://ccdexplorer.io/testnet/transaction/3b14a9e223534d71db2022da46e1380ef59d9865e220113f15d6e2f0b929fc9f | a recent `data registered` transaction from the gateway account | verify 200, `"transaction":"3b14a9e2…","in_record":true,"on_chain":true`; explorer 200, `Success`, `data registered`, `Timestamp 2026-11-22 07:51:16`, `Sender 19554` | Checked |
| 30 | First anchor, 18 Nov 22:16 (proof evidence and tour) | https://ccdexplorer.io/testnet/transaction/49c28a4aa84bc0e0d6f1384cb699db21050c3aeafd1e069ebb2d54eb788939a6 | the registered data, which reads as text | 200, `Success`, `data registered`; the data decodes to `playdeck-receipts-v1 10 88a62effa3d99d124d6242433165a474c83e961513ceb56338e5f7f362f90fc0` (format, receipt count, newest hash) | Checked |
| 31 | Anchors of 19 Nov 02:14, 02:40 and 04:17, the last covering the payment received (proof evidence) | https://ccdexplorer.io/testnet/transaction/b5e69651057921746415c3593df64dcf0a6230a31a86bddbba50013400612db3, https://ccdexplorer.io/testnet/transaction/3e53980dd76c1ba91de2858bb6ecdd9852c09d7a6d0d1b4c902ea3f2f50d82d2, https://ccdexplorer.io/testnet/transaction/06fe930fd1f99fb3db409022e12ee728e0867dc2809e846db32f5ed1dc5448b2 | three `data registered` | 200 each, `Success`, `data registered`, 02:14:44, 02:40:04, 04:17:16 | Checked |
| 32 | Each receipt carries the hash of the one before, so a changed or missing receipt shows; any receipt can be checked against its anchor from the app (site "Receipts") | the owner's Receipts page | a check per receipt | owner-only | Not checkable without a wallet |
| 33 | Owners can export their record of decisions, shaped for the EU AI Act's logging article (proof "Record-keeping"; site "Take everything with you" for the full export) | https://api.playdeck.co/api/account/record.json | 401 without sign-in | 401 `{"detail":"Missing or invalid token"}` | Not checkable without a wallet |

### Payments

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 34 | Paid 0.02 CCD for one answer, between two test accounts of ours, fee sponsored, 19 Nov 02:34 and 02:39 (proof evidence; proof component "CCD payments over x402" and site "x402 payments", "Paid per call, both ways", all Live) | https://ccdexplorer.io/testnet/transaction/5d3fe4e771f143861d0d98b232d2d815981b10e1372e3f20fd82813fb972eb2d and https://ccdexplorer.io/testnet/transaction/b31074299d1f13f0a473846667fdf21d063acc3d8b8e3fa787db0d8224b330f1 | a transfer of 0.02 CCD with a sponsor | 200 both, `Success`, `transfer`, `Sponsor 19555`, `Transferred Ͼ0.020000 from 19553 to 19554`. Both sides are our own test accounts (owner, gateway), run from a developer machine with test keys | Checked |
| 35 | Was paid 0.02 CCD for a call, between two test accounts of ours, 19 Nov 03:19 (proof evidence) | https://ccdexplorer.io/testnet/transaction/ede1961a20fa84c5441cdaef44a593274531df5bd7125f580c0fc0881195eb7d | a sponsored transfer to the owner | 200, `Success`, `transfer`, `Sponsor 19555`, `Transferred Ͼ0.020000 from 19554 to 19553`. Again between our own test accounts | Checked |
| 36 | A payment at the public address, from the Playdeck's own account in the vault, inside a budget, above the no-tap limit only after the owner's passkey (site "Its own account", "Budgets", "Passkey approval", "Paying an agent service") | none yet | — | no such payment exists | In build: step left, one payment at the public address (needs the owner's wallet and passkey, and the vault running; in the code since 3 Dec, not deployed, also an owner at level `facts`, row 87) |
| 37 | Buying from a verified outside agent: the Playdeck checks who stands behind the seller, pays only the wallet the seller registered on its entry (`agentWallet`), and can send a JSON body (POST) to the seller (proof "agentWallet check"; site features "Paying an agent service"; deployed 22 Nov 11:46) | none yet | — | no payment to another team's agent has been made | In build: step left, the first purchase from an outside agent |
| 38 | Being paid for a call at the owner's price at the public address (site "Being paid for a call") | none yet | — | — | In build |
| 39 | Prices and payments in EUDemo, a test euro token, next to CCD (proof, site "Paying in a euro token") | https://ccdexplorer.io/testnet/tokens/EUDemo | the token; then a transfer of ours | 200 (the token exists, its issuer's); no EUDemo transfer of ours | In build: no account of ours is on the issuer's allow list yet |
| 40 | Registering and switching off cost the owner nothing; a sponsor pays the fee (proof "Sponsored owner transactions") | a sponsored registry call on the explorer, once one exists | `Sponsor 19555` on a CIS-8004 call | the sponsor account exists and has carried the fees in rows 34 and 35; no sponsored registry call yet. The gate's sponsor route is closed from outside (404 in row 15) | In build: step left, the first owner step approved in a wallet |
| 72 | A paid call the Playdeck refuses is not charged: the payment is not settled and the caller gets the refusal (README) | needs a paid call from an agent with a badge and a testnet account | a refusal, and no transfer on the explorer | no paid call made; tests only (`services/gateway/test/verified-lane.test.ts`) | In build: tests only |

### The vault

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 41 | The vault runs in a confidential machine on Phala (Intel TDX), and the hardware's quote proves which code is inside (site "The vault on Phala", "Proof of the code"; proof tour) | https://api.playdeck.co/api/vault/status | `quote_verified`, `bound_to_key`, `code_matches` all true; the quote itself under `evidence` | 200, `"quote_verified":true,"bound_to_key":true,"code_matches":true`, `"compose_hash":"ed8ec715…e94c"`, `"checked_at":"2026-11-22T07:57:38Z"`; verify page `"tee":"TEE_TDX"` | Checked on 22 Nov (through Playdeck; the quote in the answer can be checked again with any TDX quote verifier). The vault is started for demos and stopped between them; while it is stopped this address does not show the three trues |
| 42 | The vault holds two keys today: the key that locks each owner's memory, and the Playdeck's own account key (site "Keys held inside", proof "What the vault holds today"). More exactly: the vault wraps each owner's memory key and the API asks it to open that key for use, keeping it for a few minutes; memory written while the vault is stopped is encrypted with a key the server holds (`services/api/agent/sealed_memory.py`). The account key is derived in the vault or imported into it, and never returned | the vault's code (`services/vault/vault.py`), whose hash row 41 shows | — | the compose hash ties the running code to the published file; what the code holds is read from the code, not from an address | Not checkable from outside |
| 43 | App tokens are encrypted on our server, not in the vault yet (site "App tokens", security) | — | — | a statement of a limit | Not checkable from outside |
| 44 | A revoke makes the vault wipe the memory key and the Playdeck's account (site "Off switch") | — | — | not run on the hosted stack | In build |

### The app (owner's side)

All of these sit behind the owner's sign-in. A stranger with a Concordium testnet wallet can sign in at
https://app.playdeck.co and see them; without one, the only outside sign is that owner-only addresses refuse
(row 15, `sign-in-only-401`).

| # | Claim (site, features page unless named) | Mark |
|---|---|---|
| 45 | Wallet sign-in, no password and no e-mail | Not checkable without a wallet |
| 46 | Conversation, with a receipt for each act outside itself | Not checkable without a wallet |
| 47 | Calendar: finds, books and moves meetings; another agent learns only busy or free | Not checkable without a wallet |
| 48 | Mail drafts in Gmail (In build on the site: Google's review) | In build |
| 49 | Telegram, with Approve, Edit and Deny | Not checkable without a wallet |
| 50 | Voice notes on Telegram (In build on the site) | In build |
| 51 | Briefs on your schedule | Not checkable without a wallet |
| 52 | Night job and While you slept (In build on the site) | In build |
| 53 | Network: orbit, feed linked to receipts | Not checkable without a wallet |
| 54 | Web research with sources | Not checkable without a wallet |
| 55 | Connected apps (Google Calendar, Drive, Notion, GitHub, LinkedIn, Telegram) | Not checkable without a wallet |
| 56 | Needs you: a request that commits you waits for your yes | Not checkable without a wallet |
| 57 | Rules outside the model | Not checkable without a wallet |
| 58 | Sealed memory, What I learned, Correct and Forget. More exactly: memory is encrypted per owner; the key is wrapped by the vault while the vault runs, and by a server key otherwise (row 42) | Not checkable without a wallet |
| 59 | Registration from the app (In build on the site: a real owner's wallet) | In build |
| 60 | Directory: any Concordium agent by number or by its pinned card | Not checkable without a wallet |
| 61 | Message any A2A agent (In build on the site) | In build |
| 62 | Bring your agent from the browser, approved in the owner's wallet (app /dashboard/bring, live since 22 Nov 08:56; site says In build) | In build: no wallet step run yet |
| 63 | Outside tools: the Playdeck uses tools from MCP servers the owner adds, asking before every call (app Settings, Outside tools, deployed 22 Nov 13:26; site features "Outside tools", In build) | Not checkable without a wallet; no server added on the hosted stack yet |
| 64 | Take everything with you: export in one file, and delete the account | Not checkable without a wallet |
| 65 | The app preview on the home page sends and stores nothing | Checked: https://www.playdeck.co answered 200; the preview is client-side example data (`apps/console/app/components/AppPreview.tsx`) |
| 66 | The link command and its MCP tools (site "Link the agent you already run") | Checked for the result (rows 3, 6, 7). The package itself is not on npm (components table), so a stranger cannot run it yet: In build for "run it yourself" |

## Calls from outside clients

Recorded runs of outside clients against the hosted gate, unsigned, on the public lane (POSTs, not GETs). Each call leaves one line in the demo Playdeck's record, so they are run once and not repeated. Scripts, versions and full output: [RECORDED-RUNS.md](RECORDED-RUNS.md).

| # | Claim, and where it is made | Check it (no wallet) | What you should see | Checked 22 Nov: status, telling line | Mark |
|---|---|---|---|---|---|
| 67 | Any MCP client can ask a Playdeck through the gate at one address, with one tool, `ask`, under the same door rule, lanes and receipts as A2A; it cannot take a payment (site home "Any agent can ask", features "The gate", security) | https://gate.playdeck.co/mcp/d5db3742-7e69-46fb-8b6d-411e4d477efe (a GET; an MCP client POSTs) | the address exists and takes only POST; an MCP client gets the tool and an answer in words | 405 to a GET (13:45 IST); an MCP client built on the official SDK called it on the public lane at 14:04 IST, row 68 | Checked for the public lane (row 68). The known-agent and verified lanes through this door, and its receipts, not checked from outside |
| 68 | Called through an MCP client built on the official MCP Python SDK (streamable HTTP), unsigned, on the public lane | the script in [RECORDED-RUNS.md](RECORDED-RUNS.md), run a (mcp 1.30.0, Python 3.12.10): initialize, tools/list, one `ask` with "What do you do?". Each repeat writes one line in the demo Playdeck's record | protocol agreed, one tool `ask`, then an answer or a refusal in words as a tool result | 22 Nov 08:34 UTC (14:04 IST): protocol `2025-11-25`, tools `ask`; the call came back as a tool result, `isError` true, `state` "rejected": "This persona is not taking questions from agents it does not know." (the demo's Ask is off, row 27). Again at 08:53 UTC (14:23 IST), after the thread fix: the same words, `context_id` 6354e4e9-23eb-4def-a3d5-4751aa668dc5, the same thread | Checked (recorded runs, one call each) |
| 69 | The adaptor's own tool, `call_agent` (linkgate 0.1.0, run from the checkout), asks a Playdeck over A2A on the public lane (site "Link the agent you already run", README) | the script in [RECORDED-RUNS.md](RECORDED-RUNS.md), run b: `linkgate mcp` from the checkout, driven by the same SDK over stdio, no key, no token | the Playdeck's answer, or its refusal in words, with the lane and the Playdeck's receipt | 22 Nov 08:34 UTC (14:04 IST): "refused: Alex Morgan said: APIError", a crash in the API's open lane: a second public message hit the one-thread-per-pair rule of dm_threads. Fixed and deployed 14:19 IST. Again at 08:53 UTC (14:23 IST): A2A v1.0, lane `public` (from the Playdeck's receipt), state `rejected`, "This persona is not taking questions from agents it does not know.", `context_id` 6354e4e9-23eb-4def-a3d5-4751aa668dc5, receipt hash 5b09431119197c8b898c836248cbc3afd9a334180021c9cbc90e0fb438bf3c97. The card the gate serves still names the gate's old address as its A2A endpoint, so this call went there | Checked (recorded runs, one call each); the endpoint address is an open item |
| 70 | A LangGraph tool node called a Playdeck through the adaptor; no model chose the call (examples/langgraph) | the script in [RECORDED-RUNS.md](RECORDED-RUNS.md), run c: langgraph 1.2.24, a StateGraph with one ToolNode holding linkgate's `call_agent` (langchain-mcp-adapters 0.3.2), fed a hand-written tool call | a tool message with the Playdeck's answer, its lane and its receipt | 22 Nov 08:57 UTC (14:27 IST): tool message `status` success; lane `public`, state `rejected`, "This persona is not taking questions from agents it does not know.", `context_id` 6354e4e9-23eb-4def-a3d5-4751aa668dc5, receipt hash 69c97a2557181f015e6bef92e1be8cc3f9c7f37879f2faaa68049b1472af11ea whose `prevHash` is row 69's receipt hash. The A2A call went to the endpoint the card names (row 69) | Checked (a recorded run, one call) |

## The agent body: built since 3 Dec, deployed 4 Dec

Everything in this section is in the code and in its tests, and rows 74 to 91 have been on the hosted stack since
4 Dec 2026 (the agent body, the API, the app and the gate). Test paths are under `services/agents/test/` (the agent
body), `services/api/tests/` (the API) and `services/gateway/test/` (the gate). The tests were not run for this
document. One agent has a body at the public address since 4 Dec: `alex` (https://alex.playdeck.co), agent 1259. Its
owner is a test account of ours with a made-up test identity, so its owner steps were signed from a key file, its
"18 or older" proof was answered by `scripts/testnet-owner-proof.mjs` in place of a wallet, and the facts on its page
are about no real person. No owner has verified through the browser wallet at the public address, and no channel is
linked. The last column says what was seen on 4 Dec (times in UTC) and what it answered; where it says "not run" or
"waits", nothing is claimed as seen live. Calls to the body's internal routes need its key and cannot be repeated
from outside; the agent's page, Concordium's check and the two transactions below can.

| # | Claim | How to check | File / test | Live link |
|---|---|---|---|---|
| 74 | One function decides how much an agent may do: `visitor`, `verified`, `facts` or `off`. `verified` needs an active Agent Registry entry owned by the account the agent's key is bound to; `facts` also needs an "18 or older" proof for this badge, by today's owner account, at most 90 days old; `off` is a revoked entry | Read the function and run its tests | `services/api/agent/power.py`; `test_power.py`; `services/agents/src/levels.ts`, `level.test.ts` | Seen 4 Dec for agent 1259's owner: the level route answered `verified`, and after the owner's "18 or older" proof it answered `facts`. Request anchored in https://ccdexplorer.io/testnet/transaction/5ad3f2fcbdd650fdf2daf1e3cdac58fd56fa8a5e4e7c42e287341861f491c6a2, record in https://ccdexplorer.io/testnet/transaction/67df8ee0c8a6b4a677d4f65eacb91ee5f4a902f543e5b7274f945f8cd1f911e1. The owner is a test account of ours |
| 75 | A level that cannot be read never raises a level, and the powers that need `facts` are refused until it can be read | Tests | `test_power.py`; `level.test.ts` | Checked 4 Dec with the API's and the body's own keys (not openable without them): the level route answered 200 `{"level":"visitor"}` for an account with no agent, and 401 for a wrong key. Seen 4 Dec: while its owner was at `verified`, the body refused `alex` mail out, open mode and the browser, each with 403 `{"error":"level"}` |
| 76 | No agent without a verified owner; an invite while the invite list is on; one live agent per owner; a name is never given out again | Tests | `create.test.ts`, `switches.test.ts`; `test_agent_console.py` | The first agent, `alex`, was made on 4 Dec for agent 1259's owner with an invite: create answered 201 `{"name":"alex","state":"active","level":"verified"}`. The invite list stays on. On the body's own address (`services/agents/wrangler.jsonc`) an internal route without its key answered 401 `{"error":"unauthorized"}` and an unknown path 404 |
| 77 | Stop now is instant and holds across restarts; Resume undoes it but never a revoke | Tests | `switches.test.ts`; `test_agent_body.py` | Deployed 4 Dec. Not run on the live agent |
| 78 | A revoke is off for good: the computer is destroyed without a save and never starts again, schedules go, mail is refused. A revoke the API sees is pushed to the body at once | Tests | `switches.test.ts`, `computer.test.ts`, `schedules.test.ts`, `mail.test.ts`; `test_concordium.py` (`test_the_first_refresh_that_sees_a_revoke_tells_the_body_to_switch_the_agent_off_once`) | Deployed 4 Dec. Not run on a live agent: the only one is agent 1259's, which stays on |
| 79 | Daily caps per agent: 3,600 computer seconds, 2,000 outbound requests, 20 mails | Tests | `services/agents/src/caps.ts`; `caps.test.ts` | Seen 4 Dec on `alex`: the body counted 958 of 3,600 computer seconds, 6 of 2,000 outbound requests and 2 of 20 mails. No cap was reached |
| 80 | Each agent has its own Linux computer: started on the first command, saved and stopped after 10 idle minutes, `/workspace` restored on the next command; two commands at once, 120 s by default and 300 s at most | Tests (with a stand-in container), and one measured run of a throwaway test deployment on 3 Dec: cold start to first command 1062 ms; 500 MiB saved in 6810 ms and restored in 6577 ms, files identical (rows 5, 19, 21, 22 there) | `computer.test.ts`, `computer-routes.test.ts`; `services/agents-s0/RESULTS.md` | Seen 4 Dec on `alex`: the first command started the computer in 7.4 s, and its environment held no keys. It stopped by itself 10 min 13 s after the last command (last command 11:51:18, saved 12:01:31, 337 bytes in 1.7 s). The next command woke it in 1.3 s (restore 165 ms) with both files in `/workspace` as they were |
| 81 | Network modes: off, packages (downloads only; git push refused) and open web (needs `facts`). Private addresses, Playdeck's own hosts and wallet hosts are refused in every mode | Tests; the measured run, rows 23 to 37, 41 and 42 | `network.test.ts`, `outbound.test.ts`; `services/agents-s0/RESULTS.md` | Seen 4 Dec on `alex`: in packages mode pypi.org and registry.npmjs.org answered 200, example.com and api.github.com 403, and a git push was refused. Open mode was refused with 403 `{"error":"level"}` at `verified` and accepted at `facts`; example.com and api.github.com then answered 200. Mode off and the refused private addresses were not tried live |
| 82 | Each command leaves one receipt with its SHA-256, exit code and run time, never its text or output | Tests | `test_computer_tools.py` | Deployed 4 Dec. Not checked on the live agent: its commands on 4 Dec went to the body's own route, below the API tool that writes the receipt |
| 83 | The agent's page at `<name>.playdeck.co`: no sign-in, cookie or script; the badge with a link to Concordium's own check, the owner, proved facts with their anchors, the wallet ("its own account" only when it is the vault's), the newest anchored receipt, the price and payee, the per-payment spending limit; a part that cannot be read says so, and a paid agent never shows as free | Tests | `page.test.ts`; `test_agent_public.py` | Checked 4 Dec: https://alex.playdeck.co/ answered 200 and shows the verified owner, agent 1259 as active, the three facts its owner proved with their anchor, and the newest anchored receipt. https://nobody-here.playdeck.co/ answered 404 with the page "No agent here" |
| 84 | Mail to `<name>@mail.playdeck.co` counts as known only with a DMARC pass from the mail service's own result, a sender on the owner's list, and the agent at `verified`; everything else is held and never reaches the model | Tests | `mail.test.ts`; `test_agent_mail_events.py`, `test_mail_tools.py` | Seen 4 Dec: `alex@mail.playdeck.co` is routed to the body. A mail from a sender not on the owner's list was held (DMARC pass, reason `sender`) and the owner's notice went out; a mail from a listed sender arrived as known and reached the agent. One mail sent seconds after the routing rule was made never arrived |
| 85 | Every outgoing mail waits for the owner's yes; it needs `facts`, goes from the agent's own address to one recipient, is sent at most once, and mail text can never approve anything | Tests | `mail.test.ts`; `test_mail_tools.py` | Seen 4 Dec on `alex`: refused with 403 `{"error":"level"}` at `verified`. At `facts` the agent drafted a mail in chat, it waited as an approval, the owner's yes sent it once (`{"status":"done","sent":true}`), and it arrived at the address it was sent to, the agent's own |
| 86 | Each agent gets its own Telegram bot; people ask on Discord with `/ask`; the Slack app answers mentions and direct messages. Only the owner, in a private chat with the agent's Telegram bot, gets an owner's turn; everyone else gets answers from the public card only, with no tools; no channel text approves anything | Tests | `telegram.test.ts`, `discord.test.ts`, `slack.test.ts`; `test_channel_events.py`, `test_agent_channels.py` | Deployed 4 Dec. The manager bot and the Discord and Slack apps do not exist yet: the Telegram, Discord and Slack routes each answered 503 `{"error":"not_configured"}` |
| 87 | Money follows proof: every way money leaves asks for level `facts` first; below it nothing is written, approved, signed or sent | Tests | `test_money_follows_proof.py` | Deployed 4 Dec. Not run on the live agent: it has no account of its own, and none can be made while the vault is stopped |
| 88 | Schedules: up to 20 per agent, once or daily (UTC); a run re-checks the level, never wakes the computer by itself, and leaves a receipt | Tests | `schedules.test.ts`; `test_agent_schedules.py`, `test_agent_events.py` | Seen 4 Dec on `alex`: a one-time schedule for 11:49:27 fired, the agent ran its command at 11:49:42 and the schedule was gone afterwards. A daily schedule and the limit of 20 were not tried live |
| 89 | The remote browser needs `facts`; every click, typing or form submit waits for the owner's yes; sign-ins are done by the owner through a live view; it closes after 10 idle minutes and at once on Stop now, a level drop or off | Tests | `browser.test.ts`; `test_browser_tools.py`, `test_browser_client.py`, `test_agent_browser.py` | Seen 4 Dec on `alex`: refused with 403 `{"error":"level"}` at `verified`. At `facts` it opened https://example.com, returned the page marked untrusted, and closed. No click, typing, live view or idle close was tried live |
| 90 | The sponsor never counts or refuses a revoke on its daily limits, and counts other calls per signed-in caller, not per named sender | Tests | `services/gateway/src/sponsor.ts`; `sponsor.test.ts`; `test_sponsoring.py` | Deployed 4 Dec (gate). No revoke has been sponsored at the public address |
| 91 | Anyone can ask whether one receipt is covered by an anchor on Concordium, with no key: `GET /receipts/<hash>/anchor` on the gate, and the page `/receipt/<hash>` in the app | Tests | `services/gateway/src/app.ts` (`anchoredPublicly`); `gateway.test.ts`; `apps/app/src/app/receipt` | Checked 4 Dec: https://gate.playdeck.co/receipts/0000000000000000000000000000000000000000000000000000000000000000/anchor answered 200 `{"found":false}` for a hash that is no receipt, and https://app.playdeck.co/receipt/0000000000000000000000000000000000000000000000000000000000000000 opens. A real receipt's hash was not tried from outside |
| 92 | The Agent ID bind page: the agent's key signs the `Bind` statement and the holder sends it from their own wallet; Playdeck never connects to that wallet. Off while no ledger is deployed | Tests | `services/api/agent/agentid_bind.py`; `test_agentid_bind.py`; `apps/app/src/app/dashboard/settings/agent-id` | After a ledger is deployed |

## Counts

Rows 74 to 92 (19 rows) are not in the counts below: 74 to 91 are Deployed, no owner yet, and 92 waits for a ledger.

73 rows: 34 Checked, 20 Not checkable without a wallet, 4 Not checkable from outside, 15 In build. Rows 66
and 67 count as Checked for what was opened (the link command's result on chain; the MCP door on the public
lane); each names the part that is still In build. Row 67 was added after the MCP door went live,
and checked at 13:45 IST. Rows 68 and 69 are recorded runs of 14:04 IST, run again at 14:23 IST after the fix for
the defect row 69 found; row 70 is a recorded run of 14:27 IST. Rows 71 to 73 were added on 23 Nov for the verified open lane and its
payment and digest changes, before any of them was checked from outside.
