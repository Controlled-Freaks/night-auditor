#!/usr/bin/env node
// Fake Tirion for tests: same flags, no model, appends one marker line to a file.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const withValue = new Set([
  "-C", "--prompt", "--format", "--result-file", "--session-id", "--mode", "--access",
  "--prompt-permission-mode", "--shell-sandbox", "--timeout", "--max-model-requests", "--allow-network",
]);
const opts = {};
let resume = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--resume-existing") resume = true;
  else if (a.includes("=") && a.startsWith("--")) opts[a.slice(0, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
  else if (withValue.has(a)) opts[a] = argv[++i];
}

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

const label = opts["--session-id"] ?? "fake";
const stateDir = process.env.FAKE_TIRION_STATE_DIR ?? join(homedir(), ".night-auditor-fake");
const statePath = join(stateDir, `${label}.json`);
mkdirSync(stateDir, { recursive: true });
let state = { label, runs: 0, resumed: false };
if (existsSync(statePath) && resume) {
  state = { ...JSON.parse(readFileSync(statePath, "utf8")), resumed: true };
}
state.runs += 1;
writeFileSync(statePath, JSON.stringify(state));

await new Promise((r) => setTimeout(r, Number(process.env.FAKE_TIRION_SLEEP_MS ?? 3000)));

const cwd = resolve(opts["-C"] ?? ".");
// The test-writing prompt asks for a test; FAKE_TIRION_TEST_FILE picks the file (a source file simulates a bad run).
const testMode = prompt.includes("kills the surviving mutants");
const rel = testMode ? (process.env.FAKE_TIRION_TEST_FILE ?? "src/fake-kill.test.js") : (process.env.FAKE_TIRION_FILE ?? prompt.match(/[\w./-]+\.[A-Za-z]{1,4}\b/)?.[0]);
const marker = `// night-auditor fake ${testMode ? "test" : "fix"} ${label}`;
if (rel) {
  const file = resolve(cwd, rel);
  const body = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (!body.split("\n").includes(marker)) appendFileSync(file, (body === "" || body.endsWith("\n") ? "" : "\n") + marker + "\n");
}

const classification = (testMode ? process.env.FAKE_TIRION_TEST_CLASSIFICATION : undefined) ?? process.env.FAKE_TIRION_CLASSIFICATION ?? "success";
const text = `fake fix applied to ${rel}`;
const result = {
  exit_classification: classification,
  outcome: { status: classification === "success" ? "completed" : "failed" },
  session_id: "sess_fake_" + createHash("sha1").update(label).digest("hex").slice(0, 12),
  usage: { session: { estimated_usd_micros: 0 } },
  tools: { calls: 1, successes: 1, errors: 0, denials: 0 },
  effective_model: "fake",
  sandbox_degraded: false,
  final_text: text,
  resumed: state.resumed,
};
const resultFile = opts["--result-file"];
if (resultFile) {
  mkdirSync(dirname(resolve(resultFile)), { recursive: true });
  writeFileSync(resultFile, JSON.stringify(result));
}
console.log(JSON.stringify({ type: "stream_header", schema_version: 1 }));
if (classification === "permission_fail") console.log(JSON.stringify({ type: "approval_denied", reason: "run curl outside the sandbox" }));
console.log(JSON.stringify({ type: "final", text }));
process.exit(Number(process.env.FAKE_TIRION_EXIT ?? 0));
