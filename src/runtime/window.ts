import { join } from "node:path";
import { sumNightTirionCost } from "../tools/tirion.js";
import { loadLedger } from "../tools/report.js";
import { omegaSpendUsd } from "./budget.js";
import { readJson, runsDir, writeAtomic } from "./fsx.js";

export interface WindowNight {
  nightId: string;
  day: string;
  status: "running" | "done" | "failed";
  startedAt: string;
  endedAt?: string;
  tirionUsd: number;
}

export interface WindowState {
  windowId: string;
  startedAt: string;
  until: string;
  nights: WindowNight[];
}

export const windowFile = (): string => join(runsDir(), "window.json");

export function saveWindow(w: WindowState): void {
  writeAtomic(windowFile(), JSON.stringify(w, null, 2));
}

// Reuse runs/window.json when its until matches, else start a new window.
export function openWindow(until: number, now = Date.now()): { win: WindowState; reused: boolean } {
  const iso = new Date(until).toISOString();
  const old = readJson<WindowState>(windowFile());
  if (old && old.until === iso) return { win: old, reused: true };
  const startedAt = new Date(now).toISOString();
  const win: WindowState = { windowId: `w-${startedAt}`, startedAt, until: iso, nights: [] };
  saveWindow(win);
  return { win, reused: false };
}

export const doneDays = (w: WindowState): string[] => w.nights.filter((n) => n.status === "done").map((n) => n.day);

export const windowTirionUsd = (w: WindowState): number => w.nights.reduce((s, n) => s + sumNightTirionCost(runsDir(), n.nightId), 0);

export function windowTotals(w: WindowState) {
  const t = { nights: w.nights.length, merged: 0, refused: 0, needsYou: 0, tirionUsd: windowTirionUsd(w), omegaUsd: omegaSpendUsd() };
  for (const n of w.nights) {
    for (const f of loadLedger(n.nightId)?.findings ?? []) {
      if (f.status === "merged") t.merged++;
      else if (f.status === "refused") t.refused++;
      else if (f.status === "needs_you") t.needsYou++;
    }
  }
  return t;
}
