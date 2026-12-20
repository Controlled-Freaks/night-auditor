import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadEnv, requireEnv } from "../src/runtime/env.js";
import { tmpDir } from "./helpers.js";

const keys = ["NA_T_A", "NA_T_B", "NA_T_C", "NA_T_D", "NA_T_E", "NA_T_F", "NA_T_MISSING"];
afterEach(() => keys.forEach((k) => delete process.env[k]));

describe("env", () => {
  it("parses KEY=VALUE, skips comments, strips quotes, keeps existing env", () => {
    const p = join(tmpDir(), ".env");
    writeFileSync(p, "# comment\nNA_T_A=one\n\nNA_T_B=\"two words\"\nexport NA_T_C='three'\nNA_T_D=x=y\nbad line\n");
    process.env.NA_T_C = "preset";
    loadEnv(p);
    expect(process.env.NA_T_A).toBe("one");
    expect(process.env.NA_T_B).toBe("two words");
    expect(process.env.NA_T_C).toBe("preset");
    expect(process.env.NA_T_D).toBe("x=y");
  });

  it("strips inline comments, handles quotes and skips empty values", () => {
    const p = join(tmpDir(), ".env");
    writeFileSync(
      p,
      ["NA_T_A=   # comment", "NA_T_B=abc # note", 'NA_T_C="a # b" # note', "NA_T_D='x y'  # n", "NA_T_E=a#b", 'NA_T_F=""'].join("\n"),
    );
    loadEnv(p);
    expect(process.env.NA_T_A).toBeUndefined();
    expect(process.env.NA_T_B).toBe("abc");
    expect(process.env.NA_T_C).toBe("a # b");
    expect(process.env.NA_T_D).toBe("x y");
    expect(process.env.NA_T_E).toBe("a#b");
    expect(process.env.NA_T_F).toBeUndefined();
  });

  it("loadEnv is a no-op without a file", () => {
    expect(() => loadEnv(join(tmpDir(), "nope.env"))).not.toThrow();
  });

  it("requireEnv returns the value or throws a clear error", () => {
    process.env.NA_T_A = "v";
    expect(requireEnv("NA_T_A")).toBe("v");
    expect(() => requireEnv("NA_T_MISSING")).toThrow(/NA_T_MISSING is not set/);
  });
});
