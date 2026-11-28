#!/bin/sh
# Puts the agent on its Sprite and runs it as a service, so it comes back after a pause. Needs `sprite login` first.
# The URL keeps its default (members of the organisation only); making it public is a separate, deliberate step:
#   sprite config update --url-auth public
set -eu
NAME="${SPRITE_NAME:-playdeck}"
APP=/home/sprite/app
cd "$(dirname "$0")/.."

sprite list | grep -qx "$NAME" || sprite create --skip-console --label playdeck "$NAME"
sprite exec -s "$NAME" --no-stdin -- mkdir -p "$APP"
# A save point first: if the new code does not come up, the whole machine goes back to the one that ran before it.
SAVED=$(sprite exec -s "$NAME" --no-stdin -- sprite-env checkpoints create --comment "Before: deploy" 2>&1 | sed -n 's/.*Checkpoint \(v[0-9][0-9]*\) created.*/\1/p' | head -n 1)
echo "Save point before deploy: ${SAVED:-none}"
DEPLOYED=0
# Whatever stops the deploy part way, a push, a restart or the health check, the machine goes back to the save point.
go_back() {
  [ "$DEPLOYED" = 1 ] && return
  echo "The deploy did not finish." >&2
  if [ -n "$SAVED" ]; then
    echo "Going back to $SAVED." >&2
    sprite exec -s "$NAME" --no-stdin -- sprite-env checkpoints restore "$SAVED" || echo "Going back did not work either: restore $SAVED by hand." >&2
  fi
}
trap go_back EXIT
sprite file push -s "$NAME" -p package.json "$APP/package.json"
sprite file push -s "$NAME" -p -r ./src/ "$APP/src/"
sprite file push -s "$NAME" -p -r ./public/ "$APP/public/"
if sprite exec -s "$NAME" --no-stdin -- sprite-env services get web >/dev/null 2>&1; then
  sprite exec -s "$NAME" --no-stdin -- sprite-env services restart web
else
  sprite exec -s "$NAME" --no-stdin -- sprite-env services create web --cmd node --args src/server.js --dir "$APP" --http-port 8080
fi
# Up to twenty seconds for the server to answer on its own machine.
sprite exec -s "$NAME" --no-stdin -- sh -c 'for i in $(seq 20); do curl -fsS localhost:8080/health && exit 0; sleep 1; done; echo "The new code did not come up." >&2; exit 1'
DEPLOYED=1
