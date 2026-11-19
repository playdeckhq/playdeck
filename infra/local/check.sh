#!/usr/bin/env bash
# One look at whether everything a demo needs is working on this machine. It changes nothing: it only reads.
#
#   infra/local/check.sh
#
# Each line says what was checked and whether it held. The exit code is the number of checks that failed.
# Run it before recording, and after a restart of any of the services (docs/LOCAL_DEV.md has the commands).
set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT" || exit 99

# The test user's persona (agent 1259) and the agents registered for the demos.
ALEX="3c000ac7-9ca4-493c-8d8e-89cdc5d45b60"
RPC='{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"id":"00000000-0000-4000-8000-000000000000"}}'
failed=0

say() { # say <ok|no> <what was checked> [detail]
    if [ "$1" = ok ]; then printf '  ok   %s\n' "$2"; else printf '  FAIL %s%s\n' "$2" "${3:+  ($3)}"; failed=$((failed + 1)); fi
}
status() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" 2>/dev/null; }
expect() { # expect <wanted status> <what> <curl arguments...>
    local wanted="$1" what="$2" got
    shift 2
    got="$(status "$@")"
    if [ "$got" = "$wanted" ]; then say ok "$what"; else say no "$what" "wanted $wanted, got $got"; fi
}

echo "services"
expect 200 "the app answers on port 3000" http://127.0.0.1:3000/
expect 200 "the API answers on port 8000" http://127.0.0.1:8000/health
expect 200 "the memory service answers on port 8001" http://127.0.0.1:8001/health
expect 200 "the gateway answers on port 8010" http://127.0.0.1:8010/health

echo "the gate"
expect 401 "an unsigned caller is turned away at the gateway" -X POST -H 'Content-Type: application/json' -d "$RPC" "http://127.0.0.1:8010/api/persona/$ALEX/a2a/v1"
expect 401 "the API refuses an agent call that skipped the gateway" -X POST -H 'Content-Type: application/json' -d "$RPC" "http://127.0.0.1:8000/api/persona/$ALEX/a2a/v1"
expect 401 "the gateway's own routes ask for the gate key" "http://127.0.0.1:8010/internal/calls/$ALEX"
expect 401 "nobody's memory is erased without a token" -X DELETE http://127.0.0.1:8001/me

echo "on Concordium testnet"
for agent in 1258 1259 1275 1276; do
    verdict="$(pnpm --silent linkgate verify "$agent" 2>/dev/null | head -1)"
    if [ "$verdict" = "$agent: verified" ]; then say ok "agent $agent is verified"; else say no "agent $agent is verified" "${verdict:-no answer}"; fi
done
linked="$(pnpm --silent linkgate call "http://127.0.0.1:8010/api/persona/$ALEX/a2a/v1" --key "file:$ROOT/infra/local/secrets/testnet-linked-agent.json" --chain eip155:84532 --badge JyP9Yd94NWugtwMiURXqT --data "$RPC" 2>/dev/null | tr '\n' ' ')"
case "$linked" in
    *"plain"*"401"*"with proof"*"200"*) say ok "a linked agent proves itself and reaches the persona" ;;
    *"402"*) say no "a linked agent proves itself and reaches the persona" "the persona has a price set: make calls free again in Settings, Verified owner" ;;
    *) say no "a linked agent proves itself and reaches the persona" "${linked:0:80}" ;;
esac
price="$(curl -s -m 10 "http://127.0.0.1:8000/api/concordium/$ALEX/price")"
if [ "$price" = '{"micro_ccd":null,"pay_to":null}' ]; then say ok "calls to the test persona are free, as the four-caller demo expects"; else say no "calls to the test persona are free, as the four-caller demo expects" "$price"; fi

echo "the record"
# Recomputes the chain of the whole record and reads every anchor back from a Concordium node.
if record="$(cd services/gateway && ../../infra/local/clean-env.sh pnpm --silent verify 2>&1)"; then
    say ok "the gate's record holds, and every anchor is on chain"
else
    say no "the gate's record holds, and every anchor is on chain" "$(printf '%s' "$record" | tail -1 | cut -c1-120)"
fi

echo
if [ "$failed" -eq 0 ]; then echo "everything checked holds"; else echo "$failed check(s) failed"; fi
exit "$failed"
