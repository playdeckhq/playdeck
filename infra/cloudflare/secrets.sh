#!/bin/sh
# Puts a Worker's secrets in from its file under infra/host/cloudflare, which is never committed.
#
#   infra/cloudflare/secrets.sh api     reads infra/host/cloudflare/api.secrets.env  into persona-api
#   infra/cloudflare/secrets.sh gate    reads infra/host/cloudflare/gate.secrets.env into persona-gate
#
# The file is KEY=VALUE lines, one secret each, with # for comments. It goes to wrangler on a pipe, so no copy of
# it is made anywhere. Run it before the first deploy or whenever a value changes.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
which=${1:?api or gate}
file="$here/../host/cloudflare/$which.secrets.env"
test -f "$file" || { echo "$file is missing" >&2; exit 1; }
# On a pipe wrangler reads JSON only, so the lines are turned into one object first.
python3 -c '
import json, sys
pairs = (line.split("=", 1) for line in sys.stdin.read().splitlines() if line.strip() and not line.startswith("#"))
print(json.dumps({k.strip(): v for k, v in pairs}))
' < "$file" | "$here/node_modules/.bin/wrangler" secret bulk -c "$here/$which/wrangler.jsonc"
