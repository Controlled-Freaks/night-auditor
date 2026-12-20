import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runsDir } from "./fsx.js";
import { log } from "./log.js";

export interface Effect {
  K: string;
  effect: string;
  action: "did" | "skipped-existing";
  ref?: string;
}

// K is "<night>--<findingId>", so the night comes from it.
const nightOf = (K: string): string => K.split("--")[0]!;

export function recordEffect(e: Effect): void {
  const night = nightOf(e.K);
  mkdirSync(runsDir(night), { recursive: true });
  const rec = { ts: new Date().toISOString(), K: e.K, effect: e.effect, action: e.action, ref: e.ref };
  appendFileSync(join(runsDir(night), "effects.jsonl"), JSON.stringify(rec) + "\n");
  log("effect", { K: e.K, effect: e.effect, action: e.action, ref: e.ref }, night);
}

export function hasDid(night: string, K: string, effect: string): boolean {
  const file = join(runsDir(night), "effects.jsonl");
  if (!existsSync(file)) return false;
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .some((l) => {
      const r = JSON.parse(l) as Effect;
      return r.K === K && r.effect === effect && r.action === "did";
    });
}
