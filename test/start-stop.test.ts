import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tmpDir } from "./helpers.js";

const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

let env: NodeJS.ProcessEnv | undefined;
let runs = "";
const stop = (): void => {
  if (env) execFileSync("scripts/stop.sh", { env, stdio: "ignore" });
};
afterEach(stop);

describe("start.sh and stop.sh", () => {
  it("starts detached and stops the group", async () => {
    const dir = resolve(tmpDir());
    runs = join(dir, "runs");
    mkdirSync(runs, { recursive: true });
    const main = join(dir, "main.mjs");
    writeFileSync(main, "setInterval(() => {}, 1000);\n");
    env = { ...process.env, NA_RUNS: runs, NA_MAIN: main, NA_PID_DIR: join(runs, "pids") };

    const t0 = Date.now();
    execFileSync("scripts/start.sh", { env });
    expect(Date.now() - t0).toBeLessThan(3000);
    const pgidFile = join(runs, "runner.pgid");
    expect(existsSync(pgidFile)).toBe(true);
    const pgid = Number(readFileSync(pgidFile, "utf8").trim());
    expect(groupAlive(pgid)).toBe(true);

    execFileSync("scripts/stop.sh", { env });
    const t1 = Date.now();
    while (groupAlive(pgid) && Date.now() - t1 < 6000) await new Promise((r) => setTimeout(r, 100));
    expect(groupAlive(pgid)).toBe(false);
    expect(existsSync(join(runs, "STOP"))).toBe(true);
  }, 30000);
});
