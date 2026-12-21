import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runNight } from "../src/runtime/runner.js";
import { parseArgs } from "../src/main.js";
import type { NightLedger } from "../src/tools/report.js";
import { fixPrompt, localChecks, refixPrompt, testPrompt } from "../src/workflows/finding.js";
import { DAY, NIGHT, gitEnv, makeDeps, makeWorld } from "./fixtures/night-fakes.mjs";
import { tmpDir } from "./helpers.js";

const input = { nightId: NIGHT, mode: "replay" as const, day: DAY, maxFindings: 2 };
const saved: Record<string, string | undefined> = {};

function setEnv(k: string, v: string): void {
  if (!(k in saved)) saved[k] = process.env[k];
  process.env[k] = v;
}

function setup(sleepMs = 20): string {
  const dir = resolve(tmpDir());
  Object.entries(gitEnv).forEach(([k, v]) => setEnv(k, v));
  setEnv("FAKE_TIRION_STATE_DIR", join(dir, "fake-state"));
  setEnv("FAKE_TIRION_SLEEP_MS", String(sleepMs));
  delete process.env.FAKE_TIRION_FILE;
  delete process.env.FAKE_TIRION_TEST_FILE;
  return dir;
}

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const lines = (p: string): any[] =>
  existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const effects = (dir: string): any[] => lines(join(dir, "runs", NIGHT, "effects.jsonl"));
const ledger = (dir: string): NightLedger => JSON.parse(readFileSync(join(dir, "runs", NIGHT, "ledger.json"), "utf8"));

// Worktrees are removed after a finding, so read the pushed branch in the fork clone.
const gitFork = (dir: string, ...args: string[]): string => execFileSync("git", args, { cwd: join(dir, "svelte"), encoding: "utf8" });
const branchOfFinding = (f: { K: string }): string => `na/${NIGHT}/${f.K.split("--")[1]}`;

function didCounts(dir: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of effects(dir)) if (e.action === "did") m.set(`${e.K}|${e.effect}`, (m.get(`${e.K}|${e.effect}`) ?? 0) + 1);
  return m;
}

