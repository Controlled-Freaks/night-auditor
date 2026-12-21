import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defineWorkflow, inputStep, outputStep, toolStep, workflowEdge, type JsonObject, type OmegaWorkflow } from "@future-agi/omega-core";
import { diffCapReasons, runVerifier, type DiffLines, type VerifierOutput } from "../agents/verifier.js";
import { bin, spawnEnv } from "../runtime/bins.js";
import { isBudgetExceeded, omegaSpendUsd } from "../runtime/budget.js";
import { runsDir, writeAtomic } from "../runtime/fsx.js";
import { log } from "../runtime/log.js";
import { branchOf, changedLines, cleanupWorktree, commitIfChanged, diffStat, ensureWorktree, keyOf, pushBranch } from "../tools/git.js";
import { freeGb, minFreeOf, round2 } from "../tools/disk.js";
import { ensurePr, mergeIfGreen } from "../tools/github.js";
import { ensureInstalled, isTestFile, ledgerFields, localChecks, type ChecksResult, type MutationPart, type Survivor } from "../tools/checks.js";
import { loadLedger, type GateIssue } from "../tools/report.js";
import { runTirion, sumNightTirionCost, TirionRetryableError, type TirionRunResult } from "../tools/tirion.js";
import { mkTool, type FindingInput, type NightDeps } from "./deps.js";
import { patchFinding } from "./ledger.js";

const run = promisify(execFile);

type Status = "ok" | "red" | "skip" | "refused" | "needs_you";
interface Out {
  status: Status;
  reason?: string;
  [k: string]: unknown;
}

const ctxOf = (a: JsonObject): FindingInput => a.ctx as unknown as FindingInput;
const keyFor = (c: FindingInput): string => keyOf(c.nightId, c.finding.findingId);
const wtPath = (d: NightDeps, c: FindingInput): string => resolve(d.cfg.wtRoot, keyFor(c));

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run(bin("git"), args, { cwd, maxBuffer: 64 * 1024 * 1024, env: spawnEnv() })).stdout;
}

export { localChecks, type ChecksResult };

const refixKey = (K: string): string => `${K}.r2`;

// Rules every Tirion prompt carries, then the target repo's own hints from config.
const SANDBOX_RULE = "Never ask to run anything outside the sandbox; if a command fails in the sandbox, change the approach instead.";
const FILE_RULE =
  "Create and edit files only with your file tools (write_file, apply_patch). Never write files through the shell: no heredocs, no python -c or node -e, no eval, no command or process substitution. Shell is only for running tests and read-only git commands.";
const rulesOf = (hints: string[] = []): string[] => [SANDBOX_RULE, FILE_RULE, ...hints];

export function fixPrompt(c: FindingInput, d: NightDeps): string {
  const f = c.finding;
  return [
    `Fix ${f.rule} in file ${f.file} lines ${f.lines[0]}-${f.lines[1]}.`,
    f.why,
    `Hint: ${f.fixHint}`,
    `Keep the non-test diff under ${d.cfg.diffCap} changed lines and the test diff under ${d.cfg.testDiffCap ?? 150}. Change only that file and its tests. Do not commit.`,
    ...rulesOf(d.cfg.targetHints),
  ].join("\n");
}

export function refixPrompt(c: FindingInput, gate: JsonObject): string {
  const bad = ((gate.conditions as { status: string; metricKey: string; actualValue: string }[] | undefined) ?? [])
    .filter((x) => x.status === "ERROR")
    .map((x) => `${x.metricKey}=${x.actualValue}`);
  const issues = ((gate.issues as { rule: string; file: string; line: number; message: string }[] | undefined) ?? []).map((i) => `- ${i.file}:${i.line} ${i.rule} ${i.message}`);
  const found = issues.length
    ? ["These are the issues Sonar found on the PR's new code (source or test files):", ...issues, "Fix exactly those issues without changing behaviour and without suppressions (no NOSONAR, no eslint-disable)."]
    : ["Fix what the gate flags."];
  return [`The quality gate failed on file ${c.finding.file} after your fix: ${bad.join(", ") || "no detail"}.`, ...found, "Do not commit.", ...rulesOf()].join("\n");
}

