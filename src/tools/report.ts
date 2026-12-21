import { join } from "node:path";
import type { SelectedFinding, SkippedDetail, SkippedItem } from "../agents/auditor.js";
import { readJson, runsDir, writeAtomic } from "../runtime/fsx.js";
import type { ReplayHit } from "./replay.js";
import { renderTimeline, type LogEvent } from "./timeline.js";

export type GateIssue = { rule: string; file: string; line: number; message: string };

export type FindingStatus = "merged" | "refused" | "needs_you" | "pending";

export interface LedgerFinding {
  findingId: string;
  K: string;
  status: FindingStatus;
  prUrl?: string;
  diffUrl?: string;
  mergeSha?: string;
  diffStat?: { files: number; added: number; removed: number; sourceChanged?: number; testChanged?: number };
  verifier?: { verdict: string; reasons: string[]; claimMismatches: string[] };
  gates: { attempt: number; status: "OK" | "ERROR"; analysisUrl?: string; issues?: GateIssue[] }[];
  // skipped and failed are absent on old ledgers.
  tests?: { passed: number; total: number; added: number; skipped?: number; failed?: number };
  mutation?: { killed: number; total: number; before?: { killed: number; total: number }; after?: { killed: number; total: number } };
  testStep?: string;
  reruns?: { green: number; total: number };
  // Fix PR gate: its status and the new_violations condition value, when Sonar reported one.
  sonar?: { gate: string; newViolations?: number };
  replay?: ReplayHit;
  reason?: string;
  costUsd?: number;
}

// The contract runs/<night>/ledger.json follows.
export interface NightLedger {
  nightId: string;
  mode: "live" | "replay";
  day: string;
  repo: string;
  startedAt: string;
  upstreamSha?: string;
  endedAt?: string;
  bundlePr?: { url: string; number: number };
  bundleMergeSha?: string;
  baselinePr?: { url: string };
  cost: { omegaUsd: number; tirionUsd: number; capUsd: number };
  selected: SelectedFinding[];
  skipped: SkippedItem[];
  auditorSource: "model" | "fallback";
  findingsFrom?: string;
  // Which tier fed the night: 0 none, 1 new code, 2 touched files, 3 backlog.
  feed?: { tier: 0 | 1 | 2 | 3; newIssues: number; newLines?: number };
  preflight?: { name: string; ok: boolean; detail: string }[];
  findings: LedgerFinding[];
  crashes?: { at: string; resumedAt: string; step: string }[];
}

export interface ProseSentence {
  text: string;
  factIds: string[];
}

export interface ProseSection {
  name: string;
  sentences: ProseSentence[];
}

export interface Prose {
  sections: ProseSection[];
}

