import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LocalSandbox, SubagentSupervisor, createShellSubagentProfile } from "@future-agi/omega-core";
import { bins, fixedPath } from "../runtime/bins.js";
import { recordEffect } from "../runtime/effects.js";
import { log } from "../runtime/log.js";
import { reapOne } from "../runtime/reaper.js";

export interface TirionRunInput {
  K: string;
  nightId: string;
  attempt: number;
  worktree: string;
  prompt: string;
  runsDir: string;
  pidDir: string;
  timeoutS: number;
  maxRequests: number;
  fake?: boolean;
  extraEnv?: Record<string, string>;
}

export interface TirionRunResult {
  status: "ok" | "refused" | "needs_you";
  action: "did" | "skipped-existing";
  refused?: boolean;
  reason?: string;
  exitCode: number | null;
  classification: string;
  costUsd: number;
  sessionId?: string;
  resultPath: string;
}

export class TirionRetryableError extends Error {
  retryable = true;
}

interface TirionResultFile {
  exit_classification?: string;
  outcome?: { status?: string };
  session_id?: string;
  usage?: { session?: { estimated_usd_micros?: number } };
  incomplete?: { reason?: string };
}

// Repo root, two levels up from src/tools or dist/tools.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function readResult(path: string): TirionResultFile | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as TirionResultFile;
  } catch {
    return undefined;
  }
}

const costOf = (r: TirionResultFile): number => (r.usage?.session?.estimated_usd_micros ?? 0) / 1e6;

function childEnv(input: TirionRunInput): Record<string, string> {
  const env: Record<string, string> = {
    TIRION_DISABLE_TELEMETRY: "1",
    TIRION_DISABLE_TRACE_UPLOADS: "1",
    DO_NOT_TRACK: "1",
  };
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (k.startsWith("TIRION_") || k.startsWith("FAKE_TIRION_"))) env[k] = v;
  }
  env.TIRION_BIN = input.fake
    ? join(repoRoot, "scripts", "fake-tirion.mjs")
    : (process.env.TIRION_BIN ?? bins().tirion ?? join(homedir(), ".local", "bin", "tirion"));
  return { ...env, PATH: fixedPath(), ...input.extraEnv };
}

export async function runTirion(input: TirionRunInput): Promise<TirionRunResult> {
  const { K, nightId, attempt } = input;
  const dir = join(resolve(input.runsDir), nightId, "tirion");
  const resultPath = join(dir, `${K}.a${attempt}.result.json`);
  const streamPath = join(dir, `${K}.a${attempt}.jsonl`);
  const pidDir = resolve(input.pidDir);
  const worktree = resolve(input.worktree);

  const prior = readResult(resultPath);
  if (prior?.outcome?.status === "completed") {
    recordEffect({ K, effect: "tirion", action: "skipped-existing", ref: prior.session_id });
    return {
      status: "ok",
      action: "skipped-existing",
      exitCode: 0,
      classification: prior.exit_classification ?? "success",
      costUsd: costOf(prior),
      sessionId: prior.session_id,
      resultPath,
    };
  }

  const pidFile = join(pidDir, `${K}.pid`);
  if (existsSync(pidFile)) await reapOne(pidFile);
  mkdirSync(dir, { recursive: true });
  rmSync(resultPath, { force: true });

  const args = [
    K, pidDir, "--",
    "-C", worktree, "--prompt", "-", "--format", "jsonl", "--result-file", resultPath,
    "--session-id", K, "--resume-existing", "--in-process", "--mode", "build", "--access", "workspace",
    "--prompt-permission-mode", "fail-on-ask", "--allow-network=registry.npmjs.org", "--shell-sandbox", "required",
    "--timeout", String(input.timeoutS), "--max-model-requests", String(input.maxRequests),
  ];
  const profile = createShellSubagentProfile({
    id: "tirion-" + K,
    name: "Tirion",
    command: join(repoRoot, "scripts", "tirion-wrap.sh"),
    args,
    timeoutMs: input.timeoutS * 1000 + 60000,
    env: childEnv(input),
  });
  const sandbox = new LocalSandbox({
    mode: "local",
    root: worktree,
    inheritEnv: false,
    secretEnv: ["NA_ANTHROPIC_KEY", "TIRION_VORTEX_TOKEN"].filter((n) => process.env[n] !== undefined),
    extraWritablePaths: [join(homedir(), ".tirion")],
  });

  const supervisor = new SubagentSupervisor();
  log("tirion.spawn", { key: K, attempt, fake: !!input.fake, resumeExisting: true }, nightId);
  let exitCode: number | null = null;
  let omegaStatus = "unknown";
  try {
    const started = await supervisor.start({
      task: input.prompt,
      profile,
      sandbox,
      onStdoutChunk: (c) => appendFileSync(streamPath, c),
      onStderrChunk: (c) => appendFileSync(streamPath, "[stderr] " + c),
    });
    const done = await supervisor.wait(started.id);
    omegaStatus = done.status;
    exitCode = done.result?.exitCode ?? null;
  } finally {
    rmSync(pidFile, { force: true });
    supervisor.dispose();
  }

  const result = readResult(resultPath);
  const classification = result?.exit_classification ?? "none";
  const costUsd = result ? costOf(result) : 0;
  const sessionId = result?.session_id;
  log("tirion.exit", { key: K, exitCode, status: omegaStatus, classification, costUsd, sessionId }, nightId);

  const base = { exitCode, classification, costUsd, sessionId, resultPath };
  const finish = (r: Omit<TirionRunResult, "action" | "exitCode" | "classification" | "costUsd" | "sessionId" | "resultPath">) => {
    if (result) recordEffect({ K, effect: "tirion", action: "did", ref: sessionId });
    return { ...r, action: "did" as const, ...base };
  };

  if (omegaStatus === "timed_out" || exitCode === 143) return finish({ status: "needs_you", reason: "timeout" });
  if (exitCode === 75 || classification === "connection_lost") throw new TirionRetryableError("tirion connection lost");
  if (!result) throw new TirionRetryableError("tirion exited without a result");
  if (classification === "permission_fail") {
    const why = result.incomplete?.reason;
    return finish({ status: "refused", refused: true, reason: "Tirion asked for approval" + (why ? `: ${why}` : "") });
  }
  if (classification === "budget_cap") return finish({ status: "needs_you", reason: "budget_cap" });
  if (exitCode === 0 && result.outcome?.status === "completed") return finish({ status: "ok" });
  return finish({ status: "needs_you", reason: classification });
}

export function sumNightTirionCost(runsDir: string, nightId: string): number {
  const dir = join(resolve(runsDir), nightId, "tirion");
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".result.json")) continue;
    const r = readResult(join(dir, name));
    if (r) total += costOf(r);
  }
  return total;
}
