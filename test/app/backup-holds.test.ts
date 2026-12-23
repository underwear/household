import { expect, test } from "bun:test";
import { BackupHolds, type BackupHoldsDeps, type HeldAgent, type HoldTarget } from "../../src/app/backup-holds";
import { Freezer } from "../../src/app/backup-guard";
import { HomeLocks } from "../../src/app/home-locks";
import { instanceId } from "../../src/app/pet-plane";
import { FreezeState } from "../../src/infra/freezes";
import { readFrozen } from "../../src/infra/backup-lock";
import { tempDir } from "../helpers";
import { FakeRuntime } from "./fake-runtime";

const HOME: HoldTarget = { kind: "home", house: "work", name: "sibling" };
const SIBLING = "household.work.sibling";
const WORKER = "household.work.sw-one";

/** Holds over a fake runtime: the bot running, its sideworker running and mounting its home, a scout of the workspace. */
function setup(patch: Partial<BackupHoldsDeps> = {}) {
  const stateDir = tempDir();
  const runtime = new FakeRuntime();
  runtime.homesDir = "/homes";
  const owner = { "household.owner": instanceId(stateDir), "household.vm": "l1" };
  runtime.containers.set(SIBLING, { state: "running", labels: { ...owner } });
  runtime.containers.set(WORKER, { state: "running", labels: { ...owner } });
  runtime.mounts.set(WORKER, [{ path: "/homes/household.work.sw-one.home", readOnly: false }, { path: `/homes/${SIBLING}.home`, readOnly: false }]);
  runtime.containers.set("household.work.scout-1", { state: "running", labels: { ...owner } });
  runtime.mounts.set("household.work.scout-1", [{ path: "/scout-runs/scout-1", readOnly: false }]);
  const agents: HeldAgent[] = [{ house: "work", pet: "sibling" }, { house: "work", pet: "sw-one", parent: "sibling" }, { house: "work", pet: "scout-1", scout: true }];
  const locks = new HomeLocks();
  const freezes = new FreezeState();
  const epochs = new Map<string, number | undefined>();
  const pauses: string[] = [];
  const reloads: number[] = [];
  const lines: string[] = [];
  const deps: BackupHoldsDeps = {
    instance: instanceId(stateDir),
    folder: (target) => (target.kind === "home" ? `/homes/household.${target.house}.${target.name}.home` : `/skills/${target.house}`),
    agents: () => agents,
    lock: (target, timeoutMs, signal) => locks.acquire(target.house, target.kind === "home" ? target.name : "\0skills", timeoutMs, signal),
    lifecycle: { idle: (vm) => epochs.get(vm) !== undefined || !epochs.has(vm), epoch: (vm) => epochs.get(vm) ?? 0 },
    freezes,
    delivery: { pauseForBackup: (house, pet) => { pauses.push(`pause ${house}/${pet}`); return { settled: Promise.resolve(), end: () => pauses.push(`end ${house}/${pet}`) }; } },
    runtime,
    mounts: () => runtime.mountedShares(),
    freezer: new Freezer(stateDir, runtime, { freezer: "daemon" }),
    askReload: () => reloads.push(1),
    log: (line) => lines.push(line),
    waits: { lockMs: 100, drainMs: 100, retryMs: 5, resumeRetryMs: 20 },
    ...patch,
  };
  return { stateDir, runtime, holds: new BackupHolds(deps), locks, freezes, epochs, pauses, reloads, lines, agents };
}

test("a hold of a bot's home freezes every VM that writes it (the bot's, its sideworker's), never a scout's, recorded first; resumes and lets go after", async () => {
  const { holds, runtime, freezes, pauses, reloads, stateDir } = setup();
  const seen: unknown[] = [];
  const frozen = await holds.hold(HOME, async (_folder, paused) => {
    seen.push(readFrozen(stateDir), freezes.frozen(SIBLING), freezes.frozen(WORKER), holds.blocksAgent("work", "sibling"), holds.blocksAgent("work", "sw-one"), holds.blocksAgent("work", "scout-1"));
    return paused;
  });
  expect(frozen).toEqual([SIBLING, WORKER]);
  expect(seen.slice(1)).toEqual([true, true, true, true, false]);
  expect(seen[0]).toMatchObject({ record: { freezer: "daemon", entries: [{ vm: SIBLING }, { vm: WORKER }] } });
  expect(runtime.calls).toEqual([`pause ${SIBLING}`, `pause ${WORKER}`, `unpause ${SIBLING}`, `unpause ${WORKER}`]);
  expect(pauses).toEqual(["pause work/sibling", "pause work/sw-one", "end work/sibling", "end work/sw-one"]);
  expect([freezes.frozen(SIBLING), holds.blocksAgent("work", "sibling"), readFrozen(stateDir), reloads.length]).toEqual([false, false, undefined, 1]);
});

