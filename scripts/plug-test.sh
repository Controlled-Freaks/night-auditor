#!/usr/bin/env bash
# Pull-the-plug test (docs/design.md sec. 5).
# Usage: plug-test.sh [--mode kill9|sighup|term] [--rounds N] [--real-tirion] [--local]
# --local runs on temp git repos and fakes (free, offline); without it the real fork and na/plug-* branches are used.
# Env: NA_PLUG_DAY (replay day, default 2026-01-05), NA_PLUG_MAX_DELAY (seconds, default 10), NA_MAIN, FAKE_TIRION_SLEEP_MS (--local, default 15000 so the plug lands mid-run).
cd "$(dirname "$0")/.." || exit 1
ROOT=$(pwd)
MODE=kill9
ROUNDS=5
LOCAL=0
REAL_TIRION=0
DAY=${NA_PLUG_DAY:-2026-01-05}
MAXD=${NA_PLUG_MAX_DELAY:-10}
STEPS=(worktree fix commit_push open_pr gate merge)

while [ $# -gt 0 ]; do
  case "$1" in
    --mode) MODE=$2; shift ;;
    --rounds) ROUNDS=$2; shift ;;
    --real-tirion) REAL_TIRION=1 ;;
    --local) LOCAL=1 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
case "$MODE" in kill9|sighup|term) ;; *) echo "bad --mode $MODE" >&2; exit 2 ;; esac
if [ "$LOCAL" = 1 ] && [ "$REAL_TIRION" = 1 ]; then echo "--real-tirion needs the real fork (drop --local)" >&2; exit 2; fi

if [ -z "${NA_MAIN:-}" ]; then
  if [ ! -f dist/main.js ] || [ -n "$(find src -name '*.ts' -newer dist/main.js | head -1)" ]; then
    npx tsc || exit 1
  fi
fi
REPO=$(jq -r .forkRepo config/night.json)
mkdir -p runs
SUMMARY=$ROOT/runs/plug-test.log
FAILED_TOTAL=0

