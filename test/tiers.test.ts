import { describe, expect, it } from "vitest";
import type { Memory } from "../src/tools/memory.js";
import type { SonarIssue } from "../src/tools/sonar.js";
import type { SonarApi } from "../src/workflows/deps.js";
import { fetchTiered } from "../src/workflows/tiers.js";

const issue = (key: string, file: string, o: Partial<SonarIssue> = {}): SonarIssue => ({
  key, rule: "js:S1", severity: "MAJOR", type: "CODE_SMELL", file, startLine: 3, endLine: 3, message: "m", ...o,
});

const noMem = (): Memory => ({ patterns: {}, nights: {}, issues: {} });

interface Fake {
  newCode?: SonarIssue[];
  branch?: SonarIssue[];
  measures?: () => Promise<Record<string, number | undefined>>;
}

// The fake branch client filters by files like the real one does.
function fake(f: Fake) {
  const calls: Parameters<SonarApi["listBranchIssues"]>[0][] = [];
  const sonar = {
    listNewIssues: async () => f.newCode ?? [],
    listBranchIssues: async (a: Parameters<SonarApi["listBranchIssues"]>[0]) => {
      calls.push(a);
      return (f.branch ?? []).filter((x) => !a.files || a.files.includes(x.file));
    },
    newCodeMeasures: f.measures ?? (async () => ({ new_lines: 1217 })),
  } as unknown as SonarApi;
  return { sonar, calls };
}

const run = (s: SonarApi, o: { changedFiles?: string[]; memory?: Memory; excludeRules?: string[] } = {}) =>
  fetchTiered({ sonar: s, project: "p", pullRequest: "1", changedFiles: o.changedFiles ?? [], memory: o.memory ?? noMem(), excludeRules: o.excludeRules });

describe("fetchTiered", () => {
  it("uses new-code issues first and tags them", async () => {
    const { sonar, calls } = fake({ newCode: [issue("N1", "src/a.ts")], branch: [issue("B1", "packages/svelte/src/x.js")] });
    const r = await run(sonar, { changedFiles: ["packages/svelte/src/x.js"] });
    expect(r).toMatchObject({ tier: 1, newIssues: 1, newLines: 1217 });
    expect(r.issues.map((x) => [x.key, x.source])).toEqual([["N1", "new-code"]]);
    expect(calls).toHaveLength(0);
  });

  it("falls to tier 2 for an empty PR: only non-test packages/*/src files of the diff", async () => {
    const touched = "packages/svelte/src/a.js";
    const { sonar, calls } = fake({
      branch: [issue("T1", touched), issue("O1", "packages/svelte/src/other.js"), issue("T2", "packages/svelte/src/a.test.js")],
    });
    const r = await run(sonar, { changedFiles: [touched, "packages/svelte/src/a.test.js", "docs/readme.md", "packages/svelte/tests/x.js"] });
    expect(r.tier).toBe(2);
    expect(r.issues.map((x) => [x.key, x.source])).toEqual([["T1", "touched-file backlog"]]);
    expect(calls[0]!.files).toEqual([touched]);
  });

  it("falls to tier 3 when touched files are clean: severity and BUG first, no tests", async () => {
    const { sonar } = fake({
      branch: [
        issue("S1", "packages/svelte/src/a.js", { severity: "MAJOR", type: "CODE_SMELL" }),
        issue("S2", "packages/svelte/src/b.js", { severity: "BLOCKER", type: "CODE_SMELL" }),
        issue("S3", "packages/svelte/src/c.js", { severity: "MAJOR", type: "BUG" }),
        issue("S4", "packages/svelte/src/c.test.js", { severity: "BLOCKER", type: "BUG" }),
        issue("S5", "packages/other/src/d.js", { severity: "BLOCKER", type: "BUG" }),
      ],
    });
    const r = await run(sonar, { changedFiles: ["packages/svelte/src/zzz.js"] });
    expect(r.tier).toBe(3);
    expect(r.issues.map((x) => x.key)).toEqual(["S3", "S2", "S1"]);
    expect(r.issues.every((x) => x.source === "backlog")).toBe(true);
  });

  it("excludes configured rules, with the default list when none is set", async () => {
    const branch = [
      issue("E1", "packages/svelte/src/a.js", { rule: "typescript:S2699" }),
      issue("E2", "packages/svelte/src/b.js", { rule: "css:S4670" }),
      issue("E3", "packages/svelte/src/c.js", { rule: "Web:InputWithoutLabelCheck" }),
      issue("K1", "packages/svelte/src/d.js", { rule: "js:S9" }),
    ];
    expect((await run(fake({ branch }).sonar)).issues.map((x) => x.key)).toEqual(["K1"]);
    expect((await run(fake({ branch }).sonar, { excludeRules: ["js:S9"] })).issues.map((x) => x.key)).toEqual(["E1", "E2", "E3"]);
  });

  it("returns tier 0 when every tier is empty", async () => {
    expect(await run(fake({}).sonar)).toMatchObject({ tier: 0, issues: [], newIssues: 0 });
  });

  it("caps candidates at 40", async () => {
    const branch = Array.from({ length: 60 }, (_, i) => issue(`C${String(i).padStart(2, "0")}`, `packages/svelte/src/f${i}.js`));
    expect((await run(fake({ branch }).sonar)).issues).toHaveLength(40);
  });

  it("skips issues already merged or refused twice, so replay nights move on", async () => {
    const mem = noMem();
    mem.issues = { M1: { merged: 1, refused: 0 }, R2: { merged: 0, refused: 2 }, R1: { merged: 0, refused: 1 } };
    const branch = ["M1", "R2", "R1", "F1"].map((k, i) => issue(k, `packages/svelte/src/f${i}.js`));
    expect((await run(fake({ branch }).sonar, { memory: mem })).issues.map((x) => x.key).sort()).toEqual(["F1", "R1"]);
    // a spent tier 1 issue drops to the next tier, and the header still counts it
    const r = await run(fake({ newCode: [issue("M1", "src/a.ts")], branch }).sonar, { memory: mem });
    expect(r.tier).toBe(3);
    expect(r.newIssues).toBe(1);
  });

  it("keeps going without a new line count when the measure call fails", async () => {
    const { sonar } = fake({ newCode: [issue("N1", "src/a.ts")], measures: async () => { throw new Error("boom"); } });
    const r = await run(sonar);
    expect(r.tier).toBe(1);
    expect(r.newLines).toBeUndefined();
  });
});
