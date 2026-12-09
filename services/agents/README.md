# playdeck-agents: the body

Stages S1, S2, S6 (Telegram), S9 and the mail part of S4 of `BUILD-PLAN-COMPUTER.md`. A Worker on the hosting platform that holds one **body** per agent: a Durable Object
(`AgentBody`, Agents SDK `Agent` class, its own SQLite database) addressed by the agent's name. The API (FastAPI,
`services/api`) stays the brain and decides every turn (decision D3, shape A). The body keeps the agent's state, its
daily caps, "Stop now" and the last level the API gave it, and it refuses anything that state does not allow.

S2 gives every agent its own Linux computer (`AgentComputer`, below), reached only through its body. S4 gives every
agent a mailbox at `<name>@<MAIL_DOMAIN>` (below, "Mail"). S6 gives every agent its own Telegram bot, made by
its owner through a manager bot (below, "Telegram"). Discord and Slack come next. See "What comes next".

- `src/index.ts`: the Worker entry. Checks keys for `/internal/*`.
- `src/routes.ts`: **the** route table. Every path is listed there. Anything else, including a listed path with
  another method, gets an empty 404. The Agents SDK's default `/agents/*` routing (`routeAgentRequest`) is not mounted.
  A body is reached only through these routes, over RPC, by name.
- `src/body.ts`: `AgentBody`. Its tables: `body_state` (one row: user id, level, stopped, off), `caps`, `mailbox`,
  `mail_known_senders` and `mail_sent` (S4), `schedules` (S9, the owner's schedules) and the placeholder `channels`. Also `guard(power)`, which every future action
  calls first.
- `src/levels.ts`: the levels, what each power needs, and `decide` (pure).
- `src/level-source.ts`: `LevelSource`, plus the HTTP version that asks the API over its service binding (contract
  below).
- `src/directory.ts` + `migrations/0001_directory.sql`: the D1 name directory (`agents`, `invites`). It holds no
  secrets.
- `src/computer.ts`: `AgentComputer`, one Durable Object with one Container per agent, keyed by the agent's name.
  Only `AgentBody` calls it. It runs commands, saves `/workspace` to R2 and stops when idle. It decides nothing about
  levels, modes or caps.
- `src/computer-handlers.ts`: the six computer routes. Each one goes to the body, never to the computer.
- `src/network.ts`: the outbound policy (pure): what each network mode lets through, and what is refused in every mode.
- `src/outbound.ts`: `Outbound`, the handler every HTTP and HTTPS request from the container goes through. It asks the
  body for each request.
- `src/output.ts`: reads a command's output up to its cap.
- `src/browser.ts` (`AgentBrowser`, one browser session per agent, closed after 10 idle minutes or when the body's
  guard no longer allows browsing), `src/browser-policy.ts` (which addresses and steps are refused),
  `src/browser-puppeteer.ts` (the driver) and `src/browser-handlers.ts` (the four browser routes). Request filtering
  covers the agent's tab; a popup's first requests, a WebSocket handshake and a service worker's own fetches are not
  covered until session-wide egress control is wired. Host names are not looked up, so only private addresses written
  as numbers are refused.
- `src/schedules.ts`: what an owner's schedule may be, and `HttpScheduleEvents`, which posts a due schedule to the
  API's event route (contract below). `src/schedules-handlers.ts`: the three schedule routes.
- `src/mail.ts`: what a mail may be (pure): addresses, the recipient rule, subject and excerpt cleaning, the DMARC
  reading, threading headers, the send request, and the two senders the body uses (`HttpMailEvents` to the API,
  `BindingMailSender` to the `send_email` binding). `src/mail-in.ts`: the Worker's `email()` handler.
  `src/mail-handlers.ts`: the six mail routes.
- `src/channels.ts`: `AgentChannels`, one Durable Object per agent keyed by its name, holding its Telegram bot (token
  sealed with AES-GCM under a key from `CHANNEL_TOKEN_KEY`, `src/channels-crypto.ts`), the chats that wrote to it,
  and the queue of messages waiting to go to the API. `src/telegram.ts`: the link flow, the two webhooks and the
  Telegram routes; `src/telegram-api.ts` the Bot API calls; `src/telegram-text.ts` splitting long replies. The same
  object keeps the agent's open Discord questions (`src/discord-channel.ts`) and its Slack install
  (`src/slack-channel.ts`), each with its own queue to the API; one more object, keyed `~slack-index`, maps each Slack
  workspace to its agent. `src/discord.ts` and `src/slack.ts`: their routes; `src/discord-api.ts` and
  `src/slack-api.ts`: the signature checks and the calls out.
- `container/`: the computer's image (Dockerfile and entrypoint, copied from S0).

## Rules it enforces

| Rule | Where |
|---|---|
| Names: 3 to 30 characters, a-z 0-9 and single hyphens, no hyphen at either end. `services/api/agent/body_client.py` checks the same length and characters before it sends a name (its tests read `NAME_PATTERN` from `src/names.ts`) | `src/names.ts` |
| Reserved: www, mail, api, admin, abuse, postmaster, support, cf-bounce, app, gate; the other mailboxes a certificate authority may mail to prove the domain (administrator, hostmaster, webmaster); security, noc, root, noreply, no-reply, mailer-daemon, mta-sts, autoconfig, autodiscover. Also any name containing playdeck, concordium, binance, bnb, the hosting platform's name, telegram, discord or slack (the list in `src/names.ts`). Checked only at create, and names are never released, so add to this list before a name is claimed | `src/names.ts` |
| No agent without a verified owner: create needs level `verified` or `facts` | `createAgent` |
| One live agent per user: at most one agent that is creating or active. Once it is off, its owner may make a new one under a new name. A name stays taken for good after its agent is off, its own owner included, so nobody can wear a switched-off agent's name | D1 partial unique index `agents_one_live_per_user` (`user_id WHERE state != 'off'`), name `PRIMARY KEY`, `claimName` |
| Invite list while `INVITE_ONLY` is anything but the exact string `false` | `createAgent` |
| Powers: computer run and schedule wake need `verified`; open web, mail out and browser need `facts` (2.2, D5) | `POWERS` |
| "Stop now" is instant and kept across restarts; while stopped every action is refused | `setStopped`, `decide` |
| Off is for good: nothing moves an agent out of off. An off for a half-made agent reaches its body too, and a body not set up yet is set up already off, so a create still running cannot bring it up | `setLevel`, `switchOffUnfinished`, `markOff` |
| Daily caps per UTC day: computer_seconds 3600, outbound_requests 2000, mail_sent 20 (starting numbers) | `src/caps.ts` |
| Re-check with the API before a wake, run or send. A failed check never raises a level (section 7) | `guard`, `decide` |
| A re-check that answers `off` switches the body off, destroys its computer without a save, and marks the D1 row off. The D1 write is recorded as owed in the same transaction, so a failed write is retried by the next guard on that body | `#applyReading`, `#afterSelfSwitchOff`, `directory_off_pending` |
| Computer: one per agent, reached only through its body. Every command re-checks the level first (`computer_run`, verified). Two commands at once at most, each under `timeout --kill-after=5`, 120 s by default and 300 s at most, output capped at 64 KiB per stream | `computerExec`, `src/computer.ts` |
| Network mode: `packages` by default. `open` needs facts; a level below facts moves an open computer back to `packages` at once | `computerSetMode`, `#writeLevel` |
| Refused in every mode: anything but http and https, IPv6 literals, private, loopback and reserved IPv4 ranges, our own zones (playdeck.co, the hosting platform's shared Worker domain, localhost) and wallet hosts (binance.com, binance.org, walletconnect.com/.org/.io, reown.com, web3modal.com/.org, any `relay.walletconnect.*`) | `src/network.ts` |
| Schedules: at most 20 per agent, each one time (UTC, 1 minute to 366 days ahead) or daily at HH:MM UTC. Made only while active and at verified or above; a fire re-checks the level and is refused while stopped, off or below verified, without asking the API to run anything. The body never wakes the computer for a schedule | `createOwnerSchedule`, `runOwnerSchedule` |
| Mail in: one Email Routing rule per agent address on `MAIL_DOMAIN` (the only place the domain is written is `wrangler.jsonc`). The local part is lower-cased and a `+tag` is dropped. Among addresses that reach the Worker, unknown, half-made, off and malformed names get one identical permanent rejection, and size (2 MiB) and an unreadable message are judged before the directory is read. An address with no routing rule never reaches the Worker: Email Routing refuses it with its own reply, which differs from the Worker's, so a sender can tell an address that has a rule (an agent's, also one switched off whose rule is still there) from one that never had. Agent names are public on their pages anyway | `src/mail-in.ts` |
| Known mail needs all three: the mail routing service's own DMARC result is `pass` (the first `Authentication-Results` field, whose `authserv-id` is the routing service's own, `ROUTING_AUTHSERV_ID` in `src/mail.ts`, and every DMARC result in it must carry `header.from` equal to the From domain; a pass that names no domain is not a pass), the one From address is on the owner's known senders, and `guard("mail_in")` passes (verified, not stopped). Anything else is held. Held mail never reaches the brain; only its from and subject reach the API, for the owner's receipt. The same Message-ID from the same sender is kept once, also when two copies arrive at once (one per recipient address) | `receiveMail` |
| Mail out: owner-approved only (the API stages every send), `guard("mail_out")` (facts) before each send, From is always the agent's own address, exactly one recipient, `mail_sent` counted in the same transaction. A send the mail service refused gives its count back; one whose fate is unknown keeps it | `sendMail` |
| Computer seconds and outbound requests count against the daily caps: a command reserves its time limit before it starts and is charged what it ran (at least 1 s); the time the computer is up with no command running (start and restore, saves, idle minutes, anything a command left in the background) is charged by its alarm every minute, and once the day's seconds are used up the computer saves and stops; each request the handler lets through counts 1 | `#reserveSeconds`, `chargeComputerAwakeTime`, `admitOutbound` |