export function testPrompt(survivors: Survivor[], hints?: string[]): string {
  const lines = survivors.map((s) => `- ${s.file}:${s.line} ${s.mutator} -> ${s.replacement}`);
  return [
    "Mutation testing left these mutants of your fix alive:",
    ...lines,
    "Write the smallest vitest test, in the package's existing test layout, that kills the surviving mutants.",
    "Change test files only, no source files. Do not commit.",
    ...rulesOf(hints),
  ].join("\n");
}

const mutEvidence = (m?: MutationPart) =>
  m?.ran ? { killed: m.killed, survived: m.survived, noCoverage: m.noCoverage, timeout: m.timeout, score: m.score } : undefined;

// First approval_denied reason in a Tirion jsonl stream, if any.
function deniedReason(resultPath: string): string | undefined {
  try {
    const stream = readFileSync(resultPath.replace(/\.result\.json$/, ".jsonl"), "utf8");
    for (const line of stream.split("\n")) {
      if (!line.includes("approval_denied")) continue;
      try {
        const o = JSON.parse(line) as { reason?: unknown; data?: { reason?: unknown } };
        const r = o.reason ?? o.data?.reason;
        if (typeof r === "string" && r) return r;
      } catch {
        // not a json line
      }
    }
  } catch {
    // no stream file
  }
  return undefined;
}

async function discard(wt: string): Promise<void> {
  await git(wt, ["checkout", "--", "."]);
  await git(wt, ["clean", "-fdq"]);
}

// One more Tirion run in the fix session when mutants survived and the diff has no test; best effort.
function testsTool(d: NightDeps) {
  return stepTool("write_tests", async (a) => {
    const c = ctxOf(a);
    const before = a.checks as ChecksResult;
    const wt = wtPath(d, c);
    const K = keyFor(c);
    const Kt = `${K}.t`;
    const fixCost = Number(a.fixCost ?? 0);
    const note = (text: string) => {
      log("tests_step", { key: K, note: text }, c.nightId);
      patchFinding(c.nightId, c.finding.findingId, { testStep: text });
    };
    const head = async (): Promise<string> => (await git(wt, ["rev-parse", "HEAD"])).trim();
    const skip = async (text?: string, costUsd = 0): Promise<Out> => {
      if (text) note(text);
      return { status: "ok", checks: before, before: before.mutation, tested: false, testResult: "", costUsd, sha: await head() };
    };
    const cfg = d.cfg.checks;
    const committed = (await git(wt, ["log", "--grep", `Night-Auditor-Key: ${Kt}`, "--fixed-strings", "--format=%H", "HEAD"])).trim() !== "";
    let cost = 0;
    if (committed) {
      const f = loadLedger(c.nightId)?.findings.find((x) => x.findingId === c.finding.findingId);
      cost = Math.max(0, (f?.costUsd ?? 0) - fixCost);
    } else {
      const m = before.mutation;
      if (!cfg || cfg.mutation?.requestTests === false || !before.passed || !m?.ran || m.survived === 0) return await skip();
      if ((await changedLines(wt, c.baseSha)).files.some((f) => isTestFile(f.file))) return await skip();
      if (sumNightTirionCost(runsDir(), c.nightId) >= d.cfg.tirionNightUsd || omegaSpendUsd() >= d.cfg.omegaMaxRunUsd || d.windowCapped?.()) {
        log("budget", { reason: "test step", key: K }, c.nightId);
        return await skip("test step skipped: budget reached");
      }
      let r: TirionRunResult;
      try {
        r = await runTirion({
          K, nightId: c.nightId, attempt: 2, worktree: wt, prompt: testPrompt(m.survivors ?? [], d.cfg.targetHints), runsDir: runsDir(),
          pidDir: join(runsDir(), "pids"), timeoutS: d.cfg.tirionTimeoutS, maxRequests: d.cfg.tirionMaxRequests, fake: d.fake,
        });
      } catch (err) {
        await discard(wt);
        return await skip(`test step failed: ${(err as Error).message}`);
      }
      cost = r.costUsd;
      patchFinding(c.nightId, c.finding.findingId, { costUsd: fixCost + cost });
      if (r.status !== "ok") {
        await discard(wt);
        if (r.classification === "permission_fail") {
          const why = deniedReason(r.resultPath);
          return await skip(`test step refused: Tirion asked for an action outside fail-on-ask${why ? ` (${why})` : ""}`, cost);
        }
        return await skip(`test step ${r.reason ?? r.status}, discarded`, cost);
      }
      const dirty = (await git(wt, ["status", "--porcelain", "--untracked-files=all"])).split("\n").filter(Boolean).map((l) => l.slice(3));
      if (dirty.some((p) => !isTestFile(p))) {
        await discard(wt);
        return await skip("test step changed source, discarded", cost);
      }
      const message = `test(${c.finding.rule}): ${c.finding.file}\n\nKill surviving mutants`;
      if (!(await commitIfChanged({ wt, K: Kt, message }))) return await skip("test step made no changes", cost);
      await pushBranch({ wt, K: Kt, branch: branchOf(c.nightId, c.finding.findingId) });
    }
    const after = await localChecks(wt, c.baseSha, d.testCmd, { cfg, exec: d.checkExec });
    writeAtomic(join(runsDir(c.nightId), "checks", `${Kt}.json`), JSON.stringify(after, null, 2));
    const b = ledgerFields(before).mutation;
    const f = ledgerFields(after);
    patchFinding(c.nightId, c.finding.findingId, {
      ...f,
      ...(b && f.mutation ? { mutation: { ...f.mutation, before: b, after: f.mutation } } : {}),
      testStep: "test step added a test",
    });
    const testResult = join(runsDir(c.nightId), "tirion", `${K}.a2.result.json`);
    return { status: "ok", checks: after, before: before.mutation, tested: true, testResult, costUsd: cost, sha: await head() };
  });
}

