import { isTestFile } from "../tools/checks.js";
import { isSpentIssue, type Memory } from "../tools/memory.js";
import type { IssueSource, SonarIssue } from "../tools/sonar.js";
import type { SonarApi } from "./deps.js";

export const CAND_CAP = 40;
export const DEFAULT_EXCLUDE_RULES = ["typescript:S2699", "css:S4670", "Web:InputWithoutLabelCheck"];
const BACKLOG_SEVERITIES = ["BLOCKER", "CRITICAL", "MAJOR"];
const WEIGHT: Record<string, number> = { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 };

export interface TierArgs {
  sonar: SonarApi;
  project: string;
  pullRequest: string;
  organization?: string;
  changedFiles: string[];
  memory: Memory;
  excludeRules?: string[];
}

export interface TierResult {
  tier: 0 | 1 | 2 | 3;
  issues: SonarIssue[];
  newIssues: number;
  newLines?: number;
}

// BUG first, then severity, then a stable file and line order.
const order = (a: SonarIssue, b: SonarIssue): number =>
  Number(b.type === "BUG") - Number(a.type === "BUG") ||
  (WEIGHT[b.severity] ?? 0) - (WEIGHT[a.severity] ?? 0) ||
  a.file.localeCompare(b.file) ||
  (a.startLine ?? 0) - (b.startLine ?? 0) ||
  a.key.localeCompare(b.key);

const tag = (xs: SonarIssue[], source: IssueSource): SonarIssue[] => xs.map((x) => ({ ...x, source }));

// Tier 1 new code, tier 2 backlog in touched source files, tier 3 top backlog; the first non-empty tier wins.
export async function fetchTiered(a: TierArgs): Promise<TierResult> {
  const fresh = (xs: SonarIssue[]): SonarIssue[] => xs.filter((x) => !isSpentIssue(a.memory, x.key));
  const done = (xs: SonarIssue[]) => xs.sort(order).slice(0, CAND_CAP);
  const org = a.organization ? { organization: a.organization } : {};

  const raw = await a.sonar.listNewIssues({ project: a.project, pullRequest: a.pullRequest, ...org });
  let newLines: number | undefined;
  try {
    newLines = (await a.sonar.newCodeMeasures({ project: a.project, pullRequest: a.pullRequest, metricKeys: ["new_lines"] })).new_lines;
  } catch {
    newLines = undefined;
  }
  const base = { newIssues: raw.length, ...(newLines === undefined ? {} : { newLines }) };

  const t1 = fresh(raw);
  if (t1.length > 0) return { tier: 1, issues: done(tag(t1, "new-code")), ...base };

  const files = a.changedFiles.filter((f) => /^packages\/[^/]+\/src\//.test(f) && !isTestFile(f));
  if (files.length > 0) {
    const t2 = fresh(await a.sonar.listBranchIssues({ project: a.project, files, maxResults: 500, ...org }));
    if (t2.length > 0) return { tier: 2, issues: done(tag(t2, "touched-file backlog")), ...base };
  }

  const skip = new Set(a.excludeRules ?? DEFAULT_EXCLUDE_RULES);
  const all = await a.sonar.listBranchIssues({ project: a.project, severities: BACKLOG_SEVERITIES, maxResults: 500, ...org });
  const t3 = fresh(all).filter((x) => x.file.startsWith("packages/svelte/src/") && !isTestFile(x.file) && !skip.has(x.rule));
  if (t3.length > 0) return { tier: 3, issues: done(tag(t3, "backlog")), ...base };
  return { tier: 0, issues: [], ...base };
}
