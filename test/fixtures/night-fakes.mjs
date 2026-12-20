// Real temp git repos plus fake gh, Sonar and models for the night tests.
import { execFileSync, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";

export const DAY = "2026-01-05";
export const NIGHT = `r-${DAY}`;
const REPO = "Controlled-Freaks/svelte";

export const gitEnv = {
  GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.com",
  GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.com",
};

const git = (cwd, args, env = {}) =>
  execFileSync("git", args, { cwd, env: { ...process.env, ...gitEnv, ...env }, stdio: "pipe" }).toString().trim();

// upstream.git (a day of commits), origin.git (the fork), svelte (the fork clone with both remotes).
export function makeWorld(dir) {
  const up = join(dir, "upstream.git");
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const fork = join(dir, "svelte");
  mkdirSync(seed, { recursive: true });
  git(dir, ["init", "-q", "--bare", "-b", "main", up]);
  git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  git(seed, ["init", "-q", "-b", "main"]);
  const commit = (date, files, msg) => {
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(seed, f, ".."), { recursive: true });
      writeFileSync(join(seed, f), body);
    }
    git(seed, ["add", "-A"]);
    git(seed, ["commit", "-q", "-m", msg], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  };
  commit("2026-01-04T12:00:00Z", { "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 1;\n" }, "init");
  commit("2026-01-05T10:00:00Z", { "src/a.js": "export const a = 2;\nvar x = 1;\n" }, "change a");
  commit("2026-01-05T11:00:00Z", { "src/b.js": "export const b = 2;\nvar y = 1;\n" }, "change b");
  git(seed, ["push", "-q", up, "main"]);
  git(dir, ["clone", "-q", up, fork]);
  git(fork, ["remote", "rename", "origin", "upstream"]);
  git(fork, ["remote", "add", "origin", origin]);
  git(fork, ["push", "-q", "origin", "main"]);
  return { fork, origin, up };
}

// A persistent fake gh: state lives in a file so it survives a killed process.
export function fakeGh(stateFile) {
  const load = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { n: 0, prs: [], refs: [], merges: [] });
  const flag = (args, ...names) => {
    const i = args.findIndex((a) => names.includes(a));
    return i >= 0 ? args[i + 1] : undefined;
  };
  return (args) => {
    const s = load();
    const save = () => writeFileSync(stateFile, JSON.stringify(s));
    const url = (n) => `https://github.com/${REPO}/pull/${n}`;
    const [a, b] = args;
    if (a === "pr" && b === "list") {
      const head = flag(args, "--head");
      return JSON.stringify(s.prs.filter((p) => p.head === head).map((p) => ({ number: p.number, state: p.state, url: url(p.number), headRefOid: "x" })));
    }
    if (a === "pr" && b === "create") {
      s.n += 1;
      s.prs.push({ number: s.n, state: "OPEN", head: flag(args, "--head") });
      save();
      return url(s.n);
    }
    if (a === "pr" && b === "view") {
      const p = s.prs.find((x) => String(x.number) === args[2]);
      return JSON.stringify({ state: p.state, headRefOid: "x" });
    }
    if (a === "pr" && b === "merge") {
      s.prs.find((x) => String(x.number) === args[2]).state = "MERGED";
      s.merges.push(args[2]);
      save();
      return "";
    }
    if (a === "api" && args.includes("-X")) {
      s.refs.push(args.find((x) => x.startsWith("ref=")));
      save();
      return "";
    }
    if (a === "api") {
      const branch = args[1].split("/heads/")[1];
      if (!s.refs.includes(`ref=refs/heads/${branch}`)) throw new Error("404");
      return "{}";
    }
    throw new Error(`fake gh: unhandled ${args.join(" ")}`);
  };
}

export function fakeSonar(redFirst = false) {
  const seen = new Set();
  const issue = (key, file) => ({ key, rule: "js:S1481", severity: "MAJOR", type: "CODE_SMELL", file, startLine: 2, endLine: 2, message: "unused variable" });
  return {
    listNewIssues: async () => [issue("AX-1", "src/a.js"), issue("AX-2", "src/b.js")],
    listBranchIssues: async () => [],
    newCodeMeasures: async () => ({ new_lines: 100 }),
    waitForPrAnalysis: async (a) => ({ status: "OK", analyzedSha: a.headSha }),
    prGate: async (a) => {
      const first = !seen.has(a.pullRequest);
      seen.add(a.pullRequest);
      return redFirst && first
        ? { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "10" }] }
        : { status: "OK", conditions: [] };
    },
  };
}

const PASS = JSON.stringify({ verdict: "pass", reasons: ["diff matches the claim"], claimMismatches: [] });

export function makeDeps(dir, o = {}) {
  const { fork } = o.world ?? { fork: join(dir, "svelte") };
  const gh = fakeGh(join(dir, "gh.json"));
  const realExec = (cmd, args, opts) =>
    new Promise((res, rej) =>
      execFile(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...gitEnv } }, (e, stdout, stderr) => (e ? rej(e) : res({ stdout: String(stdout), stderr: String(stderr) }))),
    );
  return {
    cfg: {
      forkRepo: REPO, forkDir: fork, wtRoot: join(dir, "wt"), maxFindings: 2, tirionNightUsd: 6, windowTirionUsd: 6, omegaMaxRunUsd: 10,
      diffCap: 50, testDiffCap: 150, tirionTimeoutS: 30, tirionMaxRequests: 5, circuitBreaker: o.circuitBreaker ?? 3, sonarProject: "Controlled-Freaks_svelte", heartbeatMs: 60000,
    },
    fake: true,
    statfs: o.statfs ?? (async () => ({ bavail: 100 * 1024 ** 2, bsize: 1024 })),
    haiku: scriptedModel({ id: "na-haiku", turns: ["not json", "not json"] }),
    opus: scriptedModel({ id: "na-opus", turns: [PASS, PASS, PASS] }),
    sonar: o.noSonar ? undefined : fakeSonar(o.redFirst),
    exec: async (cmd, args, opts) => (cmd === "gh" ? { stdout: gh(args), stderr: "" } : realExec(cmd, args, opts)),
    gh: async (file, args) => ({ stdout: gh(args) }),
    reportsDir: join(dir, "reports"),
  };
}
