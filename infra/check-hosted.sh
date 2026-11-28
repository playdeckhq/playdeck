#!/bin/sh
# Checks of the hosted Playdeck stack that write nothing: one line per check, PASS, FAIL or SKIP.
#
#   infra/check-hosted.sh                  run every check that writes nothing, once
#   infra/check-hosted.sh --after-deploy   for the first minute, retry an answer of 000, 500, 502, 503 or 504
#   infra/check-hosted.sh --json           print the results as JSON instead of lines
#   infra/check-hosted.sh --with-call      also POST {} to the demo persona's A2A address as written, which
#                                          passes the gate and leaves one line in that persona's gate record
#
# Exit code 0 only when every check that ran passes; a skipped check counts neither way. Without --with-call no
# request reaches a gate decision: every request is a GET, except POSTs the gate refuses or answers itself (the
# A2A address with its id spelled two other ways, MCP initialize and tools/list). Nothing signs, pays or signs in.
set -u

GATE="https://gate.playdeck.co"
API="https://api.playdeck.co"
APP="https://app.playdeck.co"
SITE="https://www.playdeck.co"
BADGE_CHECK="https://agent-registry-mcp.concordium.com/v1/check-badge"
PERSONA="d5db3742-7e69-46fb-8b6d-411e4d477efe"
# The card agent 1259 points to on Concordium, and the sha256 of its bytes as pinned on chain (metadata_hash).
REGISTERED_CARD="$SITE/api/concordium/$PERSONA/agent-card.json"
CARD_SHA256="8f7bdd3c96ed4bc6c77e22a7caec67124e3830fabf849b7ed7eaa0efbb21f682"
# Badges from apps/app/src/app/proof/data.ts and apps/console/lib/product.ts. 1277 was switched off on 19 Nov.
BADGE_1259="JyP9YKdMU6vqcwZE7jxPm"
BADGE_1275="JyP9Yd94NWugtwMiURXqT"
BADGE_1276="JyP9YeEYJYQcj4bVZJaFo"
BADGE_1277="JyP9YfL2EZuYZBqD7zKZW"

# Containers swap for about a minute after a deploy, and answer 503 meanwhile.
AFTER_DEPLOY_SECONDS=60
RETRY_PAUSE_SECONDS=5

after_deploy=0
as_json=0
with_call=0
for arg in "$@"; do
  case "$arg" in
    --after-deploy) after_deploy=1 ;;
    --json) as_json=1 ;;
    --with-call) with_call=1 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

work=$(mktemp -d "${TMPDIR:-/tmp}/check-hosted.XXXXXX") || exit 2
trap 'rm -rf "$work"' EXIT INT TERM
body="$work/body"
results="$work/results"
: > "$results"
started=$(date +%s)
code=000

# fetch METHOD URL [JSON]: the answer's body goes to $body and its status to $code (000 when nothing answered).
# A POST sends JSON, {} unless given.
fetch() {
  data=${3:-}
  [ -n "$data" ] || data='{}'
  while :; do
    if [ "$1" = POST ]; then
      code=$(curl -sS -o "$body" -w '%{http_code}' --connect-timeout 10 --max-time 25 -X POST \
        -H 'Content-Type: application/json' --data "$data" "$2" 2>/dev/null) || code=000
    else
      code=$(curl -sS -o "$body" -w '%{http_code}' --connect-timeout 10 --max-time 25 "$2" 2>/dev/null) || code=000
    fi
    [ -n "$code" ] || code=000
    case "$code" in 000|500|502|503|504) ;; *) return 0 ;; esac
    [ "$after_deploy" -eq 1 ] || return 0
    [ $(( $(date +%s) - started )) -lt "$AFTER_DEPLOY_SECONDS" ] || return 0
    sleep "$RETRY_PAUSE_SECONDS"
  done
}

# json EXPRESSION: evaluates a Python expression over the JSON body as `d`; prints it, or nothing on any error.
# The expressions are this script's own literals; an answer is only ever data in `d`, never code.
json() {
  python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], "rb"))
    print(eval(sys.argv[2], {"d": d}))
except Exception:
    pass
' "$body" "$1"
}

sha256_of_body() {
  python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$body"
}

report() {
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$results"
  [ "$as_json" -eq 1 ] || printf '%-4s  %-28s %s\n' "$1" "$2" "$3"
}

pass_if() {
  if [ "$1" = yes ]; then report PASS "$2" "$3"; else report FAIL "$2" "$3"; fi
}

# ── Health ───────────────────────────────────────────────────────────

