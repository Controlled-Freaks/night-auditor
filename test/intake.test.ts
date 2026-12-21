import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { runsDir } from "../src/runtime/fsx.js";
import { intake, listActiveDays, type Exec } from "../src/tools/intake.js";
import { tmpDir } from "./helpers.js";

const run = promisify(execFile);

async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const r = await run("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: { ...process.env, ...env } });
  return r.stdout.trim();
}

async function commit(cwd: string, date: string, name: string, email: string, msg: string): Promise<string> {
  const env = {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
  await git(cwd, ["commit", "--allow-empty", "-m", msg], env);
  return git(cwd, ["rev-parse", "HEAD"]);
}

interface World {
  upstream: string;
  fork: string;
  scratch: string;
  forkDir: string;
  shas: Record<string, string>;
  gh: { args: string[] }[];
  prs: { number: number; head: string }[];
  exec: Exec;
}

async function setup(): Promise<World> {
  const root = resolve(tmpDir());
  const upstream = join(root, "upstream.git");
  const fork = join(root, "fork.git");
  const scratch = join(root, "scratch");
  const forkDir = join(root, "forkdir");
  await run("git", ["init", "--bare", "-b", "main", upstream]);
  await run("git", ["init", "--bare", "-b", "main", fork]);
  await run("git", ["init", "-b", "main", scratch]);
  const h = ["Alice Dev", "alice@example.com"] as const;
  const shas: Record<string, string> = {};
  shas.d1 = await commit(scratch, "2026-11-01T12:00:00Z", ...h, "feat: day one");
  await git(scratch, ["push", fork, "main"]);
  shas.d2a = await commit(scratch, "2026-11-02T10:00:00Z", ...h, "feat: two a");
  shas.d2b = await commit(scratch, "2026-11-02T11:00:00Z", ...h, "feat: two b");
  shas.d3a = await commit(scratch, "2026-11-03T10:00:00Z", ...h, "feat: three a");
  shas.d3b = await commit(scratch, "2026-11-03T11:00:00Z", ...h, "feat: three b");
  shas.d3c = await commit(scratch, "2026-11-03T12:00:00Z", ...h, "feat: three c");
  shas.d3bot = await commit(scratch, "2026-11-03T15:00:00Z", "renovate[bot]", "bot@example.com", "chore: update deps");
  shas.d4 = await commit(scratch, "2026-11-04T12:00:00Z", ...h, "chore: release v5.1.0");
  await git(scratch, ["push", upstream, "main"]);
  await run("git", ["clone", fork, forkDir]);
  await git(forkDir, ["remote", "add", "upstream", upstream]);

  const gh: { args: string[] }[] = [];
  const prs: { number: number; head: string }[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === "git") {
      const r = await run(cmd, args, { cwd: opts.cwd });
      return { stdout: r.stdout, stderr: r.stderr };
    }
    expect(cmd).toBe("gh");
    gh.push({ args });
    const val = (flag: string) => args[args.indexOf(flag) + 1];
    if (args[1] === "list") {
      const list = prs.filter((p) => p.head === val("--head")).map((p) => ({ number: p.number, state: "OPEN" }));
      return { stdout: JSON.stringify(list), stderr: "" };
    }
    const number = 7 + prs.length;
    prs.push({ number, head: val("--head")! });
    return { stdout: `https://github.com/Controlled-Freaks/svelte/pull/${number}\n`, stderr: "" };
  };
  return { upstream, fork, scratch, forkDir, shas, gh, prs, exec };
}

const remoteRef = async (w: World, name: string) =>
  (await git(w.fork, ["ls-remote", w.fork, `refs/heads/${name}`])).split(/\s+/)[0] ?? "";

