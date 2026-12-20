import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { setRunsDir } from "../src/runtime/fsx.js";

const base = join(".work", "test-tmp");

// Fresh temp dir under the repo's .work/test-tmp, never /tmp.
export function tmpDir(): string {
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "t-"));
  setRunsDir(join(dir, "runs"));
  return dir;
}
