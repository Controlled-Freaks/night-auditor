import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderReport, type NightLedger } from "../src/tools/report.js";
import { nightEvents, renderTimeline, type LogEvent } from "../src/tools/timeline.js";
import { tmpDir } from "./helpers.js";

const ev = (sec: number, kind: string, o: Partial<LogEvent> = {}): LogEvent => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString(), kind, ...o });

describe("renderTimeline", () => {
  const events = [
    ev(0, "boot", { boot: "b-1" }),
    ev(1, "step.start", { step: "fix", key: "n--f1" }),
    ev(5, "step.end", { step: "fix", key: "n--f1", status: "ok", ms: 4000 }),
    ev(6, "step.start", { step: "gate", key: "n--f1" }),
    ev(7, "signal", { sig: "SIGTERM" }),
    ev(9, "boot", { boot: "b-2" }),
    ev(10, "resume"),
    ev(11, "step.end", { step: "gate", key: "n--f1", status: "red", ms: 5000 }),
    ev(12, "step.start", { step: "reporter" }),
    ev(13, "step.end", { step: "reporter", status: "ok", ms: 1000 }),
  ];

  it("draws one bar per step and a marker per boot, resume and signal", () => {
    const svg = renderTimeline(events);
    expect(svg.match(/<rect /g)).toHaveLength(3);
    expect(svg.match(/<line /g)).toHaveLength(4);
    expect(svg).toContain("plug SIGTERM");
    expect(svg).toContain("resumed");
    expect(svg).toContain("gate red 5s");
    expect(svg).toContain("night");
  });

  it("escapes log text and loads no external assets", () => {
    const svg = renderTimeline([ev(0, "step.start", { step: "<script>x</script>", key: "k&\"" }), ev(2, "step.end", { step: "<script>x</script>", key: "k&\"", status: "ok" })]);
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(svg).toContain("k&amp;&quot;");
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    expect(svg).not.toMatch(/\b(href|src)=/);
  });

  it("says so when there is no log", () => {
    expect(renderTimeline([])).toContain("No step log found");
  });

  it("ignores a start with no end", () => {
    expect(renderTimeline([ev(0, "step.start", { step: "fix" })])).toContain("No step log found");
  });
});

describe("nightEvents", () => {
  it("merges boot lines of the boots seen in the night log, skips junk lines", () => {
    const dir = tmpDir();
    const night = join(dir, "night.log");
    const global = join(dir, "global.log");
    const line = (e: LogEvent): string => JSON.stringify(e);
    writeFileSync(night, [line(ev(5, "step.start", { boot: "b-1", step: "fix" })), "not json", line(ev(9, "resume", { boot: "b-2" }))].join("\n"));
    writeFileSync(global, [line(ev(1, "boot", { boot: "b-1" })), line(ev(8, "boot", { boot: "b-2" })), line(ev(20, "boot", { boot: "b-9" }))].join("\n"));
    const out = nightEvents(night, global);
    expect(out.map((e) => e.kind)).toEqual(["boot", "step.start", "boot", "resume"]);
    expect(nightEvents(join(dir, "none.log"), global)).toEqual([]);
  });
});

describe("report sections", () => {
  const l: NightLedger = {
    nightId: "n-1", mode: "live", day: "2026-01-01", repo: "o/r", startedAt: "2026-01-01T00:00:00Z", cost: { omegaUsd: 0, tirionUsd: 0, capUsd: 1 },
    selected: [{ findingId: "f1", issueKeys: ["k1", "k2"], file: "a.ts", lines: [1, 1], rule: "js:S1", why: "", fixHint: "", risk: "low" },
      { findingId: "f2", issueKeys: ["k3"], file: "b.ts", lines: [1, 1], rule: "js:S2", why: "", fixHint: "", risk: "low" }],
    skipped: [], auditorSource: "fallback",
    findings: [
      { findingId: "f1", K: "k", status: "merged", gates: [], sonar: { gate: "OK", newViolations: 0 } },
      { findingId: "f2", K: "k", status: "refused", gates: [] },
    ],
  };

  it("renders Sonar deltas from ledger fields and Sonar unavailable otherwise", () => {
    const html = renderReport(l, { events: [ev(0, "step.start", { step: "fix" }), ev(3, "step.end", { step: "fix" })] });
    expect(html).toContain("<td>2</td><td>OK</td><td>0</td>");
    expect(html).toContain("Sonar unavailable");
    expect(html).toContain('id="timeline"');
    expect(html).toContain("<svg");
    expect(html).not.toMatch(/<script|<link|\bsrc=/i);
  });

  it("keeps the section order", () => {
    const html = renderReport(l);
    const ids = ["header", "needs-you", "reconciled", "refused", "gate-history", "sonar", "timeline", "memory", "numbers", "footer"];
    const pos = ids.map((id) => html.indexOf(`id="${id}"`));
    expect(pos.every((p) => p >= 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });
});