const effectRows = (night: string) =>
  readFileSync(join(runsDir(night), "effects.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { effect: string; action: string; ref: string });

describe("intake", () => {
  let w: World;
  beforeEach(async () => {
    w = await setup();
  });

  it("pushes branches and opens the baseline PR for a day", async () => {
    const r = await intake({ forkRepo: "Controlled-Freaks/svelte", forkDir: w.forkDir, day: "2026-11-03", mode: "replay" }, { exec: w.exec });
    expect(r).toEqual({
      baselineSha: w.shas.d2b,
      upstreamSha: w.shas.d3bot,
      baselinePr: 7,
      headSha: w.shas.d3bot,
      commitsInDay: 4,
    });
    expect(await remoteRef(w, "na-baseline/2026-11-03")).toBe(w.shas.d2b);
    expect(await remoteRef(w, "upstream-day/2026-11-03")).toBe(w.shas.d3bot);
    const creates = w.gh.filter((c) => c.args[1] === "create");
    expect(creates).toHaveLength(1);
    expect(creates[0]!.args[creates[0]!.args.indexOf("--base") + 1]).toBe("na-baseline/2026-11-03");
    expect(creates[0]!.args[creates[0]!.args.indexOf("--head") + 1]).toBe("upstream-day/2026-11-03");
    expect(creates[0]!.args).toContain("--repo");
    expect(creates[0]!.args[creates[0]!.args.indexOf("--repo") + 1]).toBe("Controlled-Freaks/svelte");
    expect(w.gh.filter((c) => c.args[1] === "list")[0]!.args).toContain("--repo");
    expect(effectRows("r-2026-11-03").map((e) => [e.effect, e.action])).toEqual([
      ["push:na-baseline/2026-11-03", "did"],
      ["push:upstream-day/2026-11-03", "did"],
      ["pr:baseline", "did"],
    ]);
  });

  it("a second run for the same day is a no-op", async () => {
    const input = { forkDir: w.forkDir, day: "2026-11-03", mode: "live" as const };
    const first = await intake(input, { exec: w.exec });
    const before = [await remoteRef(w, "na-baseline/2026-11-03"), await remoteRef(w, "upstream-day/2026-11-03")];
    const pushes: string[][] = [];
    const spy: Exec = async (cmd, args, opts) => {
      if (cmd === "git" && args[0] === "push") pushes.push(args);
      return w.exec(cmd, args, opts);
    };
    const second = await intake(input, { exec: spy });
    expect(second).toEqual(first);
    expect(pushes).toEqual([]);
    expect([await remoteRef(w, "na-baseline/2026-11-03"), await remoteRef(w, "upstream-day/2026-11-03")]).toEqual(before);
    expect(w.gh.filter((c) => c.args[1] === "create")).toHaveLength(1);
    const rows = effectRows("n-2026-11-03");
    expect(rows).toHaveLength(6);
    expect(rows.slice(3).map((e) => e.action)).toEqual(["skipped-existing", "skipped-existing", "skipped-existing"]);
    expect(rows[5]!.ref).toBe("7");
  });

  it("uses a separate baseline branch on the next day", async () => {
    await intake({ forkDir: w.forkDir, day: "2026-11-03", mode: "replay" }, { exec: w.exec });
    const r = await intake({ forkDir: w.forkDir, day: "2026-11-04", mode: "replay" }, { exec: w.exec });
    expect(r.baselineSha).toBe(w.shas.d3bot);
    expect(r.upstreamSha).toBe(w.shas.d4);
    expect(r.commitsInDay).toBe(1);
    expect(await remoteRef(w, "na-baseline/2026-11-04")).toBe(w.shas.d3bot);
    expect(await remoteRef(w, "na-baseline/2026-11-03")).toBe(w.shas.d2b);
    expect(effectRows("r-2026-11-04")[0]).toMatchObject({ effect: "push:na-baseline/2026-11-04", action: "did" });
  });

  it("replays an older day after a newer one", async () => {
    await intake({ forkDir: w.forkDir, day: "2026-11-03", mode: "replay" }, { exec: w.exec });
    const r = await intake({ forkDir: w.forkDir, day: "2026-11-02", mode: "replay", nightId: "r-again" }, { exec: w.exec });
    expect(r.baselineSha).toBe(w.shas.d1);
    expect(r.upstreamSha).toBe(w.shas.d2b);
    expect(await remoteRef(w, "na-baseline/2026-11-02")).toBe(w.shas.d1);
    expect(await remoteRef(w, "na-baseline/2026-11-03")).toBe(w.shas.d2b);
    expect(effectRows("r-again")[0]).toMatchObject({ effect: "push:na-baseline/2026-11-02", action: "did" });
  });

  it("refuses to rewrite a diverged day baseline", async () => {
    const other = join(resolve(w.scratch, ".."), "other");
    await run("git", ["init", "-b", "main", other]);
    const odd = await commit(other, "2026-10-01T00:00:00Z", "Eve", "eve@example.com", "unrelated");
    await git(other, ["push", w.fork, "main:refs/heads/na-baseline/2026-11-03"]);
    await expect(
      intake({ forkDir: w.forkDir, day: "2026-11-03", mode: "replay" }, { exec: w.exec }),
    ).rejects.toThrow(/na-baseline\/2026-11-03/);
    expect(await remoteRef(w, "na-baseline/2026-11-03")).toBe(odd);
    expect(w.gh).toEqual([]);
  });

  it("adds the upstream remote once when missing and leaves an existing one alone", async () => {
    const upstreamRepo = "sveltejs/svelte";
    await git(w.forkDir, ["remote", "remove", "upstream"]);
    const calls: string[][] = [];
    const spy: Exec = async (cmd, args, opts) => {
      if (cmd === "git" && args[0] === "remote") calls.push(args);
      // point the new remote at the local upstream so the fetch works offline
      if (cmd === "git" && args[0] === "remote" && args[1] === "add") {
        return w.exec(cmd, ["remote", "add", "upstream", w.upstream], opts);
      }
      return w.exec(cmd, args, opts);
    };
    await intake({ forkDir: w.forkDir, upstreamRepo, day: "2026-11-03", mode: "replay" }, { exec: spy });
    expect(calls.filter((c) => c[1] === "add")).toEqual([["remote", "add", "upstream", `https://github.com/${upstreamRepo}.git`]]);
    await intake({ forkDir: w.forkDir, upstreamRepo, day: "2026-11-03", mode: "replay" }, { exec: spy });
    expect(calls.filter((c) => c[1] === "add")).toHaveLength(1);
    expect(await git(w.forkDir, ["remote", "get-url", "upstream"])).toBe(w.upstream);
  });

  it("throws when the day has no commits or is malformed", async () => {
    await expect(intake({ forkDir: w.forkDir, day: "2026-11-05", mode: "replay" }, { exec: w.exec })).rejects.toThrow(
      "no upstream commits on 2026-11-05",
    );
    await expect(intake({ forkDir: w.forkDir, day: "11/03/2026", mode: "replay" }, { exec: w.exec })).rejects.toThrow(
      "invalid day",
    );
  });

  it("listActiveDays skips bot and release commits", async () => {
    await git(w.forkDir, ["fetch", "upstream", "main"]);
    const now = () => Date.parse("2026-11-05T00:00:00Z");
    expect(await listActiveDays(w.forkDir, 30, { now })).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
    expect(await listActiveDays(w.forkDir, 2.5, { now })).toEqual(["2026-11-03"]);
  });
});
