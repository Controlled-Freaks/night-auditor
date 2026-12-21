import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChecksConfig } from "../src/runtime/config.js";
import { ensureInstalled, isTestFile, ledgerFields, localChecks, parseMutationReport, parseVitestSummary, survivorsOf, type CheckExec, type ExecResult } from "../src/tools/checks.js";
import type { ChangedLines } from "../src/tools/git.js";
import { tmpDir } from "./helpers.js";

const cfg: ChecksConfig = {
  install: "pnpm install",
  test: "pnpm vitest run --changed {baseSha}",
  rerunCount: 5,
  rerunTimeoutS: 60,
  mutation: { enabled: true, timeoutS: 60, command: "stryker --mutate {mutate}" },
};
const ok = (out = ""): ExecResult => ({ code: 0, out, timedOut: false });
const fail = (code = 1, out = ""): ExecResult => ({ code, out, timedOut: false });

const changed: ChangedLines = {
  files: [
    { file: "src/a.js", ranges: [{ start: 3, end: 5 }, { start: 9, end: 9 }] },
    { file: "src/a.test.js", ranges: [{ start: 1, end: 4 }] },
    { file: "src/types.d.ts", ranges: [{ start: 1, end: 1 }] },
  ],
  totalChanged: 9,
};
const noTests: ChangedLines = { files: [changed.files[0]!], totalChanged: 4 };

// Scripted exec: first matching rule wins and each call is recorded.
function fake(rules: [RegExp, ExecResult | (() => ExecResult)][]): { exec: CheckExec; calls: string[] } {
  const calls: string[] = [];
  const exec: CheckExec = async (cmd) => {
    calls.push(cmd);
    const hit = rules.find(([re]) => re.test(cmd));
    const r = hit?.[1];
    return typeof r === "function" ? r() : (r ?? ok());
  };
  return { exec, calls };
}

const wtDir = (): string => resolve(tmpDir());
const report = (dir: string, body: unknown): void => {
  mkdirSync(join(dir, "reports", "mutation"), { recursive: true });
  writeFileSync(join(dir, "reports", "mutation", "mutation.json"), JSON.stringify(body));
};
const fixture = {
  files: {
    "src/a.js": { mutants: [{ status: "Killed" }, { status: "Killed" }, { status: "Survived" }, { status: "NoCoverage" }, { status: "Timeout" }, { status: "CompileError" }] },
    "src/b.js": { mutants: [{ status: "Killed" }, { status: "Ignored" }] },
  },
};

describe("localChecks install", () => {
  it("installs once per worktree using the marker file", async () => {
    const dir = wtDir();
    const f = fake([]);
    await localChecks(dir, "abc", undefined, { cfg, exec: f.exec, changed: noTests });
    await localChecks(dir, "abc", undefined, { cfg, exec: f.exec, changed: noTests });
    expect(f.calls.filter((c) => c === "pnpm install")).toHaveLength(1);
    expect(existsSync(join(dir, ".na-installed"))).toBe(true);
    expect(f.calls).toContain("pnpm vitest run --changed abc");
  });

  it("skips everything when the install fails, without a marker", async () => {
    const dir = wtDir();
    const r = await localChecks(dir, "abc", undefined, { cfg, exec: fake([[/install/, fail(1, "ERR")]]).exec, changed });
    expect(r).toMatchObject({ ran: false, passed: true, skipped: "install failed (exit 1)" });
    expect(r.reruns.skipped).toBe(true);
    expect(r.mutation.skipped).toBe(true);
    expect(existsSync(join(dir, ".na-installed"))).toBe(false);
  });
});

describe("ensureInstalled", () => {
  it("runs the install once, then is a no-op through the marker", async () => {
    const dir = wtDir();
    const f = fake([]);
    expect(await ensureInstalled(dir, cfg, f.exec)).toMatchObject({ ok: true });
    expect(await ensureInstalled(dir, cfg, f.exec)).toMatchObject({ ok: true });
    expect(f.calls).toEqual(["pnpm install"]);
  });

  it("reports the failure with its output tail and writes no marker", async () => {
    const dir = wtDir();
    const r = await ensureInstalled(dir, cfg, fake([[/install/, fail(3, "ERR")]]).exec);
    expect(r).toEqual({ ok: false, code: 3, tail: "ERR" });
    expect(existsSync(join(dir, ".na-installed"))).toBe(false);
  });
});

