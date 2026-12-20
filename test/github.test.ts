import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runsDir } from "../src/runtime/fsx.js";
import { ensureBaseBranch, ensurePr, mergeIfGreen, prHeadSha, prList, prState, type Exec } from "../src/tools/github.js";
import { tmpDir } from "./helpers.js";

const repo = "acme/widgets";
const K = "n-1--f-abc";
const head = "na/n-1/f-abc";

// In-memory fake of the few gh calls we use; records every call.
function fake() {
  const st = {
    prs: [] as { number: number; state: string; url: string; headRefOid: string }[],
    refs: new Set<string>(),
    prState: "OPEN",
    calls: [] as string[][],
  };
  const exec: Exec = async (file, args) => {
    st.calls.push([file, ...args]);
    const a = args.join(" ");
    if (a.startsWith("pr list")) return { stdout: JSON.stringify(st.prs) };
    if (a.startsWith("pr create")) {
      st.prs.push({ number: 7, state: "OPEN", url: `https://github.com/${repo}/pull/7`, headRefOid: "abc" });
      return { stdout: st.prs[0]!.url };
    }
    if (a.startsWith("pr view")) return { stdout: JSON.stringify({ state: st.prState, headRefOid: "abc" }) };
    if (a.startsWith("pr merge")) return { stdout: "" };
    const ref = /^api repos\/[^/]+\/[^/]+\/git\/ref\/heads\/(.+)$/.exec(a);
    if (ref) {
      if (!st.refs.has(ref[1]!)) throw new Error("gh: Not Found (HTTP 404)");
      return { stdout: "{}" };
    }
    const post = /-f ref=refs\/heads\/(\S+) -f sha=/.exec(a);
    if (a.startsWith("api -X POST") && post) {
      st.refs.add(post[1]!);
      return { stdout: "{}" };
    }
    throw new Error(`unexpected call: ${file} ${a}`);
  };
  return { st, exec };
}

const actions = (night: string, effect: string) =>
  readFileSync(join(runsDir(night), "effects.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { effect: string; action: string })
    .filter((r) => r.effect === effect)
    .map((r) => r.action);

describe("github helpers", () => {
  it("ensurePr creates once, then skips", async () => {
    tmpDir();
    const { st, exec } = fake();
    const o = { repo, K, head, base: "main", title: "t", body: `body ${K}`, exec };
    expect(await prList({ repo, head, exec })).toEqual([]);
    const first = await ensurePr(o);
    expect(first).toMatchObject({ number: 7, state: "OPEN", action: "did" });
    const second = await ensurePr(o);
    expect(second).toMatchObject({ number: 7, action: "skipped-existing" });
    expect(st.calls.filter((c) => c[1] === "pr" && c[2] === "create")).toHaveLength(1);
    expect(actions("n-1", "pr")).toEqual(["did", "skipped-existing"]);
  });

  it("ensurePr refuses a body without K", async () => {
    tmpDir();
    const { st, exec } = fake();
    await expect(ensurePr({ repo, K, head, base: "main", title: "t", body: "no key", exec })).rejects.toThrow(K);
    expect(st.calls).toHaveLength(0);
  });

  it("ensureBaseBranch creates a missing ref, then skips", async () => {
    tmpDir();
    const { st, exec } = fake();
    const o = { repo, K, branch: "na/base/n-1", fromSha: "deadbeef", exec };
    expect((await ensureBaseBranch(o)).action).toBe("did");
    expect((await ensureBaseBranch(o)).action).toBe("skipped-existing");
    const posts = st.calls.filter((c) => c.includes("POST"));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("sha=deadbeef");
    expect(actions("n-1", "base-branch")).toEqual(["did", "skipped-existing"]);
  });

  it("mergeIfGreen skips when merged, else passes --match-head-commit", async () => {
    tmpDir();
    const { st, exec } = fake();
    expect(await prState({ repo, number: 7, exec })).toBe("OPEN");
    expect(await prHeadSha({ repo, number: 7, exec })).toBe("abc");
    const o = { repo, K, number: 7, headSha: "abc", exec };
    expect((await mergeIfGreen(o)).action).toBe("did");
    const merge = st.calls.find((c) => c[1] === "pr" && c[2] === "merge")!;
    expect(merge).toEqual(expect.arrayContaining(["--merge", "--match-head-commit", "abc"]));
    st.prState = "MERGED";
    const before = st.calls.length;
    expect((await mergeIfGreen(o)).action).toBe("skipped-existing");
    expect(st.calls.slice(before).some((c) => c[2] === "merge")).toBe(false);
    expect(actions("n-1", "merge")).toEqual(["did", "skipped-existing"]);
  });

  it("every gh call targets the repo", async () => {
    tmpDir();
    const { st, exec } = fake();
    await ensurePr({ repo, K, head, base: "main", title: "t", body: K, exec });
    await ensureBaseBranch({ repo, K, branch: "b", fromSha: "s", exec });
    await mergeIfGreen({ repo, K, number: 7, headSha: "abc", exec });
    expect(st.calls.length).toBeGreaterThan(0);
    for (const c of st.calls) {
      expect(c[0]).toBe("gh");
      const rIdx = c.indexOf("-R");
      const ok = (rIdx >= 0 && c[rIdx + 1] === repo) || c.some((x) => x.startsWith(`repos/${repo}/`));
      expect(ok).toBe(true);
    }
  });
});
