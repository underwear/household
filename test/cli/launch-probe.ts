// What `house start` would take itself for (`takeBackgroundMark`, `launchOf`), appended to PROBE_OUT as "<name>: <launch>".
// Its first argument, after the `start` startDetached adds: none, it starts itself again as "grandchild" the way Bun
// starts any child (no env, no stdio given) and waits for it; "daemon", it starts test/app/run-daemon.ts the same way and
// leaves it running. PROBE_TERMINAL=1: it takes itself for one started in a terminal.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { launchOf, takeBackgroundMark } from "../../src/cli/background-daemon";

const marked = takeBackgroundMark();
const role = process.argv.slice(2).find((each) => each !== "start");
appendFileSync(process.env.PROBE_OUT!, `${role ?? "child"}: ${launchOf(process.env.PROBE_TERMINAL === "1" && role === undefined, marked)}\n`);
if (role === undefined) await Bun.spawn([process.execPath, import.meta.path, "grandchild"]).exited;
if (process.env.PROBE_DAEMON === "1" && role === undefined) Bun.spawn([process.execPath, join(import.meta.dir, "..", "app", "run-daemon.ts")], { stdout: "ignore", stderr: "ignore" }).unref();
