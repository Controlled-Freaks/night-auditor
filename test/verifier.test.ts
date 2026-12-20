import { scriptedModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import type { SelectedFinding } from "../src/agents/auditor.js";
import { claimMismatches, preCheck, runVerifier, verifierAgent, type VerifierInput } from "../src/agents/verifier.js";

const finding: SelectedFinding = {
  findingId: "f-1234567890",
  issueKeys: ["K1"],
  file: "src/a.ts",
  lines: [10, 12],
  rule: "js:S1",
  why: "w",
  fixHint: "h",
  risk: "low",
};

const header = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n";
const body = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? `-old${i}` : `+new${i}`)).join("\n");

const input = (over: Partial<VerifierInput> = {}): VerifierInput => ({
  finding,
  diff: header + body(4),
  claim: "Fixed the null check in src/a.ts",
  checks: { testsPassed: true, testSummary: "12 passed" },
  ...over,
});

const model = (turn: unknown) => scriptedModel({ id: "na-opus", turns: [turn as string] });
const pass = JSON.stringify({ verdict: "pass", reasons: ["ok"], claimMismatches: [] });

describe("verifierAgent", () => {
  it("names the opus provider id", () => {
    expect(verifierAgent).toMatchObject({ name: "verifier", model: "na-opus" });
  });
});

describe("preCheck", () => {
  it("passes a clean input", () => {
    expect(preCheck(input())).toBeNull();
  });

  it("rejects an empty or whitespace diff", () => {
    for (const diff of ["", "  \n\t\n"]) {
      expect(preCheck(input({ diff }))?.reasons).toContain("empty diff");
    }
  });

  it("handles the 50 line boundary and ignores file headers", () => {
    expect(preCheck(input({ diff: header + body(50) }))).toBeNull();
    const r = preCheck(input({ diff: header + body(51) }));
    expect(r?.verdict).toBe("reject");
    expect(r?.reasons).toContain("non-test diff over 50 changed lines (51 changed)");
  });

  it("counts test files against the test cap only", () => {
    const testHeader = "diff --git a/test/a.test.ts b/test/a.test.ts\n--- a/test/a.test.ts\n+++ b/test/a.test.ts\n@@ -1,3 +1,3 @@\n";
    expect(preCheck(input({ diff: header + body(4) + "\n" + testHeader + body(150) }))).toBeNull();
    const r = preCheck(input({ diff: header + body(4) + "\n" + testHeader + body(151) }));
    expect(r?.reasons).toEqual(["test diff over 150 changed lines (151 changed)"]);
  });

  it("names both caps when both are hit and honours supplied caps", () => {
    const diffLines = { source: 12, test: 30, diffCap: 10, testDiffCap: 20 };
    const r = preCheck(input({ checks: { testsPassed: true, testSummary: "", diffLines } }));
    expect(r?.reasons).toEqual(["non-test diff over 10 changed lines (12 changed)", "test diff over 20 changed lines (30 changed)"]);
  });

  it("rejects when tests failed", () => {
    const r = preCheck(input({ checks: { testsPassed: false, testSummary: "1 failed" } }));
    expect(r).toMatchObject({ verdict: "reject", reasons: ["tests failed"] });
  });

  it("rejects flaky reruns but not a clean rerun or a plain failure count of zero", () => {
    const checks = (runs: number, failures: number) => ({ testsPassed: true, testSummary: "", reruns: { runs, failures, flaky: failures > 0 && failures < runs } });
    expect(preCheck(input({ checks: checks(50, 0) }))).toBeNull();
    expect(preCheck(input({ checks: checks(7, 1) }))).toMatchObject({ verdict: "reject", reasons: ["flaky: 1 of 7 reruns failed"] });
  });

  it("does not reject on surviving mutants alone", () => {
    const mutation = { killed: 3, survived: 2, noCoverage: 1, timeout: 0, score: 50 };
    expect(preCheck(input({ checks: { testsPassed: true, testSummary: "", mutation } }))).toBeNull();
    const r = preCheck(input({ checks: { testsPassed: false, testSummary: "", mutation } }));
    expect(r?.reasons).toEqual(["tests failed", "3 mutants survived or uncovered (score 50)"]);
  });

  it("collects several reasons and claim mismatches on a reject", () => {
    const r = preCheck(input({ diff: "", claim: "edited src/gone.ts", checks: { testsPassed: false, testSummary: "" } }));
    expect(r?.reasons).toEqual(["empty diff", "tests failed"]);
    expect(r?.claimMismatches).toHaveLength(1);
  });
});