export interface ReportExtras {
  logPath?: string;
  effectsCount?: number;
  now?: string;
  prose?: Prose;
  events?: LogEvent[];
  learned?: string[];
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const isHttp = (url: string): boolean => /^https?:\/\/[^\s"'<>]+$/i.test(url);

// Only http(s) becomes a link; anything else is shown as escaped text.
function link(url: string | undefined, label?: string): string {
  if (!url) return "";
  return isHttp(url) ? `<a href="${escapeHtml(url)}">${escapeHtml(label ?? url)}</a>` : escapeHtml(url);
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
const hhmm = (iso: string): string => (iso.length >= 16 ? iso.slice(11, 16) : iso);
const totalUsd = (l: NightLedger): number => l.cost.omegaUsd + l.cost.tirionUsd;
const count = (l: NightLedger, s: FindingStatus): number => l.findings.filter((f) => f.status === s).length;

export function duration(l: NightLedger): string {
  if (!l.endedAt) return "in progress";
  const ms = Date.parse(l.endedAt) - Date.parse(l.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return "in progress";
  const mins = Math.floor(ms / 60000);
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

export function verdict(l: NightLedger): string {
  const needs = count(l, "needs_you");
  if (l.selected.length === 0) return "Quiet night. Nothing to reconcile.";
  if (needs > 0) return needs === 1 ? "1 discrepancy needs the manager." : `${needs} discrepancies need the manager.`;
  if (l.findings.length > 0 && l.findings.every((f) => f.status === "merged")) return "Books balanced.";
  return "No discrepancy needs the manager, but not everything was merged.";
}

const rowOf = (l: NightLedger, id: string): SelectedFinding | undefined => l.selected.find((s) => s.findingId === id);

const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;

// One line per reason; old ledgers without details give a count, never raw keys.
export function skippedLines(skipped: SkippedItem[]): string[] {
  const byReason = new Map<string, { det: SkippedDetail[]; n: number }>();
  for (const s of skipped) {
    const g = byReason.get(s.reason) ?? { det: [], n: 0 };
    if (s.details?.length) g.det.push(...s.details);
    else if (!(s.issueKeys.length === 1 && s.issueKeys[0] === "sonar")) g.n += s.issueKeys.length;
    byReason.set(s.reason, g);
  }
  return [...byReason].map(([reason, g]) => {
    const files = new Map<string, number[]>();
    for (const d of g.det) files.set(`${d.rule} ${d.file}`, [...(files.get(`${d.rule} ${d.file}`) ?? []), ...(d.line ? [d.line] : [])]);
    const parts = [...files].map(([k, ls]) => (ls.length ? `${k}:${ls.join(", ")}` : k));
    if (g.n > 0) parts.push(plural(g.n, "issue"));
    return parts.length ? `Skipped ${parts.join("; ")}: ${reason}` : `Skipped: ${reason}`;
  });
}

// States which tier fed the night, from the ledger feed field.
export function feedLine(l: NightLedger): string {
  const f = l.feed;
  if (!f) return "";
  const lines = f.newLines === undefined ? "" : ` across ${plural(f.newLines, "new line")}`;
  const head = `Yesterday's new code had ${plural(f.newIssues, "Sonar issue")}${lines}`;
  const m = l.selected.length;
  if (f.tier === 1) return `${head}; tonight worked on ${m === 1 ? "1 of them" : `${m} of them`}.`;
  if (f.tier === 2) return `${head}; tonight worked on ${plural(m, "older issue")} in files the day touched.`;
  if (f.tier === 3) return `${head}; tonight worked on ${plural(m, "older issue")} from the main branch backlog.`;
  return `${head}; no open older issues were left to work on.`;
}

const srcLabel = (sel: SelectedFinding | undefined): string => (sel?.source ? `source ${sel.source}` : "");

function header(l: NightLedger): string {
  const feed = feedLine(l);
  return [
    `<header id="header">`,
    `<h1>Night audit for ${escapeHtml(l.day)}</h1>`,
    `<p class="verdict">${escapeHtml(verdict(l))}</p>`,
    `<p>Night ${escapeHtml(l.nightId)} (${escapeHtml(l.mode)}) on ${escapeHtml(l.repo)}. Hours worked: ${escapeHtml(duration(l))}.</p>`,
    ...(feed ? [`<p id="feed">${escapeHtml(feed)}</p>`] : []),
    `<p>Omega ${usd(l.cost.omegaUsd)} + Tirion ${usd(l.cost.tirionUsd)} = ${usd(totalUsd(l))} of ${usd(l.cost.capUsd)} cap</p>`,
    `</header>`,
  ].join("\n");
}

// Fact ids stay in data-facts; a trailing [id] the model wrote is not shown.
const stripRefs = (s: string): string => s.replace(/(\s*\[[^\]]*\])+\s*$/, "");

function notes(prose: Prose | undefined): string {
  const ps = (prose?.sections ?? []).flatMap((s) => s.sentences).map((x) => `<p data-facts="${escapeHtml(x.factIds.join(" "))}">${escapeHtml(stripRefs(x.text))}</p>`);
  if (ps.length === 0) return "";
  return `<section id="notes">\n<h2>Notes</h2>\n${ps.join("\n")}\n</section>`;
}

function needsYou(l: NightLedger): string {
  const items = l.findings.filter((f) => f.status === "needs_you");
  const lines = items.slice(0, 3).map((f) => {
    const sel = rowOf(l, f.findingId);
    const where = sel ? ` (${escapeHtml(sel.file)}:${sel.lines[0]}${sel.source ? `, ${escapeHtml(srcLabel(sel))}` : ""})` : "";
    const pr = f.prUrl ? ` ${link(f.prUrl, "PR")}` : "";
    const step = f.testStep ? ` | ${escapeHtml(f.testStep)}` : "";
    return `<li>${escapeHtml(f.reason ?? "no reason recorded")}${where}${pr}${step}</li>`;
  });
  const more = items.length > 3 ? `<p>and ${items.length - 3} more</p>` : "";
  const body = items.length === 0 ? "<p>Nothing needs you.</p>" : `<ul>\n${lines.join("\n")}\n</ul>\n${more}`;
  return `<section id="needs-you">\n<h2>Needs you</h2>\n${body}\n</section>`;
}

function testsText(t: NonNullable<LedgerFinding["tests"]>): string {
  if (t.skipped === undefined && t.failed === undefined) return `tests ${t.passed}/${t.total} passed, ${t.added} added`;
  return `tests ${t.passed} passed, ${t.skipped ?? 0} skipped, ${t.failed ?? 0} failed, ${t.added} added`;
}

function mergedRow(l: NightLedger, f: LedgerFinding): string {
  const sel = rowOf(l, f.findingId);
  const parts: string[] = [];
  parts.push(`<strong>${escapeHtml(sel?.rule ?? f.findingId)}</strong>`);
  if (sel) parts.push(`${escapeHtml(sel.file)}:${sel.lines[0]}-${sel.lines[1]}`);
  if (sel?.source) parts.push(escapeHtml(srcLabel(sel)));
  if (f.diffUrl) parts.push(link(f.diffUrl, "diff"));
  if (f.diffStat) parts.push(`${f.diffStat.files} files, +${f.diffStat.added} -${f.diffStat.removed}`);
  if (f.tests) parts.push(testsText(f.tests));
  if (f.mutation) {
    const b = f.mutation.before;
    parts.push(f.mutation.total === 0 ? "no mutants on the changed lines" : `mutants killed ${f.mutation.killed}/${f.mutation.total}${b ? ` (before tests ${b.killed}/${b.total})` : ""}`);
  }
  if (f.testStep) parts.push(escapeHtml(f.testStep));
  if (f.reruns) parts.push(`reruns ${f.reruns.green}/${f.reruns.total} green`);
  if (f.verifier) {
    const first = f.verifier.reasons[0];
    parts.push(`verifier ${escapeHtml(f.verifier.verdict)}${first ? `: ${escapeHtml(first)}` : ""}`);
  }
  return `<li>${parts.join(" | ")}</li>`;
}

function reconciled(l: NightLedger): string {
  const merged = l.findings.filter((f) => f.status === "merged");
  const out = [`<section id="reconciled">`, `<h2>Reconciled (merged)</h2>`];
  if (l.bundlePr) out.push(`<p>Bundle PR: ${link(l.bundlePr.url, `#${l.bundlePr.number}`)}</p>`);
  out.push(merged.length === 0 ? "<p>Nothing merged.</p>" : `<ul>\n${merged.map((f) => mergedRow(l, f)).join("\n")}\n</ul>`);
  if (l.bundleMergeSha) out.push(`<p>To undo the bundle:</p>\n<pre><code>git revert -m 1 ${escapeHtml(l.bundleMergeSha)}</code></pre>`);
  out.push(`</section>`);
  return out.join("\n");
}

function refused(l: NightLedger): string {
  const items: string[] = [];
  for (const f of l.findings.filter((x) => x.status === "refused")) {
    const sel = rowOf(l, f.findingId);
    const why = f.reason ?? f.verifier?.reasons[0] ?? "no reason recorded";
    const src = sel?.source ? ` [${escapeHtml(srcLabel(sel))}]` : "";
    items.push(`<li>${escapeHtml(sel?.rule ?? f.findingId)} ${escapeHtml(sel?.file ?? "")}${src}: ${escapeHtml(why)}</li>`);
  }
  for (const t of skippedLines(l.skipped)) items.push(`<li>${escapeHtml(t)}</li>`);
  const body = items.length === 0 ? "<p>Nothing refused.</p>" : `<ul>\n${items.join("\n")}\n</ul>`;
  return `<section id="refused">\n<h2>Refused and why</h2>\n${body}\n</section>`;
}

function gateHistory(l: NightLedger): string {
  const items: string[] = [];
  for (const f of l.findings) {
    if (!f.gates.some((g) => g.status === "ERROR")) continue;
    const fixed = f.gates.at(-1)?.status === "OK";
    const what = fixed ? (f.status === "merged" ? "blocked, then fixed and merged" : "blocked, then fixed") : "blocked, refix still red, needs you";
    const attempts = f.gates.map((g) => `attempt ${g.attempt} ${g.status}${g.analysisUrl ? ` (${link(g.analysisUrl, "analysis")})` : ""}`);
    const issues = f.gates.flatMap((g) => g.issues ?? []).map((i) => `<li>${escapeHtml(`${i.file}:${i.line} ${i.rule} ${i.message}`)}</li>`);
    const list = issues.length ? `\n<ul>\n${issues.join("\n")}\n</ul>` : "";
    items.push(`<li>${escapeHtml(f.findingId)}: ${what}. ${attempts.join(", ")}${list}</li>`);
  }
  const body = items.length === 0 ? "<p>No gate blocked a fix tonight.</p>" : `<ul>\n${items.join("\n")}\n</ul>`;
  return `<section id="gate-history">\n<h2>Gate history</h2>\n${body}\n</section>`;
}

const UPSTREAM_COMMIT = "https://github.com/sveltejs/svelte/commit/";

function sonarDeltas(l: NightLedger): string {
  const rows = l.findings.map((f) => {
    const sel = rowOf(l, f.findingId);
    const s = f.sonar;
    const cells = s
      ? [`${sel?.issueKeys.length ?? "n/a"}`, escapeHtml(s.gate), s.newViolations === undefined ? "n/a" : String(s.newViolations)]
      : ["Sonar unavailable", "", ""];
    const src = sel?.source ? ` [${escapeHtml(srcLabel(sel))}]` : "";
    return `<tr><td>${escapeHtml(sel?.rule ?? f.findingId)} ${escapeHtml(sel?.file ?? "")}${src}</td><td>${cells.join("</td><td>")}</td></tr>`;
  });
  const head = "<tr><th>Fix</th><th>Issues targeted</th><th>Gate</th><th>New issues on the fix PR (gate new_violations)</th></tr>";
  const body = rows.length === 0 ? "<p>No fixes were attempted.</p>" : `<table>\n${head}\n${rows.join("\n")}\n</table>`;
  return `<section id="sonar">\n<h2>Sonar deltas</h2>\n${body}\n</section>`;
}

function timeline(extras: ReportExtras): string {
  return `<section id="timeline">\n<h2>Night timeline</h2>\n${renderTimeline(extras.events ?? [])}\n</section>`;
}

function memory(extras: ReportExtras): string {
  const ps = (extras.learned ?? []).map((s) => `<li>${escapeHtml(s)}</li>`);
  const body = ps.length === 0 ? "<p>Nothing new learned tonight.</p>" : `<ul>\n${ps.join("\n")}\n</ul>`;
  return `<section id="memory">\n<h2>Memory</h2>\n${body}\n</section>`;
}

// Replay nights only. A later upstream touch of the same lines is weak evidence, not proof the finding was real.
function replayScore(l: NightLedger): string {
  if (l.mode !== "replay") return "";
  const checked = l.findings.filter((f) => f.replay);
  const hits = checked.filter((f) => f.replay!.laterChanged);
  const lis = hits.map((f) => {
    const r = f.replay!;
    const sel = rowOf(l, f.findingId);
    const sha = r.firstChangeSha ?? "";
    return `<li>${escapeHtml(sel?.rule ?? f.findingId)} ${escapeHtml(sel?.file ?? "")}: ${link(UPSTREAM_COMMIT + sha, sha.slice(0, 10))} ${escapeHtml(r.firstChangeDate ?? "")} ${escapeHtml(r.subject ?? "")}</li>`;
  });
  const unchecked = l.selected.length - checked.length;
  return [
    `<section id="replay-score">`,
    `<h2>Replay score</h2>`,
    `<p>${hits.length} of ${checked.length} flagged findings were later touched upstream.${unchecked > 0 ? ` ${unchecked} could not be checked.` : ""}</p>`,
    `<p>Touched later is weak evidence: upstream may have changed those lines for any reason, so it does not prove the finding was real.</p>`,
    lis.length ? `<ul>\n${lis.join("\n")}\n</ul>` : "",
    `</section>`,
  ].filter(Boolean).join("\n");
}

function honest(l: NightLedger, extras: ReportExtras): string {
  const merged = count(l, "merged");
  const auditor = l.auditorSource === "fallback" ? "deterministic fallback" : "model";
  const items = [
    `Selected: ${l.selected.length}`,
    `Merged: ${merged}`,
    `Refused: ${count(l, "refused")}`,
    `Needs you: ${count(l, "needs_you")}`,
    `Pending: ${count(l, "pending")}`,
    `Skipped: ${l.skipped.length}`,
    `Auditor source: ${auditor}`,
    ...(l.findingsFrom ? [`Findings injected from ${l.findingsFrom}, not from Sonar`] : []),
    `Cost per merged finding: ${merged > 0 ? usd(totalUsd(l) / merged) : "n/a (nothing merged)"}`,
  ];
  if (extras.effectsCount !== undefined) items.push(`Effects recorded: ${extras.effectsCount}`);
  for (const c of l.crashes ?? []) {
    items.push(`Power cut at ${hhmm(c.at)}. Picked up from step ${escapeHtml(c.step)} at ${hhmm(c.resumedAt)}. Nothing charged twice.`);
  }
  const lis = items.map((t) => `<li>${t.startsWith("Power") ? t : escapeHtml(t)}</li>`);
  const rows = (l.preflight ?? []).map((p) => `<tr><td>${escapeHtml(p.name)}</td><td>${p.ok ? "ok" : /vortex/i.test(p.name) ? "optional, not enabled" : "MISSING"}</td><td>${escapeHtml(p.detail)}</td></tr>`);
  const pre = rows.length ? `\n<h3>Preflight</h3>\n<table>\n${rows.join("\n")}\n</table>` : "";
  return `<section id="numbers">\n<h2>Honest numbers</h2>\n<ul>\n${lis.join("\n")}\n</ul>${pre}\n</section>`;
}

function footer(l: NightLedger, extras: ReportExtras): string {
  const logPath = extras.logPath ?? `runs/${l.nightId}/night-shift.log`;
  const off = l.endedAt ? `Night auditor off shift ${hhmm(l.endedAt)}.` : "Night auditor still on shift.";
  const made = extras.now ? ` Generated ${escapeHtml(extras.now)}.` : "";
  return `<footer id="footer">\n<p>Audit log: <code>${escapeHtml(logPath)}</code></p>\n<p>${escapeHtml(off)}${made}</p>\n</footer>`;
}

export const CSS =
  "body{font-family:system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:1rem;line-height:1.5;color:#1b1b1b}" +
  "h1{margin-bottom:.2rem}.verdict{font-size:1.25rem;font-weight:600}section,header,footer{margin:1.5rem 0}" +
  "code,pre{background:#f1f1f1;padding:.1rem .3rem;border-radius:4px;overflow-x:auto}pre{padding:.6rem}" +
  ".tag{font-size:.7rem;background:#e4ecf7;border-radius:3px;padding:0 .3rem}li{margin:.3rem 0}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.2rem .5rem;text-align:left}";

export function renderReport(l: NightLedger, extras: ReportExtras = {}): string {
  const body = [header(l), notes(extras.prose), needsYou(l), reconciled(l), refused(l), gateHistory(l), sonarDeltas(l), timeline(extras), memory(extras), replayScore(l), honest(l, extras), footer(l, extras)];
  return [
    "<!DOCTYPE html>",
    `<html lang="en">`,
    "<head>",
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>Night audit for ${escapeHtml(l.day)}</title>`,
    `<style>${CSS}</style>`,
    "</head>",
    "<body>",
    body.filter(Boolean).join("\n"),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

// Short text for ntfy, always under 600 chars.
export function summaryLine(l: NightLedger, reportUrl?: string): string {
  const top = l.findings.find((f) => f.status === "needs_you");
  const parts = [
    verdict(l),
    `Merged ${count(l, "merged")}, needs you ${count(l, "needs_you")}, refused ${count(l, "refused")}.`,
    `Cost ${usd(totalUsd(l))}.`,
  ];
  if (top) parts.push(`Top: ${top.reason ?? top.findingId}.`);
  if (reportUrl) parts.push(reportUrl);
  const text = parts.join(" ");
  return text.length < 600 ? text : text.slice(0, 596) + "...";
}

export function writeReport(l: NightLedger, outDir = "reports", extras: ReportExtras = {}): string {
  const path = join(outDir, `${l.day}.html`);
  writeAtomic(path, renderReport(l, extras));
  return path;
}

export function loadLedger(nightId: string): NightLedger | undefined {
  return readJson<NightLedger>(join(runsDir(nightId), "ledger.json"));
}
