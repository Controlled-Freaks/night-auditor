import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tmpDir } from "./helpers.js";

const hasJq = spawnSync("jq", ["--version"]).status === 0;
const T0 = Date.UTC(2025, 11, 17, 0, 0, 0);

type Ev = { at: number; kind: string; extra?: Record<string, unknown> };

const line = (e: Ev): string =>
  JSON.stringify({ ts: new Date(T0 + e.at * 1000).toISOString(), kind: e.kind, ...e.extra });

// Heartbeats each 60 s from 0 to endS, with extra events merged in.
function build(endS: number, extra: Ev[] = [], skip: (t: number) => boolean = () => false): string {
  const evs: Ev[] = [{ at: 0, kind: "boot" }];
  for (let t = 60; t <= endS; t += 60) if (!skip(t)) evs.push({ at: t, kind: "heartbeat" });
  evs.push({ at: endS, kind: "night.end" }, ...extra);
  evs.sort((a, b) => a.at - b.at);
  return evs.map(line).join("\n") + "\n";
}

function run(name: string, body: string, args: string[] = []): { code: number | null; out: string } {
  const file = join(tmpDir(), `${name}.log`);
  writeFileSync(file, body);
  const r = spawnSync("scripts/prove-6h.sh", [file, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout };
}

const SIX_H_01 = 6 * 3600 + 60;

describe.skipIf(!hasJq)("prove-6h.sh", () => {
  it("passes a 6h01m log with one explained restart gap", () => {
    const h3 = 3 * 3600;
    const body = build(
      SIX_H_01,
      [
        { at: h3 + 10, kind: "signal" },
        { at: h3 + 310, kind: "boot" },
        { at: h3 + 311, kind: "resume" },
      ],
      (t) => t > h3 && t < h3 + 310,
    );
    const r = run("pass", body);
    expect(r.out).toContain("1 explained");
    expect(r.out).toContain("2 boot, 1 resume");
    expect(r.out).toContain("1 night.end");
    expect(r.out).not.toContain("FAIL");
    expect(r.code).toBe(0);
  });

  it("accepts a gap marked reason restart", () => {
    const h3 = 3 * 3600;
    const body = build(SIX_H_01, [{ at: h3 + 400, kind: "heartbeat", extra: { reason: "restart" } }], (t) => t > h3 && t < h3 + 400);
    const r = run("restart", body);
    expect(r.out).toContain("1 explained");
    expect(r.code).toBe(0);
  });

  it("fails a 5h log on span", () => {
    const r = run("short", build(5 * 3600));
    expect(r.out).toMatch(/\| span \| FAIL \|/);
    expect(r.code).toBe(1);
  });

  it("fails an unexplained 300 s gap", () => {
    const h3 = 3 * 3600;
    const r = run("gap", build(SIX_H_01, [], (t) => t > h3 && t < h3 + 300));
    expect(r.out).toMatch(/\| heartbeat gaps \| FAIL \|/);
    expect(r.out).toContain("max unexplained gap 300 s");
    expect(r.code).toBe(1);
  });

  it("fails a manual line", () => {
    const r = run("manual", build(SIX_H_01, [{ at: 100, kind: "manual" }]));
    expect(r.out).toMatch(/\| manual lines \| FAIL \|/);
    expect(r.code).toBe(1);
  });

  it("honors --from", () => {
    const body = build(SIX_H_01);
    const from = new Date(T0 + 3600 * 1000).toISOString();
    const r = run("from", body, ["--from", from]);
    expect(r.out).toMatch(/\| span \| FAIL \|/);
    expect(r.code).toBe(1);
  });
});
