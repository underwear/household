import { expect, test } from "bun:test";
import { HARNESS_LOOK_MS, HARNESS_NUDGE_MS, HARNESS_WINDOW_MS, harnessMayRecover, HarnessWatch, type RecoverFacts, type Recovery } from "../../src/app/harness-watch";
import { fakeClock } from "../helpers";

/**
 * A watch over agents whose VMs' states the test sets. `recover` starts the agent named (its state `running`) unless
 * `refuse` says why not; `budgetOf` maps a sideworker to its bot.
 */
function setup(names: string[] = ["sibling"], parents: Record<string, string> = {}) {
  const clock = fakeClock();
  const calls: string[] = [];
  const state = new Map<string, string | undefined>(names.map((name) => [name, "running"]));
  const control = { may: true, looks: 0, refuse: undefined as string | undefined, throws: false };
  const watch = new HarnessWatch({
    watched: () => names.map((pet) => ({ house: "work", pet })),
    mayRecover: () => control.may,
    state: async (_house, pet) => {
      control.looks++;
      if (control.throws) throw new Error("msb failed");
      return state.get(pet);
    },
    recover: async (house, pet): Promise<Recovery> => {
      if (control.refuse) return { started: false, why: control.refuse };
      calls.push(`recover ${house}/${pet}`);
      state.set(pet, "running");
      return { started: true };
    },
    budgetOf: (house, pet) => `${house}/${parents[pet] ?? pet}`,
    gaveUp: (house, pet) => calls.push(`gave up ${house}/${pet}`),
    log: { info: (text) => calls.push(`info ${text}`), error: (text) => calls.push(`error ${text}`) },
    clock,
  });
  const recovered = (pet?: string) => calls.filter((call) => call.startsWith(pet ? `recover work/${pet}` : "recover")).length;
  const gaveUp = () => calls.filter((call) => call.startsWith("gave up"));
  /** Its harness ends, and two ticks look at it. */
  const crash = async (...pets: string[]) => {
    for (const pet of pets) state.set(pet, "exited");
    await watch.tick();
    await watch.tick();
  };
  return { clock, calls, state, control, watch, recovered, gaveUp, crash };
}

test("a harness found gone on two looks in a row is started again; one look, or a VM that is running, starts nothing", async () => {
  const { state, watch, recovered, calls } = setup();
  await watch.tick();
  expect(recovered()).toBe(0);
  state.set("sibling", "exited");
  await watch.tick();
  expect(recovered()).toBe(0);
  await watch.tick();
  expect(recovered()).toBe(1);
  expect(calls).toContain("info bot work/sibling: its harness had stopped in its running VM; started it again (1 of 3 in 30 min)");
  // Stopped, starting, paused, missing, unknown: none of them is a harness gone from a VM that runs.
  for (const each of ["stopped", "starting", "paused", "missing", undefined]) {
    state.set("sibling", each);
    await watch.tick();
    await watch.tick();
  }
  expect(recovered()).toBe(1);
});

test("an agent that may not run now (a backup's freeze, a paused workspace, held, restarting) is neither counted nor started", async () => {
  const { state, control, watch, recovered } = setup();
  state.set("sibling", "exited");
  control.may = false;
  for (let look = 0; look < 5; look++) await watch.tick();
  expect(recovered()).toBe(0);
  expect(control.looks).toBe(0); // not even looked at
  // Free again: its count starts over.
  control.may = true;
  await watch.tick();
  expect(recovered()).toBe(0);
  await watch.tick();
  expect(recovered()).toBe(1);
});

test("whether it may be started: placed and active, and nothing holds, pauses, freezes or restarts it", () => {
  const free: RecoverFacts = { placed: true, held: false, workspacePaused: false, backup: false, restarting: false, workerBusy: false, active: true, storageMoved: false, harnessActive: true };
  expect(harnessMayRecover(free)).toBe(true);
  for (const [fact, blocks] of [["placed", false], ["active", false], ["harnessActive", false], ["held", true], ["workspacePaused", true], ["backup", true], ["restarting", true], ["workerBusy", true], ["storageMoved", true]] as const) {
    expect(harnessMayRecover({ ...free, [fact]: blocks })).toBe(false);
  }
});

test("one frozen for a backup while it is looked at counts nothing of that look", async () => {
  const { state, control, watch, recovered } = setup();
  state.set("sibling", "exited");
  await watch.tick();
  // The look's answer comes after the freeze began.
  const looking = watch.look("work", "sibling");
  control.may = false;
  await looking;
  control.may = true;
  await watch.tick();
  expect(recovered()).toBe(0);
});

test("at most three starts in half an hour; then its owner is told once, and seeing it running gives nothing back", async () => {
  const { state, watch, recovered, calls, gaveUp, clock, crash } = setup();
  for (let start = 1; start <= 3; start++) {
    await crash("sibling");
    expect(recovered()).toBe(start);
    clock.tick(60_000);
  }
  state.set("sibling", "exited");
  for (let look = 0; look < 10; look++) await watch.tick();
  expect(recovered()).toBe(3);
  expect(gaveUp()).toEqual(["gave up work/sibling"]);
  expect(calls.filter((call) => call.startsWith("error"))).toEqual(["error bot work/sibling: its harness stopped again in its running VM, after 3 starts in 30 min; not started again: `house bot restart work sibling` once its problem is fixed"]);
  // Started by something else (a reload for another's sake), seen running, and stopping again: still nothing, ever.
  for (let round = 0; round < 4; round++) {
    state.set("sibling", "running");
    await watch.tick();
    clock.tick(HARNESS_WINDOW_MS);
    await crash("sibling");
  }
  expect(recovered()).toBe(3);
  expect(gaveUp()).toHaveLength(1);
});

