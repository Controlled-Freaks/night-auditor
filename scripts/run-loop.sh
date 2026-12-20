#!/usr/bin/env bash
# Restart loop run by start.sh: backoff, halt after 5 non-zero exits within 10 minutes.
# Usage: run-loop.sh <runsDir> <main.js> [args...]
RUNS=$1
MAIN=$2
shift 2
BACKOFF=(${NA_BACKOFF:-5 15 30 60 60})
FAILS=()

halt() {
  echo "$1" > "$RUNS/HALTED"
  printf '{"ts":"%s","kind":"halt","reason":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$RUNS/night-shift.log"
}

while [ ! -e "$RUNS/STOP" ]; do
  node "$MAIN" "$@"
  rc=$?
  [ "$rc" -eq 0 ] && break
  now=$(date +%s)
  KEEP=()
  for t in ${FAILS[@]+"${FAILS[@]}"}; do
    [ $((now - t)) -le 600 ] && KEEP+=("$t")
  done
  FAILS=(${KEEP[@]+"${KEEP[@]}"} "$now")
  n=${#FAILS[@]}
  if [ "$n" -ge 5 ]; then
    halt "$n consecutive non-zero exits within 10 minutes, last exit code $rc"
    break
  fi
  export NA_BOOT_REASON=restart
  sleep "${BACKOFF[$((n - 1))]}"
done
rm -f "$RUNS/runner.pgid"
