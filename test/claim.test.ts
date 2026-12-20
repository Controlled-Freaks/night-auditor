import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimOf } from "../src/workflows/finding.js";
import type { FindingInput } from "../src/workflows/deps.js";
import { tmpDir } from "./helpers.js";

const c = { finding: { rule: "js:S1", file: "src/a.ts" } } as unknown as FindingInput;

function result(dir: string, name: string, text: unknown): string {
  const p = join(dir, `${name}.result.json`);
  writeFileSync(p, JSON.stringify({ final_text: text }));
  return p;
}

describe("claimOf", () => {
  it("labels the fix, test and refix steps", () => {
    const dir = tmpDir();
    const claim = claimOf(c, { fix: result(dir, "a1", "I did not add a test."), test: result(dir, "a2", "Added src/a.test.ts."), refix: result(dir, "r2", "Fixed the gate.") });
    expect(claim).toBe("Fix step (Tirion): I did not add a test.\n\nTest step (Tirion): Added src/a.test.ts.\n\nRefix step (Tirion): Fixed the gate.");
  });

  it("leaves out steps that did not run or have no text", () => {
    const dir = tmpDir();
    expect(claimOf(c, { fix: result(dir, "a1", "Fixed it."), test: undefined })).toBe("Fix step (Tirion): Fixed it.");
    expect(claimOf(c, { fix: result(dir, "a1", "Fixed it."), test: join(dir, "missing.json") })).toBe("Fix step (Tirion): Fixed it.");
    expect(claimOf(c, { fix: result(dir, "a1", "Fixed it."), test: result(dir, "a2", 5) })).toBe("Fix step (Tirion): Fixed it.");
  });

  it("falls back to the finding text when no result is readable", () => {
    expect(claimOf(c, { fix: "", test: "" })).toBe("Fix js:S1 in src/a.ts");
  });
});
