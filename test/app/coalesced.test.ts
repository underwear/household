import { expect, test } from "bun:test";
import { coalesced } from "../../src/app/coalesced";
import { lapseNoticeTargets } from "../../src/app/agents";

/** A run the test lets end, one at a time; how many started. */
function heldRuns(fail = false) {
  const gates: (() => void)[] = [];
  let started = 0;
  const run = () => { started++; return new Promise<void>((done, reject) => { gates.push(() => (fail ? reject(new Error("failed")) : done())); }); };
  const finish = async () => { gates.shift()!(); await Bun.sleep(1); };
  return { run, finish, started: () => started, waiting: () => gates.length };
}

test("asked while it runs, however often, it runs exactly once more after; asked when idle, at once", async () => {
  const runs = heldRuns();
  const ask = coalesced(runs.run);
  ask();
  expect(runs.started()).toBe(1);
  ask();
  ask(); // two more asks during one run
  expect(runs.started()).toBe(1);
  await runs.finish();
  expect(runs.started()).toBe(2); // exactly one extra
  await runs.finish();
  expect([runs.started(), runs.waiting()]).toEqual([2, 0]);
  ask();
  expect(runs.started()).toBe(3);
  await runs.finish();
});

test("the run after goes only if still needed then; one that failed holds up nothing", async () => {
  let needed = false;
  const runs = heldRuns(true);
  const ask = coalesced(runs.run, () => needed);
  ask();
  ask();
  await runs.finish(); // failed, and no longer needed: no run after
  expect(runs.started()).toBe(1);
  ask();
  expect(runs.started()).toBe(2);
  needed = true;
  ask();
  await runs.finish();
  expect(runs.started()).toBe(3);
  await runs.finish();
});

test("a lapse's notices go to bots only, never one of a paused workspace", () => {
  const waiting = [
    { house: "work", pet: "chair" },
    { house: "work", pet: "helper", sideworker: { parent: "chair" } },
    { house: "work", pet: "run-1", scout: { parent: "chair" } },
    { house: "home", pet: "cat" },
  ];
  expect(lapseNoticeTargets(waiting, new Set(["home"])).map(({ pet }) => pet)).toEqual(["chair"]);
  expect(lapseNoticeTargets(waiting, new Map()).map(({ pet }) => pet)).toEqual(["chair", "cat"]);
});
