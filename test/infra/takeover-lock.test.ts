// The takeover machinery both state-dir locks share (infra/takeover-lock.ts): exactly one taker wins a stale lock, a
// dead taker's mutex is cleared by one clearer, and nothing a crash leaves beside a lock gets in anyone's way.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLOCK_LEEWAY_MS, elapsedSince, sweepTemporaries } from "../../src/infra/file-lock";
import { ageOf, tryMutex } from "../../src/infra/takeover-lock";
import { tempDir } from "../helpers";

const taker = join(import.meta.dir, "lock-taker.ts");

/** Each lock, with a lock in its file that every taker judges stale, and what its refusal starts with. */
const locks = {
  // A holder of the boot before (a power cut), its pid 1 (another user's: no Household).
  daemon: { file: "daemon.lock", stale: { pid: 1, boot: 0, nonce: "0".repeat(32), holder: "daemon", started: "2026-01-01T00:00:00.000Z" }, refused: "refused: a daemon is already running" },
  // Its holder failed and said so.
  backup: { file: "backup.lock", stale: { pid: process.pid, nonce: "0".repeat(32), kind: "export", mode: "standalone", started: "2026-11-03T21:15:07.000Z", heartbeat: Date.now(), failed: true }, refused: "refused: a backup is running" },
};

/** Eight takers of `kind`'s lock in `dir` at once: what each printed. */
async function race(kind: keyof typeof locks, dir: string): Promise<string[]> {
  const runs = Array.from({ length: 8 }, () => Bun.spawn(["bun", taker, kind, dir], { stdout: "pipe", stderr: "pipe" }));
  return Promise.all(runs.map(async (run) => { await run.exited; return (await new Response(run.stdout).text()).trim(); }));
}

for (const kind of ["daemon", "backup"] as const) {
  const { file, stale, refused } = locks[kind];

  test(`${kind}.lock: a stale lock taken over by eight processes at once, round after round: exactly one wins, the others are refused by it`, async () => {
    for (let round = 0; round < 8; round++) {
      const dir = tempDir();
      writeFileSync(join(dir, file), JSON.stringify(stale));
      const outputs = await race(kind, dir);
      expect(outputs.filter((output) => output === "won")).toHaveLength(1);
      expect(outputs.filter((output) => output !== "won").every((output) => output.startsWith(refused))).toBe(true);
      // Released by its winner: nothing left, no mutex, no temporary file.
      expect(readdirSync(dir)).toEqual([]);
    }
  }, 120_000);

  test(`${kind}.lock: a mutex its taker left (it died mid-takeover) is cleared by one clearer; one taker wins, nothing is left`, async () => {
    for (let round = 0; round < 4; round++) {
      const dir = tempDir();
      writeFileSync(join(dir, file), JSON.stringify(stale));
      const mutex = join(dir, `${file}.takeover`);
      writeFileSync(mutex, "f".repeat(32));
      const old = new Date(Date.now() - 60_000);
      utimesSync(mutex, old, old);
      const outputs = await race(kind, dir);
      expect(outputs.filter((output) => output === "won")).toHaveLength(1);
      expect(outputs.filter((output) => output !== "won").every((output) => output.startsWith(refused))).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
    }
  }, 120_000);
}

/** A lock path in a new dir, and its mutex, holding `text` and written a minute ago (its taker gone). */
function deadMutex(text = "dead") {
  const dir = tempDir();
  const lock = join(dir, "x.lock");
  const mutex = `${lock}.takeover`;
  writeFileSync(mutex, text);
  const old = new Date(Date.now() - 60_000);
  utimesSync(mutex, old, old);
  return { dir, lock, mutex };
}

