import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

export const BIN_NAMES = ["git", "gh", "pnpm", "npx", "sh", "jq", "tirion"] as const;
export type Bins = Record<string, string | undefined>;

// The only directories we look in, and the PATH children get.
export function binDirs(home = homedir(), nodePath = process.execPath): string[] {
  return ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", join(home, ".local", "bin"), dirname(nodePath)];
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBin(name: string, dirs: string[]): string | undefined {
  return dirs.map((d) => join(d, name)).find(isExecutable);
}

export function resolveBins(dirs: string[], names: readonly string[] = BIN_NAMES): Bins {
  return Object.fromEntries(names.map((n) => [n, findBin(n, dirs)]));
}

let table: Bins | undefined;

// Resolved once, on first use (main calls it at boot).
export function bins(): Bins {
  table ??= resolveBins(binDirs());
  return table;
}

// Absolute path for a known program; anything else is returned as given.
export const bin = (name: string): string => bins()[name] ?? name;

export const fixedPath = (): string => binDirs().join(delimiter);

// Environment for spawned children: ours, with the fixed PATH.
export const spawnEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: fixedPath() });
