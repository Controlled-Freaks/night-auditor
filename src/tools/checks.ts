import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { JsonObject } from "@future-agi/omega-core";
import { bin, spawnEnv } from "../runtime/bins.js";
import type { ChecksConfig } from "../runtime/config.js";
import { changedLines, type ChangedLines } from "./git.js";
import type { LedgerFinding } from "./report.js";

const execP = promisify(execFile);
const run = (cmd: string, args: string[], o: { cwd: string }) => execP(bin(cmd), args, { ...o, env: spawnEnv() });
const TEST_MS = 600_000;
const INSTALL_MS = 900_000;
const MARKER = ".na-installed";
const STRYKER_CFG = ".stryker-na.json";
const MAX_SURVIVORS = 20;

export interface ExecResult {
  code: number;
  out: string;
  timedOut: boolean;
}
export type CheckExec = (cmd: string, o: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;

// Runs a shell command; never rejects, tooling failures come back as a code.
export const defaultExec: CheckExec = (cmd, o) =>
  new Promise((res) => {
    execFile(bin("sh"), ["-c", cmd], { cwd: o.cwd, timeout: o.timeoutMs, maxBuffer: 64 * 1024 * 1024, env: spawnEnv() }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: number | string; killed?: boolean }) | null;
      res({ code: !e ? 0 : typeof e.code === "number" ? e.code : 1, out: `${stdout}${stderr}`, timedOut: !!e?.killed });
    });
  });

interface Part extends JsonObject {
  ran: boolean;
  skipped: boolean;
  reason: string | null;
}
export interface TestCounts extends JsonObject {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
}
export interface TestsPart extends Part {
  passed: boolean;
  durationMs: number;
  cmd: string | null;
  tail: string;
  counts: TestCounts | null;
}
export interface Survivor extends JsonObject {
  file: string;
  line: number;
  mutator: string;
  replacement: string;
}
export interface RerunsPart extends Part {
  runs: number;
  failures: number;
  flaky: boolean;
  files: string[];
}
export interface MutationPart extends Part {
  killed: number;
  survived: number;
  noCoverage: number;
  timeout: number;
  score: number | null;
  survivors: Survivor[];
}
export interface ChecksResult extends JsonObject {
  ran: boolean;
  passed: boolean;
  skipped: string | null;
  cmd: string | null;
  tail: string;
  tests: TestsPart;
  reruns: RerunsPart;
  mutation: MutationPart;
}

export interface ChecksOpts {
  cfg?: ChecksConfig;
  exec?: CheckExec;
  changed?: ChangedLines;
}

const tail = (s: string, n = 2000): string => (s.length > n ? s.slice(-n) : s);
const quote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
export const isTestFile = (f: string): boolean => /\.(test\.[cm]?[jt]sx?|spec\.[\w.]+)$/.test(f) || /(^|\/)(tests?|__tests__)\//.test(f);
const isSource = (f: string): boolean => /\.[cm]?[jt]sx?$/.test(f) && !f.endsWith(".d.ts") && !isTestFile(f);

const off = (reason: string) => ({ ran: false, skipped: true, reason });
const on = { ran: true, skipped: false, reason: null };
const noReruns = (reason: string): RerunsPart => ({ ...off(reason), runs: 0, failures: 0, flaky: false, files: [] });
const noMutation = (reason: string): MutationPart => ({ ...off(reason), killed: 0, survived: 0, noCoverage: 0, timeout: 0, score: null, survivors: [] });

function noTests(cmd: string | null, reason: string, out = ""): TestsPart {
  return { ...off(reason), passed: true, durationMs: 0, cmd, tail: out, counts: null };
}

function assemble(t: TestsPart, reruns: RerunsPart, mutation: MutationPart): ChecksResult {
  return { ran: t.ran, passed: t.passed, skipped: t.skipped ? t.reason : null, cmd: t.cmd, tail: t.tail, tests: t, reruns, mutation };
}

