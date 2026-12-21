import { scriptedModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import {
  auditorAgent,
  findingId,
  rankIssues,
  runAuditor,
  type AuditorInput,
  parseJson,
  type SonarIssue,
} from "../src/agents/auditor.js";
import { budgetFile, createBudget } from "../src/runtime/budget.js";
import { writeAtomic } from "../src/runtime/fsx.js";
import { tmpDir } from "./helpers.js";

const issue = (o: Partial<SonarIssue> & { key: string }): SonarIssue => ({
  rule: "js:S1",
  severity: "MAJOR",
  file: "src/a.ts",
  line: 10,
  message: "msg",
  effortMin: 5,
  ...o,
});

const input = (issues: SonarIssue[], maxFindings = 5, changedFiles = ["src/a.ts", "src/b.ts"]): AuditorInput => ({
  issues,
  coverageGaps: [],
  changedFiles,
  maxFindings,
});

const model = (turn: unknown) => scriptedModel({ id: "na-haiku", turns: [turn as string] });

describe("findingId", () => {
  it("is stable and shaped f-<10 hex>", () => {
    const i = issue({ key: "K1" });
    expect(findingId(i)).toMatch(/^f-[0-9a-f]{10}$/);
    expect(findingId({ ...i })).toBe(findingId(i));
    expect(findingId(issue({ key: "K2" }))).not.toBe(findingId(i));
    expect(findingId(issue({ key: "K1", line: undefined }))).toBe(findingId({ ...i, line: 0 }));
  });
});

describe("auditorAgent", () => {
  it("names the haiku provider id", () => {
    expect(auditorAgent).toMatchObject({ name: "auditor", model: "na-haiku" });
  });
});

describe("rankIssues", () => {
  it("orders by severity x confidence", () => {
    const out = rankIssues(
      input([
        issue({ key: "minor", severity: "MINOR", effortMin: 5 }), // 2
        issue({ key: "blockerSlow", severity: "BLOCKER", effortMin: 60 }), // 1.5
        issue({ key: "majorFast", severity: "MAJOR", effortMin: 5 }), // 3
        issue({ key: "criticalMid", severity: "CRITICAL", effortMin: 20 }), // 2.4
        issue({ key: "infoNone", severity: "INFO", effortMin: undefined }), // 0.5
      ]),
    );
    expect(out.selected.map((s) => s.issueKeys[0])).toEqual(["majorFast", "criticalMid", "minor", "blockerSlow", "infoNone"]);
  });

  it("breaks ties by file, line, key", () => {
    const out = rankIssues(
      input([
        issue({ key: "c", file: "src/b.ts", line: 1 }),
        issue({ key: "b", file: "src/a.ts", line: 20 }),
        issue({ key: "z", file: "src/a.ts", line: 10 }),
        issue({ key: "a", file: "src/a.ts", line: 10 }),
      ]),
    );
    expect(out.selected.map((s) => s.issueKeys[0])).toEqual(["a", "z", "b", "c"]);
  });

  it("caps at maxFindings and skips the rest with a reason", () => {
    const out = rankIssues(input([issue({ key: "1", line: 1 }), issue({ key: "2", line: 2 }), issue({ key: "3", line: 3 })], 2));
    expect(out.selected).toHaveLength(2);
    expect(out.skipped).toEqual([{ issueKeys: ["3"], reason: "ranked below the maxFindings cap", details: [{ key: "3", rule: "js:S1", file: "src/a.ts", line: 3 }] }]);
    expect(rankIssues(input([issue({ key: "1" })], 0)).selected).toEqual([]);
  });

  it("skips files outside changedFiles", () => {
    const out = rankIssues(input([issue({ key: "x", file: "src/other.ts" })]));
    expect(out.selected).toEqual([]);
    expect(out.skipped).toEqual([{ issueKeys: ["x"], reason: "not in changed files", details: [{ key: "x", rule: "js:S1", file: "src/other.ts", line: 10 }] }]);
  });

  it("fills ids, lines and risk", () => {
    const i = issue({ key: "k", severity: "CRITICAL", line: 7 });
    const [s] = rankIssues(input([i])).selected;
    expect(s).toMatchObject({ findingId: findingId(i), file: "src/a.ts", lines: [7, 7], rule: "js:S1", risk: "high" });
    const risks = (["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"] as const).map(
      (severity) => rankIssues(input([issue({ key: "k", severity })])).selected[0]!.risk,
    );
    expect(risks).toEqual(["high", "high", "medium", "low", "low"]);
  });

  it("is deterministic", () => {
    const i = input([issue({ key: "1" }), issue({ key: "2", line: 3 })]);
    expect(rankIssues(i)).toEqual(rankIssues(i));
  });
});

describe("runAuditor", () => {
  const issues = [issue({ key: "K1" }), issue({ key: "K2", line: 30, severity: "BLOCKER" })];
  const valid = (over: object = {}) =>
    JSON.stringify({
      selected: [
        {
          findingId: findingId(issues[0]!),
          issueKeys: ["K1"],
          file: "src/a.ts",
          lines: [10, 12],
          rule: "js:S1",
          why: "w",
          fixHint: "h",
          risk: "low",
          ...over,
        },
      ],
      skipped: [{ issueKeys: ["K2"], reason: "too big" }],
    });

  it("uses valid model output", async () => {
    const m = model(valid());
    const res = await runAuditor(input(issues), m);
    expect(res.source).toBe("model");
    expect(res.output.selected).toHaveLength(1);
    expect(res.output.selected[0]!.lines).toEqual([10, 12]);
    expect(res.output.skipped).toEqual([{ issueKeys: ["K2"], reason: "too big", details: [{ key: "K2", rule: "js:S1", file: "src/a.ts", line: 30 }] }]);
    expect(m.calls).toBe(1);
  });

  it("accepts a fenced JSON reply and caps at maxFindings", async () => {
    const two = JSON.parse(valid()) as { selected: object[]; skipped: object[] };
    two.selected.push({ ...two.selected[0]!, findingId: findingId(issues[1]!), issueKeys: ["K2"] });
    const res = await runAuditor(input(issues, 1), model("```json\n" + JSON.stringify(two) + "\n```"));
    expect(res.source).toBe("model");
    expect(res.output.selected).toHaveLength(1);
  });

  it("falls back on invalid JSON", async () => {
    const res = await runAuditor(input(issues), model("not json"));
    expect(res.source).toBe("fallback");
    expect(res.fallbackReason).toMatch(/invalid model output/);
    expect(res.output).toEqual(rankIssues(input(issues)));
  });

  it("falls back on an unknown issue key", async () => {
    const res = await runAuditor(input(issues), model(valid({ issueKeys: ["NOPE"] })));
    expect(res.source).toBe("fallback");
  });

  it("falls back on an unknown findingId, a file outside changedFiles and a bad risk", async () => {
    for (const over of [{ findingId: "f-0000000000" }, { file: "src/zzz.ts" }, { risk: "huge" }, { lines: [1] }]) {
      expect((await runAuditor(input(issues), model(valid(over)))).source).toBe("fallback");
    }
  });

  it("falls back when the model throws", async () => {
    const res = await runAuditor(input(issues), model(new Error("boom")));
    expect(res.source).toBe("fallback");
    expect(res.fallbackReason).toMatch(/boom/);
  });

  it("falls back with a budget reason when the budget blocks", async () => {
    tmpDir();
    writeAtomic(budgetFile(), JSON.stringify({ inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 10 }));
    const raw = scriptedModel({
      id: "na-haiku",
      turns: [valid()],
      billing: "paid",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 100 },
    });
    const { providers } = createBudget([raw]);
    const res = await runAuditor(input(issues), providers[0]!);
    expect(res.source).toBe("fallback");
    expect(res.fallbackReason).toBe("budget exceeded");
    expect(raw.calls).toBe(0);
  });
});

