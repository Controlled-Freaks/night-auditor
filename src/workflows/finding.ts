import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defineWorkflow, inputStep, outputStep, toolStep, workflowEdge, type JsonObject, type OmegaWorkflow } from "@future-agi/omega-core";
import { runVerifier } from "../agents/verifier.js";
import { isBudgetExceeded, omegaSpendUsd } from "../runtime/budget.js";
import { runsDir, writeAtomic } from "../runtime/fsx.js";
import { log } from "../runtime/log.js";
import { branchOf, changedLines, commitIfChanged, diffStat, ensureWorktree, keyOf, pushBranch } from "../tools/git.js";
import { ensurePr, mergeIfGreen } from "../tools/github.js";
import { loadLedger } from "../tools/report.js";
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
const tail = (s: string, n = 2000): string => (s.length > n ? s.slice(-n) : s);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
}

export interface ChecksResult extends JsonObject {
  ran: boolean;
  passed: boolean;
  skipped: string | null;
  cmd: string | null;
  tail: string;
}

// Target repo tests for the changed package only; no test command means skip, not fail.
export async function localChecks(wt: string, baseSha: string, testCmd?: string): Promise<ChecksResult> {
  // ponytail: Stryker --mutate on changed lines and 50x reruns of new tests are a separate milestone.
  const cmd = testCmd ?? (existsSync(join(wt, "package.json")) ? `pnpm vitest run --changed ${baseSha}` : undefined);
  const skip = (reason: string, out = ""): ChecksResult => ({ ran: false, passed: true, skipped: reason, cmd: cmd ?? null, tail: out });
  if (!cmd) return skip("no test command");
  try {
    const r = await run("sh", ["-c", cmd], { cwd: wt, timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
    return { ran: true, passed: true, skipped: null, cmd, tail: tail(r.stdout + r.stderr) };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    const out = tail(`${e.stdout ?? ""}${e.stderr ?? ""}`);
    if (e.code === 127) return skip("no test command", out);
    return { ran: true, passed: false, skipped: null, cmd, tail: out };
  }
}

const refixKey = (K: string): string => `${K}.r2`;

function fixPrompt(c: FindingInput, d: NightDeps): string {
  const f = c.finding;
  return [
    `Fix ${f.rule} in file ${f.file} lines ${f.lines[0]}-${f.lines[1]}.`,
    f.why,
    `Hint: ${f.fixHint}`,
    `Keep the diff under ${d.cfg.diffCap} changed lines. Change only that file and its tests. Do not commit.`,
  ].join("\n");
}

function refixPrompt(c: FindingInput, gate: JsonObject): string {
  const bad = ((gate.conditions as { status: string; metricKey: string; actualValue: string }[] | undefined) ?? [])
    .filter((x) => x.status === "ERROR")
    .map((x) => `${x.metricKey}=${x.actualValue}`);
  return `The quality gate failed on file ${c.finding.file} after your fix: ${bad.join(", ") || "no detail"}.\nFix what the gate flags. Do not commit.`;
}

function tirionOut(r: TirionRunResult): Out {
  const base = { costUsd: r.costUsd, resultPath: r.resultPath };
  if (r.status === "ok") return { status: "ok", ...base };
  return { status: r.status, reason: r.reason ?? r.classification, ...base };
}

function claimOf(resultPath: string, c: FindingInput): string {
  try {
    const t = (JSON.parse(readFileSync(resultPath, "utf8")) as { final_text?: string }).final_text;
    if (t) return t;
  } catch {
    // no result file: fall back to the finding text
  }
  return `Fix ${c.finding.rule} in ${c.finding.file}`;
}

async function numstat(wt: string, base: string): Promise<{ files: number; added: number; removed: number }> {
  let files = 0, added = 0, removed = 0;
  for (const l of (await git(wt, ["diff", "--numstat", `${base}...HEAD`])).split("\n").filter(Boolean)) {
    const [a = "0", r = "0"] = l.split("\t");
    files++;
    added += Number(a) || 0;
    removed += Number(r) || 0;
  }
  return { files, added, removed };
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
    if (sumNightTirionCost(runsDir(), c.nightId) >= d.cfg.tirionNightUsd) return skip("Tirion night budget reached", "budget");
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
    const before = name === "fix" ? 0 : Number(a.fixCost ?? 0);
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
      const gates = [...(f?.gates ?? []).filter((x) => x.attempt !== attempt), { attempt, status: green ? ("OK" as const) : ("ERROR" as const) }];
      patchFinding(c.nightId, c.finding.findingId, { gates });
      const conditions = g.conditions as unknown as JsonObject[];
      if (green) return { status: "ok", gate: g.status, conditions };
      if (attempt === 2) return { status: "needs_you", gate: g.status, conditions, reason: "gate still red after one refix" };
      return { status: "red", gate: g.status, conditions };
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

function finalizer(name: "refuse" | "needs_you", fallback: string) {
  return stepTool(name, async (a) => {
    const c = ctxOf(a);
    const f = loadLedger(c.nightId)?.findings.find((x) => x.findingId === c.finding.findingId);
    // A step that failed past its retries never wrote a reason; fill it in.
    if (f?.status === "pending" || !f?.reason) patchFinding(c.nightId, c.finding.findingId, { status: name === "refuse" ? "refused" : "needs_you", reason: f?.reason ?? fallback });
    return { status: name === "refuse" ? "refused" : "needs_you" };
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
    return { status: "ok", path: w.path, branch: w.branch };
  });
  const checks = stepTool("local_checks", async (a) => {
    const c = ctxOf(a);
    const r = await localChecks(wtPath(d, c), c.baseSha, d.testCmd);
    writeAtomic(join(runsDir(c.nightId), "checks", `${keyFor(c)}.json`), JSON.stringify(r, null, 2));
    return { status: "ok", checks: r };
  });
  const verifier = stepTool("verifier", async (a) => {
    const c = ctxOf(a);
    const wt = wtPath(d, c);
    const checks = (a.checks as ChecksResult | undefined) ?? { passed: false, skipped: null, tail: "", cmd: null, ran: false };
    const lines = await changedLines(wt, c.baseSha);
    const diff = await git(wt, ["diff", `${c.baseSha}...HEAD`]);
    const claim = claimOf(String((a.fix as JsonObject | undefined)?.resultPath ?? ""), c);
    const summary = checks.skipped ? `skipped: ${checks.skipped}` : checks.tail;
    let v;
    try {
      v = await runVerifier({ finding: c.finding, diff, claim, checks: { testsPassed: checks.passed, testSummary: summary } }, d.opus);
    } catch (err) {
      if (!isBudgetExceeded(err)) throw err;
      v = { verdict: "reject" as const, reasons: ["Omega budget exceeded before verification"], claimMismatches: [] };
    }
    if (lines.totalChanged > d.cfg.diffCap) v = { ...v, verdict: "reject" as const, reasons: [...v.reasons, `diff over ${d.cfg.diffCap} changed lines`] };
    const stat = await numstat(wt, c.baseSha);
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
    toolStep("verifier", verifier, { arguments: { ...ctx, checks: "{{nodes.local_checks.content.checks}}", fix: "{{nodes.fix.content}}" }, ...toNeeds }),
    toolStep("open_pr", openPr, { arguments: ctx, ...toNeeds }),
    toolStep("gate", gateTool(d, "gate"), { arguments: prArgs("commit_push"), ...toNeeds }),
    toolStep("merge", mergeTool(d, "merge"), { arguments: prArgs("commit_push"), ...toNeeds }),
    toolStep("refix", tirionTool(d, "refix"), {
      arguments: { ...ctx, gate: "{{nodes.gate.content}}", fixCost: "{{nodes.fix.content.costUsd}}" },
      retry: { maxAttempts: 3, backoffMs: 30_000 },
      ...toNeeds,
    }),
    toolStep("commit_push2", commitTool(d, "commit_push2"), { arguments: ctx, ...toNeeds }),
    toolStep("gate2", gateTool(d, "gate2"), { arguments: prArgs("commit_push2"), ...toNeeds }),
    toolStep("merge2", mergeTool(d, "merge2"), { arguments: prArgs("commit_push2"), ...toNeeds }),
    toolStep("refuse", finalizer("refuse", "refused"), { arguments: ctx }),
    toolStep("needs_you", finalizer("needs_you", "a step failed after its retries"), { arguments: ctx }),
    outputStep("final"),
  ];
  const edges = [
    workflowEdge("input", "guard"),
    on("guard", "ok", "worktree"), on("guard", "skip", "final"),
    on("worktree", "ok", "fix"), on("worktree", "needs_you", "needs_you"),
    on("fix", "ok", "commit_push"), on("fix", "refused", "refuse"), on("fix", "needs_you", "needs_you"),
    on("commit_push", "ok", "local_checks"), on("commit_push", "needs_you", "needs_you"),
    on("local_checks", "ok", "verifier"), on("local_checks", "needs_you", "needs_you"),
    on("verifier", "ok", "open_pr"), on("verifier", "refused", "refuse"),
    on("open_pr", "ok", "gate"), on("open_pr", "needs_you", "needs_you"),
    on("gate", "ok", "merge"), on("gate", "red", "refix"), on("gate", "needs_you", "needs_you"),
    on("merge", "ok", "final"), on("merge", "needs_you", "needs_you"),
    on("refix", "ok", "commit_push2"), on("refix", "refused", "refuse"), on("refix", "needs_you", "needs_you"),
    on("commit_push2", "ok", "gate2"), on("commit_push2", "needs_you", "needs_you"),
    on("gate2", "ok", "merge2"), on("gate2", "needs_you", "needs_you"),
    on("merge2", "ok", "final"), on("merge2", "needs_you", "needs_you"),
    workflowEdge("refuse", "final"),
    workflowEdge("needs_you", "final"),
  ];
  return defineWorkflow({ id: "finding", name: "finding", steps, edges });
}