describe("night workflow end to end", () => {
  it("runs a full night with fakes: ledger, effects, report", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir) });
    const r = await runNight(input, deps, join(dir, "omega.sqlite"));
    expect(r.status).toBe("succeeded");
    const l = ledger(dir);
    expect(l.findings).toHaveLength(2);
    expect(l.findings.map((f) => f.status)).toEqual(["merged", "merged"]);
    expect(l.endedAt).toBeDefined();
    const counts = didCounts(dir);
    for (const n of counts.values()) expect(n).toBe(1);
    for (const f of l.findings) {
      for (const eff of ["worktree", "tirion", "commit", "push", "pr", "merge", "worktree-cleanup"]) expect(counts.get(`${f.K}|${eff}`)).toBe(1);
    }
    expect(readFileSync(join(dir, "reports", `${DAY}.html`), "utf8")).toContain("Night audit for 2026-01-05");
    expect(lines(join(dir, "runs", NIGHT, "checkpoints.jsonl")).at(-1).phase).toBe("finished");
    expect(JSON.parse(readFileSync(join(dir, "runs", NIGHT, "checkpoint.json"), "utf8")).checkpoint.phase).toBe("finished");
    // a finished night is not run again
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).resumed).toBe(false);
  }, 120_000);

  it("refixes once when the gate is red, then merges", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir), redFirst: true });
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const l = ledger(dir);
    expect(l.findings.map((f) => f.status)).toEqual(["merged", "merged"]);
    expect(l.findings[0]!.gates.map((g) => g.status)).toEqual(["ERROR", "OK"]);
    for (const n of didCounts(dir).values()) expect(n).toBe(1);
  }, 120_000);

  it("without a Sonar token runs nothing paid and says so", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir), noSonar: true });
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const l = ledger(dir);
    expect(l.selected).toEqual([]);
    expect(l.skipped[0]!.reason).toContain("Sonar unavailable");
    expect(effects(dir).some((e) => e.effect === "tirion")).toBe(false);
    expect(readFileSync(join(dir, "reports", `${DAY}.html`), "utf8")).toContain("Sonar unavailable");
  }, 120_000);

  it("uses an injected findings file instead of Sonar and says so", async () => {
    const dir = setup();
    const file = join(dir, "findings.json");
    const issue = (key: string, f: string) => ({ key, rule: "js:S1481", severity: "MAJOR", type: "CODE_SMELL", file: f, startLine: 2, endLine: 2, message: "unused variable" });
    writeFileSync(file, JSON.stringify([issue("AX-1", "src/a.js"), issue("AX-2", "src/b.js")]));
    const deps = makeDeps(dir, { world: makeWorld(dir), noSonar: true });
    deps.findingsFile = file;
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const l = ledger(dir);
    expect(l.findingsFrom).toBe(file);
    expect(l.selected.length).toBeGreaterThan(0);
    expect(l.findings.every((f) => f.status === "needs_you" && f.reason!.includes("gate unavailable"))).toBe(true);
    expect(readFileSync(join(dir, "reports", `${DAY}.html`), "utf8")).toContain(`Findings injected from ${file}, not from Sonar`);
  }, 120_000);

  it("stops starting findings when the circuit breaker is open", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir), circuitBreaker: 0 });
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const l = ledger(dir);
    expect(l.findings.map((f) => f.status)).toEqual(["pending", "pending"]);
    expect(l.findings[0]!.reason).toContain("circuit breaker");
    expect(effects(dir).some((e) => e.effect === "tirion")).toBe(false);
  }, 120_000);

  it("does not start findings below minFreeGb and still writes the report", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir), statfs: async () => ({ bavail: 2 * 1024, bsize: 1024 ** 2 }) });
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const l = ledger(dir);
    expect(l.findings.map((f) => f.status)).toEqual(["pending", "pending"]);
    expect(l.findings[0]!.reason).toBe("disk low");
    expect(lines(join(dir, "runs", NIGHT, "night.log")).some((e) => e.kind === "disk.low" && e.freeGb === 2)).toBe(true);
    expect(effects(dir).some((e) => e.effect === "tirion")).toBe(false);
    expect(existsSync(join(dir, "reports", `${DAY}.html`))).toBe(true);
  }, 120_000);

  it("stops starting findings when the window cap is reached", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir) });
    deps.windowCapped = () => true;
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const l = ledger(dir);
    expect(l.findings.map((f) => f.status)).toEqual(["pending", "pending"]);
    expect(l.findings[0]!.reason).toContain("window budget");
    expect(effects(dir).some((e) => e.effect === "tirion")).toBe(false);
  }, 120_000);
});

// Scripted check commands: Stryker reports one survivor until the fake test file exists.
function testStepDeps(dir: string, requestTests = true) {
  const deps = makeDeps(dir, { world: makeWorld(dir) });
  const calls: string[] = [];
  deps.cfg.checks = {
    install: "",
    test: "vitest run",
    rerunCount: 1,
    rerunTimeoutS: 60,
    mutation: { enabled: true, timeoutS: 60, command: "stryker {config} --mutate {mutate}", requestTests },
  };
  deps.checkExec = async (cmd, o) => {
    calls.push(cmd);
    if (cmd.startsWith("stryker")) {
      const fixed = existsSync(join(o.cwd, "src", "fake-kill.test.js"));
      const mutants = [{ status: "Killed" }, fixed ? { status: "Killed" } : { status: "Survived", mutatorName: "BooleanLiteral", replacement: "false", location: { start: { line: 2 } } }];
      mkdirSync(join(o.cwd, "reports", "mutation"), { recursive: true });
      writeFileSync(join(o.cwd, "reports", "mutation", "mutation.json"), JSON.stringify({ files: { "src/a.js": { mutants } } }));
    }
    return { code: 0, out: "      Tests  2 passed (2)", timedOut: false };
  };
  return { deps, calls };
}