fetch GET "$GATE/health"
pass_if "$([ "$code" = 200 ] && [ "$(json 'd["status"]')" = ok ] && echo yes)" gate-health "GET /health answered $code"

fetch GET "$API/health"
pass_if "$([ "$code" = 200 ] && [ "$(json 'd["status"]')" = ok ] && echo yes)" api-health "GET /health answered $code"

fetch GET "$API/api/vault/status"
trusted=$(json 'd["trusted"] is True and d["code_matches"] is True')
pass_if "$([ "$code" = 200 ] && [ "$trusted" = True ] && echo yes)" vault-trusted \
  "status $code, trusted and code_matches: ${trusted:-unreadable}"

# ── Agent 1259's card and Concordium's badge checks ──────────────────

fetch GET "$GATE/api/concordium/$PERSONA/agent-card.json"
through_gate=$( [ "$code" = 200 ] && sha256_of_body )
pass_if "$([ "$through_gate" = "$CARD_SHA256" ] && echo yes)" card-through-gate \
  "status $code, sha256 ${through_gate:-none}"

fetch GET "$REGISTERED_CARD"
registered=$( [ "$code" = 200 ] && sha256_of_body )
pass_if "$([ "$registered" = "$CARD_SHA256" ] && echo yes)" card-registered-unchanged \
  "the address on chain answered $code, sha256 ${registered:-none}"

for agent in 1259 1275 1276; do
  # $agent is one of the three literals above, so this only reads BADGE_1259, BADGE_1275 or BADGE_1276.
  eval "badge=\$BADGE_$agent"
  fetch GET "$BADGE_CHECK/$badge?network=testnet"
  valid=$(json 'd["badge_valid"] is True and d["checks"]["hash_matches_on_chain"] is True')
  pass_if "$([ "$code" = 200 ] && [ "$valid" = True ] && echo yes)" "badge-valid-$agent" \
    "Concordium's check: status $code, valid with the card hash on chain: ${valid:-unreadable}"
done

fetch GET "$BADGE_CHECK/$BADGE_1277?network=testnet"
off=$(json 'd["badge_valid"] is False and d["checks"]["status_active"] is False')
pass_if "$([ "$code" = 200 ] && [ "$off" = True ] && echo yes)" badge-off-1277 \
  "Concordium's check: status $code, not valid and not active: ${off:-unreadable}"

# ── The persona's public door ────────────────────────────────────────
# An unsigned POST at the id as written is let through the public lane, and the gate writes that decision to the
# persona's record (app.ts passCall), so it runs only when asked for. The id rule is shown without it by the MCP
# door's initialize below: 200 at the id as written, 404 in capitals.

if [ "$with_call" -eq 1 ]; then
  fetch POST "$GATE/api/persona/$PERSONA/a2a/v1"
  rpc=$(json 'd["jsonrpc"] == "2.0" and isinstance(d["error"]["code"], int)')
  pass_if "$([ "$code" = 200 ] && [ "$rpc" = True ] && echo yes)" door-as-written \
    "POST {} answered $code with a JSON-RPC error: ${rpc:-no}"
else
  report SKIP door-as-written "(leaves a line in the gate's record; run with --with-call)"
fi

# These two are refused by app.ts `gated` (plainPersonaId) with a 404 before passCall: no gate decision is made,
# so no line is written.
capitals=$(printf '%s' "$PERSONA" | tr 'a-f' 'A-F')
fetch POST "$GATE/api/persona/$capitals/a2a/v1"
pass_if "$([ "$code" = 404 ] && echo yes)" door-id-in-capitals "POST {} answered $code"

# The same id with its first character percent-escaped (%64 is "d").
escaped="%64${PERSONA#d}"
fetch POST "$GATE/api/persona/$escaped/a2a/v1"
pass_if "$([ "$code" = 404 ] && echo yes)" door-id-percent-escaped "POST {} answered $code"

# ── The persona's MCP door ───────────────────────────────────────────
# Only initialize and tools/list: mcpdoor.ts answers both itself, and refuses an id in capitals before anything else.
# A tools/call would go through passCall, reach the persona and write a line.

fetch GET "$GATE/mcp/$PERSONA"
pass_if "$([ "$code" = 405 ] && echo yes)" mcp-no-stream "GET answered $code"

initialize='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check-hosted","version":"1"}}}'
fetch POST "$GATE/mcp/$PERSONA" "$initialize"
version=$(json 'd["result"]["protocolVersion"]')
case "$version" in 2025-11-25|2025-06-18|2025-03-26) spoken=yes ;; *) spoken=no ;; esac
pass_if "$([ "$code" = 200 ] && [ "$spoken" = yes ] && echo yes)" mcp-initialize \
  "initialize answered $code, protocolVersion ${version:-none}"