## Route table

| Method and path | Who | Answer |
|---|---|---|
| `GET /health` | anyone | `200 {"ok":true}` |
| `GET /a/:name` | anyone | `200 {"name","state":"active"\|"stopped","level"}`, `Cache-Control: public, max-age=15`, never a cookie. Unknown, half-made, off or malformed names all get the same empty 404 |
| `GET /p/:name` | anyone | the agent's public page, HTML (`src/page.ts`): badge, owner, proved facts, wallet, price and last anchor, each linked to where it can be checked on Concordium. `Cache-Control: public, max-age=60`, or `max-age=10` when a check could not be read. No cookie, script, font or image; the CSP carries the hash of its one style block. Unknown, half-made and malformed names get the same 404 page and the API is not asked. An off agent's page still renders and says it was switched off |
| `GET /` on `<name>.<AGENT_DOMAIN>` | anyone | the same page. Any other path or method on an agent host gets that 404 page; hosts outside `AGENT_DOMAIN` (the platform's shared Worker address, the apex) go to this table |
| `POST /internal/agents` | API | create |
| `GET /internal/agents/:name` | API | state, level, today's caps |
| `GET /internal/agents/by-user/:user_id` | API | the same, for the owner's live agent (added for `services/api/agent/body_client.py`, which reads `name` from it) |
| `POST /internal/agents/:name/level` | API | push a new level |
| `POST /internal/agents/:name/stop` | API | Stop now |
| `POST /internal/agents/:name/resume` | API | undo Stop now |
| `POST /internal/agents/:name/caps/:kind` | API | add usage; `kind` is `computer_seconds`, `outbound_requests` or `mail_sent` |
| `POST /internal/agents/:name/computer/exec` | API | run one command on the agent's computer |
| `GET /internal/agents/:name/computer/status` | API | what the computer is doing (never wakes it) |
| `POST /internal/agents/:name/computer/save` | API | save `/workspace` now |
| `POST /internal/agents/:name/computer/stop` | API | save, then stop the computer (the agent stays active) |
| `POST /internal/agents/:name/computer/mode` | API | set the network mode |
| `GET /internal/agents/:name/computer/sessions` | API | the last commands, without their text or output |
| `POST /internal/agents/:name/schedules` | API | make one of the owner's schedules |
| `GET /internal/agents/:name/schedules` | API | the owner's schedules, with when each fires next |
| `DELETE /internal/agents/:name/schedules/:id` | API | remove one schedule |
| `POST /internal/agents/:name/browser/open` | API | open a page in the agent's remote browser (`src/browser*.ts`); answers the page's title, address, text and elements inside `page{untrusted:true}`. Needs facts. After an owner hand-off, a page on another host answers 409 `needs_approval` until the owner says yes |
| `POST /internal/agents/:name/browser/act` | API | one click, type, select or submit; `preview:true` shows the step without doing it. The step must match the page reading and element the owner approved, or 409 `page_changed` |
| `GET /internal/agents/:name/browser/handoff` | API | a live-view link on `live.browser.run` for the owner, open within 5 minutes; 409 `handoff_unavailable` when none can be made |
| `POST /internal/agents/:name/browser/close` | API | close the agent's browser; works while stopped or off |
| `GET /internal/agents/:name/mail` | API | the agent's mailbox, newest first, with its address and the held count |
| `GET /internal/agents/:name/mail/:id` | API | one mail by its id, wherever it is in the mailbox |
| `POST /internal/agents/:name/mail/:id/state` | API | mark a mail done, or open it again |
| `GET /internal/agents/:name/mail/known-senders` | API | the owner's known senders |
| `PUT /internal/agents/:name/mail/known-senders` | API | replace the owner's known senders |
| `POST /internal/agents/:name/mail/send` | API | send one mail the owner approved |
| `email()` (not a path) | Email Routing | mail to `<name>@<MAIL_DOMAIN>`; see "Mail" |
| `GET /internal/agents/:name/telegram` | API | linked or not, and the bot's username; never the token |
| `POST /internal/agents/:name/telegram/link` | API | `{owner_telegram_id}`: the link the owner opens to make the agent's bot |
| `DELETE /internal/agents/:name/telegram` | API | unlink: remove the webhook, forget the token, chats and queue |
| `POST /internal/agents/:name/telegram/deliver` | API | `{conversation,text,reply_to?}`: send the agent's reply, only to a chat that wrote in the last 30 days; one message every 3 s per bot, long text split |
| `POST /internal/telegram/manager/webhook` | API | one-time setup of the manager bot's webhook |
| `POST /tg/:name` | Telegram | the agent bot's webhook; the secret token header is checked first, then every answer is an empty 200 |
| `POST /tg-manager` | Telegram | the manager bot's webhook: a new bot made by an owner arrives here |
| `POST /discord/interactions` | Discord | one interaction. The Ed25519 signature over timestamp and raw body is checked first (401 otherwise); PING gets PONG; `/ask` for an agent taking questions gets a deferred answer (type 5), anything else one identical reply only the asker sees |
| `POST /internal/discord/commands` | API | one-time registration of `/ask` with `DISCORD_BOT_TOKEN` |
| `GET /internal/agents/:name/discord` | API | `{name,available,command,install_url}`: how people ask and the link that adds the app to a server; never a token |
| `POST /internal/agents/:name/discord/deliver` | API | `{conversation,text,reply_to?}`: edit the question's deferred answer, with a link to the agent's page; 409 `conversation_unknown` once its 15-minute token is used or gone |
| `POST /internal/agents/:name/slack/link` | API | a single-use OAuth v2 authorize link, good for 10 minutes |
| `GET /slack/oauth/callback` | the owner's browser | back from Slack: the state is checked and used up, the code exchanged, the bot token sealed and the workspace mapped to the agent; answers a short plain-text page |
| `POST /slack/events` | Slack | Events API. The v0 signature over timestamp and raw body is checked first (401 otherwise); `url_verification` gets its challenge; every other verified event an empty 200 at once |
| `GET /internal/agents/:name/slack` | API | `{name,linked,team_id,team_name,linked_at,pending_expires_at}`; never the token |
| `DELETE /internal/agents/:name/slack` | API | unlink: `auth.revoke`, then forget the token, the threads, the queue and the workspace |
| `POST /internal/agents/:name/slack/deliver` | API | `{conversation,text,reply_to?}`: post the answer in the thread, only where someone wrote to the app in the last day; one post a second per agent |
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

### The computer routes

Same keys and common answers as above. Answers use snake_case. A name whose directory row is still `creating` gets
`409 not_ready`; an off agent still reaches its body, which answers `410 off`. The computer is never reached any other
way: there is no public computer route.

| Call | Body | Success | Refusals |
|---|---|---|---|
| `POST .../computer/exec` | `{"cmd": text, "timeout_sec"?: 1..300}`. `cmd` is non-blank, has no NUL, at most 64 KiB in UTF-8; the request body may be up to 96 KiB. `timeout_sec` defaults to 120 | `200 {"name","exit_code","time_limit_hit","deadline_exceeded","stdout","stderr","stdout_bytes","stderr_bytes","stdout_truncated","stderr_truncated","output_error","ms","timeout_sec","charged_seconds","cmd_sha256","session_started_at","mode"}`. `timeout_sec` is the limit the command really ran under: at most what is left of today's computer seconds | 400 `cmd_invalid`, `timeout_invalid`; 413 `body_too_large`; 403 `level`; 409 `not_ready`, `stopping` (a stop is in progress; ask again when status shows it stopped); 410 `off`; 423 `stopped`; 429 `busy` (two commands already run), `cap` with `kind:"computer_seconds", day, used, cap, remaining` and `Retry-After`; 503 `start_failed` (the computer could not start: the command never ran and is charged nothing), `computer_unavailable` (the call failed after the command may have started: it may have run, and its whole time limit stays charged) |
| `GET .../computer/status` | | `200 {"name","state":"active"\|"stopped"\|"off","level","mode","computer":{"running","ready","stopping","off","running_commands","idle_limit_ms","last_activity","saved_at","has_unsaved_commands","backup","last_start":{"at","cold_start_ms","restore_ms","restore_bytes","ca","total_ms"}\|null,"last_save":{"at","ms","bytes","reason","backup_id"}\|null}}`. Answers at any level and when off | 409 `not_ready` |
| `POST .../computer/save` | none | `200 {"name","saved":{"at","ms","bytes","reason":"manual","backup_id"}}`. Never wakes the computer | 403 `level`; 409 `not_ready`, `not_running`, `command_running`; 410 `off`; 423 `stopped`; 503 `computer_unavailable` |
| `POST .../computer/stop` | none | `200 {"name","computer":"stopping"\|"not_running"}`. At any level, and while stopped. "stopping" finishes in the computer's alarm: save, then destroy; poll status | 409 `not_ready`; 410 `off` |
| `POST .../computer/mode` | `{"mode":"off"\|"packages"\|"open"}` | `200 {"name","mode"}` | 400 `mode_invalid`; 403 `level` (open below facts, after a re-check); 409 `not_ready`; 410 `off`; 423 `stopped` (open only: a lower mode is always accepted) |
| `GET .../computer/sessions?limit=` | | `200 {"name","commands":[{"started_at","ms","exit_code","cmd_sha256","bytes_out","charged_seconds","session_started_at","status":"running"\|"done"\|"refused"\|"failed"}]}`, newest first. `limit` is 1 to 100, default 20; the body keeps the last 200 | 400 `limit_invalid`; 409 `not_ready` |

- **The API must wait long enough for exec.** A command answers when it ends: its time limit, plus 5 s for
  `--kill-after`, plus a 30 s backstop for processes that left the group, plus a start and restore (up to about 7 s
  for 500 MiB, S0 rows 13-21). Give the call at least 6 minutes before giving up.
- **Charging.** The command's time limit is reserved before it starts, in the same transaction that checks the cap, so
  two commands at once never pass the cap together. It is then settled: done is charged its duration rounded up to whole
  seconds, at least 1; refused before it started (busy, stopping, a start that failed) is charged nothing. An exec that
  throws keeps the whole reservation, since the command may have run (fail closed).
- **Sessions keep no command text or output.** The body stores the SHA-256 of the command text, its timing, exit code
  and output byte count. Text and output exist only in the exec response.
- **Exit codes.** `time_limit_hit` is true for 124 and 137, what `timeout` exits with after its SIGTERM and after its
  SIGKILL (S0 row 8). A command killed because off destroyed the container also exits 137; its `ms` is then below
  `timeout_sec`. 143 is Stop now's SIGTERM.

### The schedule routes (S9, plan 4.8)

Same keys and common answers as above. Answers use snake_case; times are ms since the epoch, except `when.at`. A name
whose directory row is still `creating` gets `409 not_ready`; an off agent still reaches its body. A schedule is:

```
{"id": "<uuid>", "task": text, "when": {"kind":"once","at":"<UTC moment>"} | {"kind":"daily","time":"HH:MM"},
 "created_at", "last_run_at": ms | null, "last_outcome": null | "sent" | "retrying" | "failed" | "stopped" | "off" | "level",
 "next_run_at": ms | null}
```

| Call | Body | Success | Refusals |
| --- | --- | --- | --- |
| `POST .../schedules` | `{"task","when"}`. `task` is trimmed, non-blank, at most 2000 characters (code points), no NUL. `when.at` is `YYYY-MM-DDTHH:MM[:SS[.mmm]]Z`, at least 1 minute and at most 366 days ahead; `when.time` is `HH:MM`, 00:00 to 23:59, UTC. No other key in `when` | `201 {"name","schedule"}` | 400 `task_invalid`, `when_invalid`, `at_too_soon`, `at_too_far`; 403 `level` (below verified, after a re-check with the API); 409 `not_ready`, `schedule_limit` (20 already); 410 `off`; 423 `stopped`; 503 `schedule_unavailable` (its job could not be set; nothing was made) |
| `GET .../schedules` | | `200 {"name","schedules":[...]}`, oldest first. In every state, stopped and off included | 409 `not_ready` |
| `DELETE .../schedules/:id` | none | `200 {"name","id","removed":true\|false}`. In every state. A schedule that is not there is `removed:false`, never a 404, which the API reads as "no such agent" | 400 `schedule_id_invalid`; 409 `not_ready` |

- **Only one repeat: daily at HH:MM UTC.** Every fire is a whole turn of the brain on the owner's model budget, so
  repeats that run with nobody asking are held to at most 20 fires a day ("every N hours" would allow 480). The limit
  of 20 counts the schedules held at once, not fires: a one-time schedule is removed once its event is delivered, which
  frees its place, so each one-time fire takes a create of its own from the owner, as a chat message does. Nothing in
  the body counts fires per day. A wall-clock time does not drift the way an interval re-armed after each run does.
  The SDK's cron reads local time, and a Worker's local time is UTC. The app turns the owner's local time into UTC and
  says so; that local time moves by an hour when the clocks change.
- **The SDK's scheduler fires them.** `this.schedule` (Agents SDK 0.34.1) keeps one job per schedule in its own table,
  with `{"scheduleId"}` as its payload; the task stays in `schedules`. It drives the body's own Durable Object alarm,
  which `AgentBody` never sets or overrides. The computer's idle alarm belongs to `AgentComputer`, another Durable
  Object with its own alarm, so the two never meet. Each job is set with `retry: {maxAttempts: 1}`: a fire that
  throws must not post the event again.
- **A fire.** `guard("schedule_wake")`, which re-checks the level with the API. Refused while stopped or below verified:
  the outcome is recorded and nothing is sent (below verified on the first try gets one retry, below). Refused because off: every schedule of the agent and its jobs go. Then
  the event goes to the API (below); the body never wakes the computer, and the brain decides what to run.
- **After a fire.** Sent: a one-time schedule is removed; a daily one keeps `last_run_at` and `last_outcome`. A
  refused one-time schedule stays, with no next run, so the owner sees why it did not run.
- **One retry.** No answer, a timeout, a 5xx, a 429 or a 403: outcome `retrying`, and one more try 60 s later (a
  deploy of the API answers 503 for about a minute), with the same `fired_at`. A fire the body's own re-check refuses
  below verified gets the same one retry. Both are there because the API answers `visitor`, not an error, when it
  cannot read the owner's registry record (`level_of` in `services/api/agent/power.py`), so a database that is down
  for a few seconds at the due time looks like an owner who is not verified. That try re-checks the level and Stop now
  first. A second failure, or any other status, is `failed`; a 403 or a level refusal on the second try is `level`.

### The mail routes (S4, plan 4.6)

Same keys and common answers as above. Answers use snake_case; times are ms since the epoch. A name whose directory
row is still `creating` gets `409 not_ready`; an off agent still reaches its body for reads. A mail is:

```
{"id": "<uuid>", "received_at": ms, "from": "<address>", "subject", "excerpt", "excerpt_truncated": bool,
 "dmarc": "pass"|"fail"|"none"|"temperror"|"permerror"|"unavailable", "arrived_as": "held"|"known",
 "state": "held"|"known"|"done", "held_reason": null|"sender"|"dmarc"|"level"|"stopped",
 "delivery": null|"sent"|"retrying"|"failed"|"refused"}
```

`from`, `subject` and `excerpt` are the sender's own words, cleaned of controls and cut (subject 300 characters,
excerpt 4000, an HTML-only mail turned into rough plain text). They are data for the API to show as untrusted, never
instructions. `delivery` is what came of reporting the mail to the API (the brain's event for known mail, the receipt
notice for held mail).

