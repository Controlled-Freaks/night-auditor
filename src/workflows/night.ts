import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineWorkflow, inputStep, mapStep, outputStep, toolStep, type JsonObject, type OmegaWorkflow } from "@future-agi/omega-core";
import { runAuditor, type AuditorResult, type Severity, type SonarIssue } from "../agents/auditor.js";
import { runReporter } from "../agents/reporter.js";
import { bin, spawnEnv } from "../runtime/bins.js";
import { omegaSpendUsd } from "../runtime/budget.js";
import { runsDir } from "../runtime/fsx.js";
import { log } from "../runtime/log.js";
import { ensureBaseBranch } from "../tools/github.js";
import { intake, type Exec as IntakeExec, type IntakeResult } from "../tools/intake.js";
import type { SonarIssue as SonarApiIssue } from "../tools/sonar.js";
import { loadLedger, summaryLine, writeReport, type NightLedger, type Prose } from "../tools/report.js";
import { mkTool, type FindingInput, type NightDeps, type NightInput } from "./deps.js";
import { buildFindingWorkflow } from "./finding.js";
import { fetchTiered } from "./tiers.js";
import { patchFinding, patchLedger, saveLedger } from "./ledger.js";
import { loadMemory, topPatterns, updateMemory } from "../tools/memory.js";
import { replayScore } from "../tools/replay.js";
import { nightEvents } from "../tools/timeline.js";

const NO_SONAR = "Sonar unavailable (SONAR_TOKEN is not set); nothing paid was run";
const ctxOf = (a: JsonObject): NightInput => a.ctx as unknown as NightInput;
const intakeOf = (a: JsonObject): IntakeResult => a.intake as unknown as IntakeResult;

// A JSON array of normalized Sonar issues, as listNewIssues returns them.
function readFindings(path: string): SonarApiIssue[] {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(raw)) throw new Error(`findings file ${path} must be a JSON array`);
  for (const x of raw as Partial<SonarApiIssue>[]) {
    if (!x || typeof x.key !== "string" || typeof x.rule !== "string" || typeof x.file !== "string" || typeof x.message !== "string") {
      throw new Error(`findings file ${path} has an issue without key, rule, file or message`);
    }
  }
  return raw as SonarApiIssue[];
}

async function gitOut(exec: IntakeExec | undefined, cwd: string, args: string[]): Promise<string> {
  if (exec) return (await exec("git", args, { cwd })).stdout;
  return new Promise((res, rej) =>
    execFile(bin("git"), args, { cwd, env: spawnEnv() }, (e, out) => (e ? rej(e instanceof Error ? e : new Error(String(e))) : res(String(out)))),
  );
}

