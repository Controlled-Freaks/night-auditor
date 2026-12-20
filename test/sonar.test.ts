import { afterEach, describe, expect, it, vi } from "vitest";
import { sonarClient } from "../src/tools/sonar.js";

const FILE = "core/src/main/java/org/apache/struts2/result/PostbackResult.java";
const issue = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  rule: "java:S1066",
  severity: "MAJOR",
  component: `apache_struts:${FILE}`,
  project: "apache_struts",
  line: 154,
  textRange: { startLine: 154, endLine: 155, startOffset: 16, endOffset: 18 },
  status: "OPEN",
  message: "Merge this if statement with the enclosing one.",
  type: "CODE_SMELL",
  impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "MEDIUM" }],
  ...extra,
});
const fileComp = { key: `apache_struts:${FILE}`, qualifier: "FIL", path: FILE };

type Handler = (url: URL, init: RequestInit) => { status?: number; body: unknown };

function fakeFetch(handler: Handler) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const { status = 200, body } = handler(url, init);
    return new Response(JSON.stringify(body), { status });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const pr = { project: "apache_struts", pullRequest: "2321" };

describe("sonar client", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("pages issues, normalizes, sends Bearer and only GET", async () => {
    // page size is 500, so a total of 600 forces a second page
    const big = fakeFetch((url) => {
      const p = Number(url.searchParams.get("p"));
      const total = 600;
      if (p === 1) return { body: { paging: { total }, issues: [issue("A"), issue("B", { component: "apache_struts:src/Other.java", line: undefined, textRange: undefined })], components: [fileComp] } };
      return { body: { paging: { total }, issues: [issue("C", { textRange: undefined })], components: [fileComp] } };
    });
    const c = sonarClient({ token: "tok", fetch: big.fn });
    const out = await c.listNewIssues(pr);
    expect(big.calls).toHaveLength(2);
    for (const call of big.calls) {
      expect(call.init.method).toBe("GET");
      expect((call.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      expect(call.url.pathname).toBe("/api/issues/search");
      expect(call.url.searchParams.get("ps")).toBe("500");
      expect(call.url.searchParams.get("resolved")).toBe("false");
      expect(call.url.searchParams.get("componentKeys")).toBe("apache_struts");
      expect(call.url.searchParams.get("pullRequest")).toBe("2321");
      expect(call.url.searchParams.has("inNewCodePeriod")).toBe(false);
      expect(call.url.searchParams.has("organization")).toBe(false);
    }
    expect(out).toEqual([
      {
        key: "A",
        rule: "java:S1066",
        severity: "MAJOR",
        type: "CODE_SMELL",
        file: FILE,
        startLine: 154,
        endLine: 155,
        message: "Merge this if statement with the enclosing one.",
      },
      {
        key: "B",
        rule: "java:S1066",
        severity: "MAJOR",
        type: "CODE_SMELL",
        file: "src/Other.java",
        startLine: undefined,
        endLine: undefined,
        message: "Merge this if statement with the enclosing one.",
      },
      expect.objectContaining({ key: "C", file: FILE, startLine: 154, endLine: 154 }),
    ]);
  });

  it("stops on an empty page and adds organization only when given", async () => {
    const f = fakeFetch(() => ({ body: { paging: { total: 4 }, issues: [], components: [] } }));
    const c = sonarClient({ token: "t", fetch: f.fn });
    expect(await c.listNewIssues({ ...pr, organization: "apache" })).toEqual([]);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url.searchParams.get("organization")).toBe("apache");
  });

  it("throws with status, path and server message on non-2xx", async () => {
    const f = fakeFetch(() => ({ status: 401, body: { errors: [{ msg: "Authentication is required" }] } }));
    const c = sonarClient({ token: "bad", fetch: f.fn });
    const err = await c.listNewIssues(pr).catch((e: Error) => e);
    expect((err as Error).message).toContain("401");
    expect((err as Error).message).toContain("/api/issues/search");
    expect((err as Error).message).toContain("Authentication is required");
  });

  it("reads the quality gate", async () => {
    const f = fakeFetch(() => ({
      body: {
        projectStatus: {
          status: "OK",
          conditions: [
            { status: "OK", metricKey: "new_coverage", comparator: "LT", periodIndex: 1, errorThreshold: "80", actualValue: "98.8" },
          ],
        },
      },
    }));
    const g = await sonarClient({ token: "t", fetch: f.fn }).prGate(pr);
    expect(f.calls[0]!.url.searchParams.get("projectKey")).toBe("apache_struts");
    expect(g).toEqual({
      status: "OK",
      conditions: [{ status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "98.8" }],
    });
  });

  const prList = (sha: string) => ({
    pullRequests: [
      { key: "2322", status: { qualityGateStatus: "OK" }, analysisDate: "2026-12-19T09:19:31+0000", commit: { sha: "bd31" } },
      { key: "2321", status: { qualityGateStatus: "ERROR" }, analysisDate: "2026-12-18T10:42:37+0000", commit: { sha } },
    ],
  });

  it("prAnalysis found and NOT_FOUND", async () => {
    const f = fakeFetch(() => ({ body: prList("1111") }));
    const c = sonarClient({ token: "t", fetch: f.fn });
    expect(await c.prAnalysis(pr)).toEqual({
      status: "ERROR",
      analyzedSha: "1111",
      analysisDate: "2026-12-18T10:42:37+0000",
    });
    expect(await c.prAnalysis({ ...pr, pullRequest: "9" })).toEqual({ status: "NOT_FOUND" });
  });

  it("waitForPrAnalysis succeeds once the sha matches", async () => {
    const shas = ["aaa", "bbb", "head"];
    let i = 0;
    const f = fakeFetch(() => ({ body: prList(shas[i++]!) }));
    let t = 0;
    const sleeps: number[] = [];
    const c = sonarClient({
      token: "t",
      fetch: f.fn,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
    });
    const r = await c.waitForPrAnalysis({ ...pr, headSha: "head", pollMs: 10 });
    expect(r.analyzedSha).toBe("head");
    expect(f.calls).toHaveLength(3);
    expect(sleeps).toEqual([10, 10]);
  });

  it("waitForPrAnalysis times out with a clear error", async () => {
    const f = fakeFetch(() => ({ body: prList("old") }));
    let t = 0;
    const c = sonarClient({
      token: "t",
      fetch: f.fn,
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
    });
    const err = await c.waitForPrAnalysis({ ...pr, headSha: "head", timeoutMs: 50, pollMs: 20 }).catch((e: Error) => e);
    expect((err as Error).message).toContain("2321");
    expect((err as Error).message).toContain("head");
    expect((err as Error).message).toContain("old");
  });

  it("newCodeMeasures reads periods, plain value and maps missing to undefined", async () => {
    const f = fakeFetch(() => ({
      body: {
        component: {
          measures: [
            { metric: "new_violations", periods: [{ index: 1, value: "0" }] },
            { metric: "new_coverage", value: "98.5" },
          ],
        },
      },
    }));
    const c = sonarClient({ token: "t", fetch: f.fn });
    const m = await c.newCodeMeasures(pr);
    expect(f.calls[0]!.url.searchParams.get("metricKeys")).toBe(
      "new_coverage,new_duplicated_lines_density,new_violations",
    );
    expect(m).toEqual({ new_violations: 0, new_coverage: 98.5, new_duplicated_lines_density: undefined });
  });

  it("missing SONAR_TOKEN throws only when a request is made", async () => {
    vi.stubEnv("SONAR_TOKEN", "");
    const f = fakeFetch(() => ({ body: { pullRequests: [] } }));
    const c = sonarClient({ fetch: f.fn });
    await expect(c.prAnalysis(pr)).rejects.toThrow("SONAR_TOKEN");
    expect(f.calls).toHaveLength(0);
    vi.stubEnv("SONAR_TOKEN", "abc");
    await c.prAnalysis(pr);
    expect((f.calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer abc");
  });
});

describe("listBranchIssues", () => {
  it("queries the main branch, chunks files by 50 and filters client side", async () => {
    const files = Array.from({ length: 120 }, (_, i) => `packages/svelte/src/f${i}.js`);
    const f = fakeFetch((url) => {
      const comps = (url.searchParams.get("components") ?? "").split(",").filter(Boolean);
      // the server ignores components here, so the client side filter must hold
      const mk = (k: string, file: string) => issue(k, { component: `p:${file}`, project: "p" });
      return { body: { paging: { total: 2 }, issues: [mk(`K${comps.length}`, files[0]!), mk("OTHER", "packages/svelte/src/zzz.js")], components: [] } };
    });
    const c = sonarClient({ token: "t", fetch: f.fn });
    const out = await c.listBranchIssues({ project: "p", files, maxResults: 100, severities: ["BLOCKER", "MAJOR"], types: ["BUG"] });
    expect(f.calls).toHaveLength(3);
    const sizes = f.calls.map((x) => x.url.searchParams.get("components")!.split(",").length);
    expect(sizes).toEqual([50, 50, 20]);
    const q = f.calls[0]!.url.searchParams;
    expect(q.has("pullRequest")).toBe(false);
    expect(q.get("componentKeys")).toBe("p");
    expect(q.get("resolved")).toBe("false");
    expect(q.get("severities")).toBe("BLOCKER,MAJOR");
    expect(q.get("types")).toBe("BUG");
    expect(q.get("components")!.startsWith("p:packages/svelte/src/f0.js,")).toBe(true);
    // OTHER is dropped, K50 K50 K20 are distinct keys for the same file
    expect(out.map((x) => x.key)).toEqual(["K50", "K20"]);
    expect(out.every((x) => x.source === "backlog" && x.file === files[0])).toBe(true);
  });

  it("without files sends no components param, honors maxResults and pages", async () => {
    const f = fakeFetch((url) => {
      const p = Number(url.searchParams.get("p"));
      return { body: { paging: { total: 1000 }, issues: [issue(`A${p}`), issue(`B${p}`)], components: [fileComp] } };
    });
    const c = sonarClient({ token: "t", fetch: f.fn });
    const out = await c.listBranchIssues({ project: "apache_struts", maxResults: 3 });
    expect(out.map((x) => x.key)).toEqual(["A1", "B1", "A2"]);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.url.searchParams.has("components")).toBe(false);
    expect(f.calls[0]!.url.searchParams.get("s")).toBe("SEVERITY");
  });
});
