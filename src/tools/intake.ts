import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bin, spawnEnv } from "../runtime/bins.js";
import { recordEffect } from "../runtime/effects.js";

export type Exec = (
  cmd: string,
  args: string[],
  opts: { cwd: string },
) => Promise<{ stdout: string; stderr: string }>;

const execFileP = promisify(execFile);
const defaultExec: Exec = async (cmd, args, opts) => {
  const r = await execFileP(bin(cmd), args, { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024, env: spawnEnv() });
  return { stdout: String(r.stdout), stderr: String(r.stderr) };
};

export interface IntakeInput {
  forkRepo?: string;
  upstreamRepo?: string;
  forkDir?: string;
  day: string;
  mode: "live" | "replay";
  nightId?: string;
}

export interface IntakeResult {
  baselineSha: string;
  upstreamSha: string;
  baselinePr: number;
  headSha: string;
  commitsInDay: number;
}

export async function intake(input: IntakeInput, deps: { exec?: Exec } = {}): Promise<IntakeResult> {
  const exec = deps.exec ?? defaultExec;
  const forkRepo = input.forkRepo ?? "Controlled-Freaks/svelte";
  const upstreamRepo = input.upstreamRepo ?? "sveltejs/svelte";
  const cwd = input.forkDir ?? ".work/svelte";
  const { day, mode } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`invalid day "${day}", expected YYYY-MM-DD`);
  const nightId = input.nightId ?? (mode === "live" ? "n-" : "r-") + day;
  const K = `${nightId}--intake`;
  const git = async (...args: string[]) => (await exec("git", args, { cwd })).stdout.trim();

  // add the upstream remote on a fresh clone, never touch an existing one
  try {
    await git("remote", "get-url", "upstream");
  } catch {
    await git("remote", "add", "upstream", `https://github.com/${upstreamRepo}.git`);
  }
  await git("fetch", "upstream", "main");
  await git("fetch", "origin");

  const lastBefore = (t: string) => git("log", "upstream/main", "-1", "--format=%H", `--before=${t}`);
  const baselineSha = await lastBefore(`${day}T00:00:00Z`);
  const upstreamSha = await lastBefore(`${day}T23:59:59Z`);
  if (!baselineSha) throw new Error(`no upstream commit before ${day}`);
  if (!upstreamSha) throw new Error(`no upstream commit on or before ${day}`);
  const commitsInDay = Number(await git("rev-list", "--count", `${baselineSha}..${upstreamSha}`));
  if (!commitsInDay) throw new Error(`no upstream commits on ${day}`);

  async function ensureRemoteBranch(name: string, sha: string, effect: string): Promise<void> {
    const out = await git("ls-remote", "origin", `refs/heads/${name}`);
    const remoteSha = out.split(/\s+/)[0] ?? "";
    if (remoteSha === sha) {
      recordEffect({ K, effect, action: "skipped-existing", ref: sha });
      return;
    }
    if (remoteSha) {
      let ancestor = true;
      try {
        await git("merge-base", "--is-ancestor", remoteSha, sha);
      } catch {
        ancestor = false;
      }
      if (!ancestor) {
        throw new Error(`branch ${name} on origin is at ${remoteSha}, not an ancestor of wanted ${sha}; refusing to rewrite`);
      }
    }
    await git("push", "origin", `${sha}:refs/heads/${name}`);
    recordEffect({ K, effect, action: "did", ref: sha });
  }

  const base = `na-baseline/${day}`;
  const head = `upstream-day/${day}`;
  await ensureRemoteBranch(base, baselineSha, `push:${base}`);
  await ensureRemoteBranch(head, upstreamSha, `push:${head}`);

  const listed = await exec(
    "gh",
    ["pr", "list", "--repo", forkRepo, "--head", head, "--base", base, "--state", "all", "--json", "number,state,url"],
    { cwd },
  );
  const existing = JSON.parse(listed.stdout || "[]") as { number: number }[];
  let baselinePr: number;
  if (existing.length > 0) {
    baselinePr = existing[0]!.number;
    recordEffect({ K, effect: "pr:baseline", action: "skipped-existing", ref: String(baselinePr) });
  } else {
    const body = `night ${nightId}: baseline ${baselineSha}, upstream ${upstreamSha}, ${commitsInDay} commits`;
    const created = await exec(
      "gh",
      ["pr", "create", "--repo", forkRepo, "--base", base, "--head", head, "--title", `upstream ${day}`, "--body", body],
      { cwd },
    );
    const m = /\/pull\/(\d+)/.exec(created.stdout);
    if (!m) throw new Error(`could not parse PR number from gh output: ${created.stdout.trim()}`);
    baselinePr = Number(m[1]);
    recordEffect({ K, effect: "pr:baseline", action: "did", ref: String(baselinePr) });
  }

  return { baselineSha, upstreamSha, baselinePr, headSha: upstreamSha, commitsInDay };
}

const NOISE = /bot|renovate|dependabot|release|version/i;

export async function listActiveDays(
  forkDir: string,
  sinceDays: number,
  deps: { exec?: Exec; now?: () => number } = {},
): Promise<string[]> {
  const exec = deps.exec ?? defaultExec;
  const now = deps.now ?? Date.now;
  const since = new Date(now() - sinceDays * 86_400_000).toISOString();
  const { stdout } = await exec(
    "git",
    ["log", "upstream/main", `--since=${since}`, "--format=%ct%x09%an%x09%ae%x09%s"],
    { cwd: forkDir },
  );
  const days = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const [ct, name = "", email = "", ...subject] = line.split("\t");
    if (NOISE.test(name) || NOISE.test(email) || NOISE.test(subject.join("\t"))) continue;
    days.add(new Date(Number(ct) * 1000).toISOString().slice(0, 10));
  }
  return [...days].sort((a, b) => a.localeCompare(b));
}
