import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { preflight, type PreflightExec } from "../src/tools/preflight.js";
import { tmpDir } from "./helpers.js";

const found = { git: "/usr/bin/git", gh: "/usr/bin/gh", pnpm: "/usr/bin/pnpm", npx: "/usr/bin/npx", sh: "/bin/sh", jq: "/usr/bin/jq", tirion: "/usr/bin/tirion" };
const gb = (n: number) => async () => ({ bavail: n * 1024, bsize: 1024 ** 2 });
const allOk: PreflightExec = async () => ({ code: 0, out: "1.0.0\n" });
const byName = (rows: { name: string }[], n: string) => rows.find((r) => r.name === n) as { ok: boolean; detail: string };

describe("preflight", () => {
  it("reports every tool as ok when all are present", async () => {
    const home = resolve(tmpDir());
    mkdirSync(join(home, ".cache", "ms-playwright", "chromium_headless_shell-1234"), { recursive: true });
    const rows = await preflight({ exec: allOk, env: { SONAR_TOKEN: "x" }, home, platform: "linux", nodeVersion: "v22.18.0", bins: found, statfs: gb(12) });
    expect(rows.map((r) => r.name)).toEqual(["node", "pnpm", "gh auth", "jq", "playwright headless shell", "SONAR_TOKEN", "tirion vortex status", "free disk GB", ...Object.keys(found).map((n) => `path: ${n}`)]);
    expect(byName(rows, "path: git").detail).toBe("/usr/bin/git");
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(byName(rows, "playwright headless shell").detail).toBe("chromium_headless_shell-1234");
    expect(byName(rows, "free disk GB").detail).toBe("12.0 (needs 5)");
  });

  it("looks in the macOS cache on darwin", async () => {
    const home = resolve(tmpDir());
    mkdirSync(join(home, "Library", "Caches", "ms-playwright", "chromium_headless_shell-9"), { recursive: true });
    const rows = await preflight({ exec: allOk, env: {}, home, platform: "darwin", bins: found, statfs: gb(12) });
    expect(byName(rows, "playwright headless shell").ok).toBe(true);
  });

  it("marks what is missing and never throws", async () => {
    const exec: PreflightExec = async (cmd, args) => (cmd === "pnpm" || args[0] === "auth" ? { code: 127, out: "not logged in" } : { code: 3, out: "" });
    const rows = await preflight({ exec, env: {}, home: resolve(tmpDir()), platform: "linux", nodeVersion: "v20.1.0", bins: {}, statfs: gb(1) });
    expect(rows.filter((r) => r.ok)).toEqual([]);
    expect(byName(rows, "gh auth").detail).toBe("not logged in");
    expect(byName(rows, "tirion vortex status").detail).toBe("exit 3");
    expect(byName(rows, "SONAR_TOKEN").detail).toBe("not set");
    expect(byName(rows, "path: git")).toEqual({ name: "path: git", ok: false, detail: "not found in the fixed directories" });
  });
});