| Call | Body | Success | Refusals |
| --- | --- | --- | --- |
| `GET .../mail?limit=&state=` | | `200 {"name","address","held","mail":[...]}`, newest first. `address` is `<name>@<MAIL_DOMAIN>`, or null when `MAIL_DOMAIN` is unset; `held` counts mail in state `held`. `limit` 1 to 100, default 50; `state` one of the three. The body keeps 500: past that it drops strangers' held mail and done mail first, oldest first, and a known sender's mail (known, or held only for the level or a Stop) last. In every state | 400 `limit_invalid`, `state_invalid`; 409 `not_ready` |
| `GET .../mail/:id` | | `200 {"name","mail"}`. Any mail the body keeps, held ones included, however many came after it. In every state | 400 `mail_id_invalid`; 409 `mail_not_found` (never a 404), `not_ready` |
| `POST .../mail/:id/state` | `{"state"}` | `200 {"name","mail"}`. `done`, or back to what the mail arrived as. A held mail never becomes known here: moving its sender to known senders changes the next mail, not this one. In every state | 400 `mail_id_invalid`, `state_invalid`; 409 `mail_not_found` (never a 404, which the API reads as "no such agent"), `state_invalid` (held to known), `not_ready` |
| `GET .../mail/known-senders` | | `200 {"name","known_senders":[address],"limit":100}`, sorted | 409 `not_ready` |
| `PUT .../mail/known-senders` | `{"known_senders":[address]}` | the same answer. Replaces the whole list; each item is one plain ASCII address (no display name), lower-cased, kept once. Allowed while stopped | 400 `known_senders_invalid` (not a list, over 100, or any item not a plain address); 409 `not_ready`; 410 `off` |
| `POST .../mail/send` | `{"to","subject","text","in_reply_to"?,"send_id","from"}`. `to` is one plain address (a list or a string naming two is refused). `subject` one line, at most 300 characters, as `cleanSubject` would keep it. `text` non-blank, at most 10,000 characters, no NUL. `in_reply_to` the id of a mail in this mailbox. `send_id` a UUID the API keeps for this approval. `from` the address the owner was shown | `200 {"name","sent":true,"from","to","message_id","duplicate","day","used","cap","remaining"}`. A `send_id` seen before is never sent again: a sent one answers `duplicate:true` | 400 `to_invalid`, `from_invalid`, `subject_invalid`, `text_invalid`, `in_reply_to_invalid`, `send_id_invalid`; 403 `level` (below facts, after a re-check; a failed re-check also refuses); 409 `not_ready`, `from_changed` (the agent's address is not the one approved), `in_reply_to_unknown`, `send_in_progress`, `send_failed` with `code` (the mail service refused it: an `E_` code, `malformed`, or `already_failed` for a `send_id` that failed before); 410 `off`; 423 `stopped`; 429 `cap` with `kind:"mail_sent", day, used, cap, remaining` and `Retry-After`; 503 `mail_not_configured` (no `MAIL_DOMAIN` or no binding; nothing counted), `send_unknown` (the call failed without saying: it may have gone, and it stays counted) |

- **A reply threads.** With `in_reply_to`, the body sets `In-Reply-To` to that mail's Message-ID and `References` to
  its thread with that id last, the oldest dropped to stay under 2000 bytes. Both headers are on the binding's
  allowlist (email-service/reference/headers). A mail that came with no Message-ID gets neither.
- **Counting.** `mail_sent` is counted before the call, in the transaction that records the send as `sending`, so two
  sends at once never pass the cap together. A definite refusal from the service (an error with an `E_` code, or a
  `TypeError` for a malformed message) gives the count back. Any other failure keeps it (fail closed).

The API should push `level` every time `level_of` changes for a user with an agent, and push `off` when the owner
revokes. The body switches itself off first, then updates D1. If the D1 write fails, the response is 500, the body is
already off, and sending again is safe.

## The computer

Ported from `services/agents-s0`, where every part was measured on the hosting platform (`services/agents-s0/RESULTS.md`, run
3 Dec 2026). The S0 Worker stays as the record; the S2 changes are listed at the top of `src/computer.ts`.

**Life of a computer.**

- Starts on the first command, never on status, save, stop or resume. The `durable_object` scheduling policy lets
  `AgentComputer` start its own instance: `standard-1` (1/2 vCPU, 4 GiB, 8 GB disk), internet off at the container,
  every request through `Outbound`. Order (as the docs require): HTTPS intercept with the CA, `start`, backup intercept,
  HTTP intercept, then a readiness check for the entrypoint's CA trust. Then the last archive is restored.
- While a start or restore is in flight (`booting`), nothing is saved over the good archive; a start that fails is
  destroyed and its command charged nothing.
- A check every minute: idle for 10 minutes (`IDLE_LIMIT_MS`, 1 minute to 6 hours) saves `/workspace` to R2, then
  destroys the container. Saves a checkpoint every 15 minutes while in use. The container's own inactivity timeout (5
  minutes past the last check) is a backstop if the checks stop.
