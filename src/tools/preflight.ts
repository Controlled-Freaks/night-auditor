import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MIN_FREE_GB, freeGb, type StatFs } from "./disk.js";
import { BIN_NAMES, bins as realBins, spawnEnv, bin, type Bins } from "../runtime/bins.js";

export interface PreflightRow {
  name: string;
  ok: boolean;
  detail: string;
}

export type PreflightExec = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;

// Never rejects; a missing program comes back as a nonzero code.
export const defaultPreflightExec: PreflightExec = (cmd, args) =>
  new Promise((res) => {
    execFile(bin(cmd), args, { timeout: 20_000, env: spawnEnv() }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: number | string }) | null;
      res({ code: !e ? 0 : typeof e.code === "number" ? e.code : 1, out: `${stdout}${stderr}` });
    });
  });

export interface PreflightOpts {
  exec?: PreflightExec;
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: string;
  nodeVersion?: string;
  bins?: Bins;
  statfs?: StatFs;
  diskPath?: string;
  minFreeGb?: number;
}

const first = (s: string): string => s.trim().split("\n")[0]?.slice(0, 120) ?? "";

function playwrightDir(env: NodeJS.ProcessEnv, home: string, platform: string): string {
  if (env.PLAYWRIGHT_BROWSERS_PATH) return env.PLAYWRIGHT_BROWSERS_PATH;
  return platform === "darwin" ? join(home, "Library", "Caches", "ms-playwright") : join(home, ".cache", "ms-playwright");
}

// One row per tool the night needs. Reports problems, never throws and never stops the night.
export async function preflight(o: PreflightOpts = {}): Promise<PreflightRow[]> {
  const exec = o.exec ?? defaultPreflightExec;
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  const node = o.nodeVersion ?? process.version;
  const paths = o.bins ?? realBins();
  const tirion = env.TIRION_BIN ?? (existsSync(join(home, ".local", "bin", "tirion")) ? join(home, ".local", "bin", "tirion") : (paths.tirion ?? "tirion"));
  const [pnpm, gh, jq, vortex] = await Promise.all([
    exec("pnpm", ["--version"]),
    exec("gh", ["auth", "status"]),
    exec("jq", ["--version"]),
    exec(tirion, ["vortex", "status", "--json"]),
  ]);
  const dir = playwrightDir(env, home, o.platform ?? process.platform);
  let shells: string[] = [];
  try {
    shells = readdirSync(dir).filter((n) => n.startsWith("chromium_headless_shell-"));
  } catch {
    // directory missing
  }
  let disk: PreflightRow;
  try {
    const gb = await freeGb(o.diskPath ?? ".", o.statfs);
    disk = { name: "free disk GB", ok: gb >= (o.minFreeGb ?? DEFAULT_MIN_FREE_GB), detail: `${gb.toFixed(1)} (needs ${o.minFreeGb ?? DEFAULT_MIN_FREE_GB})` };
  } catch {
    disk = { name: "free disk GB", ok: false, detail: "unknown" };
  }
  const [major = 0, minor = 0] = node.replace(/^v/, "").split(".").map(Number);
  return [
    { name: "node", ok: major > 22 || (major === 22 && minor >= 18), detail: `${node} (needs 22.18 or newer)` },
    { name: "pnpm", ok: pnpm.code === 0, detail: pnpm.code === 0 ? first(pnpm.out) : "not found" },
    { name: "gh auth", ok: gh.code === 0, detail: gh.code === 0 ? "logged in" : first(gh.out) || "not logged in" },
    { name: "jq", ok: jq.code === 0, detail: jq.code === 0 ? first(jq.out) : "not found" },
    { name: "playwright headless shell", ok: shells.length > 0, detail: shells[0] ?? `none in ${dir}` },
    { name: "SONAR_TOKEN", ok: !!env.SONAR_TOKEN, detail: env.SONAR_TOKEN ? "set" : "not set" },
    { name: "tirion vortex status", ok: vortex.code === 0, detail: `exit ${vortex.code}` },
    disk,
    ...BIN_NAMES.map((n) => ({ name: `path: ${n}`, ok: !!paths[n], detail: paths[n] ?? "not found in the fixed directories" })),
  ];
}
