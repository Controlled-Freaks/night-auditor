import { execFile } from "node:child_process";
import type { SelectedFinding } from "../agents/auditor.js";
import { bin, spawnEnv } from "../runtime/bins.js";

// laterChanged only says a later upstream commit touched the same lines; it is weak evidence.
export interface ReplayHit {
  laterChanged: boolean;
  firstChangeSha?: string;
  firstChangeDate?: string;
  subject?: string;
}

const TIMEOUT_MS = 30_000;

function gitOut(cwd: string, args: string[]): Promise<string> {
  return new Promise((res, rej) =>
    execFile(bin("git"), args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, env: spawnEnv() }, (e, out) => (e ? rej(e) : res(String(out)))),
  );
}

// Walks the file's later commits oldest first with -U0 hunks, moving the line range as earlier hunks shift it.
export async function laterChange(forkDir: string, daySha: string, file: string, lines: [number, number], ref = "upstream/main"): Promise<ReplayHit> {
  const out = await gitOut(forkDir, ["log", "--reverse", "--first-parent", "-p", "-U0", "--format=%x01%H%x09%cs%x09%s", `${daySha}..${ref}`, "--", file]);
  let [start, end] = lines;
  for (const chunk of out.split("\x01").filter(Boolean)) {
    const [head = "", ...body] = chunk.split("\n");
    let shift = 0;
    let touched = false;
    for (const line of body) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const a = Number(m[1]);
      const b = m[2] === undefined ? 1 : Number(m[2]);
      const d = m[4] === undefined ? 1 : Number(m[4]);
      // A pure insertion (b = 0) lands after line a.
      const hit = b === 0 ? a >= start && a < end : a <= end && a + b - 1 >= start;
      if (hit) touched = true;
      else if (a + Math.max(b, 1) - 1 < start) shift += d - b;
    }
    if (touched) {
      const [sha = "", date = "", ...subject] = head.split("\t");
      return { laterChanged: true, firstChangeSha: sha, firstChangeDate: date, subject: subject.join("\t") };
    }
    start += shift;
    end += shift;
  }
  return { laterChanged: false };
}

// One hit per finding; a finding git cannot answer for is left out, not guessed.
export async function replayScore(forkDir: string, daySha: string, selected: SelectedFinding[]): Promise<Record<string, ReplayHit>> {
  const out: Record<string, ReplayHit> = {};
  for (const s of selected) {
    try {
      out[s.findingId] = await laterChange(forkDir, daySha, s.file, s.lines);
    } catch {
      continue;
    }
  }
  return out;
}