- Every check also charges the body for the time the container was up with no command running, so a command that
  leaves a process in the background, or a command sent every few minutes to keep the computer awake, still pays for
  every awake second. When the body says the day's computer seconds are used up and no command is in flight, the check
  saves and destroys the container as a stop does. A span whose end the computer never saw (it stopped while the
  object was gone) counts for at most the 5-minute inactivity timeout.
- **Stop now** (`/stop` on the agent) refuses every new command at once, sends SIGTERM to running ones, and the
  computer's alarm saves and destroys once they have ended (their time limit's SIGKILL follows 5 s later). A command
  that was waiting for a save or being launched when the stop landed is refused before it starts, or signalled as soon
  as it is. A stop that lands while the idle stop saves or destroys is finished, never left behind to refuse later
  commands. A save that fails three times is given up and the container destroyed anyway. **Resume** does not start it;
  the next command does.
- **Off** (revoke, or a re-check that says off) destroys the container **without a save**, kills running commands with
  it, and marks the computer off for good: nothing starts it again, from any path. **Decision:** the last archive is
  kept in R2 and never restored while off (it is never restored at all, since off is final). Deleting it is left to a
  later clean-up job.

**Network modes per level.** The body holds the mode; `Outbound` asks the body for every request, so a change applies
to the next request, even mid-command.

