import type { AgentSpec, ModelProvider } from "@future-agi/omega-core";
import { isBudgetExceeded } from "../runtime/budget.js";
import type { NightLedger, Prose, ProseSection } from "../tools/report.js";
import { parseJson, textOf } from "./auditor.js";

export interface Fact {
  id: string;
  text: string;
}

export interface ReporterResult {
  prose: Prose;
  source: "model" | "fallback";
  fallbackReason?: string;
}

const EM_DASH = "\u2014";
const plain = (s: string): string => s.split(EM_DASH).join("-");

// Omega-compatible agent definition; the model id is the provider id.
export const reporterAgent: AgentSpec = {
  id: "reporter",
  name: "reporter",
  model: "na-haiku",
  instructions: [
    "You are the reporter. You get a list of facts, each with an id.",
    'Write short prose sections named "summary", "needsYou" and "refused" from the given facts only.',
    "Every sentence must end with a fact reference in square brackets like [merged:f-abc]. Never state anything the facts do not say.",
    'Reply with JSON only: {"sections":[{"name":string,"sentences":[{"text":string,"factIds":[string]}]}]}.',
  ].join("\n"),
};

// Deterministic facts derived from the ledger.
export function facts(l: NightLedger): Fact[] {
  const n = (s: string): number => l.findings.filter((f) => f.status === s).length;
  const out: Fact[] = [
    {
      id: "F1",
      text: `Selected ${l.selected.length}, merged ${n("merged")}, refused ${n("refused")}, needs you ${n("needs_you")}, pending ${n("pending")}, skipped ${l.skipped.length}.`,
    },
  ];
  for (const f of l.findings) {
    const rule = l.selected.find((s) => s.findingId === f.findingId)?.rule ?? f.findingId;
    if (f.status === "merged") out.push({ id: `merged:${f.findingId}`, text: `Finding ${f.findingId} (${rule}) was merged.` });
    if (f.status === "refused") out.push({ id: `refused:${f.findingId}`, text: `Finding ${f.findingId} (${rule}) was refused: ${f.reason ?? f.verifier?.reasons[0] ?? "no reason recorded"}.` });
    if (f.status === "needs_you") out.push({ id: `needs_you:${f.findingId}`, text: `Finding ${f.findingId} (${rule}) needs you: ${f.reason ?? "no reason recorded"}.` });
    for (const g of f.gates) out.push({ id: `gate:${f.findingId}:${g.attempt}`, text: `Gate for ${f.findingId} attempt ${g.attempt} was ${g.status}.` });
  }
  l.skipped.forEach((s, i) => out.push({ id: `skipped:${i}`, text: `Skipped ${s.issueKeys.join(", ")}: ${s.reason}.` }));
  out.push({
    id: "cost",
    text: `Cost was $${l.cost.omegaUsd.toFixed(2)} Omega plus $${l.cost.tirionUsd.toFixed(2)} Tirion of a $${l.cost.capUsd.toFixed(2)} cap.`,
  });
  (l.crashes ?? []).forEach((c, i) => out.push({ id: `crash:${i}`, text: `The run was cut at ${c.at} and resumed at ${c.resumedAt} from step ${c.step}.` }));
  return out.map((f) => ({ id: f.id, text: plain(f.text) }));
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Claims without evidence are dropped, not softened. Throws only on a wrong shape.
export function validateProse(output: unknown, known: Fact[]): Prose {
  if (!isObj(output) || !Array.isArray(output.sections)) throw new Error("bad shape");
  const ids = new Set(known.map((f) => f.id));
  const sections: ProseSection[] = [];
  for (const s of output.sections as unknown[]) {
    if (!isObj(s) || typeof s.name !== "string" || !Array.isArray(s.sentences)) throw new Error("bad section");
    const sentences = [];
    for (const x of s.sentences as unknown[]) {
      if (!isObj(x) || typeof x.text !== "string" || !Array.isArray(x.factIds)) continue;
      const factIds = x.factIds;
      if (factIds.length === 0 || !factIds.every((id) => typeof id === "string" && ids.has(id))) continue;
      if (x.text.includes(EM_DASH)) continue;
      sentences.push({ text: x.text, factIds: factIds as string[] });
    }
    if (sentences.length > 0) sections.push({ name: s.name, sentences });
  }
  return { sections };
}

// No model: one sentence per fact, each citing it.
export function templateProse(l: NightLedger): Prose {
  const all = facts(l);
  const pick = (prefix: string): Fact[] => all.filter((f) => f.id.startsWith(prefix));
  const cite = (f: Fact) => ({ text: `${f.text} [${f.id}]`, factIds: [f.id] });
  const summary = [all[0]!, ...all.filter((f) => f.id === "cost" || f.id.startsWith("crash:") || f.id.startsWith("merged:"))];
  const needs = pick("needs_you:");
  const ref = [...pick("refused:"), ...pick("skipped:")];
  return {
    sections: [
      { name: "summary", sentences: summary.map(cite) },
      { name: "needsYou", sentences: needs.length > 0 ? needs.map(cite) : [{ text: "Nothing needs you. [F1]", factIds: ["F1"] }] },
      { name: "refused", sentences: ref.length > 0 ? ref.map(cite) : [{ text: "Nothing was refused or skipped. [F1]", factIds: ["F1"] }] },
    ],
  };
}

export async function runReporter(l: NightLedger, provider: ModelProvider): Promise<ReporterResult> {
  const known = facts(l);
  try {
    const res = await provider.generate({
      agent: reporterAgent,
      messages: [
        { role: "system", content: reporterAgent.instructions },
        { role: "user", content: JSON.stringify({ facts: known }) },
      ],
      tools: [],
      modalities: ["text"],
    });
    const prose = validateProse(parseJson(textOf(res.content)), known);
    if (prose.sections.length === 0) throw new Error("no supported sentences");
    return { prose, source: "model" };
  } catch (err) {
    const fallbackReason = isBudgetExceeded(err) ? "budget exceeded" : `invalid model output: ${(err as Error).message}`;
    return { prose: templateProse(l), source: "fallback", fallbackReason };
  }
}