describe("dependency install in the worktree step", () => {
  it("installs before fix and local_checks reuses the marker", async () => {
    const dir = setup();
    const { deps, calls } = testStepDeps(dir);
    deps.cfg.checks!.install = "fake-install";
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    expect(calls.filter((c) => c === "fake-install")).toHaveLength(2);
    for (const f of ledger(dir).findings) expect(existsSync(join(dir, "wt", f.K))).toBe(false);
  }, 120_000);

  it("sends the finding to needs_you before fix when the install fails", async () => {
    const dir = setup();
    const { deps } = testStepDeps(dir);
    deps.cfg.checks!.install = "fake-install";
    const exec = deps.checkExec!;
    deps.checkExec = async (cmd, o) => (cmd === "fake-install" ? { code: 1, out: "ERR_NO_NETWORK", timedOut: false } : exec(cmd, o));
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    for (const f of ledger(dir).findings) expect(f).toMatchObject({ status: "needs_you", reason: "dependency install failed" });
    expect(effects(dir).some((e) => e.effect === "tirion")).toBe(false);
    expect(readFileSync(join(dir, "runs", NIGHT, "night.log"), "utf8")).toContain("ERR_NO_NETWORK");
  }, 120_000);
});

describe("test-writing step", () => {
  it("asks Tirion for a test when mutants survive, commits it and records before and after", async () => {
    const dir = setup();
    const { deps, calls } = testStepDeps(dir);
    const claims: string[] = [];
    const generate = deps.opus.generate.bind(deps.opus);
    deps.opus.generate = async (req) => {
      claims.push((JSON.parse(String(req.messages.at(-1)?.content)) as { claim: string }).claim);
      return generate(req);
    };
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    expect(claims).toHaveLength(2);
    for (const claim of claims) expect(claim).toMatch(/^Fix step \(Tirion\): .+\n\nTest step \(Tirion\): .+/);
    const l = ledger(dir);
    expect(l.findings.map((f) => f.status)).toEqual(["merged", "merged"]);
    for (const f of l.findings) {
      expect(f.mutation).toEqual({ killed: 2, total: 2, before: { killed: 1, total: 2 }, after: { killed: 2, total: 2 } });
      expect(f.testStep).toBe("test step added a test");
      const br = branchOfFinding(f);
      expect(gitFork(dir, "show", `${br}:src/fake-kill.test.js`)).toContain(`fake test ${f.K}`);
      const msgs = gitFork(dir, "log", "--format=%B", br);
      expect(msgs).toContain(`Night-Auditor-Key: ${f.K}.t`);
      expect(effects(dir).filter((e) => e.K === `${f.K}.t` && e.action === "did").map((e) => e.effect).sort()).toEqual(["commit", "push"]);
      // the new test file is also rerun
      expect(f.reruns).toEqual({ green: 1, total: 1 });
    }
    expect(calls.filter((c) => c.startsWith("stryker"))).toHaveLength(4);
    expect(readFileSync(join(dir, "runs", NIGHT, "night.log"), "utf8")).not.toContain("changed source");
  }, 120_000);

  it("discards the test commit when Tirion touched a source file", async () => {
    const dir = setup();
    setEnv("FAKE_TIRION_TEST_FILE", "src/a.js");
    const { deps, calls } = testStepDeps(dir);
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const l = ledger(dir);
    for (const f of l.findings) {
      expect(f.testStep).toBe("test step changed source, discarded");
      expect(f.mutation).toEqual({ killed: 1, total: 2 });
      expect(gitFork(dir, "show", `${branchOfFinding(f)}:src/a.js`)).not.toContain("fake test");
      expect(effects(dir).some((e) => e.K === `${f.K}.t`)).toBe(false);
    }
    expect(calls.filter((c) => c.startsWith("stryker"))).toHaveLength(2);
  }, 120_000);

  it("records why a refused test step was refused and shows it in the report", async () => {
    const dir = setup();
    setEnv("FAKE_TIRION_TEST_CLASSIFICATION", "permission_fail");
    const { deps } = testStepDeps(dir);
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const want = "test step refused: Tirion asked for an action outside fail-on-ask (run curl outside the sandbox)";
    for (const f of ledger(dir).findings) expect(f.testStep).toBe(want);
    delete process.env.FAKE_TIRION_TEST_CLASSIFICATION;
    expect(readFileSync(join(dir, "reports", `${DAY}.html`), "utf8")).toContain(want);
  }, 120_000);

  it("adds the sandbox rule and the target hints to the fix and test prompts", () => {
    const hints = ["hint one", "hint two"];
    const finding = { rule: "r", file: "a.js", lines: [1, 2], why: "w", fixHint: "h" };
    const fix = fixPrompt({ finding } as any, { cfg: { diffCap: 50, targetHints: hints } } as any);
    const test = testPrompt([{ file: "a.js", line: 2, mutator: "M", replacement: "x" }] as any, hints);
    const refix = refixPrompt({ finding } as any, { conditions: [] });
    for (const p of [fix, test, refix]) {
      expect(p).toContain("Never ask to run anything outside the sandbox; if a command fails in the sandbox, change the approach instead.");
      expect(p).toContain(
        "Create and edit files only with your file tools (write_file, apply_patch). Never write files through the shell: no heredocs, no python -c or node -e, no eval, no command or process substitution. Shell is only for running tests and read-only git commands.",
      );
    }
    for (const p of [fix, test]) expect(p).toContain("hint one\nhint two");
    expect(fixPrompt({ finding } as any, { cfg: { diffCap: 50 } } as any)).not.toContain("hint one");
  });

  it("lists the Sonar issues in the refix prompt", () => {
    const finding = { rule: "r", file: "a.js", lines: [1, 2], why: "w", fixHint: "h" };
    const issues = [
      { rule: "typescript:S9383", file: "packages/svelte/tests/motion/test.ts", line: 99, message: "floating promise" },
      { rule: "js:S1481", file: "src/b.js", line: 4, message: "unused variable" },
    ];
    const p = refixPrompt({ finding } as any, { conditions: [{ status: "ERROR", metricKey: "new_reliability_rating", actualValue: "3" }], issues });
    expect(p).toContain("new_reliability_rating=3");
    expect(p).toContain("- packages/svelte/tests/motion/test.ts:99 typescript:S9383 floating promise");
    expect(p).toContain("- src/b.js:4 js:S1481 unused variable");
    expect(p).toContain("no NOSONAR, no eslint-disable");
  });

  it("asks Sonar for the PR issues when the gate is red", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir), redFirst: true });
    const calls: string[] = [];
    const { prGate, listNewIssues } = deps.sonar!;
    deps.sonar!.prGate = async (a) => {
      const g = await prGate(a);
      calls.push(`gate:${g.status}:${a.pullRequest}`);
      return g;
    };
    deps.sonar!.listNewIssues = async (a) => {
      calls.push(`issues:${a.pullRequest}`);
      return listNewIssues(a);
    };
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    const reds = calls.flatMap((c, i) => (c.startsWith("gate:ERROR:") ? [[c.split(":")[2], calls[i + 1]]] : []));
    expect(reds.length).toBeGreaterThan(0);
    for (const [pr, next] of reds) expect(next).toBe(`issues:${pr}`);
  }, 120_000);

  it("does nothing when requestTests is false", async () => {
    const dir = setup();
    const { deps } = testStepDeps(dir, false);
    expect((await runNight(input, deps, join(dir, "omega.sqlite"))).status).toBe("succeeded");
    for (const f of ledger(dir).findings) expect(f.testStep).toBeUndefined();
    expect(effects(dir).filter((e) => e.effect === "tirion" && e.action === "did")).toHaveLength(2);
  }, 120_000);
});

