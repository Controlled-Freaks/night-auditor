import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OmegaSpendBudgetExceededError } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { describe, expect, it, vi } from "vitest";
import { PRICE_TABLE, budgetFile, createBudget, isBudgetExceeded, omegaSpendUsd } from "../src/runtime/budget.js";
import { writeAtomic } from "../src/runtime/fsx.js";
import { tmpDir } from "./helpers.js";

const price = { "s-test": { inputPerMillionUsd: 1, outputPerMillionUsd: 5 } };
const req = {
  agent: { id: "a", name: "a", instructions: "x", model: "s-test" },
  messages: [{ role: "user" as const, content: "hi" }],
  tools: [],
  modalities: ["text" as const],
};

// A scripted provider that declares what a hard budget needs.
function scripted(id: string, usage = { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 }) {
  return scriptedModel({
    id,
    turns: [{ content: "ok", usage }, { content: "ok", usage }],
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 100 },
  });
}

describe("budget", () => {
  it("has the conservative price ceilings keyed by provider id", () => {
    expect(PRICE_TABLE["na-haiku"]).toEqual({ inputPerMillionUsd: 1.0, outputPerMillionUsd: 5.0 });
    expect(PRICE_TABLE["na-opus"]).toEqual({ inputPerMillionUsd: 4.0, outputPerMillionUsd: 20.0 });
  });

  it("onSettle writes the snapshot file after a call", async () => {
    tmpDir();
    const { providers, ledger } = createBudget([scripted("s-test")], { priceTable: price });
    expect(existsSync(budgetFile())).toBe(false);
    await providers[0]!.generate(req);
    const onDisk = JSON.parse(readFileSync(budgetFile(), "utf8")) as { usd: number; totalTokens: number };
    expect(onDisk.usd).toBeCloseTo(0.006, 6);
    expect(onDisk.usd).toBe(ledger.snapshot().usd);
    expect(omegaSpendUsd()).toBe(ledger.snapshot().usd);
  });

  it("restores spend from a snapshot file", () => {
    tmpDir();
    writeAtomic(budgetFile(), JSON.stringify({ inputTokens: 5, outputTokens: 5, totalTokens: 10, usd: 3.25 }));
    const { ledger } = createBudget([scripted("s-test")], { priceTable: price });
    expect(ledger.snapshot().usd).toBe(3.25);
    expect(omegaSpendUsd()).toBe(3.25);
  });

  it("omegaSpendUsd with no live ledger reads the file, then 0", async () => {
    vi.resetModules();
    const fresh = await import("../src/runtime/budget.js");
    const fsx = await import("../src/runtime/fsx.js");
    fsx.setRunsDir(join(tmpDir(), "runs"));
    expect(fresh.omegaSpendUsd()).toBe(0);
    writeAtomic(fresh.budgetFile(), JSON.stringify({ inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 1.5 }));
    expect(fresh.omegaSpendUsd()).toBe(1.5);
  });

  it("blocks when the price is missing", async () => {
    tmpDir();
    const p = scripted("unpriced");
    const { providers } = createBudget([p], { priceTable: price });
    const err = await providers[0]!.generate({ ...req, agent: { ...req.agent, model: "unpriced" } }).catch((e: unknown) => e);
    expect(isBudgetExceeded(err)).toBe(true);
    expect(p.calls).toBe(0);
  });

  it("blocks when over the cap, using restored spend", async () => {
    tmpDir();
    writeAtomic(budgetFile(), JSON.stringify({ inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 10 }));
    const p = scripted("s-test");
    const { providers } = createBudget([p], { priceTable: price, maxRunUsd: 10 });
    const err = await providers[0]!.generate(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(isBudgetExceeded(err)).toBe(true);
    expect(p.calls).toBe(0);
  });

  it("isBudgetExceeded is false for other errors", () => {
    expect(isBudgetExceeded(new Error("x"))).toBe(false);
    expect(isBudgetExceeded(undefined)).toBe(false);
  });
});