function tirionOut(r: TirionRunResult): Out {
  const base = { costUsd: r.costUsd, resultPath: r.resultPath };
  if (r.status === "ok") return { status: "ok", ...base };
  return { status: r.status, reason: r.reason ?? r.classification, ...base };
}

function finalText(resultPath: string | undefined): string | undefined {
  if (!resultPath) return undefined;
  try {
    const t = (JSON.parse(readFileSync(resultPath, "utf8")) as { final_text?: unknown }).final_text;
    return typeof t === "string" && t ? t : undefined;
  } catch {
    return undefined;
  }
}

// Labelled final texts of each Tirion step; falls back to the finding text when none is readable.
export function claimOf(c: FindingInput, paths: { fix?: string; test?: string; refix?: string }): string {
  const steps = [["Fix step", paths.fix], ["Test step", paths.test], ["Refix step", paths.refix]] as const;
  const parts = steps.flatMap(([label, path]) => {
    const text = finalText(path);
    return text ? [`${label} (Tirion): ${text}`] : [];
  });
  return parts.length ? parts.join("\n\n") : `Fix ${c.finding.rule} in ${c.finding.file}`;
}

async function numstat(wt: string, base: string): Promise<{ files: number; added: number; removed: number; sourceChanged: number; testChanged: number }> {
  let files = 0, added = 0, removed = 0, sourceChanged = 0, testChanged = 0;
  for (const l of (await git(wt, ["diff", "--numstat", `${base}...HEAD`])).split("\n").filter(Boolean)) {
    const [a = "0", r = "0", file = ""] = l.split("\t");
    const n = (Number(a) || 0) + (Number(r) || 0);
    files++;
    added += Number(a) || 0;
    removed += Number(r) || 0;
    if (isTestFile(file)) testChanged += n;
    else sourceChanged += n;
  }
  return { files, added, removed, sourceChanged, testChanged };
}

// Failures become needs_you; only a retryable Tirion error escapes so the step retry can run.
function stepTool(name: string, body: (a: JsonObject) => Promise<Out>, readOnly = false) {
  return mkTool(
    name,
    async (a) => {
      const c = ctxOf(a);
      let out: Out;
      try {
        out = await body(a);
      } catch (err) {
        if (err instanceof TirionRetryableError) throw err;
        out = { status: "needs_you", reason: `${name} failed: ${(err as Error).message}` };
      }
      if (out.status === "needs_you" || out.status === "refused") {
        patchFinding(c.nightId, c.finding.findingId, { status: out.status, reason: out.reason });
      }
      return out as JsonObject;
    },
    readOnly,
  );
}