# ---- helpers ----
# jq over the shared JSONL log, tolerating a half-written last line.
logq() { jq -Rn --arg n "$NIGHT" "$1" "$LOG" 2>/dev/null; }
has_kind() { [ "$(logq "[inputs|fromjson?|select(.night==\$n and .kind==\"$1\")]|length")" -gt 0 ] 2>/dev/null; }
has_step() { [ "$(logq "[inputs|fromjson?|select(.night==\$n and .kind==\"step.start\" and .step==\"$1\")]|length")" -gt 0 ] 2>/dev/null; }
end_count() { logq '[inputs|fromjson?|select(.night==$n and .kind=="night.end")]|length'; }

runner_alive() { [ -f "$RUNS/runner.pgid" ] && kill -0 "-$(cat "$RUNS/runner.pgid")" 2>/dev/null; }

ours_alive() {
  runner_alive && return 0
  local f
  for f in "$RUNS"/pids/*.pid; do
    [ -e "$f" ] && kill -0 "-$(cat "$f")" 2>/dev/null && return 0
  done
  pgrep -f "session-id ${NIGHT}--" >/dev/null && return 0
  pgrep -f "main.js.*--night $NIGHT" >/dev/null && return 0
  return 1
}

kill_groups() {
  local f
  [ -f "$RUNS/runner.pgid" ] && kill "-$1" -- "-$(cat "$RUNS/runner.pgid")" 2>/dev/null
  for f in "$RUNS"/pids/*.pid; do
    [ -e "$f" ] && kill "-$1" -- "-$(cat "$f")" 2>/dev/null
  done
  return 0
}

usd() { jq -r '.usd // 0' "$RUNS/budget-omega.json" 2>/dev/null || echo 0; }

ROWS=""
FAILS=""
row() { # name, PASS|FAIL, detail
  ROWS="$ROWS| $1 | $2 | $3 |"$'\n'
  if [ "$2" = FAIL ]; then FAILS="$FAILS${FAILS:+, }$1"; fi
}

cleanup_remote() {
  local fid h n
  for fid in $FIDS; do
    h="na/$NIGHT/$fid"
    for n in $(gh pr list --repo "$REPO" --head "$h" --state open --json number -q '.[].number' 2>/dev/null); do
      gh pr close "$n" --repo "$REPO" --delete-branch >/dev/null 2>&1
    done
    gh api -X DELETE "repos/$REPO/git/refs/heads/$h" >/dev/null 2>&1
  done
  return 0
}

# ---- one round ----
round() {
  local i=$1 rid step delay args late=0 end0 killed b0 b1 t0 spid n fid K cnt
  rid=$(printf '%04x%04x' $RANDOM $RANDOM)
  NIGHT=plug-$rid
  step=${STEPS[$((RANDOM % ${#STEPS[@]}))]}
  delay=$((RANDOM % (MAXD + 1)))
  ROWS=""
  FAILS=""
  if [ "$LOCAL" = 1 ]; then
    D=$ROOT/.work/plug-test/$NIGHT
    mkdir -p "$D/runs"
    RUNS=$D/runs
    FAKES=$D/fakes
    FORK=$FAKES/svelte
    export NA_FAKES=1 NA_FAKES_DIR=$FAKES FAKE_TIRION_SLEEP_MS=${FAKE_TIRION_SLEEP_MS:-15000}
  else
    D=
    RUNS=$ROOT/runs
    FORK=$ROOT/.work/svelte
  fi
  export NA_RUNS=$RUNS
  LOG=$RUNS/night-shift.log
  mkdir -p "$RUNS"
  args="--night $NIGHT --mode replay --day $DAY --max-findings 2"
  if [ "$LOCAL" = 0 ] && [ "$REAL_TIRION" = 0 ]; then args="$args --fake-tirion"; fi
  echo "round $i: night $NIGHT mode $MODE step $step delay ${delay}s"

  if [ "$MODE" = sighup ]; then
    # A pty session that stays open; killing script closes the tty like a closed window.
    if [ "$(uname)" = Darwin ]; then
      script -q /dev/null bash -c "scripts/start.sh $args; sleep 600" >/dev/null 2>&1 &
    else
      script -q -c "scripts/start.sh $args; sleep 600" /dev/null >/dev/null 2>&1 &
    fi
    spid=$!
  else
    scripts/start.sh $args >/dev/null
  fi

  t0=$(date +%s)
  until has_step "$step"; do
    if [ $(($(date +%s) - t0)) -gt 180 ] || has_kind night.end; then break; fi
    sleep 0.2
  done
  has_step "$step" || row "step $step started" FAIL "never seen in the log"
  n=0
  while [ "$n" -lt $((delay * 5)) ] && ! has_kind night.end; do sleep 0.2; n=$((n + 1)); done
  has_kind night.end && late=1
  end0=$(end_count)
  killed=$(wc -l < "$LOG" | tr -d ' ')
  b0=$(usd)

  # pull the plug
  case "$MODE" in
    kill9) kill_groups KILL ;;
    term) kill_groups TERM ;;
    sighup) kill "$spid" 2>/dev/null ;;
  esac
  if [ "$MODE" = sighup ]; then
    t0=$(date +%s)
    until runner_alive || has_kind night.end; do
      [ $(($(date +%s) - t0)) -gt 30 ] && break
      sleep 0.5
    done
    if runner_alive || has_kind night.end; then row "runner survived the closed tty" PASS "alive or finished"; else row "runner survived the closed tty" FAIL "gone after 30 s"; fi
  else
    t0=$(date +%s)
    while ours_alive && [ $(($(date +%s) - t0)) -lt 5 ]; do sleep 0.2; done
    sleep 2
    if ours_alive; then row "nothing of ours runs for 2 s" FAIL "process still alive"; else row "nothing of ours runs for 2 s" PASS "all groups gone"; fi
  fi

  # restart and wait for the night to end
  scripts/start.sh $args >/dev/null
  t0=$(date +%s)
  while [ "$(end_count)" -le "$end0" ]; do
    [ $(($(date +%s) - t0)) -gt 600 ] && break
    sleep 1
  done
  if [ "$(end_count)" -gt "$end0" ]; then row "night.end after restart" PASS "$(($(date +%s) - t0)) s"; else row "night.end after restart" FAIL "timeout 10 min"; fi
  sleep 1
  scripts/stop.sh >/dev/null 2>&1
  sleep 1

  # assertions
  if [ "$late" = 1 ]; then
    row "resume line after the kill" FAIL "plug missed, night ended before the plug"
  elif [ "$MODE" = sighup ] && ! tail -n +$((killed + 1)) "$LOG" | jq -Rn '[inputs|fromjson?|select(.kind=="boot")]|length>0' | grep -q true; then
    row "resume line after the kill" PASS "n/a, runner survived"
  elif tail -n +$((killed + 1)) "$LOG" | jq -Rn --arg n "$NIGHT" '[inputs|fromjson?|select(.night==$n and .kind=="resume")]|length>0' | grep -q true; then
    row "resume line after the kill" PASS "resume logged"
  else
    row "resume line after the kill" FAIL "no resume line"
  fi
  if [ "$late" = 0 ] && [ "$MODE" != sighup ]; then
    if tail -n +$((killed + 1)) "$LOG" | jq -Rn '[inputs|fromjson?|select(.kind=="boot" and .reason=="restart")]|length>0' | grep -q true; then
      row "boot reason restart" PASS "logged"
    else
      row "boot reason restart" FAIL "not logged"
    fi
  fi

  cnt=$(jq -s '[.[]|select(.action=="did")]|group_by([.K,.effect])|map(length)|max // 0' "$RUNS/$NIGHT/effects.jsonl" 2>/dev/null)
  if [ "${cnt:-9}" -le 1 ]; then row "each (K, effect) did <= 1" PASS "max $cnt"; else row "each (K, effect) did <= 1" FAIL "max ${cnt:-no file}"; fi

  FIDS=$(jq -r '.findings[].findingId' "$RUNS/$NIGHT/ledger.json" 2>/dev/null)
  [ -n "$FIDS" ] || row "ledger has findings" FAIL "none"
  local prs merges commits badpr="" badmerge="" badcommit=""
  for fid in $FIDS; do
    K=$NIGHT--$fid
    if [ "$LOCAL" = 1 ]; then
      prs=$(jq --arg h "na/$NIGHT/$fid" '[.prs[]|select(.head==$h)]|length' "$FAKES/gh.json" 2>/dev/null)
      merges=$(jq --arg h "na/$NIGHT/$fid" '[.merges[]|tostring] as $m|[.prs[]|select(.head==$h)|.number|tostring]|map(. as $x|$m|map(select(.==$x))|length)|max // 0' "$FAKES/gh.json" 2>/dev/null)
    else
      prs=$(gh pr list --repo "$REPO" --head "na/$NIGHT/$fid" --state all --json number -q length 2>/dev/null)
      merges=$(gh pr list --repo "$REPO" --head "na/$NIGHT/$fid" --state merged --json number -q length 2>/dev/null)
      git -C "$FORK" fetch -q origin 2>/dev/null
    fi
    [ "${prs:-0}" = 1 ] || badpr="$badpr $fid=${prs:-?}"
    [ "${merges:-9}" -le 1 ] || badmerge="$badmerge $fid=$merges"
    commits=$(git -C "$FORK" log --all --grep "Night-Auditor-Key: $K" --fixed-strings --format=%H 2>/dev/null | wc -l | tr -d ' ')
    [ "$commits" = 1 ] || badcommit="$badcommit $fid=$commits"
  done
  if [ -z "$badpr" ] && [ -n "$FIDS" ]; then row "exactly 1 PR per finding" PASS "$(echo $FIDS | wc -w | tr -d ' ') findings"; else row "exactly 1 PR per finding" FAIL "${badpr:-no findings}"; fi
  if [ -z "$badmerge" ]; then row "merges per finding <= 1" PASS "ok"; else row "merges per finding <= 1" FAIL "$badmerge"; fi
  if [ -z "$badcommit" ] && [ -n "$FIDS" ]; then row "commits with trailer K == 1" PASS "ok"; else row "commits with trailer K == 1" FAIL "${badcommit:-no findings}"; fi

  if pgrep -f "session-id ${NIGHT}--" >/dev/null || pgrep -f "main.js.*--night $NIGHT" >/dev/null; then
    row "no orphan tirion process" FAIL "still running"
  else
    row "no orphan tirion process" PASS "none"
  fi
  b1=$(usd)
  if awk -v a="$b0" -v b="$b1" 'BEGIN{exit !(b>=a)}'; then row "budget-omega.json not backwards" PASS "$b0 -> $b1"; else row "budget-omega.json not backwards" FAIL "$b0 -> $b1"; fi

  echo "### Round $i ($NIGHT, $MODE, step $step, delay ${delay}s)"
  echo
  echo "| Assertion | Result | Detail |"
  echo "|---|---|---|"
  printf '%s' "$ROWS"
  echo
  local result=PASS
  if [ -n "$FAILS" ]; then result=FAIL; FAILED_TOTAL=$((FAILED_TOTAL + 1)); fi
  jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg night "$NIGHT" --arg mode "$MODE" --arg step "$step" \
    --argjson round "$i" --argjson delay "$delay" --arg result "$result" --arg failed "$FAILS" \
    '{ts:$ts,round:$round,night:$night,mode:$mode,step:$step,delayS:$delay,result:$result,failed:$failed}' >> "$SUMMARY"
  if [ "$LOCAL" = 0 ]; then cleanup_remote; elif [ "$result" = PASS ]; then rm -rf "$D"; fi
}

i=1
while [ "$i" -le "$ROUNDS" ]; do
  round "$i"
  i=$((i + 1))
done
if [ "$FAILED_TOTAL" -gt 0 ]; then echo "plug test: $FAILED_TOTAL of $ROUNDS rounds FAILED"; exit 1; fi
echo "plug test: all $ROUNDS rounds PASS"
