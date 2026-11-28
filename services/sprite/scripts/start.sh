#!/bin/sh
# A replica of your own, from nothing: signs in to Fly.io if needed, makes the Sprite, starts the replica on it and opens
# its setup page. The address is open to members of your own Fly.io organisation only.
set -eu
cd "$(dirname "$0")"
command -v sprite >/dev/null || { echo "Install the Sprite tool first: https://sprites.dev"; exit 1; }
sprite list >/dev/null 2>&1 || sprite login
./deploy.sh
./open-owner.sh
