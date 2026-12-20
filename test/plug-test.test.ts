import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const dist = resolve("dist-plug");

function plug(args: string[]): void {
  const r = spawnSync("scripts/plug-test.sh", ["--local", ...args], {
    env: { ...process.env, NA_MAIN: `${dist}/main.js`, NA_PLUG_MAX_DELAY: "3", FAKE_TIRION_SLEEP_MS: "6000" },
    encoding: "utf8",
  });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  expect(r.stdout).not.toContain("| FAIL |");
}

describe("plug-test.sh", () => {
  beforeAll(() => {
    execFileSync("npx", ["tsc", "--outDir", dist], { stdio: "pipe" });
  }, 120_000);

  it("survives kill -9 rounds", () => plug(["--rounds", "2", "--mode", "kill9"]), 180_000);
  it("survives a term round", () => plug(["--rounds", "1", "--mode", "term"]), 180_000);
});
