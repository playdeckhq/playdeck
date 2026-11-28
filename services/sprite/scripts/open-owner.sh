#!/bin/sh
# Opens the owner page with the one-time setup code already in it, so there is nothing to copy. The code travels after
# the # of the address, which a browser never sends to a server, and it stops working once there is an owner.
set -eu
NAME="${SPRITE_NAME:-playdeck}"
URL=$(sprite info -s "$NAME" | grep -o 'https://[a-z0-9-]*\.sprites\.app' | head -1)
CODE=$(sprite exec -s "$NAME" --no-stdin -- cat /home/sprite/data/setup-code 2>/dev/null || true)
if command -v open >/dev/null; then OPEN=open; else OPEN=xdg-open; fi
if [ -z "$CODE" ]; then
  "$OPEN" "$URL/owner"
else
  "$OPEN" "$URL/owner#setup=$CODE"
  echo "If the page asks for a code, Fly.io's sign-in dropped it on the way: sign in there, then run this again."
fi