describe("localChecks tests and reruns", () => {
  it("records a failing test run and skips the rest", async () => {
    const f = fake([[/--changed/, fail(1, "1 failed")]]);
    const r = await localChecks(wtDir(), "abc", undefined, { cfg, exec: f.exec, changed });
    expect(r).toMatchObject({ ran: true, passed: false, tests: { passed: false, ran: true } });
    expect(r.tail).toContain("1 failed");
    expect(r.reruns).toMatchObject({ ran: false, reason: "tests failed" });
    expect(f.calls.some((c) => c.includes("stryker"))).toBe(false);
  });

  it("skips reruns when no test file changed", async () => {
    const r = await localChecks(wtDir(), "abc", undefined, { cfg, exec: fake([]).exec, changed: noTests });
    expect(r.reruns).toMatchObject({ ran: false, skipped: true, reason: "no new tests" });
  });

  it("runs the changed test files rerunCount times", async () => {
    const f = fake([]);
    const r = await localChecks(wtDir(), "abc", undefined, { cfg, exec: f.exec, changed });
    expect(r.reruns).toMatchObject({ ran: true, runs: 5, failures: 0, flaky: false, files: ["src/a.test.js"] });
    const reruns = f.calls.filter((c) => c.includes("--retry=0"));
    expect(reruns).toHaveLength(5);
    expect(reruns[0]).toBe("pnpm vitest run 'src/a.test.js' --retry=0 --exclude '**/runtime-browser/**'");
  });

  it("stops at the first failure and flags a flaky test", async () => {
    let n = 0;
    const f = fake([[/--retry=0/, () => (++n === 3 ? fail() : ok())]]);
    const r = await localChecks(wtDir(), "abc", undefined, { cfg, exec: f.exec, changed });
    expect(r.reruns).toMatchObject({ runs: 3, failures: 1, flaky: true });
    expect(f.calls.filter((c) => c.includes("--retry=0"))).toHaveLength(3);
  });

  it("does not call a first-run failure flaky", async () => {
    const r = await localChecks(wtDir(), "abc", undefined, { cfg, exec: fake([[/--retry=0/, fail()]]).exec, changed });
    expect(r.reruns).toMatchObject({ runs: 1, failures: 1, flaky: false });
  });
});

describe("isTestFile", () => {
  it("accepts test file names and tests, test or __tests__ directory segments", () => {
    for (const f of ["src/a.test.ts", "packages/svelte/tests/runtime-runes/samples/x/main.svelte", "packages/svelte/tests/runtime-runes/samples/x/_config.js", "test/a.ts", "src/__tests__/a.ts", "tests/a.js"]) {
      expect(isTestFile(f), f).toBe(true);
    }
  });

  it("rejects source paths without such a segment", () => {
    for (const f of ["src/a.js", "src/contests/a.js", "src/latest/a.js", "src/tests.js"]) expect(isTestFile(f), f).toBe(false);
  });
});

describe("localChecks sample reruns", () => {
  const s = "packages/svelte/tests/runtime-runes/samples/";
  const sampled: ChangedLines = {
    files: [
      { file: `${s}x/main.svelte`, ranges: [{ start: 1, end: 1 }] },
      { file: `${s}x/_config.js`, ranges: [{ start: 1, end: 1 }] },
      { file: `${s}y/_config.js`, ranges: [{ start: 1, end: 1 }] },
      { file: "src/a.test.js", ranges: [{ start: 1, end: 1 }] },
    ],
    totalChanged: 4,
  };
  const withSamples: ChecksConfig = {
    ...cfg,
    rerunCount: 1,
    sampleTestPattern: "packages/svelte/tests/{suite}/samples/{name}/",
    sampleTestCommand: "pnpm vitest run packages/svelte/tests/{suite}/test.ts -t {name}",
  };

  it("runs one command per sample and keeps other test files direct", async () => {
    const f = fake([]);
    await localChecks(wtDir(), "abc", undefined, { cfg: withSamples, exec: f.exec, changed: sampled });
    const reruns = f.calls.filter((c) => c.includes("test.ts -t"));
    expect(reruns).toEqual([
      "pnpm vitest run 'src/a.test.js' --retry=0 --exclude '**/runtime-browser/**'" +
        " && pnpm vitest run packages/svelte/tests/runtime-runes/test.ts -t x" +
        " && pnpm vitest run packages/svelte/tests/runtime-runes/test.ts -t y",
    ]);
  });

  it("uses only the sample command when every test is a sample", async () => {
    const f = fake([]);
    const only: ChangedLines = { files: sampled.files.slice(0, 2), totalChanged: 2 };
    await localChecks(wtDir(), "abc", undefined, { cfg: withSamples, exec: f.exec, changed: only });
    expect(f.calls.filter((c) => c.includes("test.ts -t"))).toEqual(["pnpm vitest run packages/svelte/tests/runtime-runes/test.ts -t x"]);
  });

  it("passes the sample files directly when the mapping is not configured", async () => {
    const f = fake([]);
    await localChecks(wtDir(), "abc", undefined, { cfg: { ...cfg, rerunCount: 1 }, exec: f.exec, changed: sampled });
    const reruns = f.calls.filter((c) => c.includes("--retry=0"));
    expect(reruns).toHaveLength(1);
    expect(reruns[0]).toContain(`'${s}x/main.svelte' '${s}x/_config.js' '${s}y/_config.js' 'src/a.test.js'`);
  });
});

