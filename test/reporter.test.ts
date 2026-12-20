import { scriptedModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import { facts, reporterAgent, runReporter, templateProse, validateProse } from "../src/agents/reporter.js";
import type { NightLedger } from "../src/tools/report.js";
import sample from "./fixtures/ledger-sample.json" with { type: "json" };

const ledger = (): NightLedger => structuredClone(sample) as NightLedger;
const model = (turn: unknown) => scriptedModel({ id: "na-haiku", turns: [turn as string] });
const sentence = (text: string, factIds: string[]) => ({ text, factIds });
const reply = (...sentences: ReturnType<typeof sentence>[]) => JSON.stringify({ sections: [{ name: "summary", sentences }] });

describe("reporterAgent", () => {
  it("names the haiku provider id", () => {
    expect(reporterAgent).toMatchObject({ name: "reporter", model: "na-haiku" });
  });
});

describe("facts", () => {
  it("has stable ids", () => {
    const ids = facts(ledger()).map((f) => f.id);
    expect(ids).toEqual([
      "F1",
      "merged:f-merged0001",
      "gate:f-merged0001:1",
      "gate:f-merged0001:2",
      "refused:f-refused001",
      "gate:f-refused001:1",
      "needs_you:f-needs00001",
      "gate:f-needs00001:1",
      "gate:f-needs00001:2",
      "skipped:0",
      "cost",
      "crash:0",
    ]);
    expect(facts(ledger()).map((f) => f.id)).toEqual(ids);
  });

  it("has short plain text with no em dash", () => {
    const l = ledger();
    l.findings[1]!.reason = "bad \u2014 very bad";
    for (const f of facts(l)) {
      expect(f.text.length).toBeGreaterThan(0);
      expect(f.text).not.toContain("\u2014");
    }
  });
});

describe("validateProse", () => {
  const known = facts(ledger());

  it("keeps supported sentences and drops the rest", () => {
    const out = validateProse(
      JSON.parse(reply(sentence("ok", ["F1"]), sentence("no ids", []), sentence("unknown", ["nope"]), sentence("mixed", ["F1", "nope"]), sentence("dash \u2014 here", ["F1"]))),
      known,
    );
    expect(out.sections).toEqual([{ name: "summary", sentences: [{ text: "ok", factIds: ["F1"] }] }]);
  });

  it("drops sections left empty and malformed sentences", () => {
    const out = validateProse({ sections: [{ name: "a", sentences: [{ text: 1, factIds: ["F1"] }, "x"] }] }, known);
    expect(out.sections).toEqual([]);
  });

  it("throws on a wrong shape", () => {
    expect(() => validateProse("x", known)).toThrow();
    expect(() => validateProse({ sections: [{ name: 1 }] }, known)).toThrow();
  });
});

describe("templateProse", () => {
  it("always cites known facts", () => {
    const l = ledger();
    for (const variant of [l, { ...l, findings: [], selected: [], skipped: [], crashes: [] }]) {
      const ids = new Set(facts(variant).map((f) => f.id));
      const prose = templateProse(variant);
      expect(prose.sections.map((s) => s.name)).toEqual(["summary", "needsYou", "refused"]);
      for (const s of prose.sections) {
        expect(s.sentences.length).toBeGreaterThan(0);
        for (const x of s.sentences) {
          expect(x.factIds.length).toBeGreaterThan(0);
          expect(x.factIds.every((id) => ids.has(id))).toBe(true);
          expect(x.text.endsWith(`[${x.factIds[0]}]`)).toBe(true);
        }
      }
    }
  });
});

describe("runReporter", () => {
  it("returns validated model prose", async () => {
    const m = model(reply(sentence("One finding merged. [merged:f-merged0001]", ["merged:f-merged0001"])));
    const out = await runReporter(ledger(), m);
    expect(out.source).toBe("model");
    expect(out.prose.sections[0]!.sentences).toHaveLength(1);
    expect(m.calls).toBe(1);
  });

  it("falls back on invalid JSON", async () => {
    const out = await runReporter(ledger(), model("not json"));
    expect(out.source).toBe("fallback");
    expect(out.prose).toEqual(templateProse(ledger()));
  });

  it("falls back when every sentence cites an unknown fact", async () => {
    const out = await runReporter(ledger(), model(reply(sentence("made up [zzz]", ["zzz"]))));
    expect(out.source).toBe("fallback");
    expect(out.fallbackReason).toContain("no supported sentences");
  });

  it("falls back on a provider error", async () => {
    const out = await runReporter(ledger(), model(new Error("boom")));
    expect(out.source).toBe("fallback");
    expect(out.prose.sections.length).toBeGreaterThan(0);
  });
});
