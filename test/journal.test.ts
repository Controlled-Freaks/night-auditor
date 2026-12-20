import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openJournal } from "../src/runtime/journal.js";
import { tmpDir } from "./helpers.js";

describe("journal", () => {
  it("opens the sqlite journal and run store", async () => {
    const db = join(tmpDir(), ".night", "omega.sqlite");
    const j = await openJournal("n-1", db);
    expect(j.journal.runId).toBe("n-1");
    expect(await j.journal.store.list()).toEqual([]);
    expect(existsSync(db)).toBe(true);
  });
});
