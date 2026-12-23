# Night Auditor

Night Auditor is an overnight code auditor, run like a hotel night audit. Each night it syncs a fork of a busy open source repo (Svelte) to the day's upstream state, reads the SonarQube Cloud findings on the new code, ranks them, and has Tirion fix a few in isolated worktrees. By morning it leaves one report where every claim links to a diff, a log line or a quality gate result, and a night bundle PR that only holds fixes that passed every check.

It runs as an Omega workflow with a durable tool journal and check-before-act side effects. If the process is killed mid-night, the next start resumes the night and does not repeat a push, a PR or a Tirion session.

## How a night works

1. intake: sync the fork to the day's upstream SHA and open a baseline PR in the fork.
2. wait_baseline: wait for SonarQube Cloud to analyse the baseline PR.
3. fetch_findings: read the new-code issues for that PR from the Sonar Web API (or from `--findings-file`, see below).
4. auditor: a Haiku model ranks the issues and picks at most N.
5. save_ledger: write `runs/<night>/ledger.json`.
6. worktree: one git worktree per selected finding.
7. fix: Tirion headless edits the worktree.
8. commit_push: commit with a key trailer and push the branch.
9. local_checks: install, run tests, rerun the new tests 50 times, run Stryker on the changed lines.
   write_tests: if mutants survived and the diff adds no test, Tirion gets one more run in the same session to write the smallest test that kills them (`checks.mutation.requestTests`, default true). The test is committed on its own, checks run again, and the report shows mutants killed before and after. If Tirion touches a non-test file the step is discarded.
10. verifier: an Opus model reads the diff and the test evidence and accepts or rejects.
11. open_pr: open a PR from the fix branch into the night bundle branch.
12. gate: wait for the Sonar scan on the head SHA and read the quality gate.
13. merge or refix: merge when green; on red, Tirion gets one more try, then the finding goes to "Needs you".
14. reporter and publish_report: write `reports/<date>.html` and send one ntfy line.

