import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readJson, writeAtomic } from "../src/runtime/fsx.js";
import { tmpDir } from "./helpers.js";

describe("fsx", () => {
  it("writes atomically, creating parents, leaving no tmp file", () => {
    const dir = tmpDir();
    const p = join(dir, "a", "b", "x.json");
    writeAtomic(p, '{"n":1}');
    writeAtomic(p, '{"n":2}');
    expect(readFileSync(p, "utf8")).toBe('{"n":2}');
    expect(readdirSync(join(dir, "a", "b"))).toEqual(["x.json"]);
  });

  it("readJson returns undefined when missing and parses when present", () => {
    const dir = tmpDir();
    const p = join(dir, "x.json");
    expect(readJson(p)).toBeUndefined();
    writeAtomic(p, '{"n":3}');
    expect(readJson(p)).toEqual({ n: 3 });
  });

  it("readJson throws on corrupt json", () => {
    const dir = tmpDir();
    const p = join(dir, "bad.json");
    writeFileSync(p, "{nope");
    expect(existsSync(p)).toBe(true);
    expect(() => readJson(p)).toThrow();
  });
});
