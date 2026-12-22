import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runWindow, type Args } from "../src/main.js";
import { readJson, runsDir, writeAtomic } from "../src/runtime/fsx.js";
import type { NightResult } from "../src/runtime/runner.js";
import { openWindow, type WindowState } from "../src/runtime/window.js";
import type { NightDeps, NightInput } from "../src/workflows/deps.js";
import { tmpDir } from "./helpers.js";

const UNTIL = Date.now() + 3_600_000;
const args = (o: Partial<Args> = {}): Args => ({ mode: "live", fake: true, until: UNTIL, ...o });
const gb = (n: number) => async () => ({ bavail: n * 1024, bsize: 1024 ** 2 });
const deps = (cap = 6, free = 100): NightDeps =>
  ({ cfg: { forkDir: "x", wtRoot: ".", maxFindings: 1, windowTirionUsd: cap }, statfs: gb(free), reportsDir: join(runsDir(), "..", "reports") }) as unknown as NightDeps;
const DAYS = ["2026-01-01", "2026-01-02", "2026-01-03"];
const listDays = async (): Promise<string[]> => DAYS;

const events = (): any[] =>
  readFileSync(join(runsDir(), "night-shift.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const kinds = (k: string): any[] => events().filter((e) => e.kind === k);

function tirionCost(night: string, usd: number): void {
  writeAtomic(join(runsDir(night), "tirion", "a.result.json"), JSON.stringify({ usage: { session: { estimated_usd_micros: usd * 1e6 } } }));
}

function ledger(night: string, statuses: string[]): void {
  const findings = statuses.map((status, i) => ({ findingId: `f${i}`, K: `k${i}`, status, gates: [] }));
  writeAtomic(join(runsDir(night), "ledger.json"), JSON.stringify({ nightId: night, findings, cost: {} }));
}

// A fake clock: sleeping advances it, so paced waits run instantly.
function clock(start = Date.now()) {
  const c = { t: start, sleeps: 0, now: () => c.t, sleep: async (ms: number) => void ((c.t += ms), c.sleeps++) };
  return c;
}

// A fake night that records its input and costs `usd` of Tirion.
function fakeRun(seen: NightInput[], usd = 0, status = "succeeded") {
  return async (i: NightInput): Promise<NightResult> => {
    seen.push(i);
    if (usd) tirionCost(i.nightId, usd);
    return { status, resumed: false };
  };
}

describe("window", () => {
  it("runs the newest day live, then older days as replays", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    expect(await runWindow(args(), deps(), { run: fakeRun(seen), listDays })).toBe(0);
    expect(seen.map((s) => [s.nightId, s.mode])).toEqual([["n-2026-01-03", "live"], ["r-2026-01-02", "replay"], ["r-2026-01-01", "replay"]]);
    expect(readJson<WindowState>(join(runsDir(), "window.json"))!.nights.map((n) => n.status)).toEqual(["done", "done", "done"]);
  });

  it("reuses window.json on restart and skips done days", async () => {
    tmpDir();
    const first: NightInput[] = [];
    // The first run crashes in its second night.
    let n = 0;
    const crashing = async (i: NightInput): Promise<NightResult> => {
      first.push(i);
      return { status: ++n === 2 ? "failed" : "succeeded", resumed: false };
    };
    expect(await runWindow(args(), deps(), { run: crashing, listDays })).toBe(1);
    const w1 = readJson<WindowState>(join(runsDir(), "window.json"))!;
    expect(w1.nights.map((x) => x.status)).toEqual(["done", "failed"]);

    const second: NightInput[] = [];
    expect(await runWindow(args(), deps(), { run: fakeRun(second), listDays })).toBe(0);
    const w2 = readJson<WindowState>(join(runsDir(), "window.json"))!;
    expect(w2.windowId).toBe(w1.windowId);
    // The unfinished night resumes first, the done day is not redone.
    expect(second.map((s) => s.nightId)).toEqual(["r-2026-01-02", "r-2026-01-01"]);
    expect(kinds("window.start").map((e) => e.reused)).toEqual([false, true]);
  });

  it("starts a new window when until differs", () => {
    tmpDir();
    const a = openWindow(UNTIL, 1000);
    const b = openWindow(UNTIL + 60_000, 2000);
    expect(b.reused).toBe(false);
    expect(b.win.windowId).not.toBe(a.win.windowId);
    expect(openWindow(UNTIL + 60_000).reused).toBe(true);
    expect(existsSync(join(runsDir(), "window.json"))).toBe(true);
  });

  it("holds to until once the cap is spent and ends with that reason", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    const c = clock();
    expect(await runWindow(args(), deps(5), { run: fakeRun(seen, 5), listDays, now: c.now, sleep: c.sleep })).toBe(0);
    expect(seen).toHaveLength(1);
    expect(c.t).toBeGreaterThanOrEqual(UNTIL);
    expect(kinds("budget.pace")).toHaveLength(1);
    expect(kinds("budget.pace")[0]).toMatchObject({ tirionUsd: 5, capUsd: 5 });
    expect(kinds("window.end").map((e) => e.reason)).toEqual(["budget spent, held to --until"]);
  });

  it("waits while spend is above the allowance, then starts a night once time passes", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    const c = clock();
    // Allowed at the start is 25% of 6 = 1.5; the first night spends 2.
    expect(await runWindow(args({ until: UNTIL }), deps(6), { run: fakeRun(seen, 2), listDays, now: c.now, sleep: c.sleep })).toBe(0);
    expect(seen.length).toBeGreaterThan(1);
    expect(c.sleeps).toBeGreaterThan(0);
    const [pace] = kinds("budget.pace");
    expect(pace).toMatchObject({ tirionUsd: 2, capUsd: 6 });
    expect(pace.allowedUsd).toBeLessThan(2);
    expect(kinds("window.end")).toHaveLength(1);
  });

  it("starts at once when under budget", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    const c = clock();
    expect(await runWindow(args(), deps(), { run: fakeRun(seen, 0.1), listDays, now: c.now, sleep: c.sleep })).toBe(0);
    expect(seen).toHaveLength(3);
    expect(c.sleeps).toBe(0);
    expect(kinds("budget.pace")).toHaveLength(0);
  });

  it("tells the night's guard when the cap is reached", async () => {
    tmpDir();
    const d = deps(4);
    const run = async (i: NightInput): Promise<NightResult> => {
      expect(d.windowCapped!()).toBe(false);
      tirionCost(i.nightId, 4);
      expect(d.windowCapped!()).toBe(true);
      return { status: "succeeded", resumed: false };
    };
    const c = clock();
    await runWindow(args(), d, { run, listDays, now: c.now, sleep: c.sleep });
  });

  it("logs window.end with totals", async () => {
    tmpDir();
    const run = async (i: NightInput): Promise<NightResult> => {
      tirionCost(i.nightId, 1);
      if (i.day === "2026-01-03") ledger(i.nightId, ["merged", "merged", "refused"]);
      if (i.day === "2026-01-02") ledger(i.nightId, ["needs_you", "merged"]);
      return { status: "succeeded", resumed: false };
    };
    const c = clock();
    expect(await runWindow(args(), deps(), { run, listDays, now: c.now, sleep: c.sleep })).toBe(0);
    const [end] = kinds("window.end");
    expect(end).toMatchObject({ nights: 3, merged: 3, refused: 1, needsYou: 1, tirionUsd: 3, omegaUsd: 0 });
  });

  it("writes reports/index.html listing the window's nights and totals", async () => {
    tmpDir();
    const run = async (i: NightInput): Promise<NightResult> => {
      tirionCost(i.nightId, 1);
      if (i.day === "2026-01-03") ledger(i.nightId, ["merged", "merged", "refused"]);
      if (i.day === "2026-01-02") ledger(i.nightId, ["needs_you", "merged"]);
      return { status: "succeeded", resumed: false };
    };
    const c = clock();
    const d = deps();
    await runWindow(args(), d, { run, listDays, now: c.now, sleep: c.sleep });
    const html = readFileSync(join(d.reportsDir!, "index.html"), "utf8");
    expect(html).toContain('<a href="2026-01-03.html">2026-01-03</a></td><td>n-2026-01-03</td><td>2</td><td>1</td><td>0</td><td>$1.00</td>');
    expect(html).toContain('<a href="2026-01-02.html">2026-01-02</a></td><td>r-2026-01-02</td><td>1</td><td>0</td><td>1</td><td>$1.00</td>');
    expect(html).toContain('href="2026-01-01.html"');
    expect(html).toContain("3 nights, merged 3, refused 1, needs you 1, Tirion $3.00");
    expect(html).toContain(new Date(UNTIL).toISOString());
    expect(html).toContain("<style>");
  });

  it("ends the window with reason disk low before starting a night", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    expect(await runWindow(args(), deps(6, 1), { run: fakeRun(seen), listDays })).toBe(0);
    expect(seen).toHaveLength(0);
    expect(kinds("disk.low")[0].freeGb).toBe(1);
    expect(kinds("window.end")[0].reason).toBe("disk low");
  });

  it("skips days an earlier window already finished", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    const isFinished = (n: string): boolean => n.endsWith("2026-01-03");
    expect(await runWindow(args(), deps(), { run: fakeRun(seen), listDays, isFinished })).toBe(0);
    expect(seen.map((s) => s.day)).toEqual(["2026-01-02", "2026-01-01"]);
  });

  it("runs every day when none is finished", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    expect(await runWindow(args(), deps(), { run: fakeRun(seen), listDays, isFinished: () => false })).toBe(0);
    expect(seen.map((s) => s.day)).toEqual(["2026-01-03", "2026-01-02", "2026-01-01"]);
  });

  it("ends at once when no day is left or until has passed", async () => {
    tmpDir();
    const seen: NightInput[] = [];
    expect(await runWindow(args(), deps(), { run: fakeRun(seen), listDays: async () => [] })).toBe(0);
    expect(await runWindow(args({ until: Date.now() - 1 }), deps(), { run: fakeRun(seen), listDays })).toBe(0);
    expect(seen).toHaveLength(0);
    expect(kinds("window.end").map((e) => e.nights)).toEqual([0, 0]);
  });
});
