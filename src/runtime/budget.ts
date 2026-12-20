import { join } from "node:path";
import {
  OmegaSpendBudgetExceededError,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  type ModelProvider,
  type OmegaModelPrice,
  type OmegaSpend,
  type OmegaSpendBudgetLedger,
} from "@future-agi/omega-core";
import { readJson, runsDir, writeAtomic } from "./fsx.js";
import { rawProviders } from "./providers.js";

// Computed at call time because tests change runsDir.
export const budgetFile = (): string => join(runsDir(), "budget-omega.json");

// Conservative ceilings keyed by provider id, above the list prices.
export const PRICE_TABLE: Readonly<Record<string, OmegaModelPrice>> = {
  "na-haiku": { inputPerMillionUsd: 1.0, outputPerMillionUsd: 5.0 },
  "na-opus": { inputPerMillionUsd: 4.0, outputPerMillionUsd: 20.0 },
};

let liveLedger: OmegaSpendBudgetLedger | undefined;

export function createBudget(
  providers: readonly ModelProvider[],
  opts: { maxRunUsd?: number; priceTable?: Readonly<Record<string, OmegaModelPrice>> } = {},
): { ledger: OmegaSpendBudgetLedger; providers: ModelProvider[] } {
  const ledger: OmegaSpendBudgetLedger = createSpendBudgetLedger({
    id: "na-omega",
    initialSpend: readJson<OmegaSpend>(budgetFile()),
    policy: {
      maxRunUsd: opts.maxRunUsd ?? 10,
      mode: "block",
      reserveOutputTokens: 4_000,
      priceTable: opts.priceTable ?? PRICE_TABLE,
    },
    // The ledger commits after onSettle returns, so persist the settlement's post-call total.
    onSettle: (settlement) => writeAtomic(budgetFile(), JSON.stringify(settlement.spend)),
  });
  liveLedger = ledger;
  return { ledger, providers: providers.map((p) => createSpendBudgetedModelProvider(p, ledger)) };
}

// Boot helper: real providers wrapped by the shared ledger.
export function budgetedProviders(opts: { maxRunUsd?: number } = {}): {
  haiku: ModelProvider;
  opus: ModelProvider;
  ledger: OmegaSpendBudgetLedger;
} {
  const raw = rawProviders();
  const { ledger, providers } = createBudget([raw.haiku, raw.opus], opts);
  return { haiku: providers[0]!, opus: providers[1]!, ledger };
}

// USD spent so far: live ledger, else the snapshot file, else 0.
export function omegaSpendUsd(): number {
  if (liveLedger) return liveLedger.snapshot().usd;
  return readJson<OmegaSpend>(budgetFile())?.usd ?? 0;
}

export function isBudgetExceeded(err: unknown): boolean {
  return err instanceof OmegaSpendBudgetExceededError;
}