describe("localChecks mutation", () => {
  it("passes changed source ranges to Stryker and parses the report", async () => {
    const dir = wtDir();
    const f = fake([[/stryker/, () => (report(dir, fixture), ok())]]);
    const r = await localChecks(dir, "abc", undefined, { cfg, exec: f.exec, changed });
    expect(f.calls.find((c) => c.startsWith("stryker"))).toBe("stryker --mutate 'src/a.js:3-5,src/a.js:9-9'");
    expect(r.mutation).toMatchObject({ ran: true, killed: 3, survived: 1, noCoverage: 1, timeout: 1, score: 66.7 });
    expect(ledgerFields(r).mutation).toEqual({ killed: 4, total: 6 });
    expect(ledgerFields(r).reruns).toEqual({ green: 5, total: 5 });
  });

  it("skips with a reason when Stryker fails, times out or writes no report", async () => {
    const run = (res: ExecResult) => localChecks(wtDir(), "abc", undefined, { cfg, exec: fake([[/stryker/, res]]).exec, changed });
    expect((await run(fail(2, "boom"))).mutation).toMatchObject({ ran: false, skipped: true });
    expect((await run(fail(2, "boom"))).mutation.reason).toContain("exit 2");
    expect((await run({ code: 1, out: "", timedOut: true })).mutation.reason).toBe("mutation timed out after 60s");
    expect((await run(ok())).mutation.reason).toContain("report unreadable");
    expect((await run(ok())).passed).toBe(true);
  });

  it("skips when disabled or when no source lines changed", async () => {
    const off = { ...cfg, mutation: { ...cfg.mutation, enabled: false } };
    expect((await localChecks(wtDir(), "abc", undefined, { cfg: off, exec: fake([]).exec, changed })).mutation.reason).toBe("mutation disabled");
    const testsOnly: ChangedLines = { files: [changed.files[1]!], totalChanged: 4 };
    expect((await localChecks(wtDir(), "abc", undefined, { cfg, exec: fake([]).exec, changed: testsOnly })).mutation.reason).toBe("no changed source lines");
  });
});

describe("localChecks tooling failures", () => {
  it("never throws when the diff or a check blows up", async () => {
    const bad = { ...cfg, rerunCount: 2 };
    const boom: CheckExec = async (cmd) => {
      if (cmd.includes("--retry=0")) throw new Error("exec exploded");
      return ok();
    };
    const r = await localChecks(wtDir(), "abc", undefined, { cfg: bad, exec: boom, changed });
    expect(r.passed).toBe(true);
    expect(r.reruns).toMatchObject({ ran: false, reason: "error: exec exploded" });
    // no injected diff and not a git repo: both extras skip
    const r2 = await localChecks(wtDir(), "abc", undefined, { cfg, exec: fake([]).exec });
    expect(r2).toMatchObject({ ran: true, passed: true });
    expect(r2.reruns.skipped).toBe(true);
    expect(r2.mutation.skipped).toBe(true);
  });

  it("keeps the old behaviour without a checks config", async () => {
    const dir = wtDir();
    const r = await localChecks(dir, "abc", "echo ok");
    expect(r).toMatchObject({ ran: true, passed: true, reruns: { reason: "checks not configured" } });
    expect(await localChecks(dir, "abc")).toMatchObject({ ran: false, skipped: "no test command" });
  });
});

describe("parseMutationReport", () => {
  it("counts statuses and ignores compile errors", () => {
    expect(parseMutationReport(fixture)).toEqual({ killed: 3, survived: 1, noCoverage: 1, timeout: 1, score: 66.7 });
  });

  it("has a null score without mutants and rejects a bad shape", () => {
    expect(parseMutationReport({ files: {} }).score).toBeNull();
    expect(() => parseMutationReport({})).toThrow();
    expect(() => parseMutationReport(null)).toThrow();
  });
});

