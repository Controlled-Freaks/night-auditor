import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { binDirs, bin, findBin, fixedPath, resolveBins, spawnEnv } from "../src/runtime/bins.js";
import { tmpDir } from "./helpers.js";

function exe(dir: string, name: string, mode = 0o755): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, "#!/bin/sh\n");
  chmodSync(p, mode);
  return p;
}

describe("bins", () => {
  it("lists the fixed directories and the node directory", () => {
    const dirs = binDirs("/home/u", "/n/bin/node");
    expect(dirs).toEqual(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/home/u/.local/bin", "/n/bin"]);
  });

  it("finds the first executable file in order and skips the rest", () => {
    const root = tmpDir();
    const a = join(root, "a");
    const b = join(root, "b");
    exe(a, "plain", 0o644);
    mkdirSync(join(a, "dir"), { recursive: true });
    const second = exe(b, "plain");
    expect(findBin("plain", [a, b])).toBe(second);
    expect(findBin("dir", [a, b])).toBeUndefined();
    expect(findBin("nope", [a, b])).toBeUndefined();
    expect(resolveBins([a, b], ["plain", "nope"])).toEqual({ plain: second, nope: undefined });
  });

  it("gives children the fixed PATH and spawns known programs by absolute path", () => {
    expect(spawnEnv().PATH).toBe(fixedPath());
    expect(fixedPath().split(delimiter)).toContain(dirname(process.execPath));
    expect(bin("definitely-not-a-program")).toBe("definitely-not-a-program");
    expect(bin("sh").startsWith("/")).toBe(true);
  });
});
