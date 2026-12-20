import { existsSync, readFileSync } from "node:fs";
import { escapeHtml } from "./report.js";

export interface LogEvent {
  ts: string;
  kind: string;
  boot?: string;
  step?: string;
  key?: string;
  status?: string;
  ms?: number;
  reason?: string;
  sig?: string;
}

export function readLog(path: string): LogEvent[] {
  if (!existsSync(path)) return [];
  const out: LogEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    try {
      const e = JSON.parse(line) as LogEvent;
      if (e && typeof e.ts === "string" && typeof e.kind === "string") out.push(e);
    } catch {
      continue;
    }
  }
  return out;
}

// The night's own log plus the boot lines (global log) of the boots that wrote to it.
export function nightEvents(nightLog: string, globalLog: string): LogEvent[] {
  const night = readLog(nightLog);
  const boots = new Set(night.map((e) => e.boot));
  const seen = new Set(night.filter((e) => e.kind === "boot").map((e) => e.boot));
  const extra = readLog(globalLog).filter((e) => e.kind === "boot" && boots.has(e.boot) && !seen.has(e.boot));
  return [...night, ...extra].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

const W = 720;
const LEFT = 150;
const ROW = 22;
const TOP = 28;
const MARKS: Record<string, { color: string; label: string }> = {
  boot: { color: "#2563eb", label: "boot" },
  resume: { color: "#16a34a", label: "resumed" },
  signal: { color: "#dc2626", label: "plug" },
};

interface Bar {
  row: string;
  step: string;
  from: number;
  to: number;
  status: string;
}

// Inline SVG, no external assets: one bar per step per finding, markers for boot, resume and signal events.
export function renderTimeline(events: LogEvent[]): string {
  const open = new Map<string, number[]>();
  const bars: Bar[] = [];
  const marks: { at: number; kind: string; text: string }[] = [];
  for (const e of events) {
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t)) continue;
    const row = e.key ?? "night";
    const id = `${row}|${e.step}`;
    if (e.kind === "step.start") open.set(id, [...(open.get(id) ?? []), t]);
    else if (e.kind === "step.end") {
      const from = open.get(id)?.shift();
      if (from !== undefined) bars.push({ row, step: String(e.step), from, to: t, status: e.status ?? "ok" });
    } else if (MARKS[e.kind]) marks.push({ at: t, kind: e.kind, text: e.sig ?? e.reason ?? e.boot ?? "" });
  }
  if (bars.length === 0 && marks.length === 0) return "<p>No step log found for this night.</p>";
  const times = [...bars.flatMap((b) => [b.from, b.to]), ...marks.map((m) => m.at)];
  const t0 = Math.min(...times);
  const span = Math.max(Math.max(...times) - t0, 1);
  const x = (t: number): number => LEFT + ((t - t0) / span) * (W - LEFT - 10);
  const rows = [...new Set(bars.map((b) => b.row))];
  const height = TOP + rows.length * ROW + 24;
  const out = [`<svg viewBox="0 0 ${W} ${height}" width="100%" role="img" aria-label="Night timeline" xmlns="http://www.w3.org/2000/svg">`];
  rows.forEach((r, i) => {
    out.push(`<text x="4" y="${TOP + i * ROW + 14}" font-size="10">${escapeHtml(r.length > 24 ? `...${r.slice(-21)}` : r)}</text>`);
  });
  for (const b of bars) {
    const y = TOP + rows.indexOf(b.row) * ROW;
    const w = Math.max(x(b.to) - x(b.from), 2);
    const fill = b.status === "ok" ? "#64748b" : "#f59e0b";
    const tip = `${b.step} ${b.status} ${Math.round((b.to - b.from) / 1000)}s`;
    out.push(`<rect x="${x(b.from).toFixed(1)}" y="${y + 3}" width="${w.toFixed(1)}" height="14" fill="${fill}"><title>${escapeHtml(tip)}</title></rect>`);
  }
  for (const m of marks) {
    const { color, label } = MARKS[m.kind]!;
    const px = x(m.at).toFixed(1);
    out.push(`<line x1="${px}" y1="${TOP - 6}" x2="${px}" y2="${height - 20}" stroke="${color}" stroke-width="2"><title>${escapeHtml(`${label} ${m.text}`.trim())}</title></line>`);
  }
  out.push(`<text x="${LEFT}" y="${height - 6}" font-size="10">${escapeHtml(new Date(t0).toISOString().slice(11, 19))}</text>`);
  out.push(`<text x="${W - 10}" y="${height - 6}" font-size="10" text-anchor="end">${escapeHtml(new Date(t0 + span).toISOString().slice(11, 19))} UTC</text>`);
  out.push("</svg>");
  const legend = Object.values(MARKS).map((m) => `<span style="color:${m.color}">| ${m.label}</span>`).join(" ");
  return `${out.join("\n")}\n<p>${legend} (grey bars are steps, amber bars ended in a non-ok status)</p>`;
}
