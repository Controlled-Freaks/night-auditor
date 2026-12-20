import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runsDir } from "../src/runtime/fsx.js";
import {
  branchOf,
  changedLines,
  commitIfChanged,
  diffStat,
  cleanupWorktree,
  ensureWorktree,
  findingId,
  keyOf,
  pushBranch,
} from "../src/tools/git.js";
import { tmpDir } from "./helpers.js";

const sh = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function setup() {
  const dir = resolve(tmpDir());
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-b", "main", repo]);
  sh(repo, "config", "user.name", "Test");
  sh(repo, "config", "user.email", "test@example.com");
  sh(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-m", "init");
  sh(repo, "remote", "add", "origin", origin);
  sh(repo, "push", "origin", "main");
  const nightId = "n-1";
  const fid = findingId("rule:S1", "a.txt", 5, "key-1");
  return {
    dir,
    repo,
    nightId,
    fid,
    K: keyOf(nightId, fid),
    branch: branchOf(nightId, fid),
    base: sh(repo, "rev-parse", "HEAD"),
    wtRoot: join(dir, "wt"),
  };
}

const effectRows = (night: string) =>
  readFileSync(join(runsDir(night), "effects.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { K: string; effect: string; action: string });

describe("git helpers", () => {
  it("findingId is stable and well formed", () => {
    const a = findingId("r", "f.ts", 3, "k");
    expect(a).toMatch(/^f-[0-9a-f]{10}$/);
    expect(findingId("r", "f.ts", 3, "k")).toBe(a);
    expect(findingId("r", "f.ts", 4, "k")).not.toBe(a);
    expect(keyOf("n-1", a)).toBe(`n-1--${a}`);
    expect(branchOf("n-1", a)).toBe(`na/n-1/${a}`);
  });

  it("ensureWorktree is idempotent and re-adds from the existing branch", async () => {
    const s = setup();
    const o = { repoDir: s.repo, wtRoot: s.wtRoot, nightId: s.nightId, findingId: s.fid, baselineSha: s.base };
    const first = await ensureWorktree(o);
    expect(first.action).toBe("did");
    expect(first.branch).toBe(s.branch);
    expect(sh(first.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(s.branch);
    const second = await ensureWorktree(o);
    expect(second).toMatchObject({ path: first.path, action: "skipped-existing" });
    sh(s.repo, "worktree", "remove", first.path);
    const third = await ensureWorktree(o);
    expect(third.action).toBe("did");
    expect(sh(third.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(s.branch);
  });

  it("commits once, pushes once, and reports changed lines", async () => {
    const s = setup();
    const wt = (await ensureWorktree({ repoDir: s.repo, wtRoot: s.wtRoot, nightId: s.nightId, findingId: s.fid, baselineSha: s.base })).path;
    expect(await commitIfChanged({ wt, K: s.K, message: "noop" })).toBeNull();

    const text = readFileSync(join(wt, "a.txt"), "utf8").replace("line 4\n", "line 4 changed\nextra\n");
    writeFileSync(join(wt, "a.txt"), text);
    const sha = await commitIfChanged({ wt, K: s.K, message: "fix it" });
    expect(sha).toBe(sh(wt, "rev-parse", "HEAD"));
    expect(sh(wt, "log", "-1", "--format=%B")).toContain(`Night-Auditor-Key: ${s.K}`);
    expect(await commitIfChanged({ wt, K: s.K, message: "fix it" })).toBe(sha);

    const p1 = await pushBranch({ wt, K: s.K, branch: s.branch });
    expect(p1).toEqual({ sha, action: "did" });
    const p2 = await pushBranch({ wt, K: s.K, branch: s.branch });
    expect(p2.action).toBe("skipped-existing");
    expect(sh(wt, "ls-remote", "origin", `refs/heads/${s.branch}`).split(/\s+/)[0]).toBe(sha);

    const cl = await changedLines(wt, s.base);
    expect(cl.files).toEqual([{ file: "a.txt", ranges: [{ start: 4, end: 5 }] }]);
    expect(cl.totalChanged).toBe(3);
    expect(await diffStat(wt, s.base)).toContain("1 file changed");

    const rows = effectRows(s.nightId);
    for (const effect of ["worktree", "commit", "push"]) {
      expect(rows.filter((r) => r.K === s.K && r.effect === effect && r.action === "did")).toHaveLength(1);
    }
  });

  it("cleanup keeps an unpushed worktree, removes a pushed one, and skips a gone one", async () => {
    const s = setup();
    const wt = (await ensureWorktree({ repoDir: s.repo, wtRoot: s.wtRoot, nightId: s.nightId, findingId: s.fid, baselineSha: s.base })).path;
    const o = { repoDir: s.repo, wt, nightId: s.nightId, findingId: s.fid, baselineSha: s.base };
    writeFileSync(join(wt, "a.txt"), "changed\n");
    await commitIfChanged({ wt, K: s.K, message: "fix it" });
    expect(await cleanupWorktree(o)).toBe("kept-unpushed");
    expect(existsSync(wt)).toBe(true);
    await pushBranch({ wt, K: s.K, branch: s.branch });
    mkdirSync(join(wt, "reports", "mutation"), { recursive: true });
    writeFileSync(join(wt, "reports", "mutation", "mutation.json"), "{}");
    expect(await cleanupWorktree(o)).toBe("removed");
    expect(existsSync(wt)).toBe(false);
    expect(readFileSync(join(runsDir(s.nightId), "mutation", `${s.K}.json`), "utf8")).toBe("{}");
    expect(sh(s.repo, "rev-parse", "--verify", `refs/heads/${s.branch}`)).toBeTruthy();
    expect(await cleanupWorktree(o)).toBe("gone");
    expect(effectRows(s.nightId).filter((r) => r.effect === "worktree-cleanup").map((r) => r.action)).toEqual(["did", "skipped-existing"]);
  });

  it("cleanup removes a worktree that never committed", async () => {
    const s = setup();
    const wt = (await ensureWorktree({ repoDir: s.repo, wtRoot: s.wtRoot, nightId: s.nightId, findingId: s.fid, baselineSha: s.base })).path;
    expect(await cleanupWorktree({ repoDir: s.repo, wt, nightId: s.nightId, findingId: s.fid, baselineSha: s.base })).toBe("removed");
    expect(existsSync(wt)).toBe(false);
  });

  it("skips pure deletions in ranges but counts them in the total", async () => {
    const s = setup();
    const wt = (await ensureWorktree({ repoDir: s.repo, wtRoot: s.wtRoot, nightId: s.nightId, findingId: s.fid, baselineSha: s.base })).path;
    writeFileSync(join(wt, "a.txt"), readFileSync(join(wt, "a.txt"), "utf8").replace("line 2\n", ""));
    await commitIfChanged({ wt, K: s.K, message: "drop line" });
    const cl = await changedLines(wt, s.base);
    expect(cl.files).toEqual([{ file: "a.txt", ranges: [] }]);
    expect(cl.totalChanged).toBe(1);
  });
});