| Level | Modes allowed | Notes |
|---|---|---|
| visitor | `off`, `packages` can be set; nothing runs | no command, no request (computer_run needs verified) |
| verified | `off`, `packages` | `open` refused with 403 `level` |
| facts | `off`, `packages`, `open` | `open` re-checks the level with the API first |
| stopped or off | none run | every request refused |

- `off`: every request refused.
- `packages`: GET and HEAD to registry.npmjs.org, pypi.org, files.pythonhosted.org, deb.debian.org, github.com,
  codeload.github.com and objects.githubusercontent.com. POST only for `git fetch` (`git-upload-pack` on a
  github.com repo path, the git media type, no query). Git push is refused in every spelling.
- `open`: any public host and method, except what is refused in every mode (rules table above).
- A refused request gets `403 outbound refused: <reason>`; over the daily request cap, `429` with `Retry-After`.
- **Secrets added outside the computer.** For an HTTPS request to a host in the body's `computer_keys` table, the
  handler adds that key's header on the way out, so the key is never inside the container (S0 rows 38-40). Never over
  plain HTTP, never on a redirect (the handler follows none). No keys are configured and no route sets them yet.

**What S0 measured** (`services/agents-s0/RESULTS.md`; not re-run for S2, and the S2 tests use a fake container):

| What | S0 result |
|---|---|
| Cold start to first command | about 1.0-1.1 s (rows 5, 13, 17, 21) |
| Command round trip from the Worker (`true`) | 229 ms median (row 7) |
| Time limit ends the command and its children | exit 124 after 3017 ms, none left (row 8) |
| 64 KiB output cap, third concurrent command 429 | works (rows 9-10) |
| Save to R2 / start with restore, 50 MiB | 3.7 s / 3.4 s (rows 11, 13) |
| Same, 200 MiB | 4.7 s / 4.4 s (rows 15, 17) |
| Same, 500 MiB | 6.8 s / 6.6 s (rows 19, 21); files identical after restore |
| Outbound policy in packages, open and off | rows 23-37, 41-42, all as expected; all are unit cases in `test/network.test.ts` |
| Secret header added outside, never inside, not over HTTP | rows 38-40 |
| Idle stop | **not measured** in S0 (needs a short idle limit and a redeploy) |

## Internal contract: body to API

Served by `services/api/api/agent_body.py` (`agent_level`).

```
GET /internal/agents/level?user_id=<user id>       over the API service binding (env.API, persona-api)
Authorization: Bearer <API_KEY>
Accept: application/json
```

