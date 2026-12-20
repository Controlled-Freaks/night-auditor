import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bin, spawnEnv } from "../runtime/bins.js";
import { recordEffect } from "../runtime/effects.js";

const run = promisify(execFile);

export type Exec = (file: string, args: string[]) => Promise<{ stdout: string }>;

const defaultExec: Exec = async (file, args) => {
  const { stdout } = await run(bin(file), args, { maxBuffer: 64 * 1024 * 1024, env: spawnEnv() });
  return { stdout };
};

type Action = "did" | "skipped-existing";

export interface PrInfo {
  number: number;
  state: string;
  url: string;
  headRefOid?: string;
}

export async function prList(o: { repo: string; head: string; exec?: Exec }): Promise<PrInfo[]> {
  const exec = o.exec ?? defaultExec;
  const { stdout } = await exec("gh", [
    "pr", "list", "-R", o.repo, "--head", o.head, "--state", "all",
    "--json", "number,state,url,headRefOid",
  ]);
  return JSON.parse(stdout || "[]") as PrInfo[];
}

export async function ensurePr(o: {
  repo: string;
  K: string;
  head: string;
  base: string;
  title: string;
  body: string;
  exec?: Exec;
}): Promise<{ number: number; url: string; state: string; action: Action }> {
  if (!o.body.includes(o.K)) throw new Error(`PR body must contain ${o.K}`);
  const exec = o.exec ?? defaultExec;
  const found = await prList({ repo: o.repo, head: o.head, exec });
  if (found.length > 0) {
    const p = found[0]!;
    recordEffect({ K: o.K, effect: "pr", action: "skipped-existing", ref: p.url });
    return { number: p.number, url: p.url, state: p.state, action: "skipped-existing" };
  }
  await exec("gh", [
    "pr", "create", "-R", o.repo, "--head", o.head, "--base", o.base,
    "--title", o.title, "--body", o.body,
  ]);
  const made = (await prList({ repo: o.repo, head: o.head, exec }))[0];
  if (!made) throw new Error(`PR for ${o.head} not found after create`);
  recordEffect({ K: o.K, effect: "pr", action: "did", ref: made.url });
  return { number: made.number, url: made.url, state: made.state, action: "did" };
}

export async function ensureBaseBranch(o: {
  repo: string;
  K: string;
  branch: string;
  fromSha: string;
  exec?: Exec;
}): Promise<{ action: Action }> {
  const exec = o.exec ?? defaultExec;
  try {
    await exec("gh", ["api", `repos/${o.repo}/git/ref/heads/${o.branch}`]);
  } catch {
    await exec("gh", [
      "api", "-X", "POST", `repos/${o.repo}/git/refs`,
      "-f", `ref=refs/heads/${o.branch}`, "-f", `sha=${o.fromSha}`,
    ]);
    recordEffect({ K: o.K, effect: "base-branch", action: "did", ref: o.branch });
    return { action: "did" };
  }
  recordEffect({ K: o.K, effect: "base-branch", action: "skipped-existing", ref: o.branch });
  return { action: "skipped-existing" };
}

async function prView(o: { repo: string; number: number; exec?: Exec }): Promise<{ state: string; headRefOid: string }> {
  const exec = o.exec ?? defaultExec;
  const { stdout } = await exec("gh", ["pr", "view", String(o.number), "-R", o.repo, "--json", "state,headRefOid"]);
  return JSON.parse(stdout) as { state: string; headRefOid: string };
}

export async function prState(o: { repo: string; number: number; exec?: Exec }): Promise<string> {
  return (await prView(o)).state;
}

export async function prHeadSha(o: { repo: string; number: number; exec?: Exec }): Promise<string> {
  return (await prView(o)).headRefOid;
}

// Caller decides "green"; this only merges.
export async function mergeIfGreen(o: {
  repo: string;
  K: string;
  number: number;
  headSha: string;
  exec?: Exec;
}): Promise<{ action: Action }> {
  const exec = o.exec ?? defaultExec;
  const ref = `${o.repo}#${o.number}`;
  if ((await prState({ repo: o.repo, number: o.number, exec })) === "MERGED") {
    recordEffect({ K: o.K, effect: "merge", action: "skipped-existing", ref });
    return { action: "skipped-existing" };
  }
  await exec("gh", [
    "pr", "merge", String(o.number), "-R", o.repo, "--merge", "--match-head-commit", o.headSha,
  ]);
  recordEffect({ K: o.K, effect: "merge", action: "did", ref });
  return { action: "did" };
}
