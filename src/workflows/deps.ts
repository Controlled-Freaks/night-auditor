import type { JsonObject, ModelProvider, ToolDefinition } from "@future-agi/omega-core";
import type { SelectedFinding } from "../agents/auditor.js";
import { activity } from "../runtime/activity.js";
import type { NightConfig } from "../runtime/config.js";
import { log } from "../runtime/log.js";
import type { Exec as GhExec } from "../tools/github.js";
import type { Exec as IntakeExec } from "../tools/intake.js";
import type { CheckExec } from "../tools/checks.js";
import { keyOf } from "../tools/git.js";
import type { StatFs } from "../tools/disk.js";
import type { PreflightRow } from "../tools/preflight.js";
import type { sonarClient } from "../tools/sonar.js";

export type SonarApi = Pick<ReturnType<typeof sonarClient>, "listNewIssues" | "listBranchIssues" | "newCodeMeasures" | "waitForPrAnalysis" | "prGate">;

// Everything the workflows need from outside; tests inject fakes here.
export interface NightDeps {
  cfg: NightConfig;
  fake: boolean;
  haiku: ModelProvider;
  opus: ModelProvider;
  sonar?: SonarApi;
  exec?: IntakeExec;
  gh?: GhExec;
  testCmd?: string;
  checkExec?: CheckExec;
  preflight?: PreflightRow[];
  findingsFile?: string;
  reportsDir?: string;
  notify?: (text: string) => Promise<void>;
  // True once the window's Tirion spend has hit its cap.
  windowCapped?: () => boolean;
  // Tests inject this; the real fs.statfs is the default.
  statfs?: StatFs;
}

export interface NightInput {
  nightId: string;
  mode: "live" | "replay";
  day: string;
  maxFindings?: number;
}

export interface FindingInput {
  nightId: string;
  mode: "live" | "replay";
  day: string;
  baseSha: string;
  baselinePr: number;
  finding: SelectedFinding;
}

type Body = (args: JsonObject) => Promise<object>;

// A tool node: logged, tracked for the heartbeat, rerunnable (idempotent) unless read-only.
export function mkTool(name: string, body: Body, readOnly = false): ToolDefinition<JsonObject, JsonObject> {
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    annotations: readOnly ? { readOnly: true } : { idempotent: true, risk: "low" },
    async execute(args) {
      const ctx = args.ctx as unknown as Partial<FindingInput> | undefined;
      const night = ctx?.nightId;
      const key = ctx?.finding && night ? keyOf(night, ctx.finding.findingId) : undefined;
      activity.step = name;
      activity.key = key;
      const t0 = Date.now();
      log("step.start", { step: name, key }, night);
      const out = await body(args);
      log("step.end", { step: name, key, status: (out as { status?: string }).status ?? "ok", ms: Date.now() - t0 }, night);
      return out as JsonObject;
    },
  };
}
