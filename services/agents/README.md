# playdeck-agents: the body

Stage S1 of `BUILD-PLAN-COMPUTER.md`. A Cloudflare Worker that holds one **body** per agent: a Durable Object
(`AgentBody`, Agents SDK `Agent` class, its own SQLite database) addressed by the agent's name. The API (FastAPI,
`services/api`) stays the brain and decides every turn (decision D3, shape A). The body keeps the agent's state, its
daily caps, "Stop now" and the last level the API gave it, and it refuses anything that state does not allow.

S1 has no computer, mail, channels or domain yet. See "What comes next".

- `src/index.ts`: the Worker entry. Checks keys for `/internal/*`.
- `src/routes.ts`: **the** route table. Every path is listed there. Anything else, including a listed path with
  another method, gets an empty 404. The Agents SDK's default `/agents/*` routing (`routeAgentRequest`) is not mounted.
  A body is reached only through these routes, over RPC, by name.
- `src/body.ts`: `AgentBody`. Its tables: `body_state` (one row: user id, level, stopped, off), `caps`, `mailbox`, and
  the placeholders `schedules` and `channels`. Also `guard(power)`, which every future action calls first.
- `src/levels.ts`: the levels, what each power needs, and `decide` (pure).
- `src/level-source.ts`: `LevelSource`, plus the HTTP version that asks the API over its service binding (contract
  below).
- `src/directory.ts` + `migrations/0001_directory.sql`: the D1 name directory (`agents`, `invites`). It holds no
  secrets.

## Rules it enforces

| Rule | Where |
|---|---|
| Names: 3 to 30 characters, a-z 0-9 and single hyphens, no hyphen at either end. `services/api/agent/body_client.py` checks the same length and characters before it sends a name (its tests read `NAME_PATTERN` from `src/names.ts`) | `src/names.ts` |
| Reserved: www, mail, api, admin, abuse, postmaster, support, cf-bounce, app, gate; the other mailboxes a certificate authority may mail to prove the domain (administrator, hostmaster, webmaster); security, noc, root, noreply, no-reply, mailer-daemon, mta-sts, autoconfig, autodiscover. Also any name containing playdeck, concordium, binance, bnb, cloudflare, telegram, discord or slack. Checked only at create, and names are never released, so add to this list before a name is claimed | `src/names.ts` |
| No agent without a verified owner: create needs level `verified` or `facts` | `createAgent` |
| One live agent per user: at most one agent that is creating or active. Once it is off, its owner may make a new one under a new name. A name stays taken for good after its agent is off, its own owner included, so nobody can wear a switched-off agent's name | D1 partial unique index `agents_one_live_per_user` (`user_id WHERE state != 'off'`), name `PRIMARY KEY`, `claimName` |
| Invite list while `INVITE_ONLY` is anything but the exact string `false` | `createAgent` |
| Powers: computer run and schedule wake need `verified`; open web, mail out and browser need `facts` (2.2, D5) | `POWERS` |
| "Stop now" is instant and kept across restarts; while stopped every action is refused | `setStopped`, `decide` |
| Off is for good: nothing moves an agent out of off. An off for a half-made agent reaches its body too, and a body not set up yet is set up already off, so a create still running cannot bring it up | `setLevel`, `switchOffUnfinished`, `markOff` |
| Daily caps per UTC day: computer_seconds 3600, outbound_requests 2000, mail_sent 20 (starting numbers) | `src/caps.ts` |
| Re-check with the API before a wake, run or send. A failed check never raises a level (section 7) | `guard`, `decide` |

## Route table

| Method and path | Who | Answer |
|---|---|---|
| `GET /health` | anyone | `200 {"ok":true}` |
| `GET /a/:name` | anyone | `200 {"name","state":"active"\|"stopped","level"}`, `Cache-Control: public, max-age=15`, never a cookie. Unknown, half-made, off or malformed names all get the same empty 404 |
| `POST /internal/agents` | API | create |
| `GET /internal/agents/:name` | API | state, level, today's caps |
| `GET /internal/agents/by-user/:user_id` | API | the same, for the owner's live agent (added for `services/api/agent/body_client.py`, which reads `name` from it) |
| `POST /internal/agents/:name/level` | API | push a new level |
| `POST /internal/agents/:name/stop` | API | Stop now |
| `POST /internal/agents/:name/resume` | API | undo Stop now |
| `POST /internal/agents/:name/caps/:kind` | API | add usage; `kind` is `computer_seconds`, `outbound_requests` or `mail_sent` |
| `POST /internal/invites` | API | add an invite |
| `DELETE /internal/invites/:user_id` | API | remove an invite (an agent already made stays) |

## Internal contract: API to body

