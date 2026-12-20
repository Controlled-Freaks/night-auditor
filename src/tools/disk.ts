import { existsSync } from "node:fs";
import { statfs as realStatfs } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export type StatFs = (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

export const DEFAULT_MIN_FREE_GB = 5;

export const minFreeOf = (cfg: { minFreeGb?: number }): number => cfg.minFreeGb ?? DEFAULT_MIN_FREE_GB;

// Free GB on the volume holding path; walks up to the nearest existing directory.
export async function freeGb(path: string, statfs: StatFs = realStatfs): Promise<number> {
  let p = resolve(path);
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  const s = await statfs(p);
  return (Number(s.bavail) * Number(s.bsize)) / 1024 ** 3;
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;
