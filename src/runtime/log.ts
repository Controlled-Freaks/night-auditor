import { appendFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { runsDir } from "./fsx.js";

export const bootId = `b-${randomBytes(2).toString("hex")}`;
const startedAt = Date.now();
let seq = 0;

function append(path: string, line: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  appendFileSync(path, line);
}

// One JSON line per event, flushed per line, to the global log and the night's own log.
export function log(kind: string, fields: Record<string, unknown> = {}, night?: string): void {
  const line =
    JSON.stringify({ ts: new Date().toISOString(), seq: ++seq, boot: bootId, pid: process.pid, night, kind, ...fields }) + "\n";
  append(join(runsDir(), "night-shift.log"), line);
  if (night) append(join(runsDir(night), "night.log"), line);
}

export function startHeartbeat(intervalMs: number, getState: () => Record<string, unknown> & { night?: string }): () => void {
  const timer = setInterval(() => {
    const state = getState();
    log(
      "heartbeat",
      { uptimeS: Math.round((Date.now() - startedAt) / 1000), rssMb: Math.round(process.memoryUsage().rss / 1048576), ...state },
      state.night,
    );
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
