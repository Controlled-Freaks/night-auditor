#!/usr/bin/env bash
# Start the runner detached in its own process group, with a restart loop.
cd "$(dirname "$0")/.."
RUNS=${NA_RUNS:-runs}
MAIN=${NA_MAIN:-dist/main.js}
if [ -f "$RUNS/runner.pgid" ]; then
  PGID=$(cat "$RUNS/runner.pgid")
  if kill -0 "-$PGID" 2>/dev/null; then
    echo "already running pgid $PGID"
    exit 0
  fi
fi
if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi
if [ -z "${NA_ANTHROPIC_KEY:-}" ] && [ -n "${ANTHROPIC_CREDITS_API_KEY:-}" ]; then
  export NA_ANTHROPIC_KEY="$ANTHROPIC_CREDITS_API_KEY"
fi
mkdir -p "$RUNS"
rm -f "$RUNS/STOP" "$RUNS/HALTED"
# A leftover pgid file means the last runner died without finishing.
if [ -f "$RUNS/runner.pgid" ]; then export NA_BOOT_REASON=restart; fi
nohup perl -e 'setpgrp; exec @ARGV' scripts/run-loop.sh "$RUNS" "$MAIN" "$@" >> "$RUNS/runner.out" 2>&1 < /dev/null &
PGID=$!
# Wait (max 2 s) for perl to become its own group leader.
for _ in $(seq 1 40); do
  kill -0 "-$PGID" 2>/dev/null && break
  sleep 0.05
done
echo "$PGID" > "$RUNS/runner.pgid"
echo "started pgid $PGID"