export function buildNightWorkflow(d: NightDeps): OmegaWorkflow {
  const ctx = { ctx: "{{input}}" };
  const withIntake = { ...ctx, intake: "{{nodes.intake.content}}" };

  const intakeTool = mkTool("intake", async (a) => {
    const c = ctxOf(a);
    const r = await intake({ forkRepo: d.cfg.forkRepo, upstreamRepo: d.cfg.upstreamRepo, forkDir: d.cfg.forkDir, day: c.day, mode: c.mode, nightId: c.nightId }, { exec: d.exec });
    await ensureBaseBranch({ repo: d.cfg.forkRepo, K: `${c.nightId}--intake`, branch: `audit/${c.nightId}`, fromSha: r.upstreamSha, exec: d.gh });
    return { ...r };
  });

  const waitBaseline = mkTool(
    "wait_baseline",
    async (a) => {
      if (d.findingsFile) return { status: "skipped", reason: "findings injected, baseline analysis not needed" };
      if (!d.sonar) return { status: "skipped", reason: NO_SONAR };
      const i = intakeOf(a);
      await d.sonar.waitForPrAnalysis({ project: d.cfg.sonarProject, pullRequest: String(i.baselinePr), headSha: i.headSha });
      return { status: "ok" };
    },
    true,
  );

  const fetchFindings = mkTool(
    "fetch_findings",
    async (a) => {
      if (!d.findingsFile && !d.sonar) return { sonar: false, reason: NO_SONAR, issues: [], coverageGaps: [], changedFiles: [] };
      const i = intakeOf(a);
      const nightId = ctxOf(a).nightId;
      const names = (await gitOut(d.exec, d.cfg.forkDir, ["diff", "--name-only", `${i.baselineSha}..${i.upstreamSha}`])).split("\n").filter(Boolean);
      let found: SonarApiIssue[];
      let changedFiles = names;
      let feed: { tier: number; newIssues: number; newLines?: number } | undefined;
      if (d.findingsFile) {
        found = readFindings(d.findingsFile).map((x) => ({ ...x, source: "injected" as const }));
        log("findings.injected", { count: found.length, path: d.findingsFile }, nightId);
      } else {
        const t = await fetchTiered({
          sonar: d.sonar!, project: d.cfg.sonarProject, pullRequest: String(i.baselinePr), organization: process.env.SONAR_ORG,
          changedFiles: names, memory: loadMemory(), excludeRules: d.cfg.backlogExcludeRules,
        });
        log("findings.tier", { tier: t.tier, count: t.issues.length }, nightId);
        found = t.issues;
        // Backlog issues sit outside the day's diff, so their files count as in scope.
        if (t.tier >= 2) changedFiles = [...new Set(found.map((x) => x.file))];
        feed = { tier: t.tier, newIssues: t.newIssues, ...(t.newLines === undefined ? {} : { newLines: t.newLines }) };
      }
      const issues: SonarIssue[] = found.map((x) => ({
        key: x.key, rule: x.rule, severity: x.severity as Severity, file: x.file, line: x.startLine, message: x.message, source: x.source,
      }));
      const out = { sonar: !d.findingsFile, issues: issues as unknown as JsonObject[], coverageGaps: [], changedFiles, ...(feed ? { feed } : {}) };
      return d.findingsFile ? { ...out, findingsFrom: d.findingsFile } : out;
    },
    true,
  );

  const auditor = mkTool("auditor", async (a) => {
    const c = ctxOf(a);
    const f = a.found as JsonObject;
    const issues = f.issues as unknown as SonarIssue[];
    let r: AuditorResult;
    if (issues.length === 0) {
      // Backlog fallback: no issues in hand, so no model call and no cost.
      const reason = f.sonar === false ? String(f.reason) : f.findingsFrom ? "injected findings file has no issues" : "no open Sonar issues left in any tier";
      r = { output: { selected: [], skipped: [{ issueKeys: ["sonar"], reason }] }, source: "fallback", fallbackReason: reason };
    } else {
      const memory = topPatterns(loadMemory());
      const input = { issues, coverageGaps: [], changedFiles: f.changedFiles as string[], maxFindings: c.maxFindings ?? d.cfg.maxFindings, memory };
      r = await runAuditor(input, d.haiku);
    }
    return { selected: r.output.selected, skipped: r.output.skipped, source: r.source } as unknown as JsonObject;
  });

  const saveLedgerTool = mkTool("save_ledger", async (a) => {
    const c = ctxOf(a);
    const i = intakeOf(a);
    const au = a.audit as unknown as Pick<NightLedger, "selected" | "skipped"> & { source: NightLedger["auditorSource"] };
    const from = d.findingsFile ? { findingsFrom: d.findingsFile } : {};
    const feed = (a.found as { feed?: NightLedger["feed"] } | undefined)?.feed;
    // A resume keeps the ledger as it is; only a first run writes it.
    const l: NightLedger = loadLedger(c.nightId) ?? {
      nightId: c.nightId,
      mode: c.mode,
      day: c.day,
      repo: d.cfg.forkRepo,
      startedAt: new Date().toISOString(),
      upstreamSha: i.upstreamSha,
      baselinePr: { url: `https://github.com/${d.cfg.forkRepo}/pull/${i.baselinePr}` },
      cost: { omegaUsd: 0, tirionUsd: 0, capUsd: d.cfg.tirionNightUsd + d.cfg.omegaMaxRunUsd },
      selected: au.selected,
      skipped: au.skipped,
      auditorSource: au.source,
      ...from,
      ...(feed ? { feed } : {}),
      ...(d.preflight ? { preflight: d.preflight } : {}),
      findings: au.selected.map((s) => ({ findingId: s.findingId, K: `${c.nightId}--${s.findingId}`, status: "pending", gates: [] })),
    };
    saveLedger(l);
    const items: FindingInput[] = l.selected.map((finding) => ({
      nightId: c.nightId, mode: c.mode, day: c.day, baseSha: i.upstreamSha, baselinePr: i.baselinePr, finding,
    }));
    return { items: items as unknown as JsonObject[] };
  });

  const reporter = mkTool("reporter", async (a) => {
    const c = ctxOf(a);
    patchLedger(c.nightId, { endedAt: loadLedger(c.nightId)?.endedAt ?? new Date().toISOString() });
    const l = loadLedger(c.nightId)!;
    const r = await runReporter(l, d.haiku);
    return { prose: r.prose as unknown as JsonObject, source: r.source };
  });

  const publish = mkTool("publish_report", async (a) => {
    const c = ctxOf(a);
    let l = loadLedger(c.nightId)!;
    if (l.mode === "replay" && l.upstreamSha && !l.findings.some((f) => f.replay)) {
      const hits = await replayScore(d.cfg.forkDir, l.upstreamSha, l.selected);
      for (const f of l.findings) if (hits[f.findingId]) patchFinding(c.nightId, f.findingId, { replay: hits[f.findingId] });
      l = loadLedger(c.nightId)!;
    }
    const learned = updateMemory(l);
    const events = nightEvents(join(runsDir(c.nightId), "night.log"), join(runsDir(), "night-shift.log"));
    const prose = (a.reporter as { prose?: Prose } | undefined)?.prose;
    const effects = join(runsDir(c.nightId), "effects.jsonl");
    const effectsCount = existsSync(effects) ? readFileSync(effects, "utf8").split("\n").filter(Boolean).length : 0;
    const path = writeReport(l, d.reportsDir ?? "reports", { logPath: join(runsDir(c.nightId), "night.log"), effectsCount, now: new Date().toISOString(), prose, events, learned });
    const marker = join(runsDir(c.nightId), "sent.marker");
    if (d.notify && !existsSync(marker)) {
      // At most once: the marker lands before the send.
      writeFileSync(marker, new Date().toISOString());
      await d.notify(summaryLine(l, path));
    }
    log("budget", { omegaUsd: omegaSpendUsd(), tirionUsd: l.cost.tirionUsd }, c.nightId);
    return { reportPath: path };
  });

  return defineWorkflow({
    id: "night",
    name: "night",
    steps: [
      inputStep("input"),
      toolStep("intake", intakeTool, { arguments: ctx }),
      toolStep("wait_baseline", waitBaseline, { arguments: withIntake }),
      toolStep("fetch_findings", fetchFindings, { arguments: withIntake }),
      toolStep("auditor", auditor, { arguments: { ...ctx, found: "{{nodes.fetch_findings.content}}" } }),
      toolStep("save_ledger", saveLedgerTool, { arguments: { ...withIntake, audit: "{{nodes.auditor.content}}", found: "{{nodes.fetch_findings.content}}" } }),
      mapStep("findings", buildFindingWorkflow(d), { inputFrom: "nodes.save_ledger.content.items", maxConcurrency: 1 }),
      toolStep("reporter", reporter, { arguments: ctx }),
      toolStep("publish_report", publish, { arguments: { ...ctx, reporter: "{{nodes.reporter.content}}" } }),
      outputStep("final", { inputFrom: "nodes.publish_report.content" }),
    ],
  });
}
