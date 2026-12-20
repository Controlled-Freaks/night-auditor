import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { reapStale } from "../src/runtime/reaper.js";
import { tmpDir } from "./helpers.js";

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("reaper", () => {
  it("kills a live group and deletes the pid file", async () => {
    const dir = tmpDir();
    const pidDir = join(dir, "pids");
    mkdirSync(pidDir);
    const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const pid = child.pid!;
    const exited = new Promise((r) => child.on("exit", r));
    writeFileSync(join(pidDir, "k1.pid"), String(pid));
    const logFn = vi.fn();
    expect(await reapStale(pidDir, logFn)).toBe(1);
    await exited; // the test is the parent, so wait for the zombie to be collected
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(join(pidDir, "k1.pid"))).toBe(false);
    expect(logFn).toHaveBeenCalledWith("reap", expect.objectContaining({ key: "k1", pgid: pid, alive: true }));
  }, 15000);

  it("handles a dead pid", async () => {
    const dir = tmpDir();
    const pidDir = join(dir, "pids");
    mkdirSync(pidDir);
    const child = spawn("true", [], { detached: true, stdio: "ignore" });
    await new Promise((r) => child.on("exit", r));
    writeFileSync(join(pidDir, "k2.pid"), String(child.pid));
    const logFn = vi.fn();
    expect(await reapStale(pidDir, logFn)).toBe(1);
    expect(existsSync(join(pidDir, "k2.pid"))).toBe(false);
    expect(logFn).toHaveBeenCalledWith("reap", expect.objectContaining({ key: "k2", alive: false }));
  });

  it("returns 0 for a missing dir", async () => {
    const dir = tmpDir();
    expect(await reapStale(join(dir, "nope"))).toBe(0);
  });
});
