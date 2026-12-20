import { readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { log } from "./log.js";

type LogFn = (kind: string, fields?: Record<string, unknown>) => void;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function alive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // macOS answers EPERM for a group holding only zombies.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw err;
  }
}

function signal(pgid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pgid, sig);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
  }
}

// Kill the process group a pid file names (pid == pgid), then delete the file.
export async function reapOne(pidFile: string, logFn: LogFn = log): Promise<void> {
  const key = basename(pidFile).replace(/\.pid$/, "");
  const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  let wasAlive = false;
  let sig = "none";
  if (Number.isInteger(pid) && pid > 1) {
    try {
      process.kill(pid, 0);
      wasAlive = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
    if (wasAlive) {
      sig = "SIGTERM";
      signal(pid, "SIGTERM");
      for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
      if (alive(pid)) {
        sig = "SIGKILL";
        signal(pid, "SIGKILL");
      }
    }
  }
  rmSync(pidFile, { force: true });
  logFn("reap", { key, pgid: pid, signal: sig, alive: wasAlive });
}

export async function reapStale(pidDir: string, logFn: LogFn = log): Promise<number> {
  let names: string[];
  try {
    names = readdirSync(pidDir).filter((n) => n.endsWith(".pid"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  for (const n of names) await reapOne(join(pidDir, n), logFn);
  return names.length;
}