function guardTool(d: NightDeps) {
  return stepTool("guard", async (a) => {
    const c = ctxOf(a);
    const skip = (reason: string, kind: string): Out => {
      log(kind, { reason, key: keyFor(c) }, c.nightId);
      patchFinding(c.nightId, c.finding.findingId, { reason });
      return { status: "skip", reason };
    };
    const free = await freeGb(d.cfg.wtRoot, d.statfs);
    if (free < minFreeOf(d.cfg)) {
      log("disk.low", { freeGb: round2(free), key: keyFor(c) }, c.nightId);
      patchFinding(c.nightId, c.finding.findingId, { reason: "disk low" });
      return { status: "skip", reason: "disk low" };
    }
    if (sumNightTirionCost(runsDir(), c.nightId) >= d.cfg.tirionNightUsd) return skip("Tirion night budget reached", "budget");
    if (d.windowCapped?.()) return skip("Tirion window budget reached", "budget");
    if (omegaSpendUsd() >= d.cfg.omegaMaxRunUsd) return skip("Omega budget exceeded", "budget");
    let streak = 0;
    for (const f of loadLedger(c.nightId)?.findings ?? []) {
      if (f.status === "needs_you") streak++;
      else if (f.status !== "pending") streak = 0;
    }
    if (streak >= d.cfg.circuitBreaker) return skip(`circuit breaker: ${streak} failures in a row`, "circuit");
    return { status: "ok" };
  });
}

function tirionTool(d: NightDeps, name: "fix" | "refix") {
  return stepTool(name, async (a) => {
    const c = ctxOf(a);
    const K = name === "fix" ? keyFor(c) : refixKey(keyFor(c));
    const prompt = name === "fix" ? fixPrompt(c, d) : refixPrompt(c, a.gate as JsonObject);
    const r = await runTirion({
      K,
      nightId: c.nightId,
      attempt: name === "fix" ? 1 : 2,
      worktree: wtPath(d, c),
      prompt,
      runsDir: runsDir(),
      pidDir: join(runsDir(), "pids"),
      timeoutS: d.cfg.tirionTimeoutS,
      maxRequests: d.cfg.tirionMaxRequests,
      fake: d.fake,
    });
    const before = name === "fix" ? 0 : Number(a.fixCost ?? 0) + Number(a.testCost ?? 0);
    patchFinding(c.nightId, c.finding.findingId, { costUsd: before + r.costUsd });
    return tirionOut(r);
  });
}

function commitTool(d: NightDeps, name: "commit_push" | "commit_push2") {
  return stepTool(name, async (a) => {
    const c = ctxOf(a);
    const wt = wtPath(d, c);
    const K = name === "commit_push" ? keyFor(c) : refixKey(keyFor(c));
    const message = `fix(${c.finding.rule}): ${c.finding.file}\n\n${c.finding.why}`;
    if (!(await commitIfChanged({ wt, K, message }))) return { status: "needs_you", reason: "Tirion made no changes" };
    const p = await pushBranch({ wt, K, branch: branchOf(c.nightId, c.finding.findingId) });
    return { status: "ok", sha: p.sha };
  });
}

