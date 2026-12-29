// The structural single-instance guard (P2.3, D-66): one daemon per state dir, decided before anything of it is read,
// and a lock that never needs removing by hand: stale when its pid is gone or not this user's, written in another boot,
// or no lock at all; taken over by exactly one taker.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdInstanceLock, instanceLockFile, lockHolder, SAME_BOOT_MS, type PidState } from "../../src/infra/instance-lock";
import { tempDir } from "../helpers";
import { raceTakers } from "./lock-race";

const BOOT = Date.parse("2026-12-23T07:00:00Z");
const as = (pid: number, states: Record<number, PidState> = {}, boot = BOOT) => ({ pid, boot: () => boot, pidState: (other: number) => states[other] ?? "dead" });
const lockOf = (dir: string) => JSON.parse(readFileSync(instanceLockFile(dir), "utf8")) as { pid: number; boot: number; nonce: string; holder: string };

test("one holder per state dir: a live one of this boot refuses the next, saying who; released, it is free again", async () => {
  const dir = tempDir();
  const lock = await holdInstanceLock(dir, as(4242));
  expect(lockOf(dir)).toMatchObject({ pid: 4242, boot: BOOT, holder: "daemon" });
  expect(statSync(instanceLockFile(dir)).mode & 0o777).toBe(0o600);
  await expect(holdInstanceLock(dir, as(4343, { 4242: "alive" }))).rejects.toThrow("a daemon is already running (pid 4242): stop it first");
  await expect(holdInstanceLock(dir, { ...as(4343, { 4242: "alive" }), holder: "import" })).rejects.toThrow("a daemon is already running (pid 4242)");
  lock.release();
  expect(existsSync(instanceLockFile(dir))).toBe(false);
  const importing = await holdInstanceLock(dir, { ...as(4343), holder: "import" });
  await expect(holdInstanceLock(dir, as(4444, { 4343: "alive" }))).rejects.toThrow("`house import` is running (pid 4343)");
  importing.release();
});

test("after a reboot or a power cut its pid may be anyone's: a lock of another boot is taken over, though the pid is alive", async () => {
  const dir = tempDir();
  await holdInstanceLock(dir, as(4242, {}, BOOT - 3 * 3600_000)); // the boot before; never released (a power cut)
  const lock = await holdInstanceLock(dir, as(5151, { 4242: "alive" }));
  expect(lockOf(dir)).toMatchObject({ pid: 5151, boot: BOOT });
  lock.release();
  // The same boot as read a little apart (the clock adjusted meanwhile): still that boot.
  await holdInstanceLock(dir, as(4242, {}, BOOT + SAME_BOOT_MS - 1));
  await expect(holdInstanceLock(dir, as(5151, { 4242: "alive" }))).rejects.toThrow("pid 4242");
});

test("a lock whose pid is gone, or is another user's (EPERM: no Household of this state dir), is taken over", async () => {
  for (const state of ["dead", "foreign"] as const) {
    const dir = tempDir();
    await holdInstanceLock(dir, as(4242));
    const lock = await holdInstanceLock(dir, as(5151, { 4242: state }));
    expect({ state, pid: lockOf(dir).pid }).toEqual({ state, pid: 5151 });
    lock.release();
  }
});

test("a file that is no lock (an old one's bare pid, a torn write) is taken over once it is not being written; nothing is left aside", async () => {
  const dir = tempDir();
  writeFileSync(instanceLockFile(dir), "4242");
  const old = new Date(Date.now() - 10_000);
  utimesSync(instanceLockFile(dir), old, old);
  const lock = await holdInstanceLock(dir, as(5151, { 4242: "alive" }));
  expect(lockOf(dir).pid).toBe(5151);
  expect(readdirSync(dir).filter((name) => name.includes(".stale-"))).toEqual([]);
  lock.release();
});

