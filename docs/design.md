# 01 - Night Auditor runtime design

Status: design only (15 Dec 2026). No project code before 17 Dec; snippets are illustrative and will be written by Tirion.
Verified against: `@future-agi/omega-core@1.2.0` tarball (dist `.d.ts`/`.js`), Omega source at `d8dd4cd` (15 Dec), `tirion 0.3.0.977 --help`.
`[V]` = checked in source/help. `[U]` = unverified, prove on 17 Dec (list at the end).
Packages: only `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`. Never install or import anything from the `@omega` scope (the docs' in-repo name).

## 1. Workflow graph for one night

One night = one Omega workflow run `night` (id `nightId`, e.g. `n-2026-12-20` live or `r-2026-11-03` replay). Each selected finding runs as a child workflow `finding` through a `mapStep` with `maxConcurrency: 1`. Graphs must be acyclic `[V]`, so the "back to Fixer once" loop is unrolled into `refix` / `gate2`.

```
night:   input -> intake -> wait_baseline -> fetch_findings -> auditor -> save_ledger
               -> findings (mapStep over ledger.selected, maxConcurrency 1, child = finding)
               -> reporter (defer) -> publish_report -> final

finding: input -> worktree -> fix -> commit_push -> local_checks -> verifier
               -> [branch verdict=reject] refuse -> final
               -> [branch verdict=pass]   open_pr -> gate
                     -> [green] merge -> final
                     -> [red]   refix -> commit_push2 -> gate2 -> [green] merge2 | [red] needs_you -> final
```

| Step | Omega kind | Who does it | Model | Effect? |
|---|---|---|---|---|
| intake | `toolStep` | sync fork `upstream-day` from upstream at the day's SHA, open in-fork PR `upstream-day/<day> -> audit-baseline/<day>` | none | yes (push, PR) |
| wait_baseline | `toolStep` (readOnly) | poll Sonar PR analysis of the baseline PR | none | no |
| fetch_findings | `toolStep` (readOnly) | Sonar Web API / MCP: new-code issues, coverage gaps, duplications for that PR | none | no |
| auditor | `agentStep` | rank by severity x fix-confidence x blast radius, pick <= N, emit JSON ledger (structured output) | Haiku 5.5 | no |
| save_ledger | `toolStep` | write `runs/<night>/ledger.json` (tmp + rename) | none | local only |
| worktree | `toolStep` | `git worktree` per finding | none | local |
| fix / refix | `toolStep` wrapping `SubagentSupervisor` | **Tirion headless**, the only writer; Vortex on | Tirion's own (Sonnet 5.5 build, Haiku utility) | yes (Tirion session, file edits) |
| commit_push(2) | `toolStep` | commit with key trailer, push branch | none | yes |
| local_checks | `toolStep` | install once, vitest, new tests x`rerunCount`, Stryker `--mutate` on changed lines (`config/night.json` `checks`) | none | local |
| verifier | `agentStep` | adversarial: diff vs claim, test evidence; read-only tools only; never sees Tirion's reasoning | Opus 5.5 | no |
| open_pr | `toolStep` | `gh pr create` fix branch -> `audit/<night>` bundle branch | none | yes |
| gate / gate2 | `toolStep` (readOnly) | wait for the Actions scan on head SHA, read PR quality gate | none | no |
| merge(2) | `toolStep` | `gh pr merge` into the night bundle only when green | none | yes |
| refuse / needs_you | `toolStep` | append to ledger + "Needs you" list | none | local |
| reporter | `agentStep`, `defer: true` | morning report from ledger + log; every claim cites a diff/log line | Haiku 5.5 | no |
| publish_report | `toolStep` | write `reports/<date>.html`, send one ntfy/Slack line | none | yes (message) |

CLI subagent: Tirion is the only CLI subagent. Omega has no subagent node kind `[V]` (kinds: input, decision, agent, tool, approval, wait, output, workflow, map), so the `fix` toolStep's tool calls `SubagentSupervisor.start` + `.wait` (recipe 52).

**State carried** (keep checkpoints small; big artifacts live on disk, state holds paths):
- Run input: `{ nightId, mode: "live"|"replay", day, upstreamSha, baselineSha, repo: "Controlled-Freaks/svelte", maxFindings, deadlineIso }`.
- `nodes.intake.content`: `{ baselinePr, headSha }`. `nodes.auditor.content`: `{ selected: [{ findingId, issueKeys[], file, lines, rule, why, fixHint }], skipped: [...] }`.
- Per finding: `K = "<nightId>--<findingId>"` (Tirion session-id rules: ASCII letters, digits, `.` `_` `-`, max 128 `[V]`). `findingId = "f-" + sha1(rule|file|startLine|issueKey).slice(0,10)`, stable across reruns and replays.
- `nodes.fix.content`: `{ resultFile, exitCode, classification, outcome, vortexStatus, costUsd, diffStat }`. `nodes.verifier.content`: `{ verdict: "pass"|"reject", reasons[], claimMismatches[] }`. `nodes.gate.content`: `{ status: "OK"|"ERROR", analysisSha, conditions[] }`.

**Checkpoint store: SQLite** (one file, `.night/omega.sqlite`):
- `SqliteWorkflowRunStore` (run records, so `omega workflow list|get` work) and `SqliteOmegaDurableTaskJournalStore.open(path)` `[V]` (tool journal) in the same DB. SQLite stores are unencrypted `[V docs]`, so judges can inspect with `sqlite3`; File stores are encrypted with `OMEGA_STORE_KEY` and a clean machine would need the key.
- Plus our own plain mirror: `onEvent` writes `runs/<night>/checkpoint.json` (tmp + `rename`) on every `workflow.checkpointed`, and appends `checkpoints.jsonl` (recipe 39 pattern `[V]`). Resume reads this file. The runner awaits `onEvent`, so the checkpoint is on disk before the next superstep `[V]`.
- File journal (`OMEGA_TOOL_JOURNAL_DIR`) is the fallback if SQLite open fails on Node 22.18 (`node:sqlite` `[U]` on 22.18).

## 2. Resume-safe side effects

Omega 1.2.0 **has** a durable tool journal `[V]`: `journal: { store, runId, epochId? }` on `OmegaRuntime` or `AgentWorkflowRunner`; `requireToolJournal()` makes the host fail closed if none is set; `toolJournalSource(runner)` reports `"explicit"`. A tool-node record is keyed by journal runId + run lineage (shared by every resume) + node + superstep + retry attempt `[V]`. On resume:

| Journal holds | Resume does `[V]` |
|---|---|
| nothing | writes `started`, runs, writes `succeeded`/`failed` |
| `succeeded` | returns the stored result, tool does not run (`tool.replayed`) |
| `started`/`failed`, tool not read-only and not `idempotent: true` | fails node: "external effect is indeterminate" |
| `started`/`failed`, tool `readOnly` or `annotations.idempotent: true` | runs the tool again |

So we use **both layers**: the journal skips everything that finished; the one call that was in flight when the plug was pulled reruns, and every effect tool is written check-before-act keyed by `K`, then annotated `{ idempotent: true, risk: "low" }` so the journal is allowed to rerun it. Journal `runId = nightId` (one logical run across restarts).

```ts
// illustrative wiring (Tirion writes the real code)
import { AgentWorkflowRunner, OmegaRuntime, SqliteOmegaDurableTaskJournalStore, requireToolJournal } from "@future-agi/omega-core";
requireToolJournal();
const journal = { store: await SqliteOmegaDurableTaskJournalStore.open(".night/omega.sqlite"), runId: nightId };
const runner = new AgentWorkflowRunner({ runtime, agents, journal, onEvent: saveCheckpointAndLog });
const run = saved ? await runner.resume(nightWf, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint })
                  : await runner.run(nightWf, { input });
```

| Effect | Check before act (key `K`) | Act |
|---|---|---|
| Tirion run | reap stale pid (sec. 3); if `runs/<night>/tirion/<K>.a<n>.result.json` exists with `outcome.status == "completed"`, return it | `--session-id K --resume-existing`; rerun reopens the same session and the worktree keeps partial edits `[V help]` |
| git worktree | `git worktree list --porcelain` has `.work/wt/<K>` | branch exists: `git worktree add <path> na/<night>/<f>`; else `git worktree add -b na/<night>/<f> <path> <baselineSha>` (never `-B`, it resets) |
| commit | `git log --grep "Night-Auditor-Key: K"` on branch | commit only if `git status --porcelain` non-empty, trailer `Night-Auditor-Key: K` |
| push | `git ls-remote origin refs/heads/na/<night>/<f>` equals local HEAD | `git push origin <branch>` (no force, ever) |
| PR open | `gh pr list --head <branch> --state all --json number,state` non-empty | `gh pr create --base audit/<night>`, body carries `K` |
| Sonar wait | read-only, nothing to guard | poll check-run for head SHA, then gate |
| merge | `gh pr view <n> --json state` is `MERGED` | `gh pr merge <n> --merge --match-head-commit <sha>` |
| report message | `runs/<night>/sent.marker` exists | write marker **before** send (at-most-once; the HTML report is the source of truth) |

Every act appends to `runs/<night>/effects.jsonl`: `{ts, K, effect, action: "did"|"skipped-existing", ref}`. The plug test counts these and cross-checks GitHub.

**Pull-the-plug sequence** (kill during `fix` of finding 2):
1. Boot A runs `night`; journal has `succeeded` for intake ... `findings[0]` all steps, `worktree` of finding 2; `fix` is `started`.
2. Power loss: `kill -9` of the runner group plus the detached Tirion group, or the terminal closes (SIGHUP).
3. Boot B: reaper kills any live Tirion in `runs/pids/*.pid`; driver finds `checkpoint.json` with no `finished` phase, calls `runner.resume`.
4. Journal replays intake/auditor/finding 1 and `worktree` (no execution); `fix` is `started` + idempotent, so it reruns: result file absent, Tirion reopens session `K` with `--resume-existing`.
5. Rest proceeds; `effects.jsonl` has exactly one `did` per (K, effect).

What `runs/night-shift.log` prints (one JSON per line, abbreviated):
```
{"ts":"2026-12-20T21:14:03.112Z","boot":"b-7f3a","kind":"step.start","step":"fix","key":"n-2026-12-20--f-91c2a0d4e1","attempt":1}
{"ts":"2026-12-20T21:14:03.420Z","boot":"b-7f3a","kind":"tirion.spawn","key":"n-2026-12-20--f-91c2a0d4e1","pgid":48211}
{"ts":"2026-12-20T21:15:00.001Z","boot":"b-7f3a","kind":"heartbeat","activeStep":"fix","tirionPid":48211,"omegaUsd":0.41,"tirionUsd":1.12}
--- plug pulled (no line: the process is gone) ---
{"ts":"2026-12-20T21:15:41.906Z","boot":"b-c019","kind":"boot","pid":49002,"reason":"restart"}
{"ts":"2026-12-20T21:15:41.950Z","boot":"b-c019","kind":"reap","key":"n-2026-12-20--f-91c2a0d4e1","pgid":48211,"signal":"SIGTERM","alive":true}
{"ts":"2026-12-20T21:15:42.300Z","boot":"b-c019","kind":"resume","night":"n-2026-12-20","fromSuperstep":11,"completed":["input","intake","wait_baseline","fetch_findings","auditor","save_ledger"],"next":["findings"]}
{"ts":"2026-12-20T21:15:42.410Z","boot":"b-c019","kind":"journal.replayed","step":"worktree","key":"n-2026-12-20--f-91c2a0d4e1"}
{"ts":"2026-12-20T21:15:42.415Z","boot":"b-c019","kind":"step.start","step":"fix","key":"n-2026-12-20--f-91c2a0d4e1","attempt":1,"rerun":"journal-started"}
{"ts":"2026-12-20T21:15:42.900Z","boot":"b-c019","kind":"tirion.spawn","key":"n-2026-12-20--f-91c2a0d4e1","resumeExisting":true}
```
The `resume` line is the judges' evidence ("resumed from step N"). Also printed to stderr once by Omega if a tool node had no journal: `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` `[V]`; with `requireToolJournal()` that can not happen.

## 3. Omega supervising Tirion headless (recipe 52)

Command (profile `args`; `command` is the wrapper, which `exec`s Tirion so pid == pgid):
```
scripts/tirion-wrap.sh <K>                  # echo $$ > runs/pids/<K>.pid; exec tirion "$@"
  --cd .work/wt/<K> --prompt - --format jsonl
  --result-file runs/<night>/tirion/<K>.a<n>.result.json
  --session-id <K> --resume-existing --in-process
  --mode build --access workspace --prompt-permission-mode fail-on-ask
  --allow-network=registry.npmjs.org --shell-sandbox required
  --timeout 1500 --max-model-requests 80 --no-memory-auto-save --no-subagents --quiet
```
```ts
const profile = createShellSubagentProfile({ id: `tirion-${K}`, name: "Tirion", command: wrap, args, timeoutMs: 1_560_000,
  env: { TIRION_SETTINGS_PATH: abs("config/tirion-settings.toml"), TIRION_TURN_TIMING: "1",
         TIRION_DISABLE_TELEMETRY: "1", TIRION_DISABLE_TRACE_UPLOADS: "1", DO_NOT_TRACK: "1" } });
const sandbox = new LocalSandbox({ mode: "local", root: worktree, inheritEnv: false,
  secretEnv: ["NA_ANTHROPIC_KEY", "TIRION_VORTEX_TOKEN"], extraWritablePaths: [join(homedir(), ".tirion")] });
const s = await supervisor.start({ task: prompt, profile, sandbox, onStdoutChunk: teeTo(`runs/<night>/tirion/${K}.a${n}.jsonl`) });
const done = await supervisor.wait(s.id);   // status: succeeded | failed | timed_out | cancelled (no throw) [V]
```
- **stdin/stdout**: the supervisor writes the task to stdin `[V source]`; `--prompt -` reads it `[V help]`. stdout = JSONL `PromptWireEvent` stream (opens with `stream_header`, schema_version 1) `[V help]`, tee'd to disk; stderr = diagnostics, tee'd to the same file with a prefix. The aggregate goes to `--result-file` whatever the format `[V help]`.
- **result-json fields we read** `[V research doc, U exact names]`: `outcome.status`, `exit_classification` (success, incomplete, failure, permission_fail, structured_output_invalid, budget_cap, connection_lost, cancelled), `session_id`, `usage.session` (cost), `incomplete.had_tool_successes`, `vortex.phase`, `vortex.analysis.scope`, `vortex.analysis.change_status` (clean, findings, partial, stale, failed, cancelled, not_run), `final_text`.
- **Mapping**: exit 0 + completed -> continue. Exit `75` (connection lost, "safe to run again" `[V]`) -> throw, step `retry: { maxAttempts: 3, backoffMs: 30000 }`. `permission_fail` -> finding refused "Tirion asked for approval". `budget_cap` -> needs_you + circuit-breaker count. Exit 143 / `timed_out` -> needs_you. Vortex `change_status != "clean"` is logged as evidence; the merge decision stays with the Actions gate.
- **Timeout**: Tirion `--timeout 1500` s (it warns the model at 1/2 and 3/4, then exits 143 `[V]`); Omega profile `timeoutMs` 1560 s, so Tirion wraps up first and Omega's kill is the backstop.
- **fail-on-ask**: denies every Ask and exits non-zero `[V]`. Configured deny rules stay denied. Network only to npm registry.
- **Killing cleanly**: Omega spawns the child `detached: true` on POSIX and kills `-pid` (the whole group) with SIGTERM, then SIGKILL after 1.5 s, on timeout or `supervisor.cancel` `[V sandbox.ts:6087-6160]`. Consequence: Tirion is in **its own process group**, so killing the runner's group does **not** kill Tirion. Hence the wrapper pid file and the boot reaper: for each `runs/pids/*.pid`, `kill -0` -> `kill -TERM -<pgid>`, wait 5 s, `kill -KILL -<pgid>`, delete file. Needed because a live orphan holds the session id ("An id held by another running launch is refused" `[V help]`) and the workspace lock.
- **SIGHUP / closed terminal**: `scripts/start.sh` launches the runner detached (`nohup` + own process group via `perl -e 'setpgrp; exec @ARGV'`, macOS has no `setsid`) with a restart loop, writes `runs/runner.pgid`, and returns; closing the window then reaches nothing. Belt and braces: the runner handles `SIGHUP` by logging `{"kind":"signal","sig":"SIGHUP"}` and continuing (all output goes to files, not the tty). SIGTERM/SIGINT: log, `supervisor.cancel` active sessions, exit 143; the next start resumes.
- One Tirion at a time (one worktree each). Worktrees under `.work/` in the repo, never `/tmp` (macOS `/private` path breaks fail-on-ask `[V research]`).

**[16 Dec spike] Model/provider/roles in a repo tirion-settings.toml are IGNORED until trusted via interactive `/trust`. Keep this file for non-model settings only; put model pins in the per-machine local-settings.toml (`tirion config init --local`), set up by a README step.** `config/tirion-settings.toml` (Tirion writes it): Anthropic provider profile reading env `NA_ANTHROPIC_KEY`, roles `build = claude-sonnet-5-5`, `utility = claude-haiku-5-5`, `[limits] session_cost_cap_usd = 1.50`, `[telemetry] enabled = false`, `[traces] uploads_enabled = false`, `[session] follow_pull_requests = false`, `[tools] hide_from_agent = ["websearch","webfetch"]`. Vortex: set up once with `/config vortex` (official path) locally; on a judge machine `TIRION_VORTEX_*` env vars `[V research]`. Preflight `tirion vortex status --json` before the night; not ready -> night still runs, report says "Vortex off".

## 4. Anthropic models in Omega, budget, roles

No `ANTHROPIC_API_KEY` anywhere. The repo uses one name, `NA_ANTHROPIC_KEY` (in `.env.example`); locally `scripts/start.sh` maps it from `ANTHROPIC_CREDITS_API_KEY` without printing it. `AnthropicMessagesProvider` takes `authMode: "apiKey"` and a `token` resolver called at egress `[V models.d.ts]`; a missing key is not caught before the call `[V docs]`, so the runner fails fast at boot.

```ts
import { AnthropicMessagesProvider, createSpendBudgetLedger, createSpendBudgetedModelProvider } from "@future-agi/omega-core";
const token = () => process.env.NA_ANTHROPIC_KEY ?? "";
if (!token()) throw new Error("NA_ANTHROPIC_KEY is not set");
const raw = [
  new AnthropicMessagesProvider({ id: "na-haiku", model: "claude-haiku-5-5", authMode: "apiKey", token, maxTokens: 8_000, thinkingEffort: "low" }),
  new AnthropicMessagesProvider({ id: "na-opus",  model: "claude-opus-5-5",  authMode: "apiKey", token, maxTokens: 16_000, thinkingEffort: "medium" }),
];
const ledger = createSpendBudgetLedger({
  id: "na-omega", initialSpend: readJson("runs/budget-omega.json") ?? undefined,
  policy: { maxRunUsd: 10, mode: "block", reserveOutputTokens: 4_000, priceTable: {
    "na-haiku": { inputPerMillionUsd: 1.0, outputPerMillionUsd: 5.0 },   // conservative ceiling, see U-list
    "na-opus":  { inputPerMillionUsd: 4.0, outputPerMillionUsd: 20.0 } } },
  onSettle: () => writeAtomic("runs/budget-omega.json", ledger.snapshot()) });
const providers = raw.map((p) => createSpendBudgetedModelProvider(p, ledger));
```
- `priceTable` is keyed by **provider id** (`"na-haiku"`), not model name; a missing entry blocks the call `[V spend-budget.js:716]`. Omega ships no Claude prices `[V]`.
- Ledger is in memory; `onSettle` runs before the response returns `[V d.ts]`, so the snapshot on disk is never behind. `initialSpend` restores it after a crash, so the USD 10 cap is cumulative over the whole hackathon, not per process. Over cap -> `OmegaSpendBudgetExceededError`; the runner logs `budget.exceeded`, skips remaining agent steps, still writes the report from the ledger (template only).
- Agents name the provider id in `model` (`model: "na-haiku"`) `[V]`.
- Prices (platform docs, read 15 Dec): Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 "from" $0.10/$0.50 per MTok.

| Role | Model | Why |
|---|---|---|
| auditor | Haiku 5.5 (`na-haiku`), effort low | ranking + JSON, high volume |
| reporter | Haiku 5.5 | template-bound prose from ledger facts |
| verifier | Opus 5.5 (`na-opus`), effort medium | must find what the fixer missed; different model than Tirion's Sonnet |
| fixer | Tirion: Sonnet 5.5 build, Haiku utility | Tirion's own cap |

Tirion spend: per session `session_cost_cap_usd = 1.50`; per night the runner sums `usage.session` cost from result files and stops calling Tirion past USD 6; hackathon total stays under Q9's USD 25 (Omega 10 + Tirion 15), logged in the credits ledger after each night. Circuit breaker: 3 consecutive finding failures stop the night (report says why).

## 5. Log, heartbeat, plug test

`runs/night-shift.log` (the page's path): append-only JSON lines, one per event, flushed per line (`fs.appendFileSync`). Per-night copies under `runs/<night>/`. Common fields: `ts` (ISO UTC, ms), `seq` (per boot), `boot` (random id per process start), `pid`, `night`, `kind`. Kinds: `boot`, `reap`, `resume`, `step.start`, `step.end` (`status`, `ms`), `checkpoint` (`phase`, `superstep`, `next`), `journal.replayed`, `effect` (`K`, `effect`, `action`), `tirion.spawn`, `tirion.exit` (`exitCode`, `classification`, `vortex`, `costUsd`), `gate` (`status`, `sha`), `budget`, `signal`, `heartbeat`, `night.end`.

Heartbeat every 60 s from a `setInterval` in the runner: `{"kind":"heartbeat","uptimeS":..,"activeStep":..,"activeKey":..,"tirionPid":..,"omegaUsd":..,"tirionUsd":..,"rssMb":..}`.

6h proof (`scripts/prove-6h.sh <night>`, jq): last `ts` minus first `ts` >= 21600 s; no gap between consecutive lines > 120 s; zero lines of kind `manual`; every `boot` after the first is preceded by a `heartbeat` gap explained by a `signal`/plug event. Prints PASS/FAIL table.

`scripts/plug-test.sh [--mode kill9|sighup|term] [--rounds 5] [--real-tirion]`:
1. Fresh replay night `plug-<rand>` on a fixed replay day with 2 findings. Default uses `scripts/fake-tirion.mjs` (same flags, sleeps, edits one line, writes a result file, honors `--session-id/--resume-existing`) so the test is free; `--real-tirion` once per day for the real proof. GitHub effects are real, on the fork, under `na/plug-*` branches.
2. Pick a random step from `worktree, fix, commit_push, open_pr, gate, merge` and a random 0-20 s delay; `tail -F runs/night-shift.log | jq` until that `step.start`, sleep, then pull the plug: `kill9` = `kill -9 -$(cat runs/runner.pgid)` and `kill -9 -<pgid>` for every pid file; `sighup` = runner started inside `script -q /dev/null` (a pty), kill the `script` process so the tty closes; `term` = `kill -TERM`.
3. Assert nothing of ours is running for 2 s (the sighup round instead asserts the runner is still alive or resumes within 30 s).
4. `scripts/start.sh` again; wait for `night.end` (timeout 20 min).
5. Assertions, each printed as PASS/FAIL: a `resume` line exists after the kill; in `effects.jsonl` every (K, effect) has <= 1 `did`; `gh pr list --head na/<night>/<f> --state all` has exactly 1 PR per finding; merged PRs per finding <= 1; commits with trailer `K` on `audit/<night>` == 1; Tirion sessions named `K` == 1 (`tirion -C <wt> sessions show K --json`); no orphan `tirion` process (`pgrep -f "session-id <K>"` empty); `runs/budget-omega.json` did not go backwards.
6. Exit non-zero on any FAIL; clean up `na/plug-*` branches and PRs.

## 6. Submission repo layout (`Controlled-Freaks/night-auditor`, Apache-2.0)

```
README.md               what, one-command start, plug-test, judges' guide, AI tools used (Tirion main; others listed)
LICENSE  .env.example   NA_ANTHROPIC_KEY, SONAR_TOKEN, SONAR_ORG, SONAR_PROJECT, GH_TOKEN, TIRION_VORTEX_*
package.json            type module, engines node >=22.18, deps @future-agi/omega-core (+ -sdk, -memory if used)
sonar-project.properties  .github/workflows/ci.yml   (tests + lcov + SonarQube Cloud scan of THIS repo)
config/tirion-settings.toml   config/night.json (target repo, maxFindings, caps, deadlines)
src/main.ts             boot, reaper, resume-or-run, heartbeat, signals, deadline loop over nights
src/workflows/night.ts  src/workflows/finding.ts
src/agents/auditor.ts  verifier.ts  reporter.ts
src/tools/intake.ts  sonar.ts  git.ts  github.ts  tirion.ts  checks.ts  report.ts
src/runtime/providers.ts  budget.ts  journal.ts  log.ts  effects.ts  reaper.ts
scripts/start.sh  stop.sh  tirion-wrap.sh  fake-tirion.mjs  plug-test.sh  prove-6h.sh
fork-ci/                sonar workflow + properties pushed into the svelte fork's audit branches
runs/                   night-shift.log + committed sample 6h night (rest gitignored)
reports/                morning reports (HTML)
test/                   unit tests for tools (coverage for our own gate)
.night/ .work/          gitignored: omega.sqlite, worktrees, fork clone
```

## Unverified, prove on 17 Dec

- U1 `mapStep` child resume granularity: after a kill mid-child, does resume continue the child from its own checkpoint and do child tool nodes share the parent journal lineage? Docs say per-invocation children "continue from checkpoint". Fallback: a driver loop running `finding` as its own workflow per item, own checkpoint file, journal `runId = K`.
- [PASS 16 Dec] U2 `--in-process` accepted with `--prompt` (docs say `--prompt` already runs in its own process). Drop it if refused.
- [PASS 16 Dec, cost=usage.session.estimated_usd_micros] U3 Exact result-json field names, esp. the cost field inside `usage.session`.
- U4 Tirion reads its macOS protected-store key / `/config vortex` setup under `inheritEnv: false` with only `HOME`; else pass `NA_ANTHROPIC_KEY` + `TIRION_VORTEX_*` explicitly.
- [PASS 16 Dec] U5 `--shell-sandbox required` works when spawned by Omega with `confineShell` off (default `"off"` `[V]`).
- U6 Sonar Web API `GET /api/qualitygates/project_status?projectKey=&pullRequest=` shape and how to match the analysis to the head SHA.
- U7 Haiku 5.5 tiered price: confirm the tier; USD 1/5 is a deliberately high ceiling.
- U8 `annotations.risk: "low"` needed on tool-step tools or not (tool nodes have no approval step `[V]`, so likely harmless).
- U9 `node:sqlite` stores on Node 22.18 (we run 26.5 locally; judges may use 22).
- U10 `gh pr merge --match-head-commit` behaviour on a fork-internal PR.
- U11 sighup round via `script` pty on macOS kills the foreground group as a real window close does.
