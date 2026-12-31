import { expect, test } from "bun:test";
import { join } from "node:path";
import { HistoryRunner } from "../../src/infra/history-runner";
import type { HistoryFilter } from "../../src/infra/history-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { ref } from "../app/fake-channel";
import { tempDir, waitFor } from "../helpers";

const SLOW = [process.execPath, join(import.meta.dir, "slow-history-process.ts")];
const filter = (house: string): HistoryFilter => ({ house, pet: "sibling", channel: "c1", floor: 0, limit: 20 });

test("a search runs in the history process on the database: the daemon's records are found, in order", async () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  for (const text of ["buy an elephant", "buying it already"]) {
    store.remember("work", { refs: [ref(text)], place: "pet:sibling@telegram-private:1", pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text, excerpt: text });
  }
  const runner = new HistoryRunner(path, 5_000);
  try {
    const page = await runner.search({ ...filter("work"), words: ["buy"] });
    expect(page.records.map(({ id, text }) => [id, text])).toEqual([["m2", "buying it already"], ["m1", "buy an elephant"]]);
    store.remember("work", { refs: [ref("later")], place: "pet:sibling@telegram-private:1", pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: "buying another", excerpt: "x" });
    expect((await runner.search({ ...filter("work"), words: ["buying"] })).records.map(({ id }) => id)).toEqual(["m3", "m2"]); // the daemon's writes are seen
  } finally {
    runner.stop();
    store.close();
  }
});

const EMPTY = { records: [], more: false };
const TOO_LONG = "history search took longer than 0.3 s: narrow it (fewer words, a person, a date range)";

test("a search over the cap is killed with its process and the pet is told to narrow it; the daemon goes on meanwhile; the next search works", async () => {
  // Deadlines fired by the test: a real 300 ms one would also cut the fast searches, whose fresh process can take
  // longer than that to start on a busy machine.
  const deadlines: { ms: number; fire: () => void }[] = [];
  const runner = new HistoryRunner(join(tempDir(), "unused.db"), 300, SLOW, (ms, fire) => { deadlines.push({ ms, fire }); return () => {}; });
  try {
    expect(await runner.search(filter("fast"))).toEqual(EMPTY);
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 20);
    const slow = runner.search(filter("slow"));
    expect(deadlines.map(({ ms }) => ms)).toEqual([300, 300]); // each search armed with the cap
    await waitFor(() => ticks > 5); // the daemon's event loop keeps running while the search runs
    clearInterval(ticking);
    deadlines[1]!.fire();
    await expect(slow).rejects.toThrow(TOO_LONG);
    expect(await runner.search(filter("fast"))).toEqual(EMPTY); // a fresh process: the stuck one would never answer
  } finally {
    runner.stop();
  }
});

test("the cap counts from when a search is asked: one still waiting behind a slow one fails at its deadline, one asked later still runs", async () => {
  // Deadlines fired by the test, in the order they were armed: nothing here waits on the clock.
  const deadlines: (() => void)[] = [];
  const runner = new HistoryRunner(join(tempDir(), "unused.db"), 300, SLOW, (_ms, fn) => { deadlines.push(fn); return () => {}; });
  try {
    const slow = runner.search(filter("slow"));
    const waiting = runner.search(filter("fast")).catch((error: Error) => error.message);
    // Its deadline is armed as it is asked, while it still waits behind the slow one.
    expect(deadlines).toHaveLength(2);
    const later = runner.search(filter("other"));
    expect(deadlines).toHaveLength(3);
    // The first two come due together (asked together): the slow one is killed, the waiting one fails then too,
    // never given a time of its own after the slow one's.
    deadlines[0]!();
    deadlines[1]!();
    await expect(slow).rejects.toThrow(TOO_LONG);
    expect(await waiting).toBe(TOO_LONG);
    // The one asked later, its deadline not yet come, still runs (on a fresh process) and answers.
    expect(await later).toEqual(EMPTY);
  } finally {
    runner.stop();
  }
});

test("a pet has one search at a time, and all pets a few", async () => {
  // Deadlines fired by the test, in the order they were armed. With real 300 ms timers the three asked after the slow
  // one were armed a moment later: the slow one's deadline killed it and started "a" on a fresh process, which could
  // answer before a's own deadline came.
  const deadlines: (() => void)[] = [];
  const runner = new HistoryRunner(join(tempDir(), "unused.db"), 300, SLOW, (_ms, fire) => { deadlines.push(fire); return () => {}; });
  try {
    const slow = runner.search(filter("slow"));
    await expect(runner.search(filter("slow"))).rejects.toThrow("a history search is already running");
    const others = ["a", "b", "c"].map((house) => runner.search(filter(house)).catch((error: Error) => error.message));
    await expect(runner.search(filter("d"))).rejects.toThrow("history search is busy: try again in a moment");
    expect(deadlines).toHaveLength(4); // a refused search arms none
    for (const fire of deadlines) fire(); // asked together with the slow one: due together
    await expect(slow).rejects.toThrow(TOO_LONG);
    expect(await Promise.all(others)).toEqual([TOO_LONG, TOO_LONG, TOO_LONG]);
    const again = runner.search(filter("slow")); // its search over, the pet may search again
    deadlines[4]!();
    await expect(again).rejects.toThrow(TOO_LONG);
  } finally {
    runner.stop();
  }
});

test("a process that dies fails its search; one that died between searches is not reused", async () => {
  const runner = new HistoryRunner(join(tempDir(), "unused.db"), 5_000, SLOW);
  try {
    await expect(runner.search(filter("crash"))).rejects.toThrow("history search failed: its process exited");
    expect(await runner.search(filter("fast"))).toEqual(EMPTY);
    // Its process exits right after answering: the next search, sent at once or later, gets a fresh one.
    for (const wait of [0, 0, 5, 20, 100]) {
      expect(await runner.search(filter("exit"))).toEqual(EMPTY);
      await Bun.sleep(wait);
      expect(await runner.search(filter("fast"))).toEqual(EMPTY);
    }
  } finally {
    runner.stop();
  }
});
