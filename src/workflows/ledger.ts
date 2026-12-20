import { join } from "node:path";
import { omegaSpendUsd } from "../runtime/budget.js";
import { runsDir, writeAtomic } from "../runtime/fsx.js";
import { sumNightTirionCost } from "../tools/tirion.js";
import { loadLedger, type LedgerFinding, type NightLedger } from "../tools/report.js";

export const ledgerPath = (night: string): string => join(runsDir(night), "ledger.json");

// Every write refreshes the spend numbers, then lands atomically.
export function saveLedger(l: NightLedger): void {
  l.cost.omegaUsd = omegaSpendUsd();
  l.cost.tirionUsd = sumNightTirionCost(runsDir(), l.nightId);
  writeAtomic(ledgerPath(l.nightId), JSON.stringify(l, null, 2));
}

export function patchFinding(night: string, findingId: string, patch: Partial<LedgerFinding>): void {
  const l = loadLedger(night);
  const f = l?.findings.find((x) => x.findingId === findingId);
  if (!l || !f) return;
  Object.assign(f, patch);
  saveLedger(l);
}

export function patchLedger(night: string, patch: Partial<NightLedger>): void {
  const l = loadLedger(night);
  if (!l) return;
  Object.assign(l, patch);
  saveLedger(l);
}