fetch POST "$GATE/mcp/$PERSONA" '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
tools=$(json '",".join(t["name"] for t in d["result"]["tools"])')
pass_if "$([ "$code" = 200 ] && [ "$tools" = ask ] && echo yes)" mcp-one-tool-ask "tools/list answered $code, tools: ${tools:-none}"

fetch POST "$GATE/mcp/$capitals" "$initialize"
pass_if "$([ "$code" = 404 ] && echo yes)" mcp-id-in-capitals "initialize answered $code"

# ── What must not be reachable from outside ──────────────────────────

closed=yes
seen=""
for url in "$GATE/internal/calls/$PERSONA" "$GATE/internal/check/$PERSONA/0" "$GATE/internal/gates/check/decisions" \
           "$API/api/gates/internal/check"; do
  fetch GET "$url"
  seen="$seen $code"
  [ "$code" = 404 ] || closed=no
done
pass_if "$closed" internal-routes-closed "four internal addresses answered:$seen"

fetch GET "$GATE/g/check-hosted-no-such-gate"
message=$(json 'd["message"]')
pass_if "$([ "$code" = 404 ] && [ "$message" = "There is no gate at this address." ] && echo yes)" unknown-gate-404 \
  "status $code, message: ${message:-none}"

refused=yes
seen=""
for path in "/api/budgets/$PERSONA" "/api/budgets/$PERSONA/wallet" "/api/receipts/$PERSONA"; do
  fetch GET "$API$path"
  seen="$seen $code"
  [ "$code" = 401 ] || refused=no
done
pass_if "$refused" sign-in-only-401 "three owner-only reads answered:$seen"

# ── Public pages ─────────────────────────────────────────────────────

for page in "proof /proof" "verify /verify/$PERSONA" "public-card /p/$PERSONA"; do
  fetch GET "$APP${page#* }"
  pass_if "$([ "$code" = 200 ] && echo yes)" "app-${page%% *}" "GET ${page#* } answered $code"
done

fetch GET "$SITE/"
linked=$( [ "$code" = 200 ] && grep -c 'href="https://app.playdeck.co/proof"' "$body" )
pass_if "$([ "${linked:-0}" -gt 0 ] && echo yes)" site-links-to-proof "home answered $code, links to /proof: ${linked:-0}"

# ── The newest receipt anchor, read as /proof reads it ───────────────

fetch GET "$API/api/public/verify/$PERSONA"
receipts='next(c for c in d["checks"] if c["id"] == "receipts")'
anchored=$(json "$receipts[\"status\"] == \"pass\" and $receipts[\"details\"][\"on_chain\"] is True")
transaction=$(json "$receipts[\"details\"][\"transaction\"]")
explorer=$(json "$receipts[\"link\"][\"url\"]")
if [ "$code" = 200 ] && [ "$anchored" = True ] && [ -n "$transaction" ] && [ -n "$explorer" ]; then
  fetch GET "$explorer"
  pass_if "$([ "$code" = 200 ] && grep -q "$transaction" "$body" && echo yes)" receipt-anchor \
    "newest anchor in transaction $transaction; its explorer page answered $code"
else
  report FAIL receipt-anchor "public verify answered $code, anchor on chain: ${anchored:-unreadable}"
fi

# ── Result ───────────────────────────────────────────────────────────

failed=$(grep -c '^FAIL' "$results")
skipped=$(grep -c '^SKIP' "$results")
total=$(( $(wc -l < "$results" | tr -d ' ') - skipped ))
if [ "$as_json" -eq 1 ]; then
  python3 -c '
import json, sys
rows = [line.rstrip("\n").split("\t", 2) for line in open(sys.argv[1], encoding="utf-8")]
checks = [{"name": name, "status": status, "detail": detail} for status, name, detail in rows if status != "SKIP"]
skipped = [name for status, name, _ in rows if status == "SKIP"]
print(json.dumps({"passed": sum(c["status"] == "PASS" for c in checks), "total": len(checks), "ok": all(c["status"] == "PASS" for c in checks), "skipped": skipped, "checks": checks}, indent=1))
' "$results"
else
  echo "$(( total - failed )) of $total checks passed$([ "$skipped" -eq 0 ] || echo ", $skipped skipped")"
fi
[ "$failed" -eq 0 ]