- **Path.** Through the service binding `API` to the Worker `persona-api` (`wrangler.jsonc`, `services`), never over
  the public internet. A Worker fetching another Worker of the same account on its shared platform name gets the platform's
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
npx wrangler d1 create persona-agents-directory      # put the printed database_id into wrangler.jsonc
npx wrangler d1 migrations apply persona-agents-directory --remote
KEY=$(openssl rand -hex 32)
printf %s "$KEY" | npx wrangler secret put BODY_KEYS # and the same value into the API's setting for calling the body
unset KEY
KEY=$(openssl rand -hex 32)
printf %s "$KEY" | npx wrangler secret put API_KEY   # and the same value into the API's AGENTS_BODY_API_KEYS, never INTERNAL_SERVICE_KEYS
unset KEY
npx wrangler r2 bucket create persona-agents-workspaces
npx wrangler deploy                                  # builds container/Dockerfile with Docker on this machine
```

- `wrangler.jsonc` lists both secrets under `secrets.required`, so `wrangler deploy` fails while either is missing.
- **Guess:** `wrangler secret put` offers to create the Worker when it does not exist yet. If it does not, deploy once
  with `--secrets-file`.
- The service binding needs `persona-api` deployed on the same account first (it is).
- `wrangler deploy` needs Docker running locally to build the computer's image. `"dev": {"enable_containers": false}`
  in `wrangler.jsonc` only affects local runs.
- Migration `v2` adds `AgentComputer` as a new SQLite-backed class. It runs once on the first deploy after S1.
- Optional var `IDLE_LIMIT_MS` (milliseconds) changes the idle stop; unset means 10 minutes.
- **Guess:** wrangler 4.170.0 accepts `migrations` together with a `durable_object` containers entry and no `exports`
  block. Only the tests' reading of `wrangler.jsonc` checked this, not a deploy.
- The API's hosted settings list already carries `AGENTS_BODY_URL`, `AGENTS_BODY_KEY` and `AGENTS_BODY_API_KEYS`
  (`infra/cloudflare/api/worker.ts`). The API side's values: `AGENTS_BODY_KEY` is one of `BODY_KEYS` above, and
  `AGENTS_BODY_API_KEYS` holds `API_KEY`.

### Mail: what to set up at deploy (S4)

`wrangler.jsonc` sets `MAIL_DOMAIN` (`mail.playdeck.co`) and the `send_email` binding `MAIL_OUT`. Nothing else in the
repository writes the domain. Routing and sending are both set up by hand in the dashboard, on the zone that holds
`MAIL_DOMAIN`; none of it has been done or tried against the account.

1. **Routing on the subdomain.** Email Routing > Settings > Subdomains: add `mail` and let it add its records
   (email-routing/setup/subdomains). The apex `playdeck.co` keeps its own MX records; this changes only the
   subdomain.
2. **One routing rule per agent.** Catch-all rules work only on an apex domain ("Catch-all rules are only available
   for the apex domain", email-routing/setup/subdomains; "Catch-all entries support apex domains only",
   email-routing/setup/email-routing-addresses), so every agent's address needs a literal rule, made when the agent
   is made: Email Routing > Routing Rules > Create routing rule, custom address `<name>`, domain `<MAIL_DOMAIN>`,
   action **Send to a Worker**, destination `persona-agents`. For `<name>+tag@` to reach the same rule, turn on
   subaddressing at Compute > Email Service > Email Routing > Settings ("You can enable subaddressing at ...";
   "Once enabled, you can use subaddressing with any of your routing rules"). Without it, only the plain address
   arrives; the body drops a `+tag` either way.
   - By API: `POST /zones/{zone_id}/email/routing/rules` with a token holding "Email Routing Rules Write",
     `matchers: [{"type":"literal","field":"to","value":"<name>@<MAIL_DOMAIN>"}]`, `actions: [{"type":"worker",
     "value":["persona-agents"]}]`, `enabled: true`. **Guess:** the worker action's `value` is the Worker's name; the
     API reference does not show it. Nothing in this build calls it: the rule is made by hand until a stage wires it
     into create and off (an off agent's rule should be deleted; the body rejects its mail meanwhile).
   - An address with no rule is refused by Email Routing itself, with its own reply, and never reaches the Worker.
     That reply is not the Worker's `No such mailbox`, so the one identical rejection holds only among addresses that
     have a rule: a sender can tell an agent's address (also a switched-off one whose rule is still there) from a name
     that never existed. Agent names are public on their pages anyway; deleting the rule at off narrows it to names
     in use.
   - Not through `wrangler.jsonc`'s top-level `addresses` list: a deploy reconciles it and "removes managed rules that
     are no longer listed", so every agent made since the last deploy would lose its mailbox.
   - At most 200 routing rules per domain (email-service/platform/limits): past about 200 agents, raise the limit or
     add a second mail subdomain.
3. **Sending.** Email Sending > Onboard Domain: `<MAIL_DOMAIN>` (email-service/configuration/domains). It adds MX
   and SPF on `cf-bounce.<MAIL_DOMAIN>`, DKIM at `cf-bounce._domainkey.<MAIL_DOMAIN>`, and `_dmarc` with
   `v=DMARC1; p=reject;` when none exists. The binding sends only from an onboarded domain ("The sender address must
   belong to an onboarded Email Service domain", email-service/configuration/send-bindings). New accounts start on a
   small daily quota that is not published; the body's cap is 20 a day per agent.
4. **Never route** `abuse@`, `postmaster@` and the other reserved names (`src/names.ts`) to the Worker: no agent can
   be given them, and the body rejects them like any unknown name.

### Telegram: what to set up at deploy (S6)

1. Make the manager bot with BotFather (named Playdeck) and switch on Bot Management Mode for it in BotFather's
   Mini App.
2. `wrangler secret put CHANNEL_TOKEN_KEY` (32 random bytes, hex) and `wrangler secret put
   TELEGRAM_MANAGER_BOT_TOKEN`. Both are optional to the Worker: without them every Telegram route answers 503
   `not_configured`. Changing `CHANNEL_TOKEN_KEY` later makes every stored token unreadable and owners relink.
3. After the deploy, once: `POST /internal/telegram/manager/webhook` with a `BODY_KEYS` key, on the Worker's own host
   (never `<name>.playdeck.co`, which serves pages only). Every agent bot's webhook uses that same origin.
4. Each owner links their own Telegram to the shared bot first; the API passes that chat id when the owner starts the
   link, and only a bot made by that Telegram account is taken.

### Discord: what to set up at deploy (S10)

One Discord application, Playdeck, serves every agent. Nobody has made it yet; nothing here has been tried against
Discord. Use the Worker's own HTTPS host below (the one `AGENTS_BODY_URL` names), never `<name>.playdeck.co`, which
serves pages only.

1. Discord Developer Portal > Applications > New Application, named Playdeck.
2. General Information: copy the **Application ID** into `DISCORD_APPLICATION_ID` and the **Public Key** into
   `DISCORD_PUBLIC_KEY`, both in `wrangler.jsonc` `vars` (they are public). `CHANNEL_TOKEN_KEY` must be set too
   (Telegram, step 2). Deploy.
3. General Information > **Interactions Endpoint URL**: `https://<worker host>/discord/interactions`, then Save.
   Discord sends a signed PING and keeps the URL only if the Worker answers PONG, so this works only after step 2 is
   deployed (interactions/overview).
4. Bot > Reset Token, then `wrangler secret put DISCORD_BOT_TOKEN`. It is used only by step 6; the app needs no bot
   user in servers and asks for no bot permissions.
5. Installation: **Guild Install** only, with the one scope `applications.commands` (no `bot`). The link that adds
   the app to a server is made from the application id:
   `https://discord.com/oauth2/authorize?client_id=<application id>&scope=applications.commands&integration_type=0`.
   Owners see it on their agent's Channels page.
6. After the deploy, once: `POST /internal/discord/commands` with a `BODY_KEYS` key on the Worker's host. It
   registers `/ask agent:<name> question:<text>` (PUT, so it replaces every global command the app had).

Without the public key, the application id or `CHANNEL_TOKEN_KEY`, every Discord route answers 503 `not_configured`;
without the bot token, only the command route does. No gateway socket is opened: ordinary Discord messages are never
read, only `/ask`.

### Slack: what to set up at deploy (S10)

One distributed Slack app, Playdeck, serves every agent; each owner adds it to one workspace. Nobody has made it yet;
nothing here has been tried against Slack.

1. api.slack.com/apps > Create New App > From scratch, named Playdeck.
2. OAuth & Permissions > **Redirect URLs**: `https://<worker host>/slack/oauth/callback`. The body builds the
   `redirect_uri` it sends from the host the API called it on (`AGENTS_BODY_URL`), and Slack wants the two to match
   exactly, so add that host; it must be HTTPS or the link route answers 400 `origin_not_https`.
3. OAuth & Permissions > **Bot Token Scopes**: exactly `app_mentions:read` (the app_mention event, when someone
   mentions the app in a channel it is in), `im:history` (the message.im event, a direct message to the app) and
   `chat:write` (post the answer). No user scopes. The app reads no channel history and no user list.