test("a clearer leaves a dead mutex to the clearer at work on it (its `.clear`); one a dead clearer left is cleared in turn", () => {
  const { dir, lock, mutex } = deadMutex();
  writeFileSync(`${mutex}.clear`, "another clearer");
  expect(tryMutex(lock)).toBeUndefined();
  expect(readFileSync(mutex, "utf8")).toBe("dead");
  // That clearer died too: its `.clear`, once as old, goes; then the dead mutex; then the mutex is taken.
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${mutex}.clear`, old, old);
  expect(tryMutex(lock)).toBeUndefined();
  expect(tryMutex(lock)).toBeUndefined();
  const held = tryMutex(lock);
  expect(held?.still()).toBe(true);
  held!.release();
  expect(readdirSync(dir)).toEqual([]);
});

test("a clearer never removes a mutex other than the dead one it judged: one made since stays, read again under its `.clear` and once moved aside", () => {
  // Made anew before the clearer holds its `.clear`: read again there, left.
  const first = deadMutex();
  let calls = 0;
  const swapAt = (call: number, mutex: string, text: string) => () => {
    if (++calls === call) { rmSync(mutex); writeFileSync(mutex, text); }
    return Date.now();
  };
  expect(tryMutex(first.lock, swapAt(1, first.mutex, "fresh"))).toBeUndefined();
  expect(readFileSync(first.mutex, "utf8")).toBe("fresh");
  expect(readdirSync(first.dir)).toEqual(["x.lock.takeover"]);
  // Made anew between that read and the move: moved aside, found not the dead one, linked back.
  const second = deadMutex();
  calls = 0;
  expect(tryMutex(second.lock, swapAt(2, second.mutex, "fresh"))).toBeUndefined();
  expect(readFileSync(second.mutex, "utf8")).toBe("fresh");
  expect(readdirSync(second.dir)).toEqual(["x.lock.takeover"]);
});

test("a file just written is now, never long ago: its time is often a fraction of a millisecond ahead of the clock", () => {
  expect(elapsedSince(1000.4, 1000)).toBe(0);
  expect(elapsedSince(1000, 1500)).toBe(500);
  expect(elapsedSince(1000 + CLOCK_LEEWAY_MS + 1, 1000)).toBe(Number.POSITIVE_INFINITY); // the clock stepped back since
  expect(elapsedSince(1000 + CLOCK_LEEWAY_MS + 1, 1000, false)).toBe(0); // where a pid tells, or it ages out later
  const dir = tempDir();
  for (let round = 0; round < 500; round++) {
    const file = join(dir, `f${round}`);
    writeFileSync(file, "x");
    expect(ageOf(file)).toBeLessThan(1_000);
  }
});

test("a second taker right after the first never clears its mutex, nor a clearer's `.clear` made just now", () => {
  const dir = tempDir();
  const lock = join(dir, "x.lock");
  for (let round = 0; round < 500; round++) {
    const first = tryMutex(lock);
    expect(first?.still()).toBe(true);
    expect(tryMutex(lock)).toBeUndefined();
    expect(first!.still()).toBe(true);
    first!.release();
  }
  const mutex = `${lock}.takeover`;
  const old = new Date(Date.now() - 60_000);
  for (let round = 0; round < 300; round++) {
    writeFileSync(mutex, "dead");
    utimesSync(mutex, old, old);
    writeFileSync(`${mutex}.clear`, `clearer ${round}`);
    expect(tryMutex(lock)).toBeUndefined();
    expect(readFileSync(`${mutex}.clear`, "utf8")).toBe(`clearer ${round}`);
    expect(readFileSync(mutex, "utf8")).toBe("dead");
    rmSync(`${mutex}.clear`);
  }
});

test("a temporary file just written is swept only where no one writes one (age 0), never by the minute's sweep", () => {
  const dir = tempDir();
  const path = join(dir, "parked.json");
  for (let round = 0; round < 300; round++) {
    const temporary = join(dir, `.parked.json.${round.toString(16).padStart(8, "0")}.new`);
    writeFileSync(temporary, "x");
    sweepTemporaries(path);
    expect(existsSync(temporary)).toBe(true);
    sweepTemporaries(path, 0);
    expect(existsSync(temporary)).toBe(false);
  }
});