describe("failed night", () => {
  it("reports the failing step and a truncated error", async () => {
    const dir = setup();
    const deps = makeDeps(dir, { world: makeWorld(dir) });
    deps.exec = async () => {
      throw new Error("boom " + "x".repeat(600));
    };
    const r = await runNight(input, deps, join(dir, "omega.sqlite"));
    expect(r.status).toBe("failed");
    expect(r.step).toBe("intake");
    expect(r.error).toMatch(/^boom x/);
    expect(r.error!.length).toBeLessThanOrEqual(500);
  });
});

describe("kill and resume", () => {
  const dist = resolve("dist-test");
  beforeAll(() => {
    execFileSync("npx", ["tsc", "--outDir", dist], { stdio: "pipe" });
  }, 120_000);

  it("resumes after SIGKILL without repeating an effect", async () => {
    const dir = setup(1500);
    makeWorld(dir);
    const child = resolve("test/fixtures/night-child.mjs");
    const start = () => spawn("node", [child, dir, dist], { stdio: "pipe", env: process.env });
    const first = start();
    const exited = new Promise((r) => first.once("exit", r));
    const t0 = Date.now();
    while (!effects(dir).some((e) => e.effect === "worktree" && e.action === "did")) {
      if (Date.now() - t0 > 60_000) throw new Error("child never reached the worktree step");
      await new Promise((r) => setTimeout(r, 15));
    }
    first.kill("SIGKILL");
    await exited;
    expect(JSON.parse(readFileSync(join(dir, "runs", NIGHT, "checkpoint.json"), "utf8")).checkpoint.phase).not.toBe("finished");

    const second = start();
    let err = "";
    second.stderr!.on("data", (c) => (err += c));
    const code = await new Promise((r) => second.once("exit", r));
    expect(code, err).toBe(0);

    const log = lines(join(dir, "runs", "night-shift.log"));
    expect(log.some((l) => l.kind === "resume" && l.night === NIGHT)).toBe(true);
    expect(log.filter((l) => l.kind === "night.end").at(-1).status).toBe("succeeded");
    for (const n of didCounts(dir).values()) expect(n).toBe(1);
    const l = ledger(dir);
    expect(l.findings.map((f) => f.status)).toEqual(["merged", "merged"]);
    expect(l.crashes).toHaveLength(1);
    // the fake edit landed once per worktree
    for (const f of l.findings) {
      const br = branchOfFinding(f);
      const names = gitFork(dir, "ls-tree", "--name-only", br, "src/").split("\n").filter(Boolean);
      const file = names.map((n) => gitFork(dir, "show", `${br}:${n}`)).join("");
      expect(file.split("\n").filter((x) => x.includes(`fake fix ${f.K}`))).toHaveLength(1);
    }
    expect(existsSync(join(dir, "reports", `${DAY}.html`))).toBe(true);
  }, 180_000);
});