describe("claimMismatches", () => {
  it("flags files named in the claim but absent from the diff headers", () => {
    const m = claimMismatches(header + body(2), "Changed src/a.ts and src/other.ts, plus lib/x.json");
    expect(m).toEqual([
      "claim names src/other.ts but the diff does not touch it",
      "claim names lib/x.json but the diff does not touch it",
    ]);
  });

  it("accepts a bare file name that matches a diff path, and finds none when files agree", () => {
    expect(claimMismatches(header + body(2), "touched a.ts")).toEqual([]);
    expect(claimMismatches(header + body(2), "no files here, version 1.2")).toEqual([]);
  });

  it("finds files next to punctuation and ignores unknown extensions", () => {
    expect(claimMismatches(header + body(2), "(see lib/x.json), then ./y.md. Also z.tsx; q.txt a.ts/")).toEqual([
      "claim names lib/x.json but the diff does not touch it",
      "claim names ./y.md but the diff does not touch it",
      "claim names z.tsx but the diff does not touch it",
    ]);
  });

  it("stays fast on a long adversarial claim", () => {
    const n = 50_000;
    const t0 = performance.now();
    claimMismatches(header + body(2), "a.".repeat(n) + " " + "a/".repeat(n) + " " + "-".repeat(n) + " " + "a.b/".repeat(n / 2));
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("runVerifier", () => {
  it("returns the model's pass", async () => {
    const m = model(pass);
    const out = await runVerifier(input(), m);
    expect(out).toEqual({ verdict: "pass", reasons: ["ok"], claimMismatches: [] });
    expect(m.calls).toBe(1);
  });

  it("sends only finding, diff, claim and checks", async () => {
    const m = model(pass);
    await runVerifier(input({ checks: { testsPassed: true, testSummary: "s", reruns: { runs: 50, failures: 0, flaky: false }, mutation: { killed: 4, survived: 1, noCoverage: 0, timeout: 0, score: 80 } } }), m);
    const user = m.requests[0]!.messages.find((x) => x.role === "user")!;
    expect(Object.keys(JSON.parse(user.content as string) as object)).toEqual(["finding", "diff", "claim", "checks"]);
  });

  it("keeps a model pass but lists surviving mutants in the reasons", async () => {
    const mutation = { killed: 3, survived: 1, noCoverage: 0, timeout: 0, score: 75 };
    const out = await runVerifier(input({ checks: { testsPassed: true, testSummary: "s", mutation } }), model(pass));
    expect(out.verdict).toBe("pass");
    expect(out.reasons).toEqual(["ok", "1 mutants survived or uncovered (score 75)"]);
  });

  it("adds deterministic claim mismatches to a model pass", async () => {
    const out = await runVerifier(input({ claim: "fixed src/a.ts and src/b.ts" }), model(pass));
    expect(out.verdict).toBe("pass");
    expect(out.claimMismatches).toEqual(["claim names src/b.ts but the diff does not touch it"]);
  });

  it("rejects on invalid model output, wrong shape or provider error (fail closed)", async () => {
    const bad = ["nope", JSON.stringify({ verdict: "maybe", reasons: [], claimMismatches: [] }), JSON.stringify({ verdict: "pass" }), new Error("boom")];
    for (const turn of bad) {
      const out = await runVerifier(input(), model(turn));
      expect(out).toEqual({ verdict: "reject", reasons: ["verifier output invalid"], claimMismatches: [] });
    }
  });

  it("never calls the provider when the pre-check rejects", async () => {
    const m = model(pass);
    const out = await runVerifier(input({ diff: "" }), m);
    expect(out.verdict).toBe("reject");
    expect(m.calls).toBe(0);
  });
});