test("the mark comes before the lock (N1): what would write the home lapses at once, even while the hold waits for its lock; a lock never given refuses, unmarked", async () => {
  const { holds, locks } = setup();
  const release = await locks.acquire("work", "sibling", 1000);
  const holding = holds.hold(HOME, async () => "copied");
  await Bun.sleep(10);
  // A purge (or any step) that comes now sees the mark, and lapses instead of waiting on the lock.
  expect(holds.blocksHome("work", "sibling")).toBe(true);
  expect(holds.blocksSpawn("work", "sibling")).toBe(true);
  await expect(holding).rejects.toThrow("work/sibling's home is busy");
  expect(holds.blocksHome("work", "sibling")).toBe(false);
  release();
  // Lock first, then the work under it (H2): a holder of the lock that finds the mark lapses and lets go; the hold goes on.
  const first = await locks.acquire("work", "sibling", 1000);
  const second = holds.hold(HOME, async () => "copied");
  await Bun.sleep(10);
  if (holds.blocksAgent("work", "sibling")) first();
  expect(await second).toBe("copied");
});

test("drained first: a lifecycle call in flight, or a command running in a writer, is waited for, bounded; one that does not end refuses", async () => {
  const { holds, epochs, freezes } = setup();
  epochs.set(SIBLING, undefined); // a start under way
  await expect(holds.hold(HOME, async () => "x")).rejects.toThrow("is being started, stopped or prepared, and did not finish in time");
  epochs.set(SIBLING, 3);
  freezes.enter(WORKER);
  const holding = holds.hold(HOME, async () => "x");
  await Bun.sleep(20);
  freezes.leave(WORKER);
  expect(await holding).toBe("x");
});

test("a copy is refused when what it froze was resumed meanwhile, another writer runs, or a lifecycle call was made (H3)", async () => {
  for (const change of ["resumed", "remade", "lifecycle"] as const) {
    const { holds, runtime, epochs } = setup();
    epochs.set(SIBLING, 1);
    await expect(holds.hold(HOME, async () => {
      if (change === "resumed") runtime.containers.get(WORKER)!.state = "running";
      if (change === "remade") runtime.containers.get(SIBLING)!.labels["household.vm"] = "l2";
      if (change === "lifecycle") epochs.set(SIBLING, 2);
    })).rejects.toThrow("while it was copied: the copy is not kept; run the export again");
  }
});

test("what writes it, not known, another Household's, or between states, refuses the hold", async () => {
  const unknown = setup({ mounts: () => ({ shares: [], unknown: "the mounts of VM household.x.y cannot be read" }) });
  await expect(unknown.holds.hold(HOME, async () => "x")).rejects.toThrow("which bots write it is not known: the mounts of VM household.x.y cannot be read");
  const foreign = setup();
  foreign.runtime.containers.get(WORKER)!.labels["household.owner"] = "another";
  await expect(foreign.holds.hold(HOME, async () => "x")).rejects.toThrow(`${WORKER} writes it and is not this Household's: not copied`);
  const starting = setup();
  starting.runtime.containers.get(WORKER)!.state = "starting";
  await expect(starting.holds.hold(HOME, async () => "x")).rejects.toThrow(`${WORKER}, which writes it, is starting`);
});

test("a VM whose resume failed stays frozen, its delivery paused, until a retry resumes it (N5)", async () => {
  const { holds, runtime, freezes, pauses } = setup();
  runtime.fail.add("unpause");
  await holds.hold(HOME, async () => "x");
  expect([freezes.frozen(SIBLING), holds.blocksVm(SIBLING)]).toEqual([true, true]);
  expect(pauses).not.toContain("end work/sibling");
  expect(holds.status()).toContain(`backup: ${SIBLING} could not be resumed after its copy; Household keeps trying (or: msb resume ${SIBLING})`);
  runtime.fail.delete("unpause");
  await Bun.sleep(60);
  expect([freezes.frozen(SIBLING), holds.blocksVm(SIBLING)]).toEqual([false, false]);
  expect(pauses).toContain("end work/sibling");
  holds.stop();
});

test("delivery is paused before the drain (nothing more is typed while the hold waits for calls in flight)", async () => {
  const { holds, epochs, pauses } = setup();
  epochs.set(SIBLING, undefined); // a start under way
  const holding = holds.hold(HOME, async () => "x");
  await Bun.sleep(20);
  expect(pauses).toEqual(["pause work/sibling", "pause work/sw-one"]);
  epochs.set(SIBLING, 1);
  expect(await holding).toBe("x");
});

test("a spawn under a reused name, its kept home's lock taken while a hold of that home comes: both end, neither waits on the other (H2)", async () => {
  const { holds, locks } = setup();
  const kept: HoldTarget = { kind: "home", house: "work", name: "sw-old" };
  const order: string[] = [];
  // The spawn: its home's lock, then (as it resets the old session) a step the hold's mark makes lapse, never wait.
  const spawn = locks.run("work", "sw-old", async () => {
    await Bun.sleep(20);
    order.push(holds.blocksHome("work", "sw-old") ? "spawn: lapsed" : "spawn: reset");
  });
  const holding = holds.hold(kept, async () => { order.push("copied"); });
  await Promise.all([spawn, holding]);
  expect(order).toEqual(["spawn: lapsed", "copied"]);
});

test("one reload per hold, and only when something lapsed meanwhile: an export over many homes with nothing lapsing asks none", async () => {
  const { holds, reloads } = setup();
  for (const name of ["a", "b", "c", "d"]) await holds.hold({ kind: "home", house: "work", name }, async () => "x");
  expect(reloads.length).toBe(0);
  await holds.hold(HOME, async () => { holds.blocksAgent("work", "sibling"); holds.blocksVm(SIBLING); });
  expect(reloads.length).toBe(1);
});