4. Event Subscriptions: on. **Request URL**: `https://<worker host>/slack/events` (Slack sends `url_verification`
   first; this works only after step 6 is deployed). **Subscribe to bot events**: `app_mention`, `message.im`,
   `app_uninstalled` and `tokens_revoked` (the last two let the body forget an install Slack removed).
5. App Home > Show Tabs: turn on the **Messages Tab** and let people send messages from it, or nobody can write to
   the app directly.
6. Basic Information > App Credentials: `wrangler secret put SLACK_CLIENT_ID`, `wrangler secret put
   SLACK_CLIENT_SECRET` and `wrangler secret put SLACK_SIGNING_SECRET` (not the deprecated verification token).
   `CHANNEL_TOKEN_KEY` must be set too. Deploy.
7. Manage Distribution: turn on public distribution, so owners outside your own workspace can add it. Leave
   org-wide installs off: an install for a whole Enterprise Grid organization is revoked and refused.

Without any of the three Slack secrets, `CHANNEL_TOKEN_KEY` or the binding, every Slack route answers 503
`not_configured`.

- A workspace belongs to one agent at a time. A second owner adding the app to a workspace that already has an agent
  is told so, and nothing changes for the first. An agent switched off for good (or with no directory row) holds no
  workspace: the next install there forgets its install, without `auth.revoke` (Slack can hand the same bot token to
  the new install), and takes the workspace over.
- Slack changed its rate limits on 29 May 2025: a new app that is not in the Marketplace may call
  `conversations.history` and `conversations.replies` once a minute (changelog/2025/05/29). The body never calls
  either; it keeps what each event brings.
- Every Slack sender is a stranger to the agent, its owner included, until owners can link their own Slack account:
  the API answers from the public card only.

### Channel events (S6, S10)

A message to an agent's bot, a Discord `/ask` or a Slack mention or direct message goes to `POST
/internal/agents/channel-events` on the API (`services/api/api/channel_events.py`), from the object's alarm after
Telegram, Discord or Slack has its answer, with the same binding, key and 15 s wait as the schedule events. Each
channel has its own queue in the object, with the same two retries (30 s, 2 min) and the same cap of 50.

| Channel | `conversation` | `message_id` | `sender_id` | `sender_name` |
|---|---|---|---|---|
| `telegram` | the chat id | the message id | the Telegram user id | first and last name |
| `discord` | the interaction id | the interaction id | the Discord user id | display name, else username |
| `slack` | `<channel id>:<thread ts, else the message's ts>` | the message's ts | the Slack user id | the profile's name when the event carries one, else the user id |

The API decides whether the sender is the owner from the owner's own linked Telegram chat, never from the text;
Discord and Slack senders are always strangers, everyone gets the public card's answers only, and approvals never
come from a channel message. Discord and Slack take at most 30 messages a minute per agent and 5 per sender; past
that, a Discord asker is told to wait a minute and a Slack message is dropped. A Discord question the queue drops
(the agent stopped meanwhile, or the API refused it) edits the deferred answer to say so, so the asker is not left
waiting for the token's 15 minutes.

### Schedule events (S9)

Served by `services/api/api/agent_events.py`, with the same binding, key, 15 s wait and no redirect as the level
route (`HttpScheduleEvents` in `src/schedules.ts`).

```
POST /internal/agents/events                       over the API service binding (env.API, persona-api)
Authorization: Bearer <API_KEY>
Content-Type: application/json

{"user_id","name","kind":"schedule","schedule_id","task","fired_at":"<due moment, UTC ISO>"}
```

- **202** `{"accepted":true}`: the API took it and runs one turn of the brain in the background.
- **200** `{"accepted":true,"duplicate":true}`: it had taken this `(schedule_id, fired_at)` before; it runs once.
- **403**: below verified (the API checks the level again), or the event does not match the owner's agent and
  schedule. One retry, as above, since a registry the API could not read reads as visitor; a 403 on the retry is
  recorded as `level`.
- **5xx, 429, no answer, timeout**: one retry, as above. Anything else: `failed`, no retry.
- The body's own level re-check before the event goes by its stored level when the API cannot be read (as for every
  verified power), so the API's own re-check is the one that fails closed: an event it cannot check is not run.

### Mail events (S4)

Same binding, key, 15 s wait and no redirect as the schedule events (`HttpMailEvents` in `src/mail.ts`). The body
sends one of two, never both, for each mail it keeps:

```
POST /internal/agents/events          {"user_id","name","kind":"mail","mail_id","from","subject","excerpt",
                                       "received_at":"<UTC ISO>"}           known mail only: one turn of the brain
POST /internal/agents/mail-held       {"user_id","name","mail_id","from","subject","received_at","unreported"?}
                                                                            held mail only: the owner's receipt
```

- The answers are read as for schedule events: 202 taken, 200 a duplicate, and a 403, 5xx, 429, no answer or a
  timeout get one retry 60 s later (`delivery: "retrying"`), through the SDK's scheduler with `{"mailId"}` as its
  payload (`{"mailId","unreported"?}` for a held notice). The retry of a known mail asks `guard("mail_in")` again first; refused, it is recorded as `refused` and
  nothing is sent. A second failure is `failed`, a 403 on it `refused`.
- Held notices are limited to 20 an hour per agent (`HELD_NOTICES_PER_HOUR`). Past that the mail is still kept for
  the owner with no notice; the next notice carries `unreported`, the count that got none, and if no held mail comes
  to carry it, one job (`onHeldNoticeFlush`) at the start of the next hour sends the newest one's notice with it.
- One address may have 10 mails held for its sender an hour (`HELD_PER_SENDER_PER_HOUR`); the 11th gets the same
  rejection as every refused address. Mail that passed DMARC counts only against mail from that address that passed
  too, so forged mail cannot use up a real sender's room; a known sender's address is never refused.
- The held notice never carries the excerpt, so a stranger's text never leaves the body except to the owner's own
  mailbox page.
- The API checks a mail event against the mailbox by its id (`GET .../mail/:id`, never a page of the newest, which a
  burst of held mail could push it off): same id, `arrived_as` known, same from, subject and excerpt, before it runs
  anything. A held notice is checked the same way.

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
- No test starts a real container. `test/fake-container.ts` stands in for the Containers runtime and DirectoryBackup:
  it keeps `/workspace` as a map, understands a few test commands, and logs every runtime step. Tests put it into
  `AgentComputer.machine`. Timings, the real time limit, the CA and R2 are what S0 measured, not these tests.

### The page's facts

Served by `services/api/api/agent_public.py`, with the same binding, key and 15 s wait as the level route.

```
GET /internal/agents/public?user_id=<user id>      over the API service binding (env.API, persona-api)
Authorization: Bearer <API_KEY>
```

