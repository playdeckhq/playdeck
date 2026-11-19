#!/bin/sh
# Run a command with an almost empty environment (see docs/LOCAL_DEV.md).
#
#   infra/local/clean-env.sh <command> [args...]
#
# Every service here reads its settings from the process environment before its .env file,
# so a key exported in your shell would be picked up without anyone noticing. This keeps
# only what the tools need to run, and switches off the telemetry of the tools that have any.
set -eu

for tool in node pnpm; do
  command -v "$tool" >/dev/null 2>&1 || { echo "clean-env: $tool is not on PATH (use Node 22 first)" >&2; exit 127; }
done
node_dir=$(dirname "$(command -v node)")
pnpm_dir=$(dirname "$(command -v pnpm)")

exec env -i \
  HOME="$HOME" \
  LANG="${LANG:-en_US.UTF-8}" \
  PATH="$node_dir:$pnpm_dir:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  PYTHONUNBUFFERED=1 \
  NEXT_TELEMETRY_DISABLED=1 \
  SUPABASE_TELEMETRY_DISABLED=1 \
  "$@"
