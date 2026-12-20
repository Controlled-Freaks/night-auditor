import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { bin, spawnEnv } from "../runtime/bins.js";
import { recordEffect } from "../runtime/effects.js";
import { runsDir } from "../runtime/fsx.js";
import { log } from "../runtime/log.js";

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run(bin("git"), args, { cwd, maxBuffer: 64 * 1024 * 1024, env: spawnEnv() });
  return stdout;
}

// realpath that tolerates a path which does not exist yet.
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const up = dirname(p);
    return up === p ? p : join(real(up), basename(p));
  }
}

export function findingId(rule: string, file: string, startLine: number, issueKey: string): string {
  const h = createHash("sha1").update(`${rule}|${file}|${startLine}|${issueKey}`).digest("hex");
  return "f-" + h.slice(0, 10);
}

export const keyOf = (nightId: string, fid: string): string => `${nightId}--${fid}`;
export const branchOf = (nightId: string, fid: string): string => `na/${nightId}/${fid}`;

export interface WorktreeOpts {
  repoDir: string;
  wtRoot: string;
  nightId: string;
  findingId: string;
  baselineSha: string;
}

export async function ensureWorktree(o: WorktreeOpts): Promise<{ path: string; branch: string; action: "did" | "skipped-existing" }> {
  const K = keyOf(o.nightId, o.findingId);
  const branch = branchOf(o.nightId, o.findingId);
  const path = resolve(o.wtRoot, K);
  const listed = (await git(o.repoDir, ["worktree", "list", "--porcelain"]))
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => real(l.slice("worktree ".length)));
  if (listed.includes(real(path))) {
    recordEffect({ K, effect: "worktree", action: "skipped-existing", ref: path });
    return { path, branch, action: "skipped-existing" };
  }
  let branchExists = true;
  try {
    await git(o.repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    branchExists = false;
  }
  if (branchExists) await git(o.repoDir, ["worktree", "add", path, branch]);
  else await git(o.repoDir, ["worktree", "add", "-b", branch, path, o.baselineSha]);
  recordEffect({ K, effect: "worktree", action: "did", ref: path });
  return { path, branch, action: "did" };
}

export type CleanupResult = "removed" | "gone" | "kept-unpushed";

// Frees a finished finding's worktree if its work is pushed or never committed; branches stay.
export async function cleanupWorktree(o: { repoDir: string; wt: string; nightId: string; findingId: string; baselineSha: string }): Promise<CleanupResult> {
  const K = keyOf(o.nightId, o.findingId);
  if (!existsSync(o.wt)) {
    recordEffect({ K, effect: "worktree-cleanup", action: "skipped-existing", ref: o.wt });
    return "gone";
  }
  const head = (await git(o.wt, ["rev-parse", "HEAD"])).trim();
  if (head !== o.baselineSha) {
    const remote = (await git(o.wt, ["ls-remote", "origin", `refs/heads/${branchOf(o.nightId, o.findingId)}`])).trim().split(/\s+/)[0];
    if (remote !== head) {
      log("worktree.kept", { key: K, reason: "branch not pushed" }, o.nightId);
      return "kept-unpushed";
    }
  }
  const mut = join(o.wt, "reports", "mutation", "mutation.json");
  if (existsSync(mut)) {
    mkdirSync(join(runsDir(o.nightId), "mutation"), { recursive: true });
    copyFileSync(mut, join(runsDir(o.nightId), "mutation", `${K}.json`));
  }
  await git(o.repoDir, ["worktree", "remove", "--force", o.wt]);
  await git(o.repoDir, ["worktree", "prune"]);
  recordEffect({ K, effect: "worktree-cleanup", action: "did", ref: o.wt });
  return "removed";
}

export async function commitIfChanged(o: { wt: string; K: string; message: string }): Promise<string | null> {
  const trailer = `Night-Auditor-Key: ${o.K}`;
  const hit = (await git(o.wt, ["log", "--grep", trailer, "--fixed-strings", "--format=%H", "HEAD"])).trim();
  if (hit) {
    const sha = hit.split("\n")[0]!;
    recordEffect({ K: o.K, effect: "commit", action: "skipped-existing", ref: sha });
    return sha;
  }
  if (!(await git(o.wt, ["status", "--porcelain"])).trim()) return null;
  await git(o.wt, ["add", "-A"]);
  await git(o.wt, ["commit", "-m", o.message, "-m", trailer]);
  const sha = (await git(o.wt, ["rev-parse", "HEAD"])).trim();
  recordEffect({ K: o.K, effect: "commit", action: "did", ref: sha });
  return sha;
}

export async function pushBranch(o: { wt: string; K: string; branch: string }): Promise<{ sha: string; action: "did" | "skipped-existing" }> {
  const sha = (await git(o.wt, ["rev-parse", "HEAD"])).trim();
  const remote = (await git(o.wt, ["ls-remote", "origin", `refs/heads/${o.branch}`])).trim().split(/\s+/)[0];
  if (remote === sha) {
    recordEffect({ K: o.K, effect: "push", action: "skipped-existing", ref: sha });
    return { sha, action: "skipped-existing" };
  }
  await git(o.wt, ["push", "origin", o.branch]);
  recordEffect({ K: o.K, effect: "push", action: "did", ref: sha });
  return { sha, action: "did" };
}

export interface ChangedLines {
  files: { file: string; ranges: { start: number; end: number }[] }[];
  totalChanged: number;
}

export async function changedLines(wt: string, baseSha: string): Promise<ChangedLines> {
  const diff = await git(wt, ["diff", "--unified=0", "--no-color", `${baseSha}...HEAD`]);
  const files: ChangedLines["files"] = [];
  let cur: ChangedLines["files"][number] | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      cur = undefined;
      if (line.startsWith("+++ b/")) {
        cur = { file: line.slice("+++ b/".length), ranges: [] };
        files.push(cur);
      }
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m || !cur) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) cur.ranges.push({ start, end: start + count - 1 });
  }
  let totalChanged = 0;
  for (const l of (await git(wt, ["diff", "--numstat", `${baseSha}...HEAD`])).split("\n").filter(Boolean)) {
    const [a, r] = l.split("\t");
    totalChanged += (a === "-" ? 0 : Number(a)) + (r === "-" ? 0 : Number(r));
  }
  return { files, totalChanged };
}

export async function diffStat(wt: string, baseSha: string): Promise<string> {
  return (await git(wt, ["diff", "--shortstat", `${baseSha}...HEAD`])).trim();
}
