import { closeFutureAgiTracing, resolveFutureAgiTracingConfig } from "@future-agi/omega-core";
import { log } from "./log.js";

export interface TracesStatus {
  enabled: boolean;
  reason: string;
}

// Omega attaches the Future AGI sink itself when both keys are set; this pins content capture off first and logs the outcome.
export function setupTraces(env: NodeJS.ProcessEnv = process.env): TracesStatus {
  env.OMEGA_FI_CAPTURE_CONTENT = "false";
  const on = resolveFutureAgiTracingConfig(env) !== undefined;
  const status = on
    ? { enabled: true, reason: "FI_API_KEY and FI_SECRET_KEY are set; prompt and tool content capture is off" }
    : { enabled: false, reason: "FI_API_KEY or FI_SECRET_KEY is not set, or OMEGA_FI_TRACING is off" };
  log("traces", { ...status });
  return status;
}

export async function flushTraces(): Promise<void> {
  try {
    await closeFutureAgiTracing();
  } catch (err) {
    log("traces.flush_failed", { error: String((err as Error).message ?? err) });
  }
}