Who writes code: Tirion only. Who checks: the verifier (a different model from Tirion's), the project tests, 50 reruns of new tests, and Stryker mutation testing on changed lines. What merges: only a fix whose SonarQube Cloud quality gate is green.

`--findings-file <path>` takes a JSON array of normalized Sonar issues (key, rule, severity, type, file, startLine, endLine, message) instead of calling Sonar for findings. The report then says "Findings injected from <file>, not from Sonar". The gate still needs `SONAR_TOKEN`; without it a fix ends as "needs you: gate unavailable".

## Pull the plug

A `kill -9` at any step loses nothing that matters:

- Omega tool journal: finished tool calls are replayed from the journal, not run again.
- Checkpoint: `runs/<night>/checkpoint.json` is written before each next step, so a restart picks up at the right step.
- Effects: every push, PR, Tirion session and merge is check-before-act, keyed by night and finding. If the effect already happened, it is skipped.

To try it, free and offline, on temp git repos with a fake Tirion:

```
scripts/plug-test.sh --local --rounds 3
```

Each round kills the runner at a random step, restarts it, and checks that no effect ran twice. It prints PASS or FAIL per check and exits non-zero on any FAIL.

## Quick start on a clean machine

Prerequisites: Node >= 22.18, pnpm, git, gh (logged in), jq, and Tirion. Log Tirion in first.

Tirion model profiles go in your USER settings, `~/.tirion/config/user-settings.toml`, not in a project file, because every finding worktree is a new Tirion workspace and would not see a per-workspace config. Add:

```
[model_profiles.na-build]
provider_profile = "anthropic"
base_model = "claude-sonnet-5-5"

[model_profiles.na-utility]
provider_profile = "anthropic"
base_model = "claude-haiku-5-5"

[roles]
build = "na-build"
plan = "na-build"
ask = "na-utility"
utility = "na-utility"

[routing]
enabled = false
```

Then:

```
cp .env.example .env          # fill in NA_ANTHROPIC_KEY, SONAR_TOKEN, GH_TOKEN, ...
npm ci && npm run build
git clone https://github.com/Controlled-Freaks/svelte .work/svelte
gh auth setup-git             # git pushes use the gh login
(cd .work/svelte && pnpm install && pnpm exec playwright install chromium-headless-shell)
```

The Playwright step is once per machine; the Svelte browser suite needs it. Intake adds the `upstream` remote by itself (from `upstreamRepo` in `config/night.json`) if the clone lacks it.

On every boot the runner checks its tools (node, pnpm, gh auth, jq, the Playwright headless shell, `SONAR_TOKEN`, `tirion vortex status`), logs a `preflight` line and shows the result as a table under "Honest numbers" in the report. A missing tool never stops the night.

Free dry run with a fake Tirion on a past upstream day:

```
scripts/start.sh --mode replay --day <YYYY-MM-DD> --fake-tirion
```

A real night, running until the given time:

```
scripts/start.sh --until <ISO>
```

Stop everything (runner and any Tirion process): `scripts/stop.sh`.

## Proof for judges

- The 6h log is `runs/night-shift.log` (JSON lines, one per event, plus a heartbeat every 60 s).
- Check it with `scripts/prove-6h.sh runs/night-shift.log`. It needs 6 hours of span, no gap over 120 s between lines, no manual lines, and every restart explained by a signal. It prints a PASS/FAIL table.
- Morning reports are in `reports/` (one HTML file per day).
- SonarQube Cloud projects: this repo is `Controlled-Freaks_night-auditor`, the audited fork is `Controlled-Freaks_svelte`, both in the `controlled-freaks` organization.

## Results from the runs

Every number here comes from the committed logs.

- Committed evidence: `runs/windows/` holds the window logs (JSON lines) and their state files. `runs/plug-real-1/night.log` is the real pull-the-plug run. `reports/` holds the morning reports and `reports/index.html` is the window index.
- Window 1 (`runs/windows/window-1-2026-12-20.log`): 17 replay nights of real upstream Svelte days, 19 fixes merged, 14 refused, 8 needs you. Tirion cost USD 6.08 and Omega cost USD 1.76. The longest gap between log lines was 0 s over 120 s. It stopped early because the USD 6 window cap ran out. That is why budget pacing to `--until` was added.
- Window 2 (`runs/windows/window-2-2026-12-22.log`, prove-6h output in `runs/windows/window-2-2026-12-22.prove6h.txt`): 0 manual lines, 1 boot, 17 `night.end` lines. It has two honest problems.
  - All 17 nights had already finished in window 1. They resumed from their saved checkpoints in milliseconds and no new fixes were made. Their old cost then held the paced budget, so most of the window is heartbeats while it waited. The fix is commit 4bb3d16: a new window skips days an earlier window finished.
  - The laptop went to sleep on battery from 13:04 to 14:07 IST. That is a 3768 s gap, so prove-6h reports FAIL on the heartbeat gap check.
- Window 3 (`runs/windows/window-3-2026-12-22.partial.log`): started 22 Dec 20:17 IST after that fix and did real new work. On the live night n-2026-12-22, the Sonar gate was OK on one fix, and a second fix was committed and pushed. Then the process stopped at 20:35 IST when my terminal session closed. It is committed as a partial log. I do not claim it as a 6 h run.
- Pull the plug (`runs/plug-real-1/night.log`, 20 Dec): I killed the runner and Tirion with `kill -9` in the middle of a fix (09:24:12Z) and restarted. The night resumed from superstep 5 at 09:24:32Z and the same Tirion session was reopened. There was no duplicate commit or PR. The night ended succeeded with `resumed=true`.
- Across all runs, the audited fork `Controlled-Freaks/svelte` has 34 fix PRs opened by Night Auditor: 26 merged after a green SonarQube gate, 6 closed, 2 open.
- The first red gate was PR 23 (18 Dec replay). `new_reliability_rating` failed on issues in a test file Tirion added. The refix was blind and stayed red, so it went to needs you. The refix prompt now includes the PR's Sonar issues.

| Run | When (IST) | Span | Nights | Merged | Refused | Needs you | Tirion USD | prove-6h |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Window 1 | 20 Dec 22:00 to 21 Dec 01:29 | 3.49 h | 17 | 19 | 14 | 8 | 6.08 | span FAIL 3.49 h, gaps PASS |
| Window 2 | 22 Dec 10:35 to 16:56 | 6.34 h | 17 | 0 new (replayed) | 0 new (replayed) | 0 new (replayed) | 0.00 new | span PASS 6.34 h, gaps FAIL 3768 s |
| Window 3 | 22 Dec from 20:17 to 20:35 | partial | 1 live night | in progress when stopped | in progress when stopped | in progress when stopped | 0.34 | partial |

The qualifying run I would point to is the combination above, and I would rather show the gaps than hide them.

## Budget and safety

- Tirion: per-session cap of USD 1.50, and a nightly cap (`tirionNightUsd`, 6 in `config/night.json`). Past it, Tirion is not called again that night.
- Omega: every model call goes through a spend ledger (`runs/budget-omega.json`) with a USD 10 cap across runs. Over the cap, agent steps are skipped and the report is still written.
- Circuit breaker: 3 findings in a row that fail stop the night.
- Fail-on-ask: headless Tirion runs with no one to answer, so a permission prompt fails the run instead of waiting.
- No force pushes. Branches are pushed with plain pushes only.
- Diff cap: a fix over 50 changed lines is not accepted.

## Layout

- `src/`: runner, workflows (night, finding), agents (auditor, verifier, reporter), tools (Sonar, git, GitHub, Tirion, checks, report), runtime (log, journal, effects, budget).
- `config/`: `night.json` with the target repo, caps and check commands.
- `scripts/`: start, stop, plug test, 6h proof, fake Tirion.
- `test/`: unit and end-to-end tests with fakes.
- `docs/`: design notes and the morning report format.
- `runs/`: logs, ledgers, checkpoints and effects per night.
- `reports/`: morning reports in HTML.
- `.github/`: CI with tests, coverage and the SonarQube Cloud scan of this repo.
- `.night/` and `.work/`: gitignored state (SQLite store, worktrees, fork clone).

## AI tools used

Claude Code used for planning and review; all project code written by Tirion.

The demo video narration was generated locally with Chatterbox (open-source text-to-speech); all footage is from real runs.