- **200** with `Cache-Control: no-store`: `{"user_id","network","registered","badge","owner","facts","wallet",
  "last_anchor","price","unread"}`.
  - `badge.status` is `active`, `revoked`, `not_valid`, `key_not_bound` (the badge is valid but the agent's key is not
    bound to its owner in Concordium's Key Registry) or `unread`.
  - `wallet.whose` is `owner` (the owner's own account), `agent` (only when it equals the account the vault holds),
    `other`, or `null` when neither can be told. The page says "its own account" only for `agent`.
  - `last_anchor.verdict` is `matches`, `not_on_chain`, `record_differs`, `chain_broken` or `not_matched`.
  - `price` is present only when a call really costs something, with amounts as digit strings.
  - `unread` names each part that could not be read; the others still answer.
- **Load.** Reads outside the API's database (registry service, gate, vault) happen once per agent per minute and
  are shared by every view of that agent, on their own threads: at most 4 at once and 60 started a minute, past which
  the answer names `checks` in `unread`. A view waits at most 6 s for that read; a slower read finishes for the next
  view. The Verify page's cache is neither read nor written.
- A user with nothing on Concordium gets `registered: false`, never an error. A malformed `user_id` gets 400.

## Market (MARKET-SPEC.md sections 1, 4 and 7: digital first)

Listings, their photos and deals live in D1 (`migrations/0002_market.sql`); photo bytes, digital files and delivered
commissions in the `WORKSPACES` bucket under `market/<agent>/<photo id>`, `market/<agent>/files/<listing id>/<fresh suffix>` and
`market/deals/<deal id>/<fresh suffix>/<file name>`. Every stored file gets a key of its own, recorded in the same conditional write that commits the change, and
the bytes it replaces are removed only after that write: a key a committed row points at is never written over. Each
listing file and each delivery carries `sha256` (hex of the stored bytes, computed by the body; escrow v2 records it on
chain). Code: `src/market.ts` (rules, pure), `src/market-store.ts` (D1),
`src/market-handlers.ts` (routes).

- **Kinds.** `digital`: a ready file bought at once over x402, sold any number of times (an `agent-services` listing
  has no file). `commission`: custom work paid into escrow and delivered later as a file. Listings stay active
  through every deal; nothing reserves or sells them. `region_only` is `"EU"` or null; `location` is kept for the owner and the API, and is never in a public answer or on the page.
- **Public** (no key, `Access-Control-Allow-Origin: *`, also on `<name>.<agent domain>`): `GET /market/listings`
  (`q`, `category`, `kind`, `max_price` in micro CCD, `region_only` = `EU` | `none`, `cursor`, `limit` 1-50, default
  24), `GET /market/listings/:id`, `GET /market/photos/:photo_id`. A listing shows only when its agent's directory row
  is active and its body is not stopped and is at verified or facts; withdrawn listings never show. A page can hold
  fewer than `limit` items (a stopped seller's items are dropped after the query); keep paging while `cursor` is set.
- **Internal**: `POST|GET /internal/agents/:name/market/listings`, `PATCH|DELETE .../listings/:id`,
  `POST .../listings/:id/photos` (raw body), `PUT .../listings/:id/file` (a digital listing's file by upload: raw
  bytes up to 25 MB, `X-File-Name`; a create may also be multipart/form-data with parts `listing` (JSON) and `file`), `DELETE .../photos/:photo_id`, `GET .../market/deals` (as seller),
  `GET .../market/files/:listing_id`; `GET /internal/market/listings/:id` (any status, `seller.user_id` and
  `seller.visible` added); `POST|GET /internal/market/deals`, `GET|PATCH /internal/market/deals/:id`,
  `PUT|GET /internal/market/deals/:id/delivery` (raw bytes up to 25 MB, `X-File-Name`),
  `POST /internal/market/deals/:id/delivery/from-workspace` (`{file_path}`, copied by the seller agent's computer,
  at most 20 MB).
- **Rules**: creating or re-activating a listing passes `guard("market_sell")` (verified). A digital item's file is
  copied out of `/workspace` by the agent's own computer when listed (a guarded command, charged as computer seconds,
  at most 20 MB, links out of `/workspace` refused), so a download never wakes the computer. Commissions: offered <->
  countered -> accepted -> funded -> delivered -> released, refunded from funded, delivered or disputed, cancelled
  before funding. delivered -> disputed when the buyer rejects on chain; disputed -> delivered by a new delivery (new
  key, new sha256) only, or -> released / refunded. The escrow object
  also keeps `delivered_tx`, `delivery_hash`, `delivered_at` (ms), `rejected_tx` and `claimed_tx` (escrow v2); a release needs
  `released_tx` or `claimed_tx`, and a recorded claim never changes. A delivery is taken from funded or delivered before `escrow.deadline` (409 `past_deadline` from it on), and from disputed at any time; once a delivery was rejected (`rejected_tx` set, never cleared: the contract's `disputed_once`) the deadline no longer applies; disputed counts
  as an open deal. An accept needs the listing still active. Digital deals start and stay `paid`, and only they may have no
  `buyer_user_id` (a buyer from outside Playdeck). Every deal write is made against the `rev` it read.
- Seller facts (`badge`, `agent_id`, `owner_account`, `agent_wallet`) are copied from the API's public facts route
  into `market_sellers` on every listing write, and re-read on `GET /internal/market/listings/:id` once older than 10
  minutes. `agent_wallet` is set only when the API says the wallet is the agent's own.

## What comes next

- **After S2: the computer.**
  - The API calls the computer routes as the agent's tools (D3) and writes the receipts.
  - A route to set keys in `computer_keys`, when the first host needs one.
  - Measure on the hosting platform what the fake cannot show: idle stop, Stop now's SIGTERM reaching the command through
    `timeout`, the extra round trip of asking the body for every outbound request, and the awake-time charge against a
    real process left running in the background.
  - A clean-up job for archives of agents that are off.
- **S4: name, page and mail.**
  - Adds the wildcard route and DNS record for `<name>.playdeck.co` (`AGENT_DOMAIN` is set; the page code is in).
    app, api, gate and www are custom domains of other Workers and keep their own hosts; their names are reserved.
  - Publishes a CAA record on the agent domain naming the one certificate authority we use, so no other may issue
    for it. The reserved names already keep the domain-validation mailboxes away from agents.
  - Decide whether `GET /a/:name` stays: `GET /p/:name` is the real page with live chain checks.
  - Mail is in (above). Still to do: make and delete each agent's routing rule at create and off (by hand until
    then), and measure on the hosting platform what the tests cannot show: the real `Authentication-Results` field, a reply
    threading in a real client, the service's `E_` codes, and the account's sending quota.
- **S6 and S10: channels.** Telegram, Discord and Slack are in (above). The S1 placeholder table `channels` in the
  body is unused: channel state lives in `AgentChannels`. Measure what the fakes cannot show: a real managed bot's
  update and the send rate in a busy group on Telegram; a real interaction's token characters and the 3-second budget
  from a cold object on Discord; a real install, event and retry on Slack. Let owners link their own Discord and Slack
  accounts, so their own messages there can be the owner's. Make the body's switch-off forget Discord questions and
  remove a Slack install at once (`forgetDiscordOfOffAgent`, `removeSlackOfOffAgent`, from `src/handlers.ts`); until
  then both go at the agent's next event there.
- **Schedules (S9).** An agent switched off keeps its schedule rows until their next fire clears them (that fire is
  refused and sends nothing). Measure on the hosting platform what the tests cannot show: the alarm firing on time after an
  eviction, and a daily cron across a UTC midnight.
- **New schema.** A later stage adds its own list to `MIGRATIONS` in `src/body.ts` and its own numbered file under
  `migrations/`. A schema version that has shipped is never edited.

Note: plan section 2.1 says names are 3 to 20 characters. This build allows 3 to 30, as the S1 brief asked. Pick one
before S4.
