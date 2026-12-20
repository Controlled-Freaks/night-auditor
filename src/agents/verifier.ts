import type { AgentSpec, ModelProvider } from "@future-agi/omega-core";
import { parseJson, textOf, type SelectedFinding } from "./auditor.js";

// No field for Tirion reasoning exists on purpose: the verifier only sees these.
export interface VerifierInput {
  finding: SelectedFinding;
  diff: string;
  claim: string;
  checks: {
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

export function changedLineCount(diff: string): number {
  let n = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") || line.startsWith("-")) n++;
  }
  return n;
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

const FILE_RE = /(?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|svelte|css|html|ya?ml)\b/g;

// Files named in the claim that are absent from the diff file headers.
export function claimMismatches(diff: string, claim: string): string[] {
  const inDiff = diffFiles(diff);
  const named = [...new Set(claim.match(FILE_RE) ?? [])];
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
  else if (changedLineCount(input.diff) > MAX_CHANGED_LINES) reasons.push(`diff over ${MAX_CHANGED_LINES} changed lines`);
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
