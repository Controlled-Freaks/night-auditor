import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { SelectedFinding } from "../src/agents/auditor.js";
import { laterChange, replayScore } from "../src/tools/replay.js";
import { renderReport, type NightLedger } from "../src/tools/report.js";
import { tmpDir } from "./helpers.js";

const sh = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const numbered = (n: number, mark: Record<number, string> = {}): string =>
  Array.from({ length: n }, (_, i) => mark[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

// main has an old commit; later commits are tagged on upstream/main by a local ref.
function repo(): { dir: string; day: string; commit: (content: string, msg: string) => string } {
  const dir = resolve(tmpDir(), "r");
  mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-b", "main");
  for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) sh(dir, "config", k!, v!);
  const commit = (content: string, msg: string): string => {
    writeFileSync(join(dir, "a.txt"), content);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-m", msg);
    return sh(dir, "rev-parse", "HEAD");
  };
  const day = commit(numbered(20), "day");
  return { dir, day, commit };
}

describe("laterChange", () => {
  it("reports no change when later commits miss the lines", async () => {
    const r = repo();
    r.commit(numbered(20, { 18: "edited 18" }), "far edit");
    sh(r.dir, "update-ref", "refs/remotes/upstream/main", "HEAD");
    expect(await laterChange(r.dir, r.day, "a.txt", [5, 6])).toEqual({ laterChanged: false });
  });

  it("finds the first commit touching the lines and records sha, date and subject", async () => {
    const r = repo();
    r.commit(numbered(20, { 18: "x" }), "unrelated");
    const hit = r.commit(numbered(20, { 18: "x", 5: "changed 5" }), "touch five");
    r.commit(numbered(20, { 18: "x", 5: "again", 6: "six" }), "touch again");
    sh(r.dir, "update-ref", "refs/remotes/upstream/main", "HEAD");
    const got = await laterChange(r.dir, r.day, "a.txt", [5, 6]);
    expect(got).toMatchObject({ laterChanged: true, firstChangeSha: hit, subject: "touch five" });
    expect(got.firstChangeDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("follows the range when earlier lines were inserted", async () => {
    const r = repo();
    r.commit("new a\nnew b\nnew c\n" + numbered(20), "insert three at top");
    const hit = r.commit("new a\nnew b\nnew c\n" + numbered(20, { 5: "changed" }), "touch five");
    sh(r.dir, "update-ref", "refs/remotes/upstream/main", "HEAD");
    expect(await laterChange(r.dir, r.day, "a.txt", [5, 5])).toMatchObject({ laterChanged: true, firstChangeSha: hit });
    expect(await laterChange(r.dir, r.day, "a.txt", [8, 8])).toMatchObject({ laterChanged: false });
  });

  it("scores findings and skips ones git cannot answer", async () => {
    const r = repo();
    r.commit(numbered(20, { 2: "two" }), "touch two");
    sh(r.dir, "update-ref", "refs/remotes/upstream/main", "HEAD");
    const f = (id: string, file: string, line: number): SelectedFinding => ({ findingId: id, issueKeys: [id], file, lines: [line, line], rule: "r", why: "", fixHint: "", risk: "low" });
    const out = await replayScore(r.dir, r.day, [f("f1", "a.txt", 2), f("f2", "a.txt", 15)]);
    expect(out.f1!.laterChanged).toBe(true);
    expect(out.f2!.laterChanged).toBe(false);
    expect(await replayScore(join(r.dir, "missing"), r.day, [f("f3", "a.txt", 1)])).toEqual({});
  });
});

describe("replay score section", () => {
  const base = (mode: "live" | "replay"): NightLedger => ({
    nightId: "r-1", mode, day: "2026-01-01", repo: "o/r", startedAt: "2026-01-01T00:00:00Z", cost: { omegaUsd: 0, tirionUsd: 0, capUsd: 1 },
    selected: [
      { findingId: "f1", issueKeys: ["k"], file: "a.ts", lines: [1, 1], rule: "js:S1", why: "", fixHint: "", risk: "low" },
      { findingId: "f2", issueKeys: ["k2"], file: "b.ts", lines: [1, 1], rule: "js:S2", why: "", fixHint: "", risk: "low" },
    ],
    skipped: [], auditorSource: "fallback",
    findings: [
      { findingId: "f1", K: "k1", status: "merged", gates: [], replay: { laterChanged: true, firstChangeSha: "abcdef1234567890", firstChangeDate: "2026-02-01", subject: "fix <it>" } },
      { findingId: "f2", K: "k2", status: "merged", gates: [], replay: { laterChanged: false } },
    ],
  });

  it("states X of Y with commit links and the honest caveat", () => {
    const html = renderReport(base("replay"));
    expect(html).toContain("1 of 2 flagged findings were later touched upstream.");
    expect(html).toContain('href="https://github.com/sveltejs/svelte/commit/abcdef1234567890"');
    expect(html).toContain("weak evidence");
    expect(html).toContain("fix &lt;it&gt;");
  });

  it("is absent on live nights", () => {
    expect(renderReport(base("live"))).not.toContain("Replay score");
  });
});