describe("mutation config and survivors", () => {
  it("writes the Stryker config and passes it as {config}", async () => {
    const dir = wtDir();
    const c = { ...cfg, mutation: { ...cfg.mutation, command: "stryker run {config} --mutate {mutate}" } };
    const f = fake([[/stryker/, () => (report(dir, fixture), ok())]]);
    await localChecks(dir, "abc", undefined, { cfg: c, exec: f.exec, changed });
    expect(f.calls.find((x) => x.startsWith("stryker"))).toBe("stryker run '.stryker-na.json' --mutate 'src/a.js:3-5,src/a.js:9-9'");
    expect(JSON.parse(readFileSync(join(dir, ".stryker-na.json"), "utf8"))).toEqual({ disableTypeChecks: false, warnings: { preprocessorErrors: false } });
  });

  it("lists surviving mutants with line, mutator and replacement", async () => {
    const dir = wtDir();
    const body = { files: { "src/a.js": { mutants: [{ status: "Killed" }, { status: "Survived", mutatorName: "ConditionalExpression", replacement: "true", location: { start: { line: 4, column: 1 } } }] } } };
    const r = await localChecks(dir, "abc", undefined, { cfg, exec: fake([[/stryker/, () => (report(dir, body), ok())]]).exec, changed });
    expect(r.mutation.survivors).toEqual([{ file: "src/a.js", line: 4, mutator: "ConditionalExpression", replacement: "true" }]);
    expect(survivorsOf(body)).toHaveLength(1);
    expect(survivorsOf(null)).toEqual([]);
  });

  it("keeps the config and tool output out of git", async () => {
    const dir = wtDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    await localChecks(dir, "abc", undefined, { cfg, exec: fake([]).exec, changed: noTests });
    const ex = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    for (const x of [".stryker-tmp/", "reports/mutation/", ".stryker-na.json"]) expect(ex.split("\n")).toContain(x);
  });
});

describe("parseVitestSummary", () => {
  it("reads passed, failed, skipped and total", () => {
    expect(parseVitestSummary(" Test Files  57 passed (58)\n      Tests  9259 passed | 166 skipped (9425)\n")).toEqual({ passed: 9259, failed: 0, skipped: 166, total: 9425 });
    expect(parseVitestSummary("      Tests  3 failed | 9256 passed (9425)")).toEqual({ passed: 9256, failed: 3, skipped: 0, total: 9425 });
    expect(parseVitestSummary(" Test Files  57 passed (58)\n      Tests  12 passed (12)")).toEqual({ passed: 12, failed: 0, skipped: 0, total: 12 });
    expect(parseVitestSummary("no summary here")).toBeNull();
  });

  it("stays fast on long adversarial input", () => {
    const n = 50_000;
    const inputs = [" ".repeat(n) + "x", "\n".repeat(n) + "Tests", "Tests " + "1".repeat(n), "Tests " + "1 ".repeat(n / 2), "Tests  " + "(1".repeat(n / 2)];
    const t0 = performance.now();
    for (const s of inputs) parseVitestSummary(s);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(parseVitestSummary("Tests " + "1".repeat(n))).toEqual({ passed: 0, failed: 0, skipped: 0, total: 0 });
  });

  it("puts the counts on the tests part and in the ledger fields", async () => {
    const f = fake([[/--changed/, ok("      Tests  3 failed | 9256 passed | 4 skipped (9425)")]]);
    const r = await localChecks(wtDir(), "abc", undefined, { cfg, exec: f.exec, changed: noTests });
    expect(r.tests.counts).toEqual({ passed: 9256, failed: 3, skipped: 4, total: 9425 });
    expect(ledgerFields(r).tests).toEqual({ passed: 9256, total: 9425, added: 0, skipped: 4, failed: 3 });
  });
});

describe("ledgerFields", () => {
  it("reads the vitest summary and omits checks that did not run", async () => {
    const f = fake([[/--changed/, ok("\u001b[2m Tests \u001b[22m 1 failed | 12 passed (13)")]]);
    const r = await localChecks(wtDir(), "abc", undefined, { cfg, exec: f.exec, changed: noTests });
    expect(ledgerFields(r)).toEqual({ tests: { passed: 12, total: 13, added: 0, skipped: 0, failed: 1 } });
  });
});
