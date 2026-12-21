#!/usr/bin/env bash
# Usage: prove-6h.sh [logfile=runs/night-shift.log] [--from <ISO>]; prints a PASS/FAIL table, exit 0 only if all PASS.
LOG=""
FROM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM=${2:-}; shift 2 || { echo "--from needs a value" >&2; exit 2; } ;;
    *) LOG=$1; shift ;;
  esac
done
LOG=${LOG:-runs/night-shift.log}
[ -r "$LOG" ] || { echo "cannot read $LOG" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "jq is required" >&2; exit 2; }

# Convert ISO ts to epoch inside jq (BSD date safe); non-JSON lines are skipped.
OUT=$(jq -Rrn --arg from "$FROM" '
  def epoch: sub("\\.[0-9]+Z$";"Z") | fromdateiso8601;
  def two: tostring | if length < 2 then "0" + . else . end;
  def hours: (. * 100 | round) as $r | "\(($r / 100) | floor).\(($r % 100) | two)";
  def row($name; $ok; $detail): "| \($name) | \(if $ok then "PASS" else "FAIL" end) | \($detail) |";
  ($from | if . == "" then 0 else epoch end) as $f
  | [inputs | fromjson? | select(type == "object" and (.ts | type) == "string")
     | .e = (.ts | epoch) | select(.e >= $f)] as $L
  | ($L | length) as $n
  | (if $n > 0 then $L[-1].e - $L[0].e else 0 end) as $span
  | [range(1; $n) | {gap: ($L[.].e - $L[. - 1].e), k: $L[.].kind, pk: $L[. - 1].kind, r: $L[.].reason}
     | select(.gap > 120)
     | .ok = ((.k == "boot" and .pk == "signal" and .gap <= 600) or .r == "restart")] as $gaps
  | ($gaps | map(select(.ok)) | length) as $explained
  | ($gaps | map(select(.ok | not))) as $bad
  | ($bad | map(.gap) | max // 0) as $maxbad
  | ([range(1; $n) | $L[.].e - $L[. - 1].e] | max // 0) as $maxall
  | ($L | map(select(.kind == "manual")) | length) as $manual
  | ($L | map(select(.kind == "boot")) | length) as $boots
  | ($L | map(select(.kind == "resume")) | length) as $resumes
  | ($L | map(select(.kind == "night.end")) | length) as $nights
  | "| check | result | detail |",
    "|---|---|---|",
    row("span"; $span >= 21600; "\($span / 3600 | hours) h of 6.00 h required, \($n) lines"),
    row("heartbeat gaps"; ($bad | length) == 0; "max unexplained gap \($maxbad) s (limit 120 s), \($explained) explained"),
    row("max heartbeat gap"; true; "\($maxall) s overall, explained or not"),
    row("manual lines"; $manual == 0; "\($manual) lines of kind manual"),
    row("boots"; true; "\($boots) boot, \($resumes) resume"),
    row("nights"; true; "\($nights) night.end")
' "$LOG") || { echo "failed to analyze $LOG" >&2; exit 2; }

echo "$OUT"
case "$OUT" in
  *"| FAIL |"*) exit 1 ;;
esac
exit 0
