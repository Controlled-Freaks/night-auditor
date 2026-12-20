#!/usr/bin/env bash
# Stop the runner group and any Tirion groups listed in the pid dir.
cd "$(dirname "$0")/.."
RUNS=${NA_RUNS:-runs}
PIDS=${NA_PID_DIR:-$RUNS/pids}

# TERM the group, wait up to 5 s, then KILL it.
stop_group() {
  local pgid=$1
  kill -TERM "-$pgid" 2>/dev/null || true
  for _ in $(seq 1 50); do
    kill -0 "-$pgid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "-$pgid" 2>/dev/null; then
    kill -KILL "-$pgid" 2>/dev/null || true
    echo "killed pgid $pgid"
  else
    echo "stopped pgid $pgid"
  fi
}

mkdir -p "$RUNS"
touch "$RUNS/STOP"
if [ -f "$RUNS/runner.pgid" ]; then
  stop_group "$(cat "$RUNS/runner.pgid")"
  rm -f "$RUNS/runner.pgid"
fi
for f in "$PIDS"/*.pid; do
  [ -e "$f" ] || continue
  stop_group "$(cat "$f")"
  rm -f "$f"
done
echo "stop requested"
