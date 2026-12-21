import { createHash } from "node:crypto";
import type { AgentSpec, ContentPart, ModelProvider } from "@future-agi/omega-core";
import { isBudgetExceeded } from "../runtime/budget.js";
import { isDemoted, patternKey, type MemoryEntry } from "../tools/memory.js";
import type { IssueSource } from "../tools/sonar.js";

export type Severity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";
export type Risk = "low" | "medium" | "high";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: Severity;
  file: string;
  line?: number;
  message: string;
  effortMin?: number;
  source?: IssueSource;
}

export interface CoverageGap {
  file: string;
  lines: [number, number][];
}

export interface AuditorInput {
  issues: SonarIssue[];
  coverageGaps: CoverageGap[];
  changedFiles: string[];
  maxFindings: number;
  // Past outcomes per rule+file, top 20 at most; never sent to Tirion.
  memory?: MemoryEntry[];
}

export interface SelectedFinding {
  findingId: string;
  issueKeys: string[];
  file: string;
  lines: [number, number];
  rule: string;
  why: string;
  fixHint: string;
  risk: Risk;
  source?: IssueSource;
}

export interface SkippedDetail {
  key: string;
  rule: string;
  file: string;
  line?: number;
}

export interface SkippedItem {
  issueKeys: string[];
  reason: string;
  // Rule, file and line per key; absent on old ledgers.
  details?: SkippedDetail[];
}

function detailsOf(keys: string[], issues: SonarIssue[]): SkippedDetail[] {
  const out: SkippedDetail[] = [];
  for (const key of keys) {
    const i = issues.find((x) => x.key === key);
    if (i) out.push({ key, rule: i.rule, file: i.file, ...(i.line ? { line: i.line } : {}) });
  }
  return out;
}

const skippedItem = (issues: SonarIssue[], keys: string[], reason: string): SkippedItem => ({ issueKeys: keys, reason, details: detailsOf(keys, issues) });

export interface AuditorOutput {
  selected: SelectedFinding[];
  skipped: SkippedItem[];
}

export interface AuditorResult {
  output: AuditorOutput;
  source: "model" | "fallback";
  fallbackReason?: string;
}

// Omega-compatible agent definition; the model id is the provider id.
export const auditorAgent: AgentSpec = {
  id: "auditor",
  name: "auditor",
  model: "na-haiku",
  instructions: [
    "You are the auditor. You get Sonar issues, coverage gaps, the changed files and a maximum N.",
    "Rank issues by severity x fix-confidence x blast radius and pick at most N.",
    "Only pick issues whose file is in changedFiles. Use findingId and issueKeys exactly as given in the input.",
    "Each issue has a source: prefer new-code over touched-file backlog over backlog at equal risk.",
    "memory lists past outcomes per rule and file; avoid patterns refused 2 or more times.",
    'Reply with JSON only: {"selected":[{"findingId","issueKeys","file","lines":[start,end],"rule","why","fixHint","risk":"low|medium|high"}],"skipped":[{"issueKeys","reason"}]}.',
  ].join("\n"),
};

// design section 1: stable across reruns and replays
export function findingId(issue: SonarIssue): string {
  const raw = `${issue.rule}|${issue.file}|${issue.line ?? 0}|${issue.key}`;
  return "f-" + createHash("sha1").update(raw).digest("hex").slice(0, 10);
}

const SEVERITY_WEIGHT: Record<Severity, number> = { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 };

// Lower is preferred; issues without a source rank with new code.
const SOURCE_RANK: Record<string, number> = { "new-code": 0, injected: 0, "touched-file backlog": 1, backlog: 2 };
const sourceRank = (i: SonarIssue): number => SOURCE_RANK[i.source ?? "new-code"] ?? 0;

function confidence(effortMin: number | undefined): number {
  if (effortMin === undefined) return 0.5;
  if (effortMin <= 10) return 1.0;
  if (effortMin <= 30) return 0.6;
  return 0.3;
}

function riskOf(severity: Severity): Risk {
  if (severity === "BLOCKER" || severity === "CRITICAL") return "high";
  return severity === "MAJOR" ? "medium" : "low";
}

