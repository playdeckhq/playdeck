# S0 results

Run 2026-12-03T01:36:22.849Z, agent `s0-measure-20261203t0135`. Worker host and key are not recorded.

Sizes are MiB of random (incompressible) data, the worst case for the archive. "measured" rows have no pass/fail; "(info)" rows record behaviour for a later decision.

| # | Check | Result | Number | Notes |
|---|---|---|---|---|
| 1 | Request without S0-Key refused | works | HTTP 401 |  |
| 2 | Unknown path refused | works | HTTP 404 |  |
| 3 | Worker reaches api.playdeck.co/health | does not work | no response, 5000 ms | TimeoutError: The operation was aborted due to timeout |
| 4 | Worker reaches the API Worker's /health on the platform's shared Worker domain | does not work | HTTP 404, 16 ms | platform error 1042 |
| 5 | Cold start (start() until first command ran) | measured | 1062 ms | round trip 1807 ms, instance standard-1 |
| 6 | Entrypoint trusted the intercept CA | works | installed |  |
| 7 | Command round trip (`true`, median of 5) | measured | 229 ms | inside the object 13 ms |
| 8 | Time limit stops a command and its children | works | exit 124 after 3017 ms | sleep processes left: 0 |
| 9 | Output capped at 64 KB | works | 65536 of 200000 bytes kept |  |
| 10 | Third concurrent command refused | works | 200,200,429 |  |
| 11 | 50 MiB workspace: save to R2 | measured | 3674 ms | archive 52.4 MB, round trip 3885 ms, writing the file took 452 ms |
| 12 | 50 MiB workspace: stop | works | 1352 ms | no second save needed |
| 13 | 50 MiB workspace: start with restore | measured | 3417 ms | cold start 992 ms, restore 2425 ms of 52.4 MB, round trip 3723 ms |
| 14 | 50 MiB workspace: files identical after restore (sha256) | works |  |  |
| 15 | 200 MiB workspace: save to R2 | measured | 4716 ms | archive 209.7 MB, round trip 5217 ms, writing the file took 1193 ms |
| 16 | 200 MiB workspace: stop | works | 1662 ms | no second save needed |
| 17 | 200 MiB workspace: start with restore | measured | 4358 ms | cold start 1089 ms, restore 3269 ms of 209.7 MB, round trip 4659 ms |
| 18 | 200 MiB workspace: files identical after restore (sha256) | works |  |  |
| 19 | 500 MiB workspace: save to R2 | measured | 6810 ms | archive 524.3 MB, round trip 7251 ms, writing the file took 3140 ms |
| 20 | 500 MiB workspace: stop | works | 1769 ms | no second save needed |
| 21 | 500 MiB workspace: start with restore | measured | 6577 ms | cold start 1016 ms, restore 5561 ms of 524.3 MB, round trip 6848 ms |
| 22 | 500 MiB workspace: files identical after restore (sha256) | works |  |  |
| 23 | packages: npm view works | works | 7.0.0 | vailable! 11.19.0 -> 12.2.3 npm notice Changelog: https://github.com/npm/cli/releases/tag/v12.2.3 npm notice To update run: npm install -g npm@12.2.3 npm notice |
| 24 | packages: git push to GitHub refused | works |  | remote: s0 outbound refused: git push is refused in packages mode fatal: unable to access 'https://github.com/octocat/Hello-World.git/': The requested URL returned error: 403 exit=128 |
| 25 | packages: curl example.com refused | works | HTTP 403 | curl exit 0 |
| 26 | packages: GitHub tarball download works (info) | works | HTTP 200 |  |
| 27 | packages: git clone from GitHub works | works | 7fd1a60b01f9 |  |
| 28 | packages: git fetch from GitHub works | works |  |  |
| 29 | packages: curl http://10.0.0.1 refused | works | HTTP 000 | curl exit 7 |
| 30 | packages: curl a host on the platform's shared Worker domain refused | works | HTTP 403 | curl exit 0 |
| 31 | open: curl example.com works | works | HTTP 200 |  |
| 32 | open: curl http://10.0.0.1 refused | works | HTTP 000 | curl exit 7 |
| 33 | open: curl https://10.0.0.1 refused | works | HTTP 000 | curl exit 7 |
| 34 | open: curl metadata address 169.254.169.254 refused | works | HTTP 403 | curl exit 0 |
| 35 | open: curl our own host on the platform's shared Worker domain refused | works | HTTP 403 | curl exit 0 |
| 36 | open: curl www.binance.com refused (wallet host) | works | HTTP 403 | curl exit 0 |
| 37 | open: curl relay.walletconnect.org refused (wallet host) | works | HTTP 403 | curl exit 0 |
| 38 | Secret added outside: header reaches httpbin.org | works |  | present=1 env_hits=0 pid1_env_hits=0 file_hits=0 |
| 39 | Secret never inside: not in env, startup env or any file | works |  | present=1 env_hits=0 pid1_env_hits=0 file_hits=0 |
| 40 | Secret not added over plain HTTP | works | matches: 0 |  |
| 41 | off: curl example.com refused | works | HTTP 403 | curl exit 0 |
| 42 | off: npm view refused | works | exit 1 | e access to. npm error A complete log of this run can be found in: /root/.npm/_logs/2026-12-03T01_36_20_741Z-debug-0.log |
| 43 | Teardown: computer stopped, archive deleted | works |  | backup 0914837a-633d-4324-be90-71d913e57e41 |