function gateTool(d: NightDeps, name: "gate" | "gate2") {
  return stepTool(
    name,
    async (a) => {
      const c = ctxOf(a);
      const attempt = name === "gate" ? 1 : 2;
      if (!d.sonar) {
        log("gate", { status: "SKIPPED", key: keyFor(c) }, c.nightId);
        return { status: "needs_you", gate: "SKIPPED", reason: "gate unavailable (SONAR_TOKEN is not set)" };
      }
      const pullRequest = String(a.pr);
      const headSha = String(a.sha);
      await d.sonar.waitForPrAnalysis({ project: d.cfg.sonarProject, pullRequest, headSha });
      const g = await d.sonar.prGate({ project: d.cfg.sonarProject, pullRequest });
      const green = g.status === "OK";
      log("gate", { status: g.status, sha: headSha, key: keyFor(c) }, c.nightId);
      const f = loadLedger(c.nightId)?.findings.find((x) => x.findingId === c.finding.findingId);
      let issues: GateIssue[] = [];
      if (!green) {
        try {
          const found = await d.sonar.listNewIssues({ project: d.cfg.sonarProject, pullRequest });
          issues = found.slice(0, 20).map((i) => ({ rule: i.rule, file: i.file, line: i.startLine ?? 0, message: i.message }));
        } catch {
          issues = [];
        }
      }
      // The red gate keeps the same issues the refix gets.
      const entry = { attempt, status: green ? ("OK" as const) : ("ERROR" as const), ...(issues.length ? { issues } : {}) };
      const gates = [...(f?.gates ?? []).filter((x) => x.attempt !== attempt), entry];
      const nv = g.conditions.find((x) => x.metricKey === "new_violations")?.actualValue;
      const sonar = { gate: g.status, ...(nv !== undefined && Number.isFinite(Number(nv)) ? { newViolations: Number(nv) } : {}) };
      patchFinding(c.nightId, c.finding.findingId, { gates, sonar });
      const conditions = g.conditions as unknown as JsonObject[];
      if (green) return { status: "ok", gate: g.status, conditions };
      if (attempt === 2) return { status: "needs_you", gate: g.status, conditions, issues, reason: "gate still red after one refix" };
      return { status: "red", gate: g.status, conditions, issues };
    },
    true,
  );
}

function mergeTool(d: NightDeps, name: "merge" | "merge2") {
  return stepTool(name, async (a) => {
    const c = ctxOf(a);
    await mergeIfGreen({ repo: d.cfg.forkRepo, K: keyFor(c), number: Number(a.pr), headSha: String(a.sha), exec: d.gh });
    patchFinding(c.nightId, c.finding.findingId, { status: "merged" });
    return { status: "ok" };
  });
}

// Last step of a finding that got a worktree; never fails the finding.
function cleanupTool(d: NightDeps) {
  return mkTool("cleanup", async (a) => {
    const c = ctxOf(a);
    try {
      const r = await cleanupWorktree({ repoDir: d.cfg.forkDir, wt: wtPath(d, c), nightId: c.nightId, findingId: c.finding.findingId, baselineSha: c.baseSha });
      return { status: "ok", cleanup: r };
    } catch (err) {
      log("worktree.cleanup_failed", { key: keyFor(c), error: (err as Error).message }, c.nightId);
      return { status: "ok", cleanup: "failed" };
    }
  });
}

function finalizer(name: "refuse" | "needs_you", fallback: string) {
  return stepTool(name, async (a) => {
    const c = ctxOf(a);
    const f = loadLedger(c.nightId)?.findings.find((x) => x.findingId === c.finding.findingId);
    // A step that failed past its retries never wrote a reason; fill it in.
    const reason = f?.reason ?? fallback;
    if (f?.status === "pending" || !f?.reason) patchFinding(c.nightId, c.finding.findingId, { status: name === "refuse" ? "refused" : "needs_you", reason });
    return { status: name === "refuse" ? "refused" : "needs_you", reason };
  });
}

const on = (from: string, status: Status, to: string) =>
  workflowEdge(from, to, { kind: "branch", condition: { path: "output.content.status", equals: status } });