Every `/internal/*` call sends `Authorization: Bearer <key>`, where `<key>` is one of the comma-separated `BODY_KEYS`.
Keys are compared in constant time. Keys shorter than 32 characters are ignored. To rotate, add the new key, move the
API over to it, then remove the old one.

Every route can answer with these:

- `503 {"error":"not_configured"}`: no usable `BODY_KEYS`. Fails closed.
- `401 {"error":"unauthorized"}`: the key is missing or unknown.
- `400 {"error":"invalid_json"}`: the body is not a JSON object.
- `413 {"error":"body_too_large"}`: the body is over 16 KiB.
- `500 {"error":"internal"}`: a server error.
- An empty 404: the path is unknown, or no agent has that name.

Request bodies are JSON. Responses are JSON with `Cache-Control: no-store`.

| Call | Body | Success | Refusals |
|---|---|---|---|
| `POST /internal/agents` | `{"user_id","name","level"}`. Send `user_id` as a lower-case UUID (the form the level route echoes) and `level` exactly as `level_of` returned it | `201 {"name","state":"active","level"}` | 400 `user_id_invalid`, `name_invalid`, `name_reserved`, `level_invalid`; 403 `level_refused` (visitor or off), `not_invited`; 409 `name_taken` (also an off agent's name, whoever asks), `user_has_agent` (with `"name"` of the live agent they have); 503 `body_unavailable` (send the same request again; it carries on) |
| `GET /internal/agents/:name` | | `200 {"name","state":"creating"\|"active"\|"stopped"\|"off","level","stopped","capsDay","caps":{kind:{"used","cap","remaining"}}}`. A half-made agent returns only `name` and `state` | 404 |
| `GET /internal/agents/by-user/:user_id` | | the same answer as above, always with `name`, for that user's live agent (creating or active, stopped included) | 404 (no live agent, which includes a user whose agents are all off, or a malformed id) |
| `POST /internal/agents/:name/level` | `{"level":"visitor"\|"verified"\|"facts"\|"off"}` | `200 {"name","level"}`. Sending `off` again is fine. `off` also works on a half-made agent, with or without a body set up | 400 `level_invalid`; 409 `not_ready` (a half-made agent with no body set up yet, for any level but `off`); 410 `off` |
| `POST /internal/agents/:name/stop`, `/resume` | none | `200 {"name","stopped"}`. Also works on a half-made agent whose body is set up | 409 `not_ready` (a half-made agent with no body set up yet); 410 `off` |
| `POST /internal/agents/:name/caps/:kind` | `{"amount": positive integer}` | `200 {"name","kind","day","used","cap","remaining"}` | 400 `amount_invalid`; 403 `level`; 409 `not_ready`; 410 `off`; 423 `stopped`; 429 `cap` with `day, used, cap, remaining` and `Retry-After` set to the seconds until the next UTC midnight. A refused amount is not counted |
| `POST /internal/invites` | `{"user_id","note"?}` (note up to 200 characters) | `200 {"invited":true}` | 400 `user_id_invalid`, `note_invalid` |
| `DELETE /internal/invites/:user_id` | none | `200 {"removed":true\|false}` | 400 `user_id_invalid` |

The API should push `level` every time `level_of` changes for a user with an agent, and push `off` when the owner
revokes. The body switches itself off first, then updates D1. If the D1 write fails, the response is 500, the body is
already off, and sending again is safe.

## Internal contract: body to API

Served by `services/api/api/agent_body.py` (`agent_level`).

```
GET /internal/agents/level?user_id=<user id>       over the API service binding (env.API, persona-api)
Authorization: Bearer <API_KEY>
Accept: application/json
```

- **Path.** Through the service binding `API` to the Worker `persona-api` (`wrangler.jsonc`, `services`), never over
  the public internet. A Worker fetching another Worker of the same account on its workers.dev name gets Cloudflare
  error 1042 (measured 3 Dec 2026, `services/agents-s0/RESULTS.md`, last section). The URL's host is
  `https://api.internal`: a binding ignores it, and only the path and query matter. `persona-api` passes every path
  to the API container.
- **Auth.** `API_KEY` is the body's own key, good for this one read-only route and nothing else (plan 4.3 and 7).
  - The API keeps it in `AGENTS_BODY_API_KEYS` (comma-separated, for rotation). Only the route's own dependency,
    `api/guards.py` `agents_body`, reads that setting, and it compares keys in constant time.
  - It must **never** go into `INTERNAL_SERVICE_KEYS`. `guards.py` gives every key there, and `SUPABASE_SERVICE_KEY`,
    the one "memory" service identity. `self_or_service` and `current_caller` let that identity act for any user,
    which covers budgets, wallet and badge routes. `guards.py` refuses a body key on those routes even if it were
    listed there by mistake.
  - The route refuses signed-in users and every other service key.
- **200.** `{"user_id": "<the id asked about, as a lower-case UUID>", "level": "visitor" | "verified" | "facts" |
  "off"}` with `Cache-Control: no-store`. The level is `agent.power.current_level(user_id)`: `level_of`, after
  reading the chain again when the stored registry record is over two minutes old. A user with no registry entry
  gets `visitor`.
- **`user_id` is required.** The body refuses an answer that names no user or another user, so a mixed-up reply
  never hands one owner's level to another. The comparison is exact: the API echoes the lower-case form, which is the
  form `body_client.create_agent` sends at create and the body stores.
- **Time.** The body waits 15 seconds (`DEFAULT_TIMEOUT_MS` in `src/level-source.ts`). The hosted API container
  sleeps when idle and took more than 5 s to answer from asleep (same `RESULTS.md` section). The API waits at most
  6 s of that for the chain (`_WAIT_FOR_CHAIN_SECONDS` in `agent/power.py`), leaving the rest for waking and its
  database reads. A check that times out fails closed like any failed read.
- **`off` must mean revoked.** `off` switches the body off for good. Return it only when `level_of` returns `off`. A
  read error must give `visitor` (as `level_of` already does) or a 5xx, never `off`.
- **Failures.** The body counts any of these as a failed read: another status, a redirect (never followed), a
  missing `user_id` or one other than the one asked, a level it does not know, or a timeout. After a failed read:
  - Powers that need facts are refused.
  - Other powers go by the stored level.
  - No level is ever raised.
  - The stored level is not changed.

## Deploy (the lead runs this; nothing here has been run against the account)

```sh
cd services/agents && npm ci
npx wrangler d1 create playdeck-agents-directory     # put the printed database_id into wrangler.jsonc
npx wrangler d1 migrations apply playdeck-agents-directory --remote
KEY=$(openssl rand -hex 32)
printf %s "$KEY" | npx wrangler secret put BODY_KEYS # and the same value into the API's setting for calling the body
unset KEY
KEY=$(openssl rand -hex 32)
printf %s "$KEY" | npx wrangler secret put API_KEY   # and the same value into the API's AGENTS_BODY_API_KEYS, never INTERNAL_SERVICE_KEYS
unset KEY
npx wrangler deploy
```

- `wrangler.jsonc` lists both secrets under `secrets.required`, so `wrangler deploy` fails while either is missing.
- **Guess:** `wrangler secret put` offers to create the Worker when it does not exist yet. If it does not, deploy once
  with `--secrets-file`.
- The service binding needs `persona-api` deployed on the same account first (it is).
- The API's hosted settings list already carries `AGENTS_BODY_URL`, `AGENTS_BODY_KEY` and `AGENTS_BODY_API_KEYS`
  (`infra/cloudflare/api/worker.ts`). The API side's values: `AGENTS_BODY_KEY` is one of `BODY_KEYS` above, and
  `AGENTS_BODY_API_KEYS` holds `API_KEY`.

## Tests

```sh
npm ci
npx tsc --noEmit
npm test
```

- The tests run in workerd with a real Durable Object and a real local D1 (`@cloudflare/vitest-plugin`).
- They use made-up keys from `test/fixtures.ts`.
- The `API` binding leads to `test/fake-api.mjs`, a local Worker named `persona-api` that answers the level route as
  the API does, so no test reaches a network or an account.
- The `Missing required secrets` warning comes from reading `wrangler.jsonc`. The tests bind their own values.

## What comes next

- **S2: the computer.** Adds the `AgentComputer` Durable Object with its Container, the `WORKSPACES` R2 bucket, and
  the `Outbound` handler. Each run calls `guard("computer_run")` and counts `computer_seconds` and
  `outbound_requests`. The open web asks `guard("open_web")`.
- **S4: name, page and mail.**
  - Adds the agent domain and the wildcard route `<name>.<domain>`.
  - Publishes a CAA record on the agent domain naming the one certificate authority we use, so no other may issue
    for it. The reserved names already keep the domain-validation mailboxes away from agents.
  - Adds the real public page with live chain checks, replacing `GET /a/:name`.
  - Mail in fills `mailbox` (held, known, done).
  - Mail out needs `guard("mail_out")`, the owner's yes, and counts `mail_sent`.
- **S6 and S10: channels.** Add the Telegram, Discord and Slack webhook routes (each with its vendor's check) and fill
  `channels`. S9 fills `schedules`, and each wake calls `guard("schedule_wake")`.
- **New schema.** A later stage adds its own list to `MIGRATIONS` in `src/body.ts` and its own numbered file under
  `migrations/`. A schema version that has shipped is never edited.

Note: plan section 2.1 says names are 3 to 20 characters. This build allows 3 to 30, as the S1 brief asked. Pick one
before S4.
