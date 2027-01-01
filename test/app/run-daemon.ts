// `house start` over a fake VM runtime, as a process of its own: for tests of signals and exit codes.
// HANG_BUILD=1: the image build hangs until the runtime is cancelled.
// THROW_AT_START=1: an exception nothing catches while it starts (as its first image build begins).
// STRAYS: on SIGUSR2, errors nothing handles, each quoting STRAY_SECRET: "some" (7 rejections and one exception),
// "loop" (six exceptions).
import { appendFileSync } from "node:fs";
import { runDaemon } from "../../src/app/daemon";
import { EventLog } from "../../src/infra/event-log";
import { resolvePaths } from "../../src/infra/paths";
import { FakeRuntime } from "./fake-runtime";
import { launchOf, takeBackgroundMark } from "../../src/cli/background-daemon";
import { testServices } from "./test-services";

const runtime = new FakeRuntime();
if (process.env.HANG_BUILD) {
  runtime.gate = new Promise((_, reject) => (runtime.cancel = () => reject(new Error("cancelled"))));
  runtime.gate.catch(() => {}); // cancelled before a build awaits it: no rejection nothing handles (which ends the process)
}
if (process.env.THROW_AT_START) {
  // Once the start is well under way (its control socket bound, a bot's image being built).
  const prepare = runtime.prepareImage.bind(runtime);
  runtime.prepareImage = (tag) => { setTimeout(() => { throw new Error("thrown while starting"); }, 0); return prepare(tag); };
}
// CANCEL_LOG: each cancel of the runtime appended to that file, a line each: `all` (lasting commands too) or `plain`.
if (process.env.CANCEL_LOG) {
  const log = process.env.CANCEL_LOG;
  const cancel = runtime.cancel.bind(runtime);
  runtime.cancel = (everything?: boolean) => { appendFileSync(log, `${everything ? "all" : "plain"}\n`); cancel(); };
}
const strays = process.env.STRAYS;
const secret = process.env.STRAY_SECRET ?? "";
if (strays) {
  process.on("SIGUSR2", () => {
    const rejections = strays === "some" ? 7 : 0;
    const exceptions = strays === "some" ? 1 : 6;
    for (let each = 0; each < rejections; each++) void Promise.reject(new Error(`rejected with ${secret}`));
    for (let each = 0; each < exceptions; each++) setTimeout(() => { throw new TypeError(`thrown with ${secret}`); }, 0);
  });
}
// THROW_SIGNAL_LOG: the log line a signal writes (`<SIGNAL>: stopping`) throws.
if (process.env.THROW_SIGNAL_LOG) {
  const info = EventLog.prototype.info;
  EventLog.prototype.info = function (this: EventLog, message: string) {
    if (message.endsWith(": stopping")) throw new Error("the log can't be written");
    return info.call(this, message);
  };
}
// BLOCK_STARTING_LOG_MS: the line "stopped while starting" is written with that long a synchronous pause, the last thing
// before an interrupted start exits (nothing after it yields to the hard stop's timer).
if (process.env.BLOCK_STARTING_LOG_MS) {
  const pause = Number(process.env.BLOCK_STARTING_LOG_MS);
  const info = EventLog.prototype.info;
  EventLog.prototype.info = function (this: EventLog, message: string) {
    const said = info.call(this, message);
    if (message.startsWith("stopped while starting")) { const until = Date.now() + pause; while (Date.now() < until) { /* blocked */ } }
    return said;
  };
}
// BLOCK_STOP_MS: the gateway's stop ends with that long a synchronous pause (work the hard stop's timer can't interrupt).
const blockStop = Number(process.env.BLOCK_STOP_MS ?? 0);
const paths = resolvePaths();
// No top-level await, as `house`'s own entry (cli/main.ts): with one pending, Bun defers its exit on an error nothing handles.
// QUICK_STOP_MS: the quick-stop window, shorter (a run past it forgets the exits before it).
runDaemon(paths, () => {
  const services = testServices(paths, runtime);
  const network = services.network();
  if (blockStop) {
    const stop = network.stop.bind(network);
    network.stop = async () => { await stop(); const until = Date.now() + blockStop; while (Date.now() < until) { /* blocked */ } };
  }
  return { ...services, network };
}, { launch: launchOf(false, takeBackgroundMark()), ...(process.env.QUICK_STOP_MS ? { quickStopMs: Number(process.env.QUICK_STOP_MS) } : {}), ...(process.env.STOP_BOUND_MS ? { stopBoundMs: Number(process.env.STOP_BOUND_MS) } : {}) }).catch((error: unknown) => {
  process.stderr.write(`${String((error as Error)?.stack ?? error)}\n`);
  process.exit(1);
});
