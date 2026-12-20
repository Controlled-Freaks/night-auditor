import { join } from "node:path";
import { readJson, runsDir, writeAtomic } from "../runtime/fsx.js";
import type { NightLedger } from "./report.js";

// Outcomes per rule+file pattern; this is the shape the auditor input carries.
export interface MemoryEntry {
  rule: string;
  file: string;
  merged: number;
  refused: number;
  needsYou: number;
  falsePositive: number;
}

export interface Pattern extends MemoryEntry {
  reasons: Record<string, number>;
}

// nights holds what each applied night learned, so a rerun neither double counts nor loses its report text.
export interface Memory {
  patterns: Record<string, Pattern>;
  nights: Record<string, string[]>;
  // Outcomes per Sonar issue key, so a backlog item is not redone.
  issues: Record<string, { merged: number; refused: number }>;
}

export const DEMOTE_AFTER = 2;
const FALSE_POSITIVE = /false positive|not a real|not real|not an issue|no real (issue|bug|problem)|nothing to fix/i;

export const memoryPath = (): string => join(runsDir(), "memory.json");
export const patternKey = (rule: string, file: string): string => `${rule}|${file}`;
export const isDemoted = (e: Pick<MemoryEntry, "refused">): boolean => e.refused >= DEMOTE_AFTER;

// An issue is done once merged, or refused DEMOTE_AFTER times.
export const isSpentIssue = (m: Memory, key: string): boolean => {
  const e = m.issues[key];
  return e !== undefined && (e.merged >= 1 || e.refused >= DEMOTE_AFTER);
};

export function loadMemory(): Memory {
  try {
    const m = readJson<Partial<Memory>>(memoryPath());
    return { patterns: m?.patterns ?? {}, nights: m?.nights ?? {}, issues: m?.issues ?? {} };
  } catch {
    return { patterns: {}, nights: {}, issues: {} };
  }
}

// At most n patterns, demoted ones first, then the most seen.
export function topPatterns(m: Memory, n = 20): MemoryEntry[] {
  const total = (p: MemoryEntry): number => p.merged + p.refused + p.needsYou + p.falsePositive;
  return Object.values(m.patterns)
    .sort((a, b) => Number(isDemoted(b)) - Number(isDemoted(a)) || total(b) - total(a) || patternKey(a.rule, a.file).localeCompare(patternKey(b.rule, b.file)))
    .slice(0, n)
    .map(({ rule, file, merged, refused, needsYou, falsePositive }) => ({ rule, file, merged, refused, needsYou, falsePositive }));
}

const short = (s: string): string => (s.length > 120 ? `${s.slice(0, 117)}...` : s).replace(/\s+/g, " ");

// Folds one finished night into runs/memory.json and returns the plain sentences for the report.
export function updateMemory(l: NightLedger): string[] {
  const mem = loadMemory();
  const done = mem.nights[l.nightId];
  if (done) return done;
  const learned: string[] = [];
  for (const f of l.findings) {
    const sel = l.selected.find((s) => s.findingId === f.findingId);
    if (!sel || f.status === "pending") continue;
    const key = patternKey(sel.rule, sel.file);
    const prev = mem.patterns[key];
    const wasDemoted = prev !== undefined && isDemoted(prev);
    const p: Pattern = prev ?? { rule: sel.rule, file: sel.file, merged: 0, refused: 0, needsYou: 0, falsePositive: 0, reasons: {} };
    const why = short(f.reason ?? f.verifier?.reasons[0] ?? "no reason recorded");
    let outcome = "was merged";
    if (f.status === "merged") p.merged++;
    else if (f.status === "needs_you") {
      p.needsYou++;
      outcome = `needs you (${why})`;
    } else {
      p.refused++;
      p.reasons[why] = (p.reasons[why] ?? 0) + 1;
      outcome = `was refused (${why})`;
      if (f.verifier?.verdict === "reject" && f.verifier.reasons.some((r) => FALSE_POSITIVE.test(r))) {
        p.falsePositive++;
        outcome += ", the verifier judged it not a real finding";
      }
    }
    mem.patterns[key] = p;
    for (const k of sel.issueKeys) {
      const e = (mem.issues[k] ??= { merged: 0, refused: 0 });
      if (f.status === "merged") e.merged++;
      else if (f.status === "refused") e.refused++;
    }
    const totals = `merged ${p.merged}, refused ${p.refused}, needs you ${p.needsYou}, false positive ${p.falsePositive}`;
    if (!prev) learned.push(`New pattern ${sel.rule} in ${sel.file}: it ${outcome}.`);
    else {
      const demote = !wasDemoted && isDemoted(p) ? " It ranks lower from now on." : "";
      learned.push(`Pattern ${sel.rule} in ${sel.file} ${outcome}. Totals: ${totals}.${demote}`);
    }
  }
  mem.nights[l.nightId] = learned;
  writeAtomic(memoryPath(), JSON.stringify(mem, null, 2));
  return learned;
}
