import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertAnthropicKey, rawProviders } from "../src/runtime/providers.js";

const saved = process.env.NA_ANTHROPIC_KEY;
afterEach(() => {
  if (saved === undefined) delete process.env.NA_ANTHROPIC_KEY;
  else process.env.NA_ANTHROPIC_KEY = saved;
});

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe("providers", () => {
  it("assertAnthropicKey throws when the key is unset or empty", () => {
    delete process.env.NA_ANTHROPIC_KEY;
    expect(() => assertAnthropicKey()).toThrow(/NA_ANTHROPIC_KEY/);
    process.env.NA_ANTHROPIC_KEY = "";
    expect(() => assertAnthropicKey()).toThrow(/NA_ANTHROPIC_KEY/);
    process.env.NA_ANTHROPIC_KEY = "k";
    expect(() => assertAnthropicKey()).not.toThrow();
  });

  it("rawProviders fails fast without a key and builds both providers with a key", () => {
    delete process.env.NA_ANTHROPIC_KEY;
    expect(() => rawProviders()).toThrow(/NA_ANTHROPIC_KEY/);
    process.env.NA_ANTHROPIC_KEY = "k";
    const { haiku, opus } = rawProviders();
    expect(haiku.id).toBe("na-haiku");
    expect(haiku.requestModel).toBe("claude-haiku-5-5");
    expect(opus.id).toBe("na-opus");
    expect(opus.requestModel).toBe("claude-opus-5-5");
  });

  it("never reads the standard Anthropic env var name in src", () => {
    const needle = ["ANTHROPIC", "API", "KEY"].join("_");
    const hits = files("src").filter((f) => readFileSync(f, "utf8").includes(needle));
    expect(hits).toEqual([]);
  });
});
