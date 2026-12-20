// Runs one fake night in its own process, so a test can SIGKILL it. Usage: node night-child.mjs <dir> [noSonar]
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DAY, NIGHT, gitEnv, makeDeps } from "./night-fakes.mjs";

Object.assign(process.env, gitEnv);
const dir = resolve(process.argv[2]);
const dist = resolve(process.argv[3]);
const load = (p) => import(pathToFileURL(join(dist, p)).href);
const { setRunsDir } = await load("runtime/fsx.js");
const { reapStale } = await load("runtime/reaper.js");
const { runNight } = await load("runtime/runner.js");
const { log } = await load("runtime/log.js");
setRunsDir(join(dir, "runs"));
log("boot", { reason: "test" });
await reapStale(join(dir, "runs", "pids"));
const r = await runNight({ nightId: NIGHT, mode: "replay", day: DAY, maxFindings: 2 }, makeDeps(dir), join(dir, "omega.sqlite"));
log("night.end", { night: NIGHT, status: r.status }, NIGHT);
process.exit(r.status === "succeeded" ? 0 : 1);
