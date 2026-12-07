# S0: one Linux computer per agent

A throwaway Worker that proves the risky hosting-platform parts of plan section 4.4 before S1/S2 build on them.
It is outside the pnpm workspace on purpose (own `package.json`, exact pins, `npm`).

## What it proves

| Part | How |
|---|---|
| Start on demand | `AgentComputer` (a Durable Object, `durable_object` scheduling policy) calls `ctx.container.start()` on the first request |
| Run commands | `exec` runs `bash -lc 'timeout --kill-after=5 <s> bash -lc "$1"'`, at most 300 s, two at once, output capped at 64 KB each |
| Sleep when idle | an alarm every 60 s; after `IDLE_LIMIT_MS` (default 10 min) without a command it saves `/workspace` and destroys the container; a checkpoint save every 15 min while in use; a 5-min inactivity timeout as the backstop |
| Files survive | `/workspace` goes to R2 with `DirectoryBackup` (tar + zstd, SHA-256 checked) and is restored on the next start |
| Outbound control | started with `enableInternet: false`; one catch-all HTTP + HTTPS handler decides by mode: `off`, `packages` (GET/HEAD to npm, PyPI, Debian, GitHub, plus the `git-upload-pack` POST so `git clone` and `git fetch` work from github.com; `git push` is refused), `open` (any public host, push included). Private ranges, IPv6 literals, the platform's shared Worker domain, `*.playdeck.co` and `localhost` are refused in every mode |
| No wallet session | Binance and WalletConnect hosts (`binance.com`, `binance.org`, `walletconnect.com`, `walletconnect.org` and every name under them, `relay.walletconnect.*`) are refused in every mode, `open` included: the BNB Chain rules forbid a wallet session on our server |
| Secrets stay outside | for `https://httpbin.org` only, the handler adds `X-S0-Injected: <S0_INJECT>`; the value never exists in the container's env or files |

Routes, all under `/s0/<agentId>/`, all need header `S0-Key: <S0_KEY>` (401 otherwise, and always 401 while `S0_KEY` is unset or shorter than 32 characters):
`POST start`, `POST exec {cmd, timeoutSec?}`, `GET status`, `POST save`, `POST stop`, `POST mode {mode}`, `POST forget` (teardown: stop without saving, delete the archive and the object's state).

`GET /s0/_/reach` (same key) asks the Worker itself, not a container, to fetch `https://api.playdeck.co/health` and
the API Worker's own `/health` on the platform's shared Worker domain, with a 5 s timeout each, and returns `{url, status, ms, cloudflareError?, error?}`
per URL. A Worker fetching another Worker on the same zone can get the platform's error 1042 (`cloudflareError: 1042`); that
answer is the measurement, not a fault of this Worker.

## Deploy

Docker must be running (Wrangler builds `container/Dockerfile` for `linux/amd64`).

```sh
cd services/agents-s0
npm ci
npx tsc --noEmit
npx wrangler r2 bucket create persona-s0-workspaces     # answer "no" if it offers to edit the config
npx wrangler deploy                                       # every request is refused until S0_KEY is set
umask 077; openssl rand -hex 32 > ~/.persona-s0-key      # kept outside the repo, never printed
npx wrangler secret put S0_KEY < ~/.persona-s0-key
openssl rand -hex 16 | npx wrangler secret put S0_INJECT  # never stored or shown
```

## Measure

```sh
S0_URL=<the Worker's deployed address> S0_KEY="$(cat ~/.persona-s0-key)" node scripts/measure.mjs
```

It uses a fresh agent each run (`S0_AGENT` to choose one), writes `RESULTS.md`, and deletes the agent's archive at the
end (`S0_KEEP=1` keeps it). Expect 10 to 20 minutes, most of it the 500 MiB save and restore.

### Idle step

The idle limit can only be shortened by redeploying, never through a request:

```sh
npx wrangler deploy --var IDLE_LIMIT_MS:120000
S0_URL=... S0_KEY="$(cat ~/.persona-s0-key)" node scripts/measure.mjs --idle   # about 4 minutes, appends to RESULTS.md
npx wrangler deploy                                                                # back to 10 minutes
```

## Tear down

```sh
npx wrangler delete persona-s0          # answer "yes" to deleting the Container application too
npx wrangler containers list             # confirm nothing is left; otherwise: npx wrangler containers delete <id>
npx wrangler containers images list      # optional: delete the image to free registry space
npx wrangler r2 bucket delete persona-s0-workspaces
rm ~/.persona-s0-key
```

If the bucket is not empty (an agent kept with `S0_KEEP=1`, or a save cut off mid-upload), call `POST /s0/<agentId>/forget`
for each kept agent before deleting the Worker, or add a lifecycle rule
(`npx wrangler r2 bucket lifecycle add persona-s0-workspaces purge --expire-days 1 --abort-multipart-days 1`) and delete
the bucket a day later.

The test Worker ran as `playdeck-s0` on 3 Dec 2026 (RESULTS.md) and was deleted the same morning with its container
application and bucket. A new run deploys under `persona-s0`, the prefix the other hosted Workers in the account use.
