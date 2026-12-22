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
import { doneDays, openWindow, saveWindow, windowTirionUsd, windowTotals, writeWindowIndex } from "./runtime/window.js";
import { listActiveDays } from "./tools/intake.js";
import { freeGb, minFreeOf, round2 } from "./tools/disk.js";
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

type RunNight = typeof runNight;

// Run one night, log its end; true when it succeeded.
async function runOne(input: NightInput, deps: NightDeps, dbPath: string | undefined, run: RunNight): Promise<boolean> {
  const night = input.nightId;
  const t0 = Date.now();
  const r = await run(input, deps, dbPath);
  log("night.end", { night, status: r.status, resumed: r.resumed, ms: Date.now() - t0, step: r.step, error: r.error }, night);
  if (r.status === "succeeded") return true;
  process.stderr.write(`night ${night} ${r.status}${r.step ? ` at step ${r.step}` : ""}: ${r.error ?? "no error message"}\n`);
  return false;
}

export interface WindowSeams {
  dbPath?: string;
  run?: RunNight;
  listDays?: (forkDir: string) => Promise<string[]>;
  isFinished?: (night: string) => boolean;
  setNight?: (night: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const PACE_STEP_MS = 60_000;
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Nights until --until, newest active day first; state in runs/window.json so a restart skips done days.
export async function runWindow(args: Args, deps: NightDeps, seams: WindowSeams = {}): Promise<number> {
  const cfg = deps.cfg;
  const until = args.until!;
  const run = seams.run ?? runNight;
  const listDays = seams.listDays ?? ((dir: string) => listActiveDays(dir, 120));
  const finished = seams.isFinished ?? isFinished;
  const now = seams.now ?? Date.now;
  const sleep = seams.sleep ?? realSleep;
  const { win, reused } = openWindow(until);
  const span = Math.max(1, until - Date.parse(win.startedAt));
  const allowedUsd = (): number => cfg.windowTirionUsd * Math.min(1, 0.25 + (now() - Date.parse(win.startedAt)) / span);
  const capped = (): boolean => windowTirionUsd(win) >= cfg.windowTirionUsd;
  deps.windowCapped = capped;
  log("window.start", { windowId: win.windowId, until: win.until, reused, doneDays: doneDays(win) });
  const firstMode = args.day ? args.mode : "live";
  let code = 0;
  let reason: string | undefined;
  for (;;) {
    let entry = win.nights.find((n) => n.status !== "done");
    if (entry) {
      entry.status = "running";
    } else {
      // Spend the cap evenly across the window; wait while ahead of the allowance.
      for (let waited = false; now() < until && windowTirionUsd(win) >= allowedUsd(); waited = true) {
        if (!waited) log("budget.pace", { tirionUsd: windowTirionUsd(win), allowedUsd: allowedUsd(), capUsd: cfg.windowTirionUsd });
        await sleep(PACE_STEP_MS);
      }
      if (now() >= until) {
        if (capped()) reason = "budget spent, held to --until";
        break;
      }
      const free = await freeGb(cfg.wtRoot, deps.statfs);
      if (free < minFreeOf(cfg)) {
        log("disk.low", { freeGb: round2(free) });
        reason = "disk low";
        break;
      }
      const seen = win.nights.map((n) => n.day);
      const nightMode = win.nights.length === 0 ? firstMode : "replay";
      // Skip days an earlier window already finished for the mode this night would use.
      const days = (await listDays(cfg.forkDir)).filter((d) => !seen.includes(d) && !finished(nightIdOf(nightMode, d))).reverse();
      const day = win.nights.length === 0 && args.day ? args.day : days[0];
      if (!day) break;
      const nightId = win.nights.length === 0 && args.night ? args.night : nightIdOf(nightMode, day);
      entry = { nightId, day, status: "running", startedAt: new Date().toISOString(), tirionUsd: 0 };
      win.nights.push(entry);
    }
    saveWindow(win);
    seams.setNight?.(entry.nightId);
    const mode = win.nights.indexOf(entry) === 0 ? firstMode : "replay";
    const ok = await runOne({ nightId: entry.nightId, mode, day: entry.day, maxFindings: args.maxFindings ?? cfg.maxFindings }, deps, seams.dbPath, run);
    entry.status = ok ? "done" : "failed";
    entry.endedAt = new Date().toISOString();
    entry.tirionUsd = sumNightTirionCost(runsDir(), entry.nightId);
    saveWindow(win);
    writeWindowIndex(win, deps.reportsDir ?? "reports");
    if (!ok) {
      code = 1;
      break;
    }
  }
  seams.setNight?.("");
  if (code === 0) log("window.end", { windowId: win.windowId, ...windowTotals(win), ...(reason ? { reason } : {}) });
  return code;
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
  deps.preflight = await preflight({ statfs: deps.statfs, diskPath: deps.cfg.wtRoot, minFreeGb: minFreeOf(deps.cfg) });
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

  let code: number;
  if (args.until) {
    code = await runWindow(args, deps, { dbPath, setNight: (n) => (night = n) });
  } else {
    const day = args.day ?? (args.mode === "replay" ? await nextReplayDay(cfg.forkDir, []) : new Date().toISOString().slice(0, 10));
    if (!day) throw new Error("no replay day to run");
    const input: NightInput = { nightId: args.night ?? nightIdOf(args.mode, day), mode: args.mode, day, maxFindings: args.maxFindings ?? cfg.maxFindings };
    night = input.nightId;
    code = (await runOne(input, deps, dbPath, runNight)) ? 0 : 1;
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
