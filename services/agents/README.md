# playdeck-agents: the body

Stages S1, S2 and S9 of `BUILD-PLAN-COMPUTER.md`. A Cloudflare Worker that holds one **body** per agent: a Durable Object
(`AgentBody`, Agents SDK `Agent` class, its own SQLite database) addressed by the agent's name. The API (FastAPI,
`services/api`) stays the brain and decides every turn (decision D3, shape A). The body keeps the agent's state, its
daily caps, "Stop now" and the last level the API gave it, and it refuses anything that state does not allow.

S2 gives every agent its own Linux computer (`AgentComputer`, below), reached only through its body. There is no mail,
channel or domain yet. See "What comes next".

- `src/index.ts`: the Worker entry. Checks keys for `/internal/*`.
- `src/routes.ts`: **the** route table. Every path is listed there. Anything else, including a listed path with
  another method, gets an empty 404. The Agents SDK's default `/agents/*` routing (`routeAgentRequest`) is not mounted.
  A body is reached only through these routes, over RPC, by name.
- `src/body.ts`: `AgentBody`. Its tables: `body_state` (one row: user id, level, stopped, off), `caps`, `mailbox`,
  `schedules` (S9, the owner's schedules) and the placeholder `channels`. Also `guard(power)`, which every future action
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
- `container/`: the computer's image (Dockerfile and entrypoint, copied from S0).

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
| A re-check that answers `off` switches the body off, destroys its computer without a save, and marks the D1 row off. The D1 write is recorded as owed in the same transaction, so a failed write is retried by the next guard on that body | `#applyReading`, `#afterSelfSwitchOff`, `directory_off_pending` |
| Computer: one per agent, reached only through its body. Every command re-checks the level first (`computer_run`, verified). Two commands at once at most, each under `timeout --kill-after=5`, 120 s by default and 300 s at most, output capped at 64 KiB per stream | `computerExec`, `src/computer.ts` |
| Network mode: `packages` by default. `open` needs facts; a level below facts moves an open computer back to `packages` at once | `computerSetMode`, `#writeLevel` |
| Refused in every mode: anything but http and https, IPv6 literals, private, loopback and reserved IPv4 ranges, our own zones (playdeck.co, workers.dev, localhost) and wallet hosts (binance.com, binance.org, walletconnect.com/.org/.io, reown.com, web3modal.com/.org, any `relay.walletconnect.*`) | `src/network.ts` |
| Schedules: at most 20 per agent, each one time (UTC, 1 minute to 366 days ahead) or daily at HH:MM UTC. Made only while active and at verified or above; a fire re-checks the level and is refused while stopped, off or below verified, without asking the API to run anything. The body never wakes the computer for a schedule | `createOwnerSchedule`, `runOwnerSchedule` |
| Computer seconds and outbound requests count against the daily caps: a command reserves its time limit before it starts and is charged what it ran (at least 1 s); the time the computer is up with no command running (start and restore, saves, idle minutes, anything a command left in the background) is charged by its alarm every minute, and once the day's seconds are used up the computer saves and stops; each request the handler lets through counts 1 | `#reserveSeconds`, `chargeComputerAwakeTime`, `admitOutbound` |

## Route table

| Method and path | Who | Answer |
|---|---|---|
| `GET /health` | anyone | `200 {"ok":true}` |
| `GET /a/:name` | anyone | `200 {"name","state":"active"\|"stopped","level"}`, `Cache-Control: public, max-age=15`, never a cookie. Unknown, half-made, off or malformed names all get the same empty 404 |
| `GET /p/:name` | anyone | the agent's public page, HTML (`src/page.ts`): badge, owner, proved facts, wallet, price and last anchor, each linked to where it can be checked on Concordium. `Cache-Control: public, max-age=60`, or `max-age=10` when a check could not be read. No cookie, script, font or image; the CSP carries the hash of its one style block. Unknown, half-made and malformed names get the same 404 page and the API is not asked. An off agent's page still renders and says it was switched off |
| `GET /` on `<name>.<AGENT_DOMAIN>` | anyone | the same page. Any other path or method on an agent host gets that 404 page; hosts outside `AGENT_DOMAIN` (the workers.dev address, the apex) go to this table |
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

The API should push `level` every time `level_of` changes for a user with an agent, and push `off` when the owner
revokes. The body switches itself off first, then updates D1. If the D1 write fails, the response is 500, the body is
already off, and sending again is safe.

## The computer

Ported from `services/agents-s0`, where every part was measured on Cloudflare (`services/agents-s0/RESULTS.md`, run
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

## What comes next

- **After S2: the computer.**
  - The API calls the computer routes as the agent's tools (D3) and writes the receipts.
  - A route to set keys in `computer_keys`, when the first host needs one.
  - Measure on Cloudflare what the fake cannot show: idle stop, Stop now's SIGTERM reaching the command through
    `timeout`, the extra round trip of asking the body for every outbound request, and the awake-time charge against a
    real process left running in the background.
  - A clean-up job for archives of agents that are off.
- **S4: name, page and mail.**
  - Adds the wildcard route and DNS record for `<name>.playdeck.co` (`AGENT_DOMAIN` is set; the page code is in).
    app, api, gate and www are custom domains of other Workers and keep their own hosts; their names are reserved.
  - Publishes a CAA record on the agent domain naming the one certificate authority we use, so no other may issue
    for it. The reserved names already keep the domain-validation mailboxes away from agents.
  - Decide whether `GET /a/:name` stays: `GET /p/:name` is the real page with live chain checks.
  - Mail in fills `mailbox` (held, known, done).
  - Mail out needs `guard("mail_out")`, the owner's yes, and counts `mail_sent`.
- **S6 and S10: channels.** Add the Telegram, Discord and Slack webhook routes (each with its vendor's check) and fill
  `channels`.
- **Schedules (S9).** An agent switched off keeps its schedule rows until their next fire clears them (that fire is
  refused and sends nothing). Measure on Cloudflare what the tests cannot show: the alarm firing on time after an
  eviction, and a daily cron across a UTC midnight.
- **New schema.** A later stage adds its own list to `MIGRATIONS` in `src/body.ts` and its own numbered file under
  `migrations/`. A schema version that has shipped is never edited.

Note: plan section 2.1 says names are 3 to 20 characters. This build allows 3 to 30, as the S1 brief asked. Pick one
before S4.
