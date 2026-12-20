import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rankIssues, type SelectedFinding, type SonarIssue } from "../src/agents/auditor.js";
import { writeAtomic } from "../src/runtime/fsx.js";
import { isSpentIssue, loadMemory, memoryPath, topPatterns, updateMemory } from "../src/tools/memory.js";
import { renderReport, type LedgerFinding, type NightLedger } from "../src/tools/report.js";
import { tmpDir } from "./helpers.js";

const sel = (id: string, rule: string, file: string): SelectedFinding => ({
  findingId: id, issueKeys: [id], file, lines: [1, 1], rule, why: "w", fixHint: "h", risk: "low",
});

function ledger(nightId: string, rows: [string, string, string, Partial<LedgerFinding>][]): NightLedger {
  return {
    nightId, mode: "live", day: "2026-01-01", repo: "o/r", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T01:00:00Z",
    cost: { omegaUsd: 0, tirionUsd: 0, capUsd: 1 }, skipped: [], auditorSource: "fallback",
    selected: rows.map(([id, rule, file]) => sel(id, rule, file)),
    findings: rows.map(([id, , , f]) => ({ findingId: id, K: `${nightId}--${id}`, status: "pending", gates: [], ...f })),
  } as NightLedger;
}

const refusedRow = (id: string): [string, string, string, Partial<LedgerFinding>] => [id, "js:S1", "src/a.ts", { status: "refused", reason: "verifier rejected" }];

describe("memory", () => {
  it("counts outcomes per rule and file, with reasons and false positives", () => {
    tmpDir();
    updateMemory(
      ledger("n-1", [
        ["f1", "js:S1", "src/a.ts", { status: "merged" }],
        ["f2", "js:S2", "src/b.ts", { status: "refused", reason: "bad", verifier: { verdict: "reject", reasons: ["this is a false positive"], claimMismatches: [] } }],
        ["f3", "js:S3", "src/c.ts", { status: "needs_you", reason: "flaky" }],
        ["f4", "js:S4", "src/d.ts", { status: "pending" }],
      ]),
    );
    const p = loadMemory().patterns;
    expect(p["js:S1|src/a.ts"]).toMatchObject({ merged: 1, refused: 0 });
    expect(p["js:S2|src/b.ts"]).toMatchObject({ refused: 1, falsePositive: 1, reasons: { bad: 1 } });
    expect(p["js:S3|src/c.ts"]).toMatchObject({ needsYou: 1 });
    expect(p["js:S4|src/d.ts"]).toBeUndefined();
  });

  it("is idempotent per night and says what changed in plain sentences", () => {
    tmpDir();
    const first = updateMemory(ledger("n-1", [refusedRow("f1")]));
    expect(first).toEqual(["New pattern js:S1 in src/a.ts: it was refused (verifier rejected)."]);
    const second = updateMemory(ledger("n-2", [refusedRow("f2")]));
    expect(second[0]).toContain("Totals: merged 0, refused 2, needs you 0, false positive 0.");
    expect(second[0]).toContain("It ranks lower from now on.");
    expect(updateMemory(ledger("n-2", [refusedRow("f2")]))).toEqual(second);
    expect(loadMemory().patterns["js:S1|src/a.ts"]!.refused).toBe(2);
    expect(JSON.parse(readFileSync(memoryPath(), "utf8")).nights["n-1"]).toEqual(first);
  });

  it("survives a corrupt memory file", () => {
    tmpDir();
    writeAtomic(memoryPath(), "{not json");
    expect(loadMemory()).toEqual({ patterns: {}, nights: {}, issues: {} });
    updateMemory(ledger("n-1", [refusedRow("f1")]));
    expect(loadMemory().patterns["js:S1|src/a.ts"]!.refused).toBe(1);
  });

  it("keeps the top 20 with demoted patterns first", () => {
    tmpDir();
    const rows: [string, string, string, Partial<LedgerFinding>][] = Array.from({ length: 25 }, (_, i) => [`f${i}`, `js:R${i}`, "src/a.ts", { status: "merged" as const }]);
    updateMemory(ledger("n-1", rows));
    updateMemory(ledger("n-2", [refusedRow("g1")]));
    updateMemory(ledger("n-3", [refusedRow("g2")]));
    const top = topPatterns(loadMemory());
    expect(top).toHaveLength(20);
    expect(top[0]).toMatchObject({ rule: "js:S1", refused: 2 });
    expect(top[0]).not.toHaveProperty("reasons");
  });

  it("demotes patterns refused twice in the deterministic ranking", () => {
    const issue = (key: string, rule: string, severity: SonarIssue["severity"]): SonarIssue => ({ key, rule, severity, file: "src/a.ts", line: 1, message: "m", effortMin: 5 });
    const issues = [issue("k1", "js:S1", "BLOCKER"), issue("k2", "js:S2", "MINOR")];
    const input = { issues, coverageGaps: [], changedFiles: ["src/a.ts"], maxFindings: 1 };
    expect(rankIssues(input).selected[0]!.rule).toBe("js:S1");
    const memory = (refused: number) => [{ rule: "js:S1", file: "src/a.ts", merged: 0, refused, needsYou: 0, falsePositive: 0 }];
    expect(rankIssues({ ...input, memory: memory(1) }).selected[0]!.rule).toBe("js:S1");
    const out = rankIssues({ ...input, memory: memory(2) });
    expect(out.selected[0]!.rule).toBe("js:S2");
    expect(out.skipped).toHaveLength(1);
  });

  it("shows a Memory section with escaped sentences", () => {
    const l = ledger("n-1", []);
    expect(renderReport(l, { learned: ["Pattern <b>x</b> was refused."] })).toContain("Pattern &lt;b&gt;x&lt;/b&gt; was refused.");
    expect(renderReport(l)).toContain("Nothing new learned tonight.");
  });
});

describe("issue outcomes", () => {
  it("counts merged and refused per issue key and marks spent ones", () => {
    tmpDir();
    updateMemory(ledger("n-1", [["K1", "js:S1", "src/a.ts", { status: "merged" }], ["K2", "js:S1", "src/b.ts", { status: "refused" }], ["K3", "js:S1", "src/c.ts", { status: "needs_you" }]]));
    updateMemory(ledger("n-2", [["K2", "js:S1", "src/b.ts", { status: "refused" }]]));
    const m = loadMemory();
    expect(m.issues).toMatchObject({ K1: { merged: 1, refused: 0 }, K2: { merged: 0, refused: 2 } });
    expect(isSpentIssue(m, "K1")).toBe(true);
    expect(isSpentIssue(m, "K2")).toBe(true);
    expect(isSpentIssue(m, "K3")).toBe(false);
    expect(isSpentIssue(m, "none")).toBe(false);
  });
});
