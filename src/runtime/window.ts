import { join } from "node:path";
import { sumNightTirionCost } from "../tools/tirion.js";
import { CSS, escapeHtml, loadLedger } from "../tools/report.js";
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

// reports/index.html: the window's nights, styled like the night report.
export function writeWindowIndex(w: WindowState, outDir: string): string {
  const rows = w.nights.map((n) => {
    const fs = loadLedger(n.nightId)?.findings ?? [];
    const c = (s: string): number => fs.filter((f) => f.status === s).length;
    return `<tr><td><a href="${escapeHtml(n.day)}.html">${escapeHtml(n.day)}</a></td><td>${escapeHtml(n.nightId)}</td><td>${c("merged")}</td><td>${c("refused")}</td><td>${c("needs_you")}</td><td>$${n.tirionUsd.toFixed(2)}</td></tr>`;
  });
  const t = windowTotals(w);
  const head = "<tr><th>Day</th><th>Night</th><th>Merged</th><th>Refused</th><th>Needs you</th><th>Tirion USD</th></tr>";
  const html = [
    "<!DOCTYPE html>",
    `<html lang="en">`,
    "<head>",
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    "<title>Night audit window</title>",
    `<style>${CSS}</style>`,
    "</head>",
    "<body>",
    `<header id="header">\n<h1>Night audit window</h1>\n<p>Until ${escapeHtml(w.until)}.</p>\n</header>`,
    `<section id="nights">\n<h2>Nights</h2>\n<table>\n${head}\n${rows.join("\n")}\n</table>\n</section>`,
    `<section id="totals">\n<h2>Window totals</h2>\n<p>${t.nights} nights, merged ${t.merged}, refused ${t.refused}, needs you ${t.needsYou}, Tirion $${t.tirionUsd.toFixed(2)}</p>\n</section>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
  const path = join(outDir, "index.html");
  writeAtomic(path, html);
  return path;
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