// Keep the marker and tool output out of later `git add -A`; only for a real worktree root.
async function hideFromGit(wt: string): Promise<void> {
  try {
    const top = (await run("git", ["rev-parse", "--show-toplevel"], { cwd: wt })).stdout.trim();
    if (realpathSync(top) !== realpathSync(wt)) return;
    const path = resolve(wt, (await run("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: wt })).stdout.trim());
    const cur = existsSync(path) ? readFileSync(path, "utf8") : "";
    const add = [MARKER, ".stryker-tmp/", "reports/mutation/", STRYKER_CFG].filter((x) => !cur.split("\n").includes(x));
    if (!add.length) return;
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${cur && !cur.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`);
  } catch {
    // best effort
  }
}

export interface MutationCounts {
  killed: number;
  survived: number;
  noCoverage: number;
  timeout: number;
  score: number | null;
}

// Stryker JSON report: files -> mutants[] with a status. Score is (killed + timeout) / valid mutants, in percent.
export function parseMutationReport(report: unknown): MutationCounts {
  const c = { killed: 0, survived: 0, noCoverage: 0, timeout: 0 };
  const files = (report as { files?: Record<string, { mutants?: { status?: string }[] }> } | null)?.files;
  if (!files || typeof files !== "object") throw new Error("no files in mutation report");
  for (const f of Object.values(files)) {
    for (const m of f.mutants ?? []) {
      if (m.status === "Killed") c.killed++;
      else if (m.status === "Survived") c.survived++;
      else if (m.status === "NoCoverage") c.noCoverage++;
      else if (m.status === "Timeout") c.timeout++;
    }
  }
  const total = c.killed + c.survived + c.noCoverage + c.timeout;
  return { ...c, score: total ? Math.round(((c.killed + c.timeout) / total) * 1000) / 10 : null };
}

// Surviving mutants with where and how they were changed, for the test-writing prompt.
export function survivorsOf(report: unknown): Survivor[] {
  type M = { status?: string; mutatorName?: string; replacement?: string; location?: { start?: { line?: number } } };
  const files = (report as { files?: Record<string, { mutants?: M[] }> } | null)?.files ?? {};
  const out: Survivor[] = [];
  for (const [file, f] of Object.entries(files)) {
    for (const m of f.mutants ?? []) {
      if (m.status !== "Survived") continue;
      out.push({ file, line: m.location?.start?.line ?? 0, mutator: m.mutatorName ?? "unknown", replacement: String(m.replacement ?? "").slice(0, 120) });
    }
  }
  return out.slice(0, MAX_SURVIVORS);
}

const arg = (s: string): string => (/^[\w.@%+=:,\/-]+$/.test(s) ? s : quote(s));

// Splits files into per-sample commands (deduped) and the rest, using checks.sampleTestPattern/Command.
function sampleCommands(cfg: ChecksConfig, files: string[]): { cmds: string[]; rest: string[] } {
  const { sampleTestPattern: pat, sampleTestCommand: tpl } = cfg;
  if (!pat || !tpl) return { cmds: [], rest: files };
  const src = pat.split(/(\{suite\}|\{name\})/).map((p) => (p === "{suite}" ? "(?<suite>[^/]+)" : p === "{name}" ? "(?<name>[^/]+)" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
  const re = new RegExp(`^${src}`);
  const cmds = new Set<string>();
  const rest: string[] = [];
  for (const f of files) {
    const g = re.exec(f)?.groups;
    if (!g) rest.push(f);
    else cmds.add(tpl.replaceAll("{suite}", arg(g.suite ?? "")).replaceAll("{name}", arg(g.name ?? "")));
  }
  return { cmds: [...cmds], rest };
}

async function runReruns(wt: string, cfg: ChecksConfig, files: string[], exec: CheckExec): Promise<RerunsPart> {
  if (!files.length) return noReruns("no new tests");
  const { cmds, rest } = sampleCommands(cfg, files);
  if (rest.length) cmds.unshift(`pnpm vitest run ${rest.map(quote).join(" ")} --retry=0 --exclude '**/runtime-browser/**'`);
  const cmd = cmds.join(" && ");
  const deadline = Date.now() + cfg.rerunTimeoutS * 1000;
  let runs = 0;
  let failures = 0;
  let reason: string | null = null;
  while (runs < cfg.rerunCount) {
    const left = deadline - Date.now();
    if (left <= 0) {
      reason = `stopped after ${cfg.rerunTimeoutS}s`;
      break;
    }
    const r = await exec(cmd, { cwd: wt, timeoutMs: left });
    if (r.timedOut) {
      reason = `run ${runs + 1} timed out`;
      break;
    }
    if (r.code === 127) return noReruns("rerun command not found");
    runs++;
    if (r.code !== 0) {
      failures++;
      break;
    }
  }
  if (runs === 0) return noReruns(reason ?? "no runs");
  return { ...on, reason, runs, failures, flaky: failures > 0 && failures < runs, files };
}

async function runMutation(wt: string, cfg: ChecksConfig, changed: ChangedLines, exec: CheckExec): Promise<MutationPart> {
  const m = cfg.mutation;
  if (!m?.enabled) return noMutation("mutation disabled");
  const ranges = changed.files.filter((f) => isSource(f.file)).flatMap((f) => f.ranges.map((r) => `${f.file}:${r.start}-${r.end}`));
  if (!ranges.length) return noMutation("no changed source lines");
  const report = join(wt, "reports", "mutation", "mutation.json");
  rmSync(report, { force: true });
  // Stryker adds @ts-nocheck by default, which breaks some snapshot tests.
  writeFileSync(join(wt, STRYKER_CFG), JSON.stringify({ disableTypeChecks: false, warnings: { preprocessorErrors: false } }));
  const cmd = m.command.replaceAll("{config}", quote(STRYKER_CFG)).replaceAll("{mutate}", quote(ranges.join(",")));
  const r = await exec(cmd, { cwd: wt, timeoutMs: m.timeoutS * 1000 });
  if (r.timedOut) return noMutation(`mutation timed out after ${m.timeoutS}s`);
  if (r.code !== 0) return noMutation(`mutation command failed (exit ${r.code}): ${tail(r.out, 300)}`);
  try {
    const json: unknown = JSON.parse(readFileSync(report, "utf8"));
    return { ...on, ...parseMutationReport(json), survivors: survivorsOf(json) };
  } catch (err) {
    return noMutation(`mutation report unreadable: ${(err as Error).message}`);
  }
}

export interface InstallResult {
  ok: boolean;
  code: number;
  tail: string;
}

// Runs checks.install once per worktree (marker file makes later calls a no-op).
export async function ensureInstalled(wt: string, cfg: ChecksConfig | undefined, exec: CheckExec = defaultExec): Promise<InstallResult> {
  if (cfg) await hideFromGit(wt);
  const marker = join(wt, MARKER);
  if (!cfg?.install || existsSync(marker)) return { ok: true, code: 0, tail: "" };
  const r = await exec(cfg.install, { cwd: wt, timeoutMs: INSTALL_MS });
  if (r.code !== 0) return { ok: false, code: r.code, tail: tail(r.out) };
  writeFileSync(marker, new Date().toISOString());
  return { ok: true, code: 0, tail: "" };
}

// Target repo checks: install once, tests, reruns of new tests, mutation on changed lines.
// Tooling problems become skips, never a thrown error; only failing tests set passed false.
export async function localChecks(wt: string, baseSha: string, testCmd?: string, o: ChecksOpts = {}): Promise<ChecksResult> {
  const exec = o.exec ?? defaultExec;
  const cfg = o.cfg;
  const tmpl = testCmd ?? cfg?.test ?? (existsSync(join(wt, "package.json")) ? "pnpm vitest run --changed {baseSha}" : undefined);
  const cmd = tmpl ? tmpl.replaceAll("{baseSha}", baseSha) : null;
  const blocked = (reason: string, out = "") => assemble(noTests(cmd, reason, out), noReruns(reason), noMutation(reason));
  if (!cmd) return blocked("no test command");

  const inst = await ensureInstalled(wt, cfg, exec);
  if (!inst.ok) return blocked(`install failed (exit ${inst.code})`, inst.tail);

  const t0 = Date.now();
  const r = await exec(cmd, { cwd: wt, timeoutMs: TEST_MS });
  if (r.code === 127) return blocked("no test command", tail(r.out));
  const tests: TestsPart = { ...on, reason: r.timedOut ? "timed out" : null, passed: r.code === 0, durationMs: Date.now() - t0, cmd, tail: tail(r.out), counts: parseVitestSummary(r.out) };
  if (!cfg) return assemble(tests, noReruns("checks not configured"), noMutation("checks not configured"));
  if (!tests.passed) return assemble(tests, noReruns("tests failed"), noMutation("tests failed"));

  let changed: ChangedLines;
  try {
    changed = o.changed ?? (await changedLines(wt, baseSha));
  } catch (err) {
    const why = `diff unavailable: ${(err as Error).message}`;
    return assemble(tests, noReruns(why), noMutation(why));
  }
  const guard = async <T extends Part>(fn: () => Promise<T>, fallback: (why: string) => T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      return fallback(`error: ${(err as Error).message}`);
    }
  };
  const reruns = await guard(() => runReruns(wt, cfg, changed.files.map((f) => f.file).filter(isTestFile), exec), noReruns);
  const mutation = await guard(() => runMutation(wt, cfg, changed, exec), noMutation);
  return assemble(tests, reruns, mutation);
}

// Strips ANSI colour codes so vitest's summary line can be read.
const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

// Reads vitest's "Tests  3 failed | 9256 passed | 166 skipped (9425)" line; null when absent.
export function parseVitestSummary(out: string): TestCounts | null {
  const lines = plain(out).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("Tests ") || l.startsWith("Tests\t"));
  const text = lines.at(-1)?.slice(5).trim();
  if (!text) return null;
  const n = (word: string): number => {
    for (const part of text.split("|")) {
      const [num = "", w = ""] = part.trim().split(" ");
      if (w === word && /^\d+$/.test(num)) return Number(num);
    }
    return 0;
  };
  const passed = n("passed");
  const failed = n("failed");
  const skipped = n("skipped") + n("todo");
  const total = Number(/\((\d+)\)/.exec(text)?.[1] ?? passed + failed + skipped);
  return { passed, failed, skipped, total };
}

// The numbers report.ts renders; a field is left out when its check did not run.
export function ledgerFields(r: ChecksResult): Pick<LedgerFinding, "tests" | "mutation" | "reruns"> {
  const out: Pick<LedgerFinding, "tests" | "mutation" | "reruns"> = {};
  const c = r.tests.counts;
  if (r.tests.ran && c) out.tests = { passed: c.passed, total: c.total, added: r.reruns.files.length, skipped: c.skipped, failed: c.failed };
  if (r.reruns.ran) out.reruns = { green: r.reruns.runs - r.reruns.failures, total: r.reruns.runs };
  if (r.mutation.ran) {
    const { killed, survived, noCoverage, timeout } = r.mutation;
    out.mutation = { killed: killed + timeout, total: killed + timeout + survived + noCoverage };
  }
  return out;
}
