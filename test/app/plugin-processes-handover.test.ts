import { expect, test } from "bun:test";
import { Slots } from "../../src/app/plugin-processes";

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