## Idle stop

Not run in this pass: it needs a short idle limit, set only by redeploying. See README, "Idle step". Its results are appended below when run.

## Events stored by the computer (last 20)

```json
[
  {
    "kind": "start",
    "at": 1796261713918,
    "coldStartMs": 1062,
    "restoreMs": null,
    "restoreBytes": null,
    "ca": "installed",
    "totalMs": 1062
  },
  {
    "kind": "save",
    "at": 1796261725317,
    "ms": 3674,
    "bytes": 52430377,
    "reason": "manual",
    "backupId": "6a383db6-b9a6-465a-80eb-fc3598f7a456"
  },
  {
    "kind": "stop",
    "at": 1796261730316,
    "reason": "stop"
  },
  {
    "kind": "start",
    "at": 1796261730543,
    "coldStartMs": 992,
    "restoreMs": 2425,
    "restoreBytes": 52430377,
    "ca": "installed",
    "totalMs": 3417
  },
  {
    "kind": "save",
    "at": 1796261735907,
    "ms": 4716,
    "bytes": 209720399,
    "reason": "manual",
    "backupId": "700b3eb4-2fc3-4e49-8ce2-f8e79a9e8799"
  },
  {
    "kind": "stop",
    "at": 1796261742598,
    "reason": "stop"
  },
  {
    "kind": "start",
    "at": 1796261742792,
    "coldStartMs": 1089,
    "restoreMs": 3269,
    "restoreBytes": 209720399,
    "ca": "installed",
    "totalMs": 4358
  },
  {
    "kind": "save",
    "at": 1796261751155,
    "ms": 6810,
    "bytes": 524300403,
    "reason": "manual",
    "backupId": "0914837a-633d-4324-be90-71d913e57e41"
  },
  {
    "kind": "stop",
    "at": 1796261759982,
    "reason": "stop"
  },
  {
    "kind": "start",
    "at": 1796261760186,
    "coldStartMs": 1016,
    "restoreMs": 5561,
    "restoreBytes": 524300403,
    "ca": "installed",
    "totalMs": 6577
  }
]
```

## Worker reaching the API, run again with the API awake (3 Dec 2026, 07:20 IST)

Rows 3 and 4 above ran while the hosted API container was asleep. Three more calls to `/s0/_/reach` right after the
API had answered once:

| Target | Result |
|---|---|
| `https://api.playdeck.co/health` | 200 in 172, 191 and 194 ms |
| The API Worker's `/health` on the platform's shared Worker domain | 404 with the platform's error 1042 every time (a Worker may not fetch another Worker of the same account at its shared-domain address) |

What this decides for the body Worker: reach the API through a service binding to `persona-api` (no public hop,
no 1042), and give the level check a timeout long enough for the API to wake (it took more than 5 s asleep).