describe("parseJson", () => {
  it("strips a code fence, with or without json, and plain text", () => {
    expect(parseJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJson('```JSON {"a":2} ```')).toEqual({ a: 2 });
    expect(parseJson('```\n[1]\n```')).toEqual([1]);
    expect(parseJson('  {"a":3}  ')).toEqual({ a: 3 });
  });

  it("stays fast on long whitespace without a closing fence", () => {
    const t0 = performance.now();
    expect(() => parseJson("```json" + " ".repeat(50_000) + "x" + " ".repeat(50_000))).toThrow();
    expect(() => parseJson("{" + " ".repeat(50_000) + "x" + " ".repeat(50_000))).toThrow();
    expect(parseJson("```" + " ".repeat(50_000) + "1" + " ".repeat(50_000) + "```")).toBe(1);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("source", () => {
  it("prefers new-code over touched-file over backlog at equal risk, and carries source", () => {
    const out = rankIssues(input([
      issue({ key: "C", file: "src/a.ts", source: "backlog" }),
      issue({ key: "B", file: "src/a.ts", source: "touched-file backlog" }),
      issue({ key: "A", file: "src/b.ts", source: "new-code" }),
    ]));
    expect(out.selected.map((s) => [s.issueKeys[0], s.source])).toEqual([["A", "new-code"], ["B", "touched-file backlog"], ["C", "backlog"]]);
  });

  it("still ranks higher risk first and sends source to the model", async () => {
    const out = rankIssues(input([issue({ key: "L", source: "new-code", severity: "MINOR" }), issue({ key: "H", source: "backlog", severity: "BLOCKER" })]));
    expect(out.selected[0]!.issueKeys).toEqual(["H"]);
    let sent = "";
    const spy = { id: "na-haiku", generate: async (r: any) => { sent = r.messages[1].content; throw new Error("stop"); } };
    await runAuditor(input([issue({ key: "L", source: "backlog" })]), spy as any);
    expect(sent).toContain('"source":"backlog"');
  });

  it("takes the source of a model pick from the input issue", async () => {
    const i = issue({ key: "X", source: "backlog" });
    const pick = { findingId: findingId(i), issueKeys: ["X"], file: "src/a.ts", lines: [1, 1], rule: "js:S1", why: "w", fixHint: "h", risk: "low", source: "new-code" };
    const r = await runAuditor(input([i]), model(JSON.stringify({ selected: [pick], skipped: [] })));
    expect(r.source).toBe("model");
    expect(r.output.selected[0]!.source).toBe("backlog");
  });
});
