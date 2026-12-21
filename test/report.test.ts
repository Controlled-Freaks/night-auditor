import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { duration, escapeHtml, loadLedger, renderReport, summaryLine, writeReport, type NightLedger } from "../src/tools/report.js";
import { writeAtomic, runsDir } from "../src/runtime/fsx.js";
import sample from "./fixtures/ledger-sample.json" with { type: "json" };
import { tmpDir } from "./helpers.js";

const base = (): NightLedger => structuredClone(sample) as NightLedger;

const merged = (l: NightLedger): NightLedger => ({ ...l, findings: l.findings.filter((f) => f.status === "merged"), crashes: [] });

describe("renderReport", () => {
  const html = renderReport(base());

  it("has the sections in order", () => {
    const ids = ["header", "needs-you", "reconciled", "refused", "gate-history", "numbers", "footer"];
    const pos = ids.map((id) => html.indexOf(`id="${id}"`));
    expect(pos.every((p) => p >= 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });

  it("shows header facts, cost and duration", () => {
    expect(html).toContain("Night audit for 2026-12-20");
    expect(html).toContain("n-2026-12-20");
    expect(html).toContain("8h 30m");
    expect(html).toContain("Omega $0.42 + Tirion $3.10 = $3.52 of $10.00 cap");
    expect(html).toContain('name="viewport"');
  });

  it("covers verdict variants", () => {
    const l = base();
    expect(renderReport(merged(l))).toContain("Books balanced.");
    expect(renderReport(l)).toContain("1 discrepancy needs the manager.");
    const two = { ...l, findings: [...l.findings, { ...l.findings[2]!, findingId: "f-needs00002" }] };
    expect(renderReport(two)).toContain("2 discrepancies need the manager.");
    expect(renderReport({ ...l, selected: [], skipped: [], findings: [] })).toContain("Quiet night. Nothing to reconcile.");
  });

  it("limits needs you to 3 and says nothing needs you when empty", () => {
    const l = base();
    const nf = (i: number) => ({ ...l.findings[2]!, findingId: `f-n${i}`, reason: `reason ${i}` });
    const many = renderReport({ ...l, findings: [nf(1), nf(2), nf(3), nf(4), nf(5)] });
    expect(many).toContain("and 2 more");
    expect(many).not.toContain("reason 4");
    expect(renderReport(merged(l))).toContain("Nothing needs you.");
  });

  it("escapes ledger text and refuses non-http links", () => {
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain('href="javascript');
    expect(html).toContain("javascript:alert(1)");
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });

  it("has no external assets or scripts", () => {
    expect(html).not.toMatch(/\bsrc=/i);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link/i);
    expect(html).not.toMatch(/url\(/i);
  });

  it("has the revert command, reconciled evidence and gate history", () => {
    expect(html).toContain("<code>git revert -m 1 abc1234def5678</code>");
    expect(renderReport({ ...base(), bundleMergeSha: undefined })).not.toContain("git revert");
    expect(html).toContain("js:S1481");
    expect(html).toContain("src/a.ts:10-12");
    expect(html).toContain("tests 12/12 passed, 2 added");
    expect(html).toContain("mutants killed 3/4");
    expect(html).toContain("reruns 50/50 green");
    expect(html).toContain("blocked, then fixed and merged");
    expect(html).toContain("blocked, refix still red, needs you");
    expect(html).not.toContain("No gate blocked");
    expect(html).toContain("verifier reject");
  });

  it("states honest numbers, crash and sign-off", () => {
    expect(html).toContain("deterministic fallback");
    expect(html).toContain("Power cut at 03:12. Picked up from step findings at 03:13. Nothing charged twice.");
    expect(html).toContain("Cost per merged finding: $3.52");
    expect(html).toContain("Night auditor off shift 05:30.");
    expect(html).toContain("runs/n-2026-12-20/night-shift.log");
    expect(renderReport(base(), { logPath: "x/y.log" })).toContain("x/y.log");
  });

  it("shows the preflight table and the before and after mutants", () => {
    const l = base();
    l.preflight = [{ name: "jq", ok: true, detail: "jq-1.7" }, { name: "SONAR_TOKEN", ok: false, detail: "not set" }];
    l.findings[0]!.mutation = { killed: 3, total: 4, before: { killed: 1, total: 4 }, after: { killed: 3, total: 4 } };
    l.findings[0]!.testStep = "test step added a test";
    const out = renderReport(l);
    expect(out).toContain("<tr><td>jq</td><td>ok</td><td>jq-1.7</td></tr>");
    expect(out).toContain("<tr><td>SONAR_TOKEN</td><td>MISSING</td><td>not set</td></tr>");
    expect(out.indexOf("Preflight")).toBeGreaterThan(out.indexOf("Honest numbers"));
    expect(out).toContain("mutants killed 3/4 (before tests 1/4)");
    expect(html).not.toContain("Preflight");
  });

  it("renders notes as one list with fact ids only in data-facts", () => {
    const prose = {
      sections: [
        { name: "summary", sentences: [{ text: "One merged. [F1]", factIds: ["F1", "cost"] }] },
        { name: "refused", sentences: [{ text: "Two skipped.", factIds: ["skipped:0"] }] },
      ],
    };
    const out = renderReport(base(), { prose, effectsCount: 4, now: "2026-12-21T06:00:00Z" });
    expect(out).toContain('id="notes"');
    expect(out).toContain('<p data-facts="F1 cost">One merged.</p>');
    expect(out).toContain('<p data-facts="skipped:0">Two skipped.</p>');
    expect(out).not.toContain("[F1]");
    expect(out).not.toContain("<h3>summary</h3>");
    expect(out).not.toContain("<h3>refused</h3>");
    expect(out.indexOf('id="notes"')).toBeGreaterThan(out.indexOf('id="header"'));
    expect(out.indexOf('id="notes"')).toBeLessThan(out.indexOf('id="needs-you"'));
    expect(out).toContain("Effects recorded: 4");
  });

  it("handles a night in progress", () => {
    const l = { ...base(), endedAt: undefined };
    expect(duration(l)).toBe("in progress");
    expect(renderReport(l)).toContain("in progress");
  });
});

describe("gate issues, mutation, tests, skipped and preflight", () => {
  it("lists every finding with an ERROR gate and its issues", () => {
    const l = base();
    l.findings[2]!.gates[0]!.issues = [{ rule: "js:S1", file: "src/c.ts", line: 7, message: "bad <thing>" }];
    const out = renderReport(l);
    expect(out).toContain("f-merged0001: blocked, then fixed and merged");
    expect(out).toContain("f-needs00001: blocked, refix still red, needs you");
    expect(out).toContain("<li>src/c.ts:7 js:S1 bad &lt;thing&gt;</li>");
    expect(out).not.toContain("f-refused001: blocked");
    const none = renderReport({ ...l, findings: [l.findings[1]!] });
    expect(none).toContain("No gate blocked a fix tonight.");
  });

  it("says no mutants when the total is 0", () => {
    const l = base();
    l.findings[0]!.mutation = { killed: 0, total: 0 };
    const out = renderReport(l);
    expect(out).toContain("no mutants on the changed lines");
    expect(out).not.toContain("mutants killed 0/0");
  });

  it("prints passed, skipped and failed tests, and still renders old ledgers", () => {
    const l = base();
    l.findings[0]!.tests = { passed: 9, total: 12, added: 2, skipped: 2, failed: 1 };
    expect(renderReport(l)).toContain("tests 9 passed, 2 skipped, 1 failed, 2 added");
    expect(renderReport(base())).toContain("tests 12/12 passed, 2 added");
  });

  it("renders skipped issues as rule file:lines and falls back to a count", () => {
    const l = base();
    const d = (key: string, line: number, rule = "js:S1", file = "src/a.ts") => ({ key, rule, file, line });
    l.skipped = [
      { issueKeys: ["AaKSa94fi3wRhyAglj_j"], reason: "ranked below the maxFindings cap", details: [d("AaKSa94fi3wRhyAglj_j", 4)] },
      { issueKeys: ["Bb"], reason: "ranked below the maxFindings cap", details: [d("Bb", 9)] },
      { issueKeys: ["Cc"], reason: "ranked below the maxFindings cap", details: [d("Cc", 2, "js:S2", "src/b.ts")] },
    ];
    const out = renderReport(l);
    expect(out).toContain("Skipped js:S1 src/a.ts:4, 9; js:S2 src/b.ts:2: ranked below the maxFindings cap");
    expect(out).not.toContain("AaKSa94");
    const old = renderReport({ ...l, skipped: [{ issueKeys: ["RawKey1", "RawKey2"], reason: "not in changed files" }] });
    expect(old).toContain("Skipped 2 issues: not in changed files");
    expect(old).not.toContain("RawKey1");
  });

  it("shows the Vortex preflight row as optional", () => {
    const l = base();
    l.preflight = [{ name: "tirion vortex status", ok: false, detail: "exit 1" }];
    const out = renderReport(l);
    expect(out).toContain("<td>optional, not enabled</td>");
    expect(out).not.toContain("MISSING");
  });
});

describe("summaryLine", () => {
  it("is short and has the key facts", () => {
    const s = summaryLine(base(), "https://example.com/r.html");
    expect(s.length).toBeLessThan(600);
    expect(s).toContain("1 discrepancy needs the manager.");
    expect(s).toContain("Merged 1, needs you 1, refused 1.");
    expect(s).toContain("$3.52");
    expect(s).toContain("flaky test");
    expect(s).toContain("https://example.com/r.html");
  });

  it("stays under 600 chars with a huge reason", () => {
    const l = base();
    l.findings[2]!.reason = "x".repeat(2000);
    expect(summaryLine(l).length).toBeLessThan(600);
  });
});

describe("writeReport and loadLedger", () => {
  it("writes <day>.html in the out dir", () => {
    const dir = tmpDir();
    const path = writeReport(base(), join(dir, "reports"));
    expect(path).toBe(join(dir, "reports", "2026-12-20.html"));
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("Night audit for 2026-12-20");
  });

  it("loads the ledger from runs/<night>/ledger.json", () => {
    tmpDir();
    expect(loadLedger("n-2026-12-20")).toBeUndefined();
    writeAtomic(join(runsDir("n-2026-12-20"), "ledger.json"), JSON.stringify(base()));
    expect(loadLedger("n-2026-12-20")?.day).toBe("2026-12-20");
  });
});

describe("feed header and source", () => {
  it("states the tier that fed the night", () => {
    const l = base();
    const n = l.selected.length;
    const plain = (feed?: NightLedger["feed"]): string => renderReport({ ...l, feed }).replace(/&#39;/g, "'");
    expect(plain()).not.toContain("Yesterday's new code");
    const t2 = plain({ tier: 2, newIssues: 0, newLines: 1217 });
    expect(t2).toContain(`Yesterday's new code had 0 Sonar issues across 1217 new lines; tonight worked on ${n} older issues in files the day touched.`);
    expect(plain({ tier: 3, newIssues: 0 })).toContain(`Yesterday's new code had 0 Sonar issues; tonight worked on ${n} older issues from the main branch backlog.`);
    expect(plain({ tier: 1, newIssues: 4, newLines: 1 })).toContain("had 4 Sonar issues across 1 new line; tonight worked on");
    expect(plain({ tier: 0, newIssues: 0, newLines: 5 })).toContain("no open older issues were left");
  });

  it("shows the source on finding rows", () => {
    const l = base();
    const withSrc = { ...l, selected: l.selected.map((s) => ({ ...s, source: "touched-file backlog" as const })) };
    const html = renderReport(withSrc);
    expect(html.match(/source touched-file backlog/g)!.length).toBeGreaterThanOrEqual(3);
  });
});
