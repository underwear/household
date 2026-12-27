import { expect, test } from "bun:test";
import { armHardStop, HARD_STOP_WORDS } from "../../src/app/stop-ladder";
import { LEASE_CAP_MS, SERVICE_STOP_TIMEOUT_S, STOP_BOUND_MS, STOP_LEASE_WAIT_MS } from "../../src/core/stop-bounds";

/*
 * The stop's bound ladder (p6-design.md §4.7): one set of deadlines, all counted from the signal, and the hard stop that
 * ends a stop past its bound.
 */

test("the ladder: a renewal's exec (60 s) < the lease wait (signal + 100 s) < the hard bound (signal + 120 s) < the service manager's kill (150 s); a disable's lease cap is 3 minutes", () => {
  expect([STOP_LEASE_WAIT_MS, STOP_BOUND_MS, SERVICE_STOP_TIMEOUT_S * 1000, LEASE_CAP_MS]).toEqual([100_000, 120_000, 150_000, 180_000]);
  expect(60_000).toBeLessThan(STOP_LEASE_WAIT_MS);
  expect(STOP_LEASE_WAIT_MS).toBeLessThan(STOP_BOUND_MS);
  expect(STOP_BOUND_MS).toBeLessThan(SERVICE_STOP_TIMEOUT_S * 1000);
});

test("the hard stop counts from the signal, however late it is armed: it exits once, said, unless cancelled first", () => {
  const set: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const timers = { set: (fn: () => void, ms: number) => { const timer = { fn, ms, cleared: false }; set.push(timer); return timer; }, clear: (handle: unknown) => { (handle as { cleared: boolean }).cleared = true; } };
  const exits: string[] = [];
  const lines: string[] = [];
  // Armed 30 s after the signal (what ran before took that long): 90 s left, not 120.
  armHardStop({ signalledAt: 1_000_000, now: () => 1_030_000, timers, exit: () => exits.push("exit"), log: (line) => lines.push(line) });
  expect(set[0]!.ms).toBe(90_000);
  set[0]!.fn();
  set[0]!.fn();
  expect(exits).toEqual(["exit"]);
  expect(lines).toEqual([HARD_STOP_WORDS]);
  expect(HARD_STOP_WORDS).toBe("stopping: not done 120 s after the signal: exiting now");
  // Cancelled (the stop finished): nothing.
  const cancel = armHardStop({ signalledAt: 1_000_000, now: () => 1_000_000, timers, exit: () => exits.push("late"), log: () => {} });
  cancel();
  expect(set[1]!.cleared).toBe(true);
  set[1]!.fn();
  expect(exits).toEqual(["exit"]);
  // Past its bound already: at once.
  armHardStop({ signalledAt: 0, now: () => 200_000, timers, exit: () => {}, log: () => {} });
  expect(set[2]!.ms).toBe(0);
});
