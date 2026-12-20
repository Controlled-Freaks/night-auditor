import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { flushTraces, setupTraces } from "../src/runtime/traces.js";
import { runsDir } from "../src/runtime/fsx.js";
import { tmpDir } from "./helpers.js";

const keys = ["FI_API_KEY", "FI_SECRET_KEY", "OMEGA_FI_CAPTURE_CONTENT", "OMEGA_FI_TRACING"];
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const logged = (): { kind: string; enabled?: boolean; reason?: string }[] =>
  readFileSync(join(runsDir(), "night-shift.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("setupTraces", () => {
  it("is disabled and logged when the keys are missing", async () => {
    tmpDir();
    const env: NodeJS.ProcessEnv = {};
    expect(setupTraces(env)).toMatchObject({ enabled: false });
    expect(env.OMEGA_FI_CAPTURE_CONTENT).toBe("false");
    const row = logged().find((e) => e.kind === "traces")!;
    expect(row.enabled).toBe(false);
    expect(row.reason).toContain("FI_API_KEY");
    await expect(flushTraces()).resolves.toBeUndefined();
  });

  it("needs both keys", () => {
    tmpDir();
    expect(setupTraces({ FI_API_KEY: "a" }).enabled).toBe(false);
    expect(setupTraces({ FI_SECRET_KEY: "b" }).enabled).toBe(false);
  });

  it("stays off when OMEGA_FI_TRACING is off even with keys", () => {
    tmpDir();
    expect(setupTraces({ FI_API_KEY: "a", FI_SECRET_KEY: "b", OMEGA_FI_TRACING: "off" }).enabled).toBe(false);
  });

  it("turns on with both keys and forces content capture off", () => {
    tmpDir();
    const env: NodeJS.ProcessEnv = { FI_API_KEY: "a", FI_SECRET_KEY: "b", OMEGA_FI_CAPTURE_CONTENT: "true" };
    expect(setupTraces(env)).toMatchObject({ enabled: true });
    expect(env.OMEGA_FI_CAPTURE_CONTENT).toBe("false");
  });
});