test("its owner's restart (`forget`) or reload (`forgetAll`) gives a whole budget back", async () => {
  const { watch, recovered, crash, gaveUp } = setup();
  for (let start = 0; start < 4; start++) await crash("sibling");
  expect(recovered()).toBe(3);
  expect(gaveUp()).toHaveLength(1);
  watch.forget("work", "sibling");
  for (let start = 0; start < 4; start++) await crash("sibling");
  expect(recovered()).toBe(6);
  expect(gaveUp()).toHaveLength(2);
  watch.forgetAll();
  await crash("sibling");
  expect(recovered()).toBe(7);
});

test("two agents that keep stopping never give each other a budget back: each stays within its cap", async () => {
  const { state, watch, recovered, crash, gaveUp, clock } = setup(["alpha", "beta"]);
  // Hours of both crashing, each also seen running now and then (as a reload for the other would start it).
  for (let round = 0; round < 40; round++) {
    await crash("alpha", "beta");
    state.set("alpha", "running");
    state.set("beta", "running");
    await watch.tick();
    clock.tick(6 * 60_000);
  }
  expect(recovered("alpha")).toBe(3);
  expect(recovered("beta")).toBe(3);
  expect(gaveUp().sort()).toEqual(["gave up work/alpha", "gave up work/beta"]);
});

test("a bot and its sideworkers share one budget: spawning workers never multiplies it", async () => {
  const { recovered, crash, gaveUp, watch } = setup(["sibling", "sw-one", "sw-two"], { "sw-one": "sibling", "sw-two": "sibling" });
  for (let round = 0; round < 3; round++) await crash("sibling", "sw-one", "sw-two");
  expect(recovered()).toBe(3);
  expect(gaveUp()).toHaveLength(1);
  // Restarting one of them gives the family its budget back: the three left stopped are started again, within it.
  watch.forget("work", "sw-two");
  await crash("sw-two");
  expect(recovered()).toBe(6);
  await crash("sibling");
  expect(recovered()).toBe(6);
  expect(gaveUp()).toHaveLength(2);
});

test("a start that did not happen is not counted; why is said once", async () => {
  const { control, recovered, crash, calls, gaveUp } = setup();
  control.refuse = "Household's config could not be read";
  for (let round = 0; round < 6; round++) await crash("sibling");
  expect(recovered()).toBe(0);
  expect(gaveUp()).toEqual([]);
  expect(calls.filter((call) => call.startsWith("error"))).toEqual(["error bot work/sibling: its harness stopped in its running VM and could not be started again now: Household's config could not be read"]);
  control.refuse = undefined;
  await crash("sibling");
  expect(recovered()).toBe(1);
});

test("it looks every minute once started, and a refused message looks at once, at most every ten seconds", async () => {
  const { control, watch, clock } = setup();
  watch.start();
  clock.tick(HARNESS_LOOK_MS - 1);
  await Bun.sleep(1);
  expect(control.looks).toBe(0);
  clock.tick(1);
  await Bun.sleep(1);
  expect(control.looks).toBe(1);
  clock.tick(HARNESS_LOOK_MS);
  await Bun.sleep(1);
  expect(control.looks).toBe(2);
  watch.nudge("work", "sibling");
  await Bun.sleep(1);
  expect(control.looks).toBe(2); // looked at a moment ago
  clock.tick(HARNESS_NUDGE_MS);
  watch.nudge("work", "sibling");
  await Bun.sleep(1);
  expect(control.looks).toBe(3);
  watch.stop();
  clock.tick(HARNESS_LOOK_MS * 3);
  await Bun.sleep(1);
  expect(control.looks).toBe(3);
});

test("a look that fails concludes nothing", async () => {
  const { state, control, watch, recovered } = setup();
  state.set("sibling", "exited");
  control.throws = true;
  for (let look = 0; look < 3; look++) await watch.tick();
  expect(recovered()).toBe(0);
  control.throws = false;
  await watch.tick();
  expect(recovered()).toBe(0);
  await watch.tick();
  expect(recovered()).toBe(1);
});

test("its owner's restart while a start is in flight gives a whole budget back: that start counts from it", async () => {
  const clock = fakeClock();
  let state = "running";
  let hold: PromiseWithResolvers<void> | undefined;
  const starts: string[] = [], gave: string[] = [];
  const watch = new HarnessWatch({
    watched: () => [{ house: "work", pet: "sibling" }],
    mayRecover: () => true,
    state: async () => state,
    recover: async (): Promise<Recovery> => {
      await hold?.promise;
      starts.push("start");
      state = "running";
      return { started: true };
    },
    gaveUp: () => gave.push("gave up"),
    log: { info: () => {}, error: () => {} },
    clock,
  });
  const crash = async () => { state = "exited"; await watch.tick(); await watch.tick(); };
  await crash();
  await crash();
  expect(starts).toHaveLength(2);
  // The third start waits on the queue; its owner restarts it meanwhile.
  hold = Promise.withResolvers<void>();
  state = "exited";
  await watch.tick();
  const third = watch.tick();
  await Bun.sleep(1);
  watch.forget("work", "sibling");
  hold.resolve();
  await third;
  expect(starts).toHaveLength(3);
  // Its budget counts from that start only: two more come before Household gives up.
  await crash();
  await crash();
  expect(starts).toHaveLength(5);
  expect(gave).toEqual([]);
  await crash();
  expect(starts).toHaveLength(5);
  expect(gave).toEqual(["gave up"]);
});
