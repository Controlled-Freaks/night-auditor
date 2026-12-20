import { requireEnv } from "../runtime/env.js";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  file: string;
  startLine?: number;
  endLine?: number;
  message: string;
}

export interface GateCondition {
  status: string;
  metricKey: string;
  comparator: string;
  errorThreshold: string;
  actualValue: string;
}

export interface PrGate {
  status: "OK" | "ERROR" | "WARN" | "NONE";
  conditions: GateCondition[];
}

export interface PrAnalysis {
  status: string;
  analyzedSha?: string;
  analysisDate?: string;
}

export interface SonarOpts {
  token?: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface PrArgs {
  project: string;
  pullRequest: string;
}

const PAGE_SIZE = 500;
const MAX_PAGES = 20;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function sonarClient(opts: SonarOpts = {}) {
  const doFetch = opts.fetch ?? fetch;
  const baseUrl = opts.baseUrl ?? "https://sonarcloud.io";
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;

  async function get<T>(path: string, params: Record<string, string>): Promise<T> {
    const token = opts.token ?? requireEnv("SONAR_TOKEN");
    const res = await doFetch(`${baseUrl}${path}?${new URLSearchParams(params)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      const msgs = ((body?.errors ?? []) as { msg?: string }[]).map((e) => e.msg).filter(Boolean).join("; ");
      throw new Error(`Sonar GET ${path} failed: HTTP ${res.status}${msgs ? ` - ${msgs}` : ""}`);
    }
    return body as T;
  }

  async function listNewIssues(a: PrArgs & { organization?: string }): Promise<SonarIssue[]> {
    const out: SonarIssue[] = [];
    for (let p = 1; p <= MAX_PAGES; p++) {
      const params: Record<string, string> = {
        componentKeys: a.project,
        pullRequest: a.pullRequest,
        resolved: "false",
        ps: String(PAGE_SIZE),
        p: String(p),
      };
      if (a.organization) params.organization = a.organization;
      const page = await get<any>("/api/issues/search", params);
      const issues: any[] = page.issues ?? [];
      const paths = new Map<string, string>();
      for (const c of page.components ?? []) if (c.path) paths.set(c.key, c.path);
      for (const i of issues) {
        const startLine: number | undefined = i.textRange?.startLine ?? i.line;
        out.push({
          key: i.key,
          rule: i.rule,
          severity: i.severity,
          type: i.type,
          file: paths.get(i.component) ?? String(i.component).replace(`${a.project}:`, ""),
          startLine,
          endLine: i.textRange?.endLine ?? startLine,
          message: i.message,
        });
      }
      if (issues.length === 0 || p * PAGE_SIZE >= (page.paging?.total ?? 0)) break;
    }
    return out;
  }

  async function prGate(a: PrArgs): Promise<PrGate> {
    const r = await get<any>("/api/qualitygates/project_status", {
      projectKey: a.project,
      pullRequest: a.pullRequest,
    });
    const s = r.projectStatus ?? {};
    const conditions: GateCondition[] = (s.conditions ?? []).map((c: any) => ({
      status: c.status,
      metricKey: c.metricKey,
      comparator: c.comparator,
      errorThreshold: c.errorThreshold,
      actualValue: c.actualValue,
    }));
    return { status: s.status ?? "NONE", conditions };
  }

  async function prAnalysis(a: PrArgs): Promise<PrAnalysis> {
    const r = await get<any>("/api/project_pull_requests/list", { project: a.project });
    const item = (r.pullRequests ?? []).find((x: any) => x.key === a.pullRequest);
    if (!item) return { status: "NOT_FOUND" };
    return {
      status: item.status?.qualityGateStatus,
      analyzedSha: item.commit?.sha,
      analysisDate: item.analysisDate,
    };
  }

  async function waitForPrAnalysis(
    a: PrArgs & { headSha: string; timeoutMs?: number; pollMs?: number },
  ): Promise<PrAnalysis> {
    const timeoutMs = a.timeoutMs ?? 20 * 60_000;
    const pollMs = a.pollMs ?? 30_000;
    const start = now();
    for (;;) {
      const r = await prAnalysis(a);
      if (r.analyzedSha === a.headSha) return r;
      if (now() - start >= timeoutMs) {
        throw new Error(
          `timed out waiting for Sonar analysis of PR ${a.pullRequest} at ${a.headSha} (last analyzedSha: ${r.analyzedSha ?? "none"})`,
        );
      }
      await sleep(pollMs);
    }
  }

  async function newCodeMeasures(
    a: PrArgs & { metricKeys?: string[] },
  ): Promise<Record<string, number | undefined>> {
    const keys = a.metricKeys ?? ["new_coverage", "new_duplicated_lines_density", "new_violations"];
    const r = await get<any>("/api/measures/component", {
      component: a.project,
      pullRequest: a.pullRequest,
      metricKeys: keys.join(","),
    });
    const out: Record<string, number | undefined> = {};
    for (const k of keys) out[k] = undefined;
    for (const m of r.component?.measures ?? []) {
      const n = Number(m.value ?? m.periods?.[0]?.value ?? m.period?.value);
      out[m.metric] = Number.isNaN(n) ? undefined : n;
    }
    return out;
  }

  return { listNewIssues, prGate, prAnalysis, waitForPrAnalysis, newCodeMeasures };
}

let defaultClient: ReturnType<typeof sonarClient> | undefined;
const dflt = () => (defaultClient ??= sonarClient());

export const listNewIssues = (a: Parameters<ReturnType<typeof sonarClient>["listNewIssues"]>[0]) =>
  dflt().listNewIssues(a);
export const prGate = (a: Parameters<ReturnType<typeof sonarClient>["prGate"]>[0]) => dflt().prGate(a);
export const prAnalysis = (a: Parameters<ReturnType<typeof sonarClient>["prAnalysis"]>[0]) =>
  dflt().prAnalysis(a);
export const waitForPrAnalysis = (a: Parameters<ReturnType<typeof sonarClient>["waitForPrAnalysis"]>[0]) =>
  dflt().waitForPrAnalysis(a);
export const newCodeMeasures = (a: Parameters<ReturnType<typeof sonarClient>["newCodeMeasures"]>[0]) =>
  dflt().newCodeMeasures(a);
