import { expect, test } from "bun:test";
import { HARNESS_LOOK_MS, HARNESS_NUDGE_MS, HARNESS_WINDOW_MS, HarnessWatch } from "../../src/app/harness-watch";
import { fakeClock } from "../helpers";

/** A watch over one bot, its VM's state and whether it may run set by the test. */
function setup() {
  const clock = fakeClock();
  const calls: string[] = [];
  const bot = { state: "running" as string | undefined, may: true, looks: 0 };
  const watch = new HarnessWatch({
    watched: () => [{ house: "work", pet: "sibling" }],
    mayRecover: () => bot.may,
    state: async () => { bot.looks++; return bot.state; },
    recover: async (house, pet) => { calls.push(`recover ${house}/${pet}`); bot.state = "running"; },
    gaveUp: (house, pet) => calls.push(`gave up ${house}/${pet}`),
    log: { info: (text) => calls.push(`info ${text}`), error: (text) => calls.push(`error ${text}`) },
    clock,
  });
  const recovered = () => calls.filter((call) => call.startsWith("recover")).length;
  return { clock, calls, bot, watch, recovered };
}

test("a harness found gone on two looks in a row is started again; one look, or a VM that is running, starts nothing", async () => {
  const { bot, watch, recovered, calls } = setup();
  await watch.tick();
  expect(recovered()).toBe(0);
  bot.state = "exited";
  await watch.tick();
  expect(recovered()).toBe(0);
  await watch.tick();
  expect(recovered()).toBe(1);
  expect(calls).toContain("info bot work/sibling: its harness stopped in its running VM; starting it again (1 of 3 in 30 min)");
  // Stopped, starting, paused, missing, unknown: none of them is a harness gone from a VM that runs.
  for (const state of ["stopped", "starting", "paused", "missing", undefined]) {
    bot.state = state;
    await watch.tick();
    await watch.tick();
  }
  expect(recovered()).toBe(1);
});

test("a bot that may not run now (a backup's freeze, a paused workspace, held, restarting) is neither counted nor started", async () => {
  const { bot, watch, recovered } = setup();
  bot.state = "exited";
  bot.may = false;
  for (let look = 0; look < 5; look++) await watch.tick();
  expect(recovered()).toBe(0);
  expect(bot.looks).toBe(0); // not even looked at
  // Free again: its count starts over.
  bot.may = true;
  await watch.tick();
  expect(recovered()).toBe(0);
  await watch.tick();
  expect(recovered()).toBe(1);
});

test("one frozen for a backup while it is looked at counts nothing of that look", async () => {
  const { bot, watch, recovered } = setup();
  bot.state = "exited";
  await watch.tick();
  // The look's answer comes after the freeze began.
  const looking = watch.look("work", "sibling");
  bot.may = false;
  await looking;
  bot.may = true;
  await watch.tick();
  expect(recovered()).toBe(0);
});

test("at most three starts in half an hour; then its owner is told once, and nothing more until it is seen running", async () => {
  const { bot, watch, recovered, calls, clock } = setup();
  for (let start = 1; start <= 3; start++) {
    bot.state = "exited";
    await watch.tick();
    await watch.tick();
    expect(recovered()).toBe(start);
    clock.tick(60_000);
  }
  bot.state = "exited";
  for (let look = 0; look < 10; look++) await watch.tick();
  expect(recovered()).toBe(3);
  expect(calls.filter((call) => call.startsWith("gave up"))).toEqual(["gave up work/sibling"]);
  expect(calls.filter((call) => call.startsWith("error"))).toEqual(["error bot work/sibling: its harness stopped again in its running VM, after 3 starts in 30 min; not started again: `house bot restart work sibling` once its problem is fixed"]);
  // Long after, still nothing: Household gave up; only something else starting it gives a fresh budget.
  clock.tick(HARNESS_WINDOW_MS * 2);
  for (let look = 0; look < 4; look++) await watch.tick();
  expect(recovered()).toBe(3);
  bot.state = "running"; // its owner restarted it
  await watch.tick();
  bot.state = "exited";
  await watch.tick();
  await watch.tick();
  expect(recovered()).toBe(4);
  expect(calls.filter((call) => call.startsWith("gave up"))).toHaveLength(1);
});

test("starts older than half an hour no longer count", async () => {
  const { bot, watch, recovered, calls, clock } = setup();
  for (let start = 1; start <= 5; start++) {
    bot.state = "exited";
    await watch.tick();
    await watch.tick();
    clock.tick(HARNESS_WINDOW_MS / 2);
  }
  expect(recovered()).toBe(5);
  expect(calls.some((call) => call.startsWith("gave up"))).toBe(false);
});

test("it looks every minute once started, and a refused message looks at once, at most every ten seconds", async () => {
  const { bot, watch, clock } = setup();
  watch.start();
  clock.tick(HARNESS_LOOK_MS - 1);
  await Bun.sleep(1);
  expect(bot.looks).toBe(0);
  clock.tick(1);
  await Bun.sleep(1);
  expect(bot.looks).toBe(1);
  clock.tick(HARNESS_LOOK_MS);
  await Bun.sleep(1);
  expect(bot.looks).toBe(2);
  watch.nudge("work", "sibling");
  await Bun.sleep(1);
  expect(bot.looks).toBe(2); // looked at a moment ago
  clock.tick(HARNESS_NUDGE_MS);
  watch.nudge("work", "sibling");
  await Bun.sleep(1);
  expect(bot.looks).toBe(3);
  watch.stop();
  clock.tick(HARNESS_LOOK_MS * 3);
  await Bun.sleep(1);
  expect(bot.looks).toBe(3);
});

test("a look that fails concludes nothing", async () => {
  const clock = fakeClock();
  let recovered = 0, fail = true;
  const watch = new HarnessWatch({
    watched: () => [{ house: "work", pet: "sibling" }],
    mayRecover: () => true,
    state: async () => { if (fail) throw new Error("msb failed"); return "exited"; },
    recover: async () => { recovered++; },
    gaveUp: () => {},
    log: { info: () => {}, error: () => {} },
    clock,
  });
  for (let look = 0; look < 3; look++) await watch.tick();
  expect(recovered).toBe(0);
  fail = false;
  await watch.tick();
  expect(recovered).toBe(0);
  await watch.tick();
  expect(recovered).toBe(1);
});
