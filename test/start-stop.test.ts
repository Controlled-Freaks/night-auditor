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
    while (groupAlive(pgid) && Date.now() - t1 < 30_000) await new Promise((r) => setTimeout(r, 100));
    expect(groupAlive(pgid)).toBe(false);
    expect(existsSync(join(runs, "STOP"))).toBe(true);
  }, 30000);

  it("halts after 5 failing exits and boots later runs as restart", async () => {
    const dir = resolve(tmpDir());
    runs = join(dir, "runs");
    mkdirSync(runs, { recursive: true });
    const main = join(dir, "main.mjs");
    writeFileSync(main, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(dir, "boots"))}, (process.env.NA_BOOT_REASON ?? "start") + "\\n");\nprocess.exit(1);\n`);
    env = { ...process.env, NA_RUNS: runs, NA_MAIN: main, NA_BACKOFF: "0 0 0 0 0" };
    execFileSync("scripts/start.sh", { env });
    const halted = join(runs, "HALTED");
    const logPath = join(runs, "night-shift.log");
    const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");
    // Wait for the halt line itself, not a fixed delay: the loop writes HALTED first, the log line second.
    const t0 = Date.now();
    while (!read(logPath).includes('"kind":"halt"') && Date.now() - t0 < 60_000) await new Promise((r) => setTimeout(r, 100));
    expect(read(halted)).toContain("5 consecutive");
    const line = JSON.parse(read(logPath).trim().split("\n").at(-1)!);
    expect(line).toMatchObject({ kind: "halt" });
    expect(line.reason).toContain("5 consecutive");
    expect(readFileSync(join(dir, "boots"), "utf8").trim().split("\n")).toEqual(["start", "restart", "restart", "restart", "restart"]);
  }, 90_000);
});
