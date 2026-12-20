#!/usr/bin/env bash
# Usage: tirion-wrap.sh <K> <pidDir> -- <tirion args...>
set -euo pipefail
K="$1"
PID_DIR="$2"
shift 2
[ "${1:-}" = "--" ] && shift
mkdir -p "$PID_DIR"
echo $$ > "$PID_DIR/$K.pid"
exec "${TIRION_BIN:-$HOME/.local/bin/tirion}" "$@"
