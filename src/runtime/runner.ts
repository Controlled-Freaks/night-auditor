import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type TraceEvent,
} from "@future-agi/omega-core";
import { buildNightWorkflow } from "../workflows/night.js";
import type { NightDeps, NightInput } from "../workflows/deps.js";
import { patchLedger } from "../workflows/ledger.js";
import { loadLedger } from "../tools/report.js";
import { DB_PATH, openJournal } from "./journal.js";
import { readJson, runsDir, writeAtomic } from "./fsx.js";
import { log } from "./log.js";

export interface NightResult {
  status: string;
  resumed: boolean;
  step?: string;
  error?: string;
}

interface Saved {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

export const checkpointFile = (night: string): string => join(runsDir(night), "checkpoint.json");

export function isFinished(night: string): boolean {
  return readJson<Saved>(checkpointFile(night))?.checkpoint.phase === "finished";
}

// Run one night, or resume it from runs/<night>/checkpoint.json when that has no finished phase.
export async function runNight(input: NightInput, deps: NightDeps, dbPath = DB_PATH): Promise<NightResult> {
  const night = input.nightId;
  const saved = readJson<Saved>(checkpointFile(night));
  if (saved?.checkpoint.phase === "finished") return { status: "succeeded", resumed: false };

  const { journal } = await openJournal(night, dbPath);
  const wf = buildNightWorkflow(deps);
  const tools = new ToolRegistry();
  for (const t of wf.tools) tools.register(t);
  const trace = {
    record(e: TraceEvent) {
      if (e.kind === "tool.replayed") log("journal.replayed", { step: e.data.nodeId, tool: e.data.name }, night);
    },
  };
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry(), trace });

  let rootId: string | undefined;
  let failed: { step?: string; error?: string } | undefined;
  const onEvent = (e: AgentWorkflowStreamEvent): void => {
    rootId ??= e.workflowRunId;
    if (e.kind === "workflow.step.failed") failed ??= { step: e.nodeId, error: e.error ?? e.step?.error };
    if (e.kind !== "workflow.checkpointed" || !e.checkpoint || e.workflowRunId !== rootId) return;
    const cp = e.checkpoint;
    writeAtomic(checkpointFile(night), JSON.stringify({ workflowRunId: e.workflowRunId, checkpoint: cp }));
    appendFileSync(join(runsDir(night), "checkpoints.jsonl"), JSON.stringify({ phase: cp.phase, superstep: cp.superstep, next: cp.nextNodeIds }) + "\n");
    log("checkpoint", { phase: cp.phase, superstep: cp.superstep, next: cp.nextNodeIds }, night);
  };
  const runner = new AgentWorkflowRunner({ runtime, journal, onEvent });

  let out;
  if (saved) {
    const cp = saved.checkpoint;
    log("resume", { night, fromSuperstep: cp.superstep, completed: cp.completedNodeIds, next: cp.nextNodeIds }, night);
    if (loadLedger(night)) {
      const crashes = [...(loadLedger(night)!.crashes ?? []), { at: cp.createdAt, resumedAt: new Date().toISOString(), step: cp.nextNodeIds[0] ?? "unknown" }];
      patchLedger(night, { crashes });
    }
    out = await runner.resume(wf.workflow, { input: cp.state.input as never }, { checkpoint: cp });
  } else {
    out = await runner.run(wf.workflow, { input: input as never });
  }
  if (out.status === "succeeded") return { status: out.status, resumed: !!saved };
  const bad = failed ?? out.steps.filter((s) => s.status === "failed").map((s) => ({ step: s.nodeId, error: s.error }))[0];
  return { status: out.status, resumed: !!saved, step: bad?.step, error: bad?.error?.slice(0, 500) };
}
