import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { budgetedProviders, omegaSpendUsd } from "./runtime/budget.js";
import { loadConfig } from "./runtime/config.js";
import { loadEnv } from "./runtime/env.js";
import { activity } from "./runtime/activity.js";
import { runsDir, setRunsDir } from "./runtime/fsx.js";
import { bootId, log, startHeartbeat } from "./runtime/log.js";
import { reapStale } from "./runtime/reaper.js";
import { flushTraces, setupTraces } from "./runtime/traces.js";
import { isFinished, runNight } from "./runtime/runner.js";
import { listActiveDays } from "./tools/intake.js";
import { preflight } from "./tools/preflight.js";
import { sonarClient } from "./tools/sonar.js";
import { sumNightTirionCost } from "./tools/tirion.js";
import type { NightDeps, NightInput } from "./workflows/deps.js";

export interface Args {
  night?: string;
  day?: string;
  mode: "live" | "replay";
  fake: boolean;
  maxFindings?: number;
  until?: number;
  findingsFile?: string;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { mode: "live", fake: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i] ?? "";
    if (k === "--night") a.night = v();
    else if (k === "--day") a.day = v();
    else if (k === "--mode") {
      const m = v();
      if (m !== "live" && m !== "replay") throw new Error(`--mode must be live or replay, got "${m}"`);
      a.mode = m;
    } else if (k === "--fake-tirion") a.fake = true;
    else if (k === "--max-findings") a.maxFindings = Number(v());
    else if (k === "--findings-file") a.findingsFile = v();
    else if (k === "--until") {
      a.until = Date.parse(v());
      if (Number.isNaN(a.until)) throw new Error("--until must be an ISO timestamp");
    } else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

const nightIdOf = (mode: "live" | "replay", day: string): string => (mode === "live" ? "n-" : "r-") + day;

// Next replay day with no finished night; the day itself is a new night id.
export async function nextReplayDay(forkDir: string, exclude: string[]): Promise<string | undefined> {
  const days = await listActiveDays(forkDir, 120);
  return days.find((d) => !exclude.includes(d) && !isFinished(nightIdOf("replay", d)));
}

function tirionPid(): number | undefined {
  try {
    const f = readdirSync(join(runsDir(), "pids")).find((n) => n.endsWith(".pid"));
    return f ? Number.parseInt(readFileSync(join(runsDir(), "pids", f), "utf8"), 10) : undefined;
  } catch {
    return undefined;
  }
}

// Test seam: NA_FAKES=1 swaps in the local git repos and fakes from the night tests (state in NA_FAKES_DIR).
async function fakeDeps(dir: string): Promise<NightDeps> {
  const fx = await import(new URL("../test/fixtures/night-fakes.mjs", import.meta.url).href);
  Object.assign(process.env, fx.gitEnv);
  process.env.FAKE_TIRION_STATE_DIR ??= join(dir, "fake-state");
  const world = existsSync(join(dir, "svelte")) ? undefined : fx.makeWorld(dir);
  return fx.makeDeps(dir, { world }) as NightDeps;
}

function realDeps(args: Args): NightDeps {
  const cfg = loadConfig();
  const { haiku, opus } = budgetedProviders({ maxRunUsd: cfg.omegaMaxRunUsd });
  const token = process.env.SONAR_TOKEN;
  return {
    cfg,
    fake: args.fake,
    haiku,
    opus,
    sonar: token ? sonarClient({ token }) : undefined,
    notify: process.env.NTFY_URL ? async (t) => void (await fetch(process.env.NTFY_URL!, { method: "POST", body: t })) : undefined,
  };
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  loadEnv();
  if (process.env.NA_RUNS) setRunsDir(resolve(process.env.NA_RUNS));
  const fakesDir = process.env.NA_FAKES ? resolve(process.env.NA_FAKES_DIR ?? ".work/fakes") : undefined;
  log("boot", { reason: process.env.NA_BOOT_REASON ?? "start", argv });
  setupTraces();
  const pidDir = join(runsDir(), "pids");
  await reapStale(pidDir);

  const deps = fakesDir ? await fakeDeps(fakesDir) : realDeps(args);
  deps.preflight = await preflight();
  log("preflight", { rows: deps.preflight });
  if (args.findingsFile) deps.findingsFile = resolve(args.findingsFile);
  const cfg = deps.cfg;
  const dbPath = fakesDir ? join(fakesDir, "omega.sqlite") : undefined;

  let night = "";
  const stopBeat = startHeartbeat(cfg.heartbeatMs, () => ({
    night,
    activeStep: activity.step,
    activeKey: activity.key,
    tirionPid: tirionPid(),
    omegaUsd: omegaSpendUsd(),
    tirionUsd: night ? sumNightTirionCost(runsDir(), night) : 0,
  }));
  process.on("SIGHUP", () => log("signal", { sig: "SIGHUP" }, night || undefined));
  const stop = (sig: string) => async () => {
    log("signal", { sig }, night || undefined);
    await reapStale(pidDir);
    await flushTraces();
    process.exit(143);
  };
  process.on("SIGTERM", stop("SIGTERM"));
  process.on("SIGINT", stop("SIGINT"));

  const day = args.day ?? (args.mode === "replay" ? await nextReplayDay(cfg.forkDir, []) : new Date().toISOString().slice(0, 10));
  if (!day) throw new Error("no replay day to run");
  const done: string[] = [];
  let next: NightInput | undefined = {
    nightId: args.night ?? nightIdOf(args.mode, day),
    mode: args.mode,
    day,
    maxFindings: args.maxFindings ?? cfg.maxFindings,
  };
  let code = 0;
  while (next) {
    night = next.nightId;
    const t0 = Date.now();
    const r = await runNight(next, deps, dbPath);
    log("night.end", { night, status: r.status, resumed: r.resumed, ms: Date.now() - t0, step: r.step, error: r.error }, night);
    if (r.status !== "succeeded") {
      process.stderr.write(`night ${night} ${r.status}${r.step ? ` at step ${r.step}` : ""}: ${r.error ?? "no error message"}\n`);
      code = 1;
      break;
    }
    done.push(next.day);
    next = undefined;
    if (args.until && Date.now() < args.until) {
      const d = await nextReplayDay(cfg.forkDir, done);
      if (d) next = { nightId: nightIdOf("replay", d), mode: "replay", day: d, maxFindings: args.maxFindings ?? cfg.maxFindings };
    }
  }
  stopBeat();
  await flushTraces();
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      log("fatal", { error: String((err as Error).message ?? err), boot: bootId });
      console.error(err);
      process.exit(1);
    },
  );
}