test("a takeover's mutex its taker left (it died mid-takeover) is cleared by the next taker, which then takes the stale lock", async () => {
  const dir = tempDir();
  await holdInstanceLock(dir, as(4242));
  writeFileSync(`${instanceLockFile(dir)}.takeover`, "999");
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${instanceLockFile(dir)}.takeover`, old, old);
  const lock = await holdInstanceLock(dir, as(5151, { 4242: "dead" }));
  expect(lockOf(dir).pid).toBe(5151);
  expect(readdirSync(dir).filter((name) => name.includes("takeover"))).toEqual([]);
  lock.release();
});

test("a release never removes another holder's lock (it was taken over meanwhile)", async () => {
  const dir = tempDir();
  const first = await holdInstanceLock(dir, as(4242));
  // Taken over as stale while it slept: another's now.
  const second = await holdInstanceLock(dir, as(5151, { 4242: "dead" }));
  first.release();
  expect(lockOf(dir).pid).toBe(5151);
  second.release();
  expect(existsSync(instanceLockFile(dir))).toBe(false);
});

test("the real checks: this process is alive and this boot is now; a lock it holds refuses another pid", async () => {
  const dir = tempDir();
  const lock = await holdInstanceLock(dir);
  await expect(holdInstanceLock(dir, { pid: process.pid + 1 })).rejects.toThrow(`(pid ${process.pid})`);
  lock.release();
});

test("a stale lock taken over by many at once: exactly one wins, the others are refused by it", async () => {
  const dir = tempDir();
  // A holder of the boot before (a power cut): stale for every taker.
  writeFileSync(instanceLockFile(dir), JSON.stringify({ pid: 1, boot: 0, nonce: "0".repeat(32), holder: "daemon", started: "2026-01-01T00:00:00.000Z" }));
  const outputs = await raceTakers("daemon", dir);
  expect(outputs.filter((output) => output === "won")).toHaveLength(1);
  expect(outputs.filter((output) => output.startsWith("refused: a daemon is already running"))).toHaveLength(7);
  expect(readdirSync(dir).filter((name) => name.includes(".stale-"))).toEqual([]);
}, 20_000);

test("house import and house migrate take the daemon's lock: refused while a daemon holds it, before they touch anything", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  // A daemon of this boot, alive (this process), holds the state dir; its control socket is not up yet (still starting).
  const lock = await holdInstanceLock(dirs.HOUSEHOLD_STATE_DIR);
  try {
    const main = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
    for (const args of [["import", join(tempDir(), "backup.tar.gz")], ["migrate", "apply"], ["migrate", "restore", "pre-migrate-x"]]) {
      const run = Bun.spawn(["bun", main, ...args], { env: { ...process.env, ...dirs }, stdout: "pipe", stderr: "pipe" });
      const output = (await new Response(run.stdout).text()) + (await new Response(run.stderr).text());
      expect({ args, code: await run.exited, refused: output.includes(`a daemon is already running (pid ${process.pid})`) }).toEqual({ args, code: 1, refused: true });
    }
    expect(readdirSync(dirs.HOUSEHOLD_STATE_DIR)).toEqual(["daemon.lock"]);
  } finally {
    lock.release();
  }
}, 30_000);

test("a lock that makes its state dir removes it on release while nothing else is in it; one with something in it stays", async () => {
  const parent = tempDir();
  const dir = join(parent, "state");
  (await holdInstanceLock(dir, { ...as(4242), makeDir: true })).release();
  expect(existsSync(dir)).toBe(false);
  const lock = await holdInstanceLock(dir, { ...as(4242), makeDir: true });
  writeFileSync(join(dir, "household.db"), "");
  lock.release();
  expect(readdirSync(dir)).toEqual(["household.db"]);
});

test("a lock found stale, then taken by another before this taker's mutex: read again under the mutex, it is held, never removed", async () => {
  const dir = tempDir();
  await holdInstanceLock(dir, as(4242)); // its holder, gone
  let swapped = false;
  const pidStates = (pid: number): PidState => {
    if (pid === 4242 && !swapped) {
      // Meanwhile another taker took it over and holds it now (alive, of this boot).
      swapped = true;
      writeFileSync(instanceLockFile(dir), JSON.stringify({ pid: 5555, boot: BOOT, nonce: "5".repeat(32), holder: "daemon", started: "2026-12-23T08:00:00.000Z" }));
      return "dead";
    }
    return pid === 5555 ? "alive" : "dead";
  };
  await expect(holdInstanceLock(dir, { pid: 6666, boot: () => BOOT, pidState: pidStates })).rejects.toThrow("a daemon is already running (pid 5555)");
  expect(lockOf(dir).pid).toBe(5555);
});


test("a taker that stalls under its mutex never removes the lock another took meanwhile, nor that taker's mutex", async () => {
  const dir = tempDir();
  await holdInstanceLock(dir, as(4242)); // its holder, gone
  const mutex = `${instanceLockFile(dir)}.takeover`;
  const states = { 4242: "dead" as const, 5151: "alive" as const };
  let other: Promise<unknown> | undefined;
  const stalled = holdInstanceLock(dir, {
    ...as(6666, states),
    // It has judged the old lock stale, under its mutex, and stalls past the mutex's time: another taker clears its
    // mutex, removes the old lock and takes its own.
    onJudged: async () => {
      const old = new Date(Date.now() - 60_000);
      utimesSync(mutex, old, old);
      other = holdInstanceLock(dir, as(5151, states));
      await other;
    },
  });
  await expect(stalled).rejects.toThrow("a daemon is already running (pid 5151)");
  await other;
  expect(lockOf(dir).pid).toBe(5151);
  expect(readdirSync(dir).filter((name) => name !== "daemon.lock")).toEqual([]);
});

test("a lock alive and ours but of another boot as read now: held while a daemon answers on the control socket, taken over when none does", async () => {
  const dir = tempDir();
  await holdInstanceLock(dir, as(4242, {}, BOOT - 3 * 3600_000));
  await expect(holdInstanceLock(dir, { ...as(5151, { 4242: "alive" }), probe: async () => true })).rejects.toThrow("pid 4242");
  const lock = await holdInstanceLock(dir, { ...as(5151, { 4242: "alive" }), probe: async () => false });
  expect(lockOf(dir).pid).toBe(5151);
  lock.release();
  // A gone or foreign pid of another boot needs no probe: it is stale whatever answers.
  await holdInstanceLock(dir, as(4242, {}, BOOT - 3 * 3600_000));
  let probed = false;
  (await holdInstanceLock(dir, { ...as(5151, { 4242: "foreign" }), probe: async () => { probed = true; return true; } })).release();
  expect(probed).toBe(false);
});

test("a clock stepped back since a file was written (its age negative) counts it as old: a torn lock is taken over at once", async () => {
  const dir = tempDir();
  writeFileSync(instanceLockFile(dir), "{torn");
  const future = new Date(Date.now() + 3600_000);
  utimesSync(instanceLockFile(dir), future, future);
  const started = Date.now();
  const lock = await holdInstanceLock(dir, as(5151));
  expect(lockOf(dir).pid).toBe(5151);
  expect(Date.now() - started).toBeLessThan(1000);
  lock.release();
});

test("Opus M2: lockHolder judges a lock as the instance lock does: alive, this user's and this boot; a lock of another boot is no holder", async () => {
  const dir = tempDir();
  const lock = await holdInstanceLock(dir, as(41, {}, BOOT));
  try {
    expect(lockHolder(dir, { boot: () => BOOT, pidState: () => "alive" })).toMatchObject({ pid: 41, holder: "daemon" });
    expect(lockHolder(dir, { boot: () => BOOT + SAME_BOOT_MS - 1, pidState: () => "alive" })?.pid).toBe(41);
    // Written in another boot: its pid may be anyone's now (a reused pid of this very test, say).
    expect(lockHolder(dir, { boot: () => BOOT + SAME_BOOT_MS + 1_000, pidState: () => "alive" })).toBeUndefined();
    expect(lockHolder(dir, { boot: () => BOOT, pidState: () => "dead" })).toBeUndefined();
    expect(lockHolder(dir, { boot: () => BOOT, pidState: () => "foreign" })).toBeUndefined();
  } finally { lock.release(); }
  expect(lockHolder(dir)).toBeUndefined();
  writeFileSync(instanceLockFile(dir), "not a lock");
  expect(lockHolder(dir)).toBeUndefined();
});
