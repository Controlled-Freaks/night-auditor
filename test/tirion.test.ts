import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runsDir } from "../src/runtime/fsx.js";
import { TirionRetryableError, runTirion, sumNightTirionCost, type TirionRunInput } from "../src/tools/tirion.js";
import { tmpDir } from "./helpers.js";

const nightId = "n-test";
let dir: string;
let wt: string;
let pidDir: string;
const saved: Record<string, string | undefined> = {};

function setEnv(k: string, v: string | undefined): void {
  if (!(k in saved)) saved[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

const g = (...a: string[]): void => {
  execFileSync("git", a, { cwd: wt, stdio: "ignore" });
};

function input(K: string, extraEnv: Record<string, string> = {}): TirionRunInput {
  return {
    K, nightId, attempt: 1, worktree: wt, prompt: "add a one-line comment to a.js",
    runsDir: runsDir(), pidDir, timeoutS: 30, maxRequests: 5, fake: true, extraEnv,
  };
}

const fixLines = (): number => readFileSync(join(wt, "a.js"), "utf8").split("\n").filter((l) => l.includes("night-auditor fake fix")).length;

beforeEach(() => {
  dir = resolve(tmpDir());
  wt = join(dir, "wt");
  pidDir = join(dir, "pids");
  mkdirSync(wt);
  writeFileSync(join(wt, "a.js"), "console.log(1);\n");
  g("init", "-q");
  g("add", ".");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  setEnv("FAKE_TIRION_STATE_DIR", join(dir, "fake-state"));
  setEnv("FAKE_TIRION_FILE", undefined);
  setEnv("FAKE_TIRION_CLASSIFICATION", undefined);
  setEnv("FAKE_TIRION_EXIT", undefined);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("runTirion (fake)", () => {
  it("survives a kill mid-run, resumes, and is idempotent", async () => {
    const K = "n-test--f-1";
    const first = runTirion(input(K, { FAKE_TIRION_SLEEP_MS: "5000" }));
    const settled = first.then(() => undefined, (e: unknown) => e);
    const pidFile = join(pidDir, `${K}.pid`);
    const stateFile = join(dir, "fake-state", `${K}.json`);
    // Kill only once the fake has started its session, else the rerun is not a resume.
    for (let i = 0; i < 200 && !(existsSync(pidFile) && existsSync(stateFile)); i++) await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(pidFile) && existsSync(stateFile)).toBe(true);
    process.kill(-Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
    expect(await settled).toBeInstanceOf(TirionRetryableError);
    expect(fixLines()).toBe(0);

    const second = await runTirion(input(K, { FAKE_TIRION_SLEEP_MS: "200" }));
    expect(second).toMatchObject({ status: "ok", action: "did", costUsd: 0 });
    expect(second.sessionId).toMatch(/^sess_fake_/);
    expect(JSON.parse(readFileSync(second.resultPath, "utf8")).resumed).toBe(true);
    expect(fixLines()).toBe(1);

    const third = await runTirion(input(K, { FAKE_TIRION_SLEEP_MS: "200" }));
    expect(third).toMatchObject({ status: "ok", action: "skipped-existing" });
    expect(fixLines()).toBe(1);

    const rows = readFileSync(join(runsDir(nightId), "effects.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const tirionRows = rows.filter((r) => r.effect === "tirion");
    expect(tirionRows.filter((r) => r.action === "did")).toHaveLength(1);
    const nightLog = readFileSync(join(runsDir(nightId), "night.log"), "utf8");
    expect(nightLog).toContain('"kind":"tirion.spawn"');
    expect(nightLog).toContain('"kind":"tirion.exit"');
    expect(sumNightTirionCost(runsDir(), nightId)).toBe(0);
  }, 30000);

  it("maps permission_fail to refused", async () => {
    const r = await runTirion(input("n-test--f-2", { FAKE_TIRION_SLEEP_MS: "50", FAKE_TIRION_CLASSIFICATION: "permission_fail", FAKE_TIRION_EXIT: "1" }));
    expect(r).toMatchObject({ status: "refused", refused: true, classification: "permission_fail" });
    expect(r.reason).toContain("Tirion asked for approval");
  }, 30000);

  it("maps other failures to needs_you", async () => {
    const r = await runTirion(input("n-test--f-4", { FAKE_TIRION_SLEEP_MS: "50", FAKE_TIRION_CLASSIFICATION: "budget_cap", FAKE_TIRION_EXIT: "1" }));
    expect(r).toMatchObject({ status: "needs_you", reason: "budget_cap" });
    const r2 = await runTirion(input("n-test--f-5", { FAKE_TIRION_SLEEP_MS: "50", FAKE_TIRION_CLASSIFICATION: "failure", FAKE_TIRION_EXIT: "1" }));
    expect(r2).toMatchObject({ status: "needs_you", reason: "failure" });
  }, 30000);

  it("rejects with a retryable error on exit 75", async () => {
    await expect(runTirion(input("n-test--f-3", { FAKE_TIRION_SLEEP_MS: "50", FAKE_TIRION_EXIT: "75" }))).rejects.toBeInstanceOf(TirionRetryableError);
  }, 30000);

  it("sums zero cost for a missing dir", () => {
    expect(sumNightTirionCost(runsDir(), "n-none")).toBe(0);
  });
});
