import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasDid, recordEffect } from "../src/runtime/effects.js";
import { runsDir } from "../src/runtime/fsx.js";
import { tmpDir } from "./helpers.js";

describe("effects", () => {
  it("records effects and logs kind effect", () => {
    tmpDir();
    const K = "n-1--f-abc";
    expect(hasDid("n-1", K, "push")).toBe(false);
    recordEffect({ K, effect: "push", action: "skipped-existing", ref: "na/n-1/f-abc" });
    expect(hasDid("n-1", K, "push")).toBe(false);
    recordEffect({ K, effect: "push", action: "did", ref: "na/n-1/f-abc" });
    expect(hasDid("n-1", K, "push")).toBe(true);
    expect(hasDid("n-1", K, "merge")).toBe(false);
    expect(hasDid("n-1", "n-1--f-other", "push")).toBe(false);
    const rows = readFileSync(join(runsDir("n-1"), "effects.jsonl"), "utf8").trim().split("\n");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[1]!)).toMatchObject({ K, effect: "push", action: "did", ref: "na/n-1/f-abc" });
    const log = readFileSync(join(runsDir("n-1"), "night.log"), "utf8");
    expect(log).toContain('"kind":"effect"');
  });
});