// Deterministic ranking, also the fallback when the model is unusable.
export function rankIssues(input: AuditorInput): AuditorOutput {
  const changed = new Set(input.changedFiles);
  const skipped: SkippedItem[] = [];
  const demoted = new Set((input.memory ?? []).filter(isDemoted).map((m) => patternKey(m.rule, m.file)));
  const candidates: { issue: SonarIssue; score: number; demoted: boolean }[] = [];
  for (const issue of input.issues) {
    if (!changed.has(issue.file)) skipped.push(skippedItem(input.issues, [issue.key], "not in changed files"));
    else candidates.push({ issue, score: SEVERITY_WEIGHT[issue.severity] * confidence(issue.effortMin), demoted: demoted.has(patternKey(issue.rule, issue.file)) });
  }
  candidates.sort(
    (a, b) =>
      Number(a.demoted) - Number(b.demoted) ||
      b.score - a.score ||
      sourceRank(a.issue) - sourceRank(b.issue) ||
      a.issue.file.localeCompare(b.issue.file) ||
      (a.issue.line ?? 0) - (b.issue.line ?? 0) ||
      a.issue.key.localeCompare(b.issue.key),
  );
  const cap = Math.max(0, input.maxFindings);
  const selected: SelectedFinding[] = [];
  for (const { issue } of candidates.slice(0, cap)) {
    const line = issue.line ?? 1;
    selected.push({
      findingId: findingId(issue),
      issueKeys: [issue.key],
      file: issue.file,
      lines: [line, line],
      rule: issue.rule,
      why: `${issue.severity} ${issue.rule}: ${issue.message}`,
      fixHint: issue.message,
      risk: riskOf(issue.severity),
      ...(issue.source ? { source: issue.source } : {}),
    });
  }
  for (const { issue } of candidates.slice(cap)) {
    skipped.push(skippedItem(input.issues, [issue.key], "ranked below the maxFindings cap"));
  }
  return { selected, skipped };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

// Throws on any shape problem or on ids/keys/files that are not in the input; caps at maxFindings.
export function validateAuditorOutput(raw: unknown, input: AuditorInput): AuditorOutput {
  if (!isObj(raw) || !Array.isArray(raw.selected) || !Array.isArray(raw.skipped)) throw new Error("bad shape");
  const ids = new Set(input.issues.map(findingId));
  const keys = new Set(input.issues.map((i) => i.key));
  const changed = new Set(input.changedFiles);
  const seen = new Set<string>();
  const selected: SelectedFinding[] = [];
  for (const s of raw.selected as unknown[]) {
    if (!isObj(s)) throw new Error("bad selected item");
    const { findingId: id, issueKeys, file, lines, rule, why, fixHint, risk } = s;
    if (!isStr(id) || !isStr(file) || !isStr(rule) || !isStr(why) || !isStr(fixHint)) throw new Error("bad selected fields");
    if (!isStrArr(issueKeys) || issueKeys.length === 0) throw new Error("bad issueKeys");
    if (!Array.isArray(lines) || lines.length !== 2 || !lines.every((n) => Number.isInteger(n))) throw new Error("bad lines");
    if (risk !== "low" && risk !== "medium" && risk !== "high") throw new Error("bad risk");
    if (!ids.has(id) || seen.has(id)) throw new Error(`unknown or duplicate findingId ${id}`);
    if (!issueKeys.every((k) => keys.has(k))) throw new Error("unknown issue key");
    if (!changed.has(file)) throw new Error("file not in changedFiles");
    seen.add(id);
    // The source comes from the input issue, never from the model.
    const source = input.issues.find((i) => findingId(i) === id)?.source;
    selected.push({ findingId: id, issueKeys, file, lines: [lines[0] as number, lines[1] as number], rule, why, fixHint, risk, ...(source ? { source } : {}) });
  }
  const skipped: SkippedItem[] = [];
  for (const s of raw.skipped as unknown[]) {
    if (!isObj(s) || !isStrArr(s.issueKeys) || !isStr(s.reason)) throw new Error("bad skipped item");
    if (!s.issueKeys.every((k) => keys.has(k))) throw new Error("unknown issue key");
    skipped.push(skippedItem(input.issues, s.issueKeys, s.reason));
  }
  return { selected: selected.slice(0, Math.max(0, input.maxFindings)), skipped };
}

export function textOf(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

// Models sometimes wrap JSON in a code fence.
export function parseJson(text: string): unknown {
  let t = text.trim();
  if (t.startsWith("```")) {
    t = t.slice(3);
    if (t.slice(0, 4).toLowerCase() === "json") t = t.slice(4);
    t = t.trimStart();
  }
  if (t.endsWith("```")) t = t.slice(0, -3).trimEnd();
  return JSON.parse(t);
}

function prompt(input: AuditorInput): string {
  const issues = input.issues.map((i) => ({ findingId: findingId(i), ...i }));
  return JSON.stringify({ maxFindings: input.maxFindings, changedFiles: input.changedFiles, issues, coverageGaps: input.coverageGaps, memory: input.memory ?? [] });
}

export async function runAuditor(input: AuditorInput, provider: ModelProvider): Promise<AuditorResult> {
  try {
    const res = await provider.generate({
      agent: auditorAgent,
      messages: [
        { role: "system", content: auditorAgent.instructions },
        { role: "user", content: prompt(input) },
      ],
      tools: [],
      modalities: ["text"],
    });
    return { output: validateAuditorOutput(parseJson(textOf(res.content)), input), source: "model" };
  } catch (err) {
    const fallbackReason = isBudgetExceeded(err) ? "budget exceeded" : `invalid model output: ${(err as Error).message}`;
    return { output: rankIssues(input), source: "fallback", fallbackReason };
  }
}
