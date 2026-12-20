import type { AgentSpec, ModelProvider } from "@future-agi/omega-core";
import { isTestFile } from "../tools/checks.js";
import { parseJson, textOf, type SelectedFinding } from "./auditor.js";

// No field for Tirion reasoning exists on purpose: the verifier only sees these.
export interface DiffLines {
  source: number;
  test: number;
  diffCap: number;
  testDiffCap: number;
}

export interface VerifierInput {
  finding: SelectedFinding;
  diff: string;
  claim: string;
  checks: {
    // Changed-line split and the caps it is judged against; counted from the diff when absent.
    diffLines?: DiffLines;
    testsPassed: boolean;
    testSummary: string;
    reruns?: { runs: number; failures: number; flaky: boolean };
    mutation?: { killed: number; survived: number; noCoverage: number; timeout: number; score: number | null };
    // Mutation numbers before the test-writing step, when it ran.
    mutationBefore?: { killed: number; survived: number; noCoverage: number; timeout: number; score: number | null };
  };
}

export interface VerifierOutput {
  verdict: "pass" | "reject";
  reasons: string[];
  claimMismatches: string[];
}

export const MAX_CHANGED_LINES = 50;
export const MAX_TEST_CHANGED_LINES = 150;

// Omega-compatible agent definition; read-only, no tools.
export const verifierAgent: AgentSpec = {
  id: "verifier",
  name: "verifier",
  model: "na-opus",
  instructions: [
    "You are the verifier. Be adversarial: find what the fixer missed.",
    "Check that the diff matches the claim and the finding, that the tests are meaningful, and that nothing unrelated changed.",
    "You have no tools and cannot change anything.",
    'Reply with JSON only: {"verdict":"pass|reject","reasons":[string],"claimMismatches":[string]}.',
  ].join("\n"),
};

// Changed lines of a unified diff, split into non-test and test files.
export function splitChangedLines(diff: string): { source: number; test: number } {
  let source = 0, test = 0;
  let inTest = false;
  for (const line of diff.split("\n")) {
    const h = /^diff --git a\/\S+ b\/(\S+)/.exec(line);
    if (h) inTest = isTestFile(h[1]!);
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") || line.startsWith("-")) inTest ? test++ : source++;
  }
  return { source, test };
}

// Reject reasons for each cap that was hit, with the count and the cap.
export function diffCapReasons(d: DiffLines): string[] {
  const out: string[] = [];
  if (d.source > d.diffCap) out.push(`non-test diff over ${d.diffCap} changed lines (${d.source} changed)`);
  if (d.test > d.testDiffCap) out.push(`test diff over ${d.testDiffCap} changed lines (${d.test} changed)`);
  return out;
}

function diffFiles(diff: string): string[] {
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    const m = /^(?:\+\+\+|---) (?:[ab]\/)?(\S+)/.exec(line) ?? /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
    if (m && m[1] !== "/dev/null") files.add(m[1]!);
    if (m?.[2]) files.add(m[2]);
  }
  return [...files];
}

const FILE_EXTS = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "svelte", "css", "html", "yml", "yaml"]);

// Words that look like a path with a known extension.
function filesNamed(claim: string): string[] {
  const out: string[] = [];
  for (const word of claim.split(/[^\w./-]+/)) {
    let end = word.length;
    while (end > 0 && "./-".includes(word.charAt(end - 1))) end--;
    let start = 0;
    while (start < end && word.charAt(start) === "/") start++;
    const file = word.slice(start, end);
    const dot = file.lastIndexOf(".");
    if (dot > 0 && FILE_EXTS.has(file.slice(dot + 1))) out.push(file);
  }
  return out;
}

// Files named in the claim that are absent from the diff file headers.
export function claimMismatches(diff: string, claim: string): string[] {
  const inDiff = diffFiles(diff);
  const named = [...new Set(filesNamed(claim))];
  return named
    .filter((f) => !inDiff.some((d) => d === f || d.endsWith(`/${f}`) || f.endsWith(`/${d}`)))
    .map((f) => `claim names ${f} but the diff does not touch it`);
}

// Surviving mutants never reject on their own; they only show up in the reasons.
function survivorNote({ mutation: m }: VerifierInput["checks"]): string | null {
  const left = m ? m.survived + m.noCoverage : 0;
  return m && left > 0 ? `${left} mutants survived or uncovered (score ${m.score ?? "n/a"})` : null;
}

// Deterministic checks; a reject result, or null when the model should look.
export function preCheck(input: VerifierInput): VerifierOutput | null {
  const reasons: string[] = [];
  if (input.diff.trim() === "") reasons.push("empty diff");
  else reasons.push(...diffCapReasons(input.checks.diffLines ?? { ...splitChangedLines(input.diff), diffCap: MAX_CHANGED_LINES, testDiffCap: MAX_TEST_CHANGED_LINES }));
  if (!input.checks.testsPassed) reasons.push("tests failed");
  const { reruns } = input.checks;
  if (reruns?.flaky) reasons.push(`flaky: ${reruns.failures} of ${reruns.runs} reruns failed`);
  if (reasons.length === 0) return null;
  const note = survivorNote(input.checks);
  if (note) reasons.push(note);
  return { verdict: "reject", reasons, claimMismatches: claimMismatches(input.diff, input.claim) };
}

export function validateVerifierOutput(raw: unknown): VerifierOutput {
  const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
  if (typeof raw !== "object" || raw === null) throw new Error("bad shape");
  const o = raw as Record<string, unknown>;
  if (o.verdict !== "pass" && o.verdict !== "reject") throw new Error("bad verdict");
  if (!strs(o.reasons) || !strs(o.claimMismatches)) throw new Error("bad lists");
  return { verdict: o.verdict, reasons: o.reasons, claimMismatches: o.claimMismatches };
}

function prompt(input: VerifierInput): string {
  const { finding, diff, claim, checks } = input;
  return JSON.stringify({ finding, diff, claim, checks });
}

export async function runVerifier(input: VerifierInput, provider: ModelProvider): Promise<VerifierOutput> {
  const pre = preCheck(input);
  if (pre) return pre;
  try {
    const res = await provider.generate({
      agent: verifierAgent,
      messages: [
        { role: "system", content: verifierAgent.instructions },
        { role: "user", content: prompt(input) },
      ],
      tools: [],
      modalities: ["text"],
    });
    const out = validateVerifierOutput(parseJson(textOf(res.content)));
    const extra = claimMismatches(input.diff, input.claim).filter((m) => !out.claimMismatches.includes(m));
    const note = survivorNote(input.checks);
    return { ...out, reasons: note ? [...out.reasons, note] : out.reasons, claimMismatches: [...out.claimMismatches, ...extra] };
  } catch {
    // Fail closed: never pass by default.
    return { verdict: "reject", reasons: ["verifier output invalid"], claimMismatches: [] };
  }
}
