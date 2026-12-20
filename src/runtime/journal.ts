import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore,
  requireToolJournal,
} from "@future-agi/omega-core";

export const DB_PATH = ".night/omega.sqlite";

// Tool journal and run store share one SQLite file; journal runId is the night id.
export async function openJournal(nightId: string, dbPath = DB_PATH) {
  mkdirSync(dirname(dbPath), { recursive: true });
  requireToolJournal();
  const store = await SqliteOmegaDurableTaskJournalStore.open(dbPath);
  const runStore = await SqliteWorkflowRunStore.open(dbPath);
  return { journal: { store, runId: nightId }, runStore };
}