export function buildFindingWorkflow(d: NightDeps): OmegaWorkflow {
  const ctx = { ctx: "{{input}}" };
  const toNeeds = { onError: () => ({ goto: "needs_you" }) };
  const worktree = stepTool("worktree", async (a) => {
    const c = ctxOf(a);
    const w = await ensureWorktree({ repoDir: d.cfg.forkDir, wtRoot: d.cfg.wtRoot, nightId: c.nightId, findingId: c.finding.findingId, baselineSha: c.baseSha });
    // Install before fix so Tirion has node_modules and never needs the network.
    const inst = await ensureInstalled(w.path, d.cfg.checks, d.checkExec);
    if (!inst.ok) {
      log("install_failed", { key: keyFor(c), code: inst.code, tail: inst.tail }, c.nightId);
      return { status: "needs_you", reason: "dependency install failed", tail: inst.tail };
    }
    return { status: "ok", path: w.path, branch: w.branch };
  });
  const checks = stepTool("local_checks", async (a) => {
    const c = ctxOf(a);
    const r = await localChecks(wtPath(d, c), c.baseSha, d.testCmd, { cfg: d.cfg.checks, exec: d.checkExec });
    writeAtomic(join(runsDir(c.nightId), "checks", `${keyFor(c)}.json`), JSON.stringify(r, null, 2));
    patchFinding(c.nightId, c.finding.findingId, ledgerFields(r));
    return { status: "ok", checks: r };
  });
  const verifier = stepTool("verifier", async (a) => {
    const c = ctxOf(a);
    const wt = wtPath(d, c);
    const checks = a.checks as ChecksResult | undefined;
    const stat = await numstat(wt, c.baseSha);
    const diffLines: DiffLines = { source: stat.sourceChanged, test: stat.testChanged, diffCap: d.cfg.diffCap, testDiffCap: d.cfg.testDiffCap };
    const diff = await git(wt, ["diff", `${c.baseSha}...HEAD`]);
    const claim = claimOf(c, { fix: String((a.fix as JsonObject | undefined)?.resultPath ?? ""), test: a.tested === true ? String(a.testResult ?? "") : undefined });
    const summary = !checks ? "no checks result" : checks.skipped ? `skipped: ${checks.skipped}` : checks.tail;
    const evidence = {
      reruns: checks?.reruns?.ran ? { runs: checks.reruns.runs, failures: checks.reruns.failures, flaky: checks.reruns.flaky } : undefined,
      mutation: mutEvidence(checks?.mutation),
      mutationBefore: a.tested === true ? mutEvidence(a.before as MutationPart | undefined) : undefined,
    };
    let v: VerifierOutput;
    try {
      v = await runVerifier({ finding: c.finding, diff, claim, checks: { diffLines, testsPassed: checks?.passed ?? false, testSummary: summary, reruns: evidence.reruns, mutation: evidence.mutation, mutationBefore: evidence.mutationBefore } }, d.opus);
    } catch (err) {
      if (!isBudgetExceeded(err)) throw err;
      v = { verdict: "reject" as const, reasons: ["Omega budget exceeded before verification"], claimMismatches: [] };
    }
    const capHits = diffCapReasons(diffLines).filter((r) => !v.reasons.includes(r));
    if (capHits.length > 0) v = { ...v, verdict: "reject" as const, reasons: [...v.reasons, ...capHits] };
    log("verifier", { key: keyFor(c), verdict: v.verdict, stat: await diffStat(wt, c.baseSha) }, c.nightId);
    patchFinding(c.nightId, c.finding.findingId, { verifier: v, diffStat: stat });
    if (v.verdict === "pass") return { status: "ok", verdict: v.verdict };
    return { status: "refused", verdict: v.verdict, reason: v.reasons[0] ?? "verifier rejected" };
  });
  const openPr = stepTool("open_pr", async (a) => {
    const c = ctxOf(a);
    const K = keyFor(c);
    const f = c.finding;
    const pr = await ensurePr({
      repo: d.cfg.forkRepo,
      K,
      head: branchOf(c.nightId, f.findingId),
      base: `audit/${c.nightId}`,
      title: `fix(${f.rule}): ${f.file}`,
      body: `${f.why}\n\nNight-Auditor-Key: ${K}`,
      exec: d.gh,
    });
    patchFinding(c.nightId, f.findingId, { prUrl: pr.url, diffUrl: `${pr.url}/files` });
    return { status: "ok", number: pr.number, url: pr.url };
  });

  const prArgs = (commit: string) => ({ ...ctx, pr: "{{nodes.open_pr.content.number}}", sha: `{{nodes.${commit}.content.sha}}` });
  const steps = [
    inputStep("input"),
    toolStep("guard", guardTool(d), { arguments: ctx }),
    toolStep("worktree", worktree, { arguments: ctx, ...toNeeds }),
    toolStep("fix", tirionTool(d, "fix"), { arguments: ctx, retry: { maxAttempts: 3, backoffMs: 30_000 }, ...toNeeds }),
    toolStep("commit_push", commitTool(d, "commit_push"), { arguments: ctx, ...toNeeds }),
    toolStep("local_checks", checks, { arguments: ctx, ...toNeeds }),
    toolStep("write_tests", testsTool(d), { arguments: { ...ctx, checks: "{{nodes.local_checks.content.checks}}", fixCost: "{{nodes.fix.content.costUsd}}" }, ...toNeeds }),
    toolStep("verifier", verifier, {
      arguments: {
        ...ctx,
        checks: "{{nodes.write_tests.content.checks}}",
        before: "{{nodes.write_tests.content.before}}",
        tested: "{{nodes.write_tests.content.tested}}",
        testResult: "{{nodes.write_tests.content.testResult}}",
        fix: "{{nodes.fix.content}}",
      },
      ...toNeeds,
    }),
    toolStep("open_pr", openPr, { arguments: ctx, ...toNeeds }),
    toolStep("gate", gateTool(d, "gate"), { arguments: prArgs("write_tests"), ...toNeeds }),
    toolStep("merge", mergeTool(d, "merge"), { arguments: prArgs("write_tests"), ...toNeeds }),
    toolStep("refix", tirionTool(d, "refix"), {
      arguments: { ...ctx, gate: "{{nodes.gate.content}}", fixCost: "{{nodes.fix.content.costUsd}}", testCost: "{{nodes.write_tests.content.costUsd}}" },
      retry: { maxAttempts: 3, backoffMs: 30_000 },
      ...toNeeds,
    }),
    toolStep("commit_push2", commitTool(d, "commit_push2"), { arguments: ctx, ...toNeeds }),
    toolStep("gate2", gateTool(d, "gate2"), { arguments: prArgs("commit_push2"), ...toNeeds }),
    toolStep("merge2", mergeTool(d, "merge2"), { arguments: prArgs("commit_push2"), ...toNeeds }),
    toolStep("refuse", finalizer("refuse", "refused"), { arguments: ctx }),
    toolStep("needs_you", finalizer("needs_you", "a step failed after its retries"), { arguments: ctx }),
    toolStep("cleanup", cleanupTool(d), { arguments: ctx }),
    outputStep("final"),
  ];
  const edges = [
    workflowEdge("input", "guard"),
    on("guard", "ok", "worktree"), on("guard", "skip", "final"),
    on("worktree", "ok", "fix"), on("worktree", "needs_you", "needs_you"),
    on("fix", "ok", "commit_push"), on("fix", "refused", "refuse"), on("fix", "needs_you", "needs_you"),
    on("commit_push", "ok", "local_checks"), on("commit_push", "needs_you", "needs_you"),
    on("local_checks", "ok", "write_tests"), on("local_checks", "needs_you", "needs_you"),
    on("write_tests", "ok", "verifier"), on("write_tests", "needs_you", "needs_you"),
    on("verifier", "ok", "open_pr"), on("verifier", "refused", "refuse"),
    on("open_pr", "ok", "gate"), on("open_pr", "needs_you", "needs_you"),
    on("gate", "ok", "merge"), on("gate", "red", "refix"), on("gate", "needs_you", "needs_you"),
    on("merge", "ok", "cleanup"), on("merge", "needs_you", "needs_you"),
    on("refix", "ok", "commit_push2"), on("refix", "refused", "refuse"), on("refix", "needs_you", "needs_you"),
    on("commit_push2", "ok", "gate2"), on("commit_push2", "needs_you", "needs_you"),
    on("gate2", "ok", "merge2"), on("gate2", "needs_you", "needs_you"),
    on("merge2", "ok", "cleanup"), on("merge2", "needs_you", "needs_you"),
    workflowEdge("refuse", "cleanup"),
    workflowEdge("needs_you", "cleanup"),
    workflowEdge("cleanup", "final"),
  ];
  return defineWorkflow({ id: "finding", name: "finding", steps, edges });
}
