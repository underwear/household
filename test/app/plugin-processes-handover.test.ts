import { expect, test } from "bun:test";
import { PluginProcesses, Slots, type PluginProcessesDeps } from "../../src/app/plugin-processes";
import type { RunOutcome, RunSpec } from "../../src/infra/plugin-process";

/*
 * The slots of plugins' programs (p5-design.md §3.8, M9 b): a wait whose deadline has passed is never handed a slot,
 * even when its own timer has not fired yet (a timer late behind a busy event loop), and the slot goes to the next one.
 */

test("a slot freed is never handed over to a wait whose deadline has passed: the next wait gets it", async () => {
  let now = 1_000;
  const slots = new Slots(1, () => now);
  const signal = new AbortController().signal;
  const first = await slots.take(now + 60_000, signal);
  expect(first).toBeDefined();
  const expired = slots.take(now + 1_000, signal);
  const next = slots.take(now + 60_000, signal);
  // Its deadline passes on the clock before its timer fires.
  now += 2_000;
  first!();
  expect(await expired).toBeUndefined();
  const handed = await next;
  expect(handed).toBeDefined();
  handed!();
  // Aborted: neither waited for nor handed one.
  const controller = new AbortController();
  controller.abort();
  expect(await slots.take(now + 60_000, controller.signal)).toBeUndefined();
});

/** A `PluginProcesses` over a run that exits at once, its clock `clock`, and a call of program `driver`. */
function processes(screen: PluginProcessesDeps["screen"], clock: { now: number } = { now: Date.now() }) {
  const runs: RunSpec[] = [];
  const made = new PluginProcesses({
    root: "/nonexistent/runs", python: "/usr/bin/python3", screen, now: () => clock.now,
    run: async (spec): Promise<RunOutcome> => { runs.push(spec); spec.started?.(Promise.resolve()); return { ended: "exited", code: 0, stdout: new Uint8Array(), stderrBytes: 0 }; },
  });
  const call = (options: Record<string, unknown>, signal = new AbortController().signal) => made.run({
    plugin: "mail", id: "driver", program: { id: "driver", run: "python3", script: "./driver.py", concurrency: 1 }, script: "print(1)\n", options,
    owns: () => undefined, signal, started: () => {}, dispatched: () => {},
  });
  return { made, call, runs };
}
const reason = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return (error as Error).message; } throw new Error("resolved"); };
const two = [{ resource: "connector:mail/work/a" }, { resource: "connector:mail/work/b" }];
const pinned = { host: "mail.example.test", port: 993, address: "93.184.216.34" };

test("a destination's lookup starts only within the run's deadline and before its signal: the first one finishing across either, no second one starts", async () => {
  // The clock passes the deadline while the first lookup runs.
  const clock = { now: 1_000 };
  let calls = 0;
  const late = processes(async () => { calls++; clock.now += 5_000; return pinned; }, clock);
  expect(await reason(late.call({ stdin: {}, timeoutMs: 1_000, destinations: two }))).toBe("its program driver didn't start within 1 s (its destinations' addresses were being checked)");
  expect([calls, late.runs.length]).toEqual([1, 0]);
  // The run is cancelled while the first lookup runs.
  const controller = new AbortController();
  calls = 0;
  const cancelled = processes(async () => { calls++; controller.abort(); return pinned; });
  expect(await reason(cancelled.call({ stdin: {}, destinations: two, signal: controller.signal }))).toBe("its program driver was stopped before it started");
  expect([calls, cancelled.runs.length]).toEqual([1, 0]);
  // A lookup left behind that fails later fails into nothing.
  const failing = processes(async () => { clock.now += 5_000; throw new Error("resolver gone"); }, clock);
  await expect(failing.call({ stdin: {}, timeoutMs: 1_000, destinations: two })).rejects.toThrow("resolver gone");
});

test("stdin: an envelope of exactly 16 MiB runs; one byte more is refused before anything waits or starts", async () => {
  const overhead = Buffer.byteLength('{"input":"","household":{"connect":[]}}');
  const { call, runs } = processes(undefined);
  expect((await call({ stdin: "x".repeat(16 * 1024 * 1024 - overhead) })).code).toBe(0);
  expect(Buffer.byteLength(runs[0]!.stdin)).toBe(16 * 1024 * 1024);
  expect(await reason(call({ stdin: "x".repeat(16 * 1024 * 1024 - overhead + 1) }))).toBe("its stdin is larger than 16 MiB");
  expect(runs).toHaveLength(1);
});
