import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootId, log, startHeartbeat } from "../src/runtime/log.js";
import { runsDir } from "../src/runtime/fsx.js";
import { tmpDir } from "./helpers.js";

const lines = (p: string) =>
  readFileSync(p, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

afterEach(() => vi.useRealTimers());

describe("log", () => {
  it("appends JSONL with common fields to global and night logs", () => {
    tmpDir();
    log("boot", { reason: "start" });
    log("step.start", { step: "fix" }, "n-1");
    const global = lines(join(runsDir(), "night-shift.log"));
    expect(global).toHaveLength(2);
    expect(global[0]).toMatchObject({ kind: "boot", reason: "start", boot: bootId, pid: process.pid });
    expect(global[0]!.ts).toMatch(/^\d{4}-\d\d-\d\dT[\d:]+\.\d{3}Z$/);
    expect(global[1]!.seq as number).toBeGreaterThan(global[0]!.seq as number);
    const night = lines(join(runsDir("n-1"), "night.log"));
    expect(night).toHaveLength(1);
    expect(night[0]).toMatchObject({ kind: "step.start", night: "n-1", step: "fix" });
  });

  it("heartbeat logs state on an interval and stops", () => {
    tmpDir();
    vi.useFakeTimers();
    const stop = startHeartbeat(1000, () => ({ night: "n-2", activeStep: "fix" }));
    vi.advanceTimersByTime(2500);
    stop();
    vi.advanceTimersByTime(5000);
    const hb = lines(join(runsDir("n-2"), "night.log"));
    expect(hb).toHaveLength(2);
    expect(hb[0]).toMatchObject({ kind: "heartbeat", activeStep: "fix", night: "n-2" });
    expect(hb[0]).toHaveProperty("rssMb");
    expect(hb[0]).toHaveProperty("uptimeS");
  });
});
