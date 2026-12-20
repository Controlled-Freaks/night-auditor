import { readFileSync } from "node:fs";

export interface NightConfig {
  forkRepo: string;
  forkDir: string;
  wtRoot: string;
  maxFindings: number;
  tirionNightUsd: number;
  omegaMaxRunUsd: number;
  diffCap: number;
  tirionTimeoutS: number;
  tirionMaxRequests: number;
  circuitBreaker: number;
  sonarProject: string;
  heartbeatMs: number;
}

export function loadConfig(path = "config/night.json"): NightConfig {
  return JSON.parse(readFileSync(path, "utf8")) as NightConfig;
}