describe("helpers", () => {
  it("parses the CLI", () => {
    const a = parseArgs(["--night", "n1", "--day", "2026-01-05", "--mode", "replay", "--fake-tirion", "--max-findings", "2", "--until", "2026-01-05T10:00:00Z", "--findings-file", "f.json"]);
    expect(a).toMatchObject({ night: "n1", day: "2026-01-05", mode: "replay", fake: true, maxFindings: 2, until: Date.parse("2026-01-05T10:00:00Z"), findingsFile: "f.json" });
    expect(() => parseArgs(["--mode", "x"])).toThrow();
    expect(() => parseArgs(["--bogus"])).toThrow();
    expect(() => parseArgs(["--until", "nope"])).toThrow();
  });

  it("local checks skip without a test command and record pass and fail", async () => {
    const dir = resolve(tmpDir());
    expect(await localChecks(dir, "abc")).toMatchObject({ ran: false, passed: true, skipped: "no test command" });
    expect(await localChecks(dir, "abc", "echo ok")).toMatchObject({ ran: true, passed: true });
    const bad = await localChecks(dir, "abc", "echo boom; exit 1");
    expect(bad.passed).toBe(false);
    expect(bad.tail).toContain("boom");
    expect(await localChecks(dir, "abc", "nonexistent-cmd-xyz")).toMatchObject({ ran: false, skipped: "no test command" });
  });
});
