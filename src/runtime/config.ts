import { readFileSync } from "node:fs";

export interface ChecksConfig {
  install: string;
  test: string;
  rerunCount: number;
  rerunTimeoutS: number;
  sampleTestPattern?: string;
  sampleTestCommand?: string;
  mutation: { enabled: boolean; timeoutS: number; command: string; requestTests?: boolean };
}

export interface NightConfig {
  forkRepo: string;
  upstreamRepo: string;
  forkDir: string;
  wtRoot: string;
  maxFindings: number;
  tirionNightUsd: number;
  windowTirionUsd: number;
  omegaMaxRunUsd: number;
  diffCap: number;
  testDiffCap: number;
  tirionTimeoutS: number;
  tirionMaxRequests: number;
  circuitBreaker: number;
  minFreeGb?: number;
  sonarProject: string;
  backlogExcludeRules?: string[];
  heartbeatMs: number;
  targetHints?: string[];
  checks?: ChecksConfig;
}

export function loadConfig(path = "config/night.json"): NightConfig {
  return JSON.parse(readFileSync(path, "utf8")) as NightConfig;
}
