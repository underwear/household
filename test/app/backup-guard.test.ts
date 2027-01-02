import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { abandonImport, backupAtDaemonStart, backupFindings, cleanUpAfter, Freezer, refuseStartForBackup, stagedContents, takeBackupLock } from "../../src/app/backup-guard";
import { withFileLock } from "../../src/infra/file-lock";
import { instanceId } from "../../src/app/pet-plane";
import { BackupLock, newStaging, partialArchive, readBackupLock, readFrozen, stagingLeft, STALE_AFTER_MS, sweepStaging, writeFrozen } from "../../src/infra/backup-lock";
import { HostHomeStorage } from "../../src/infra/home-storage";
import { runCommand } from "../../src/infra/process";
import { rename } from "node:fs/promises";
import { tempDir } from "../helpers";
import { FakeRuntime } from "./fake-runtime";
import { raceTakers } from "../infra/lock-race";

const dead = () => false;
const alive = () => true;
const T0 = Date.parse("2026-11-03T21:15:07.000Z");

/** A state dir, a fake runtime with VM `name` of this instance (lineage `lineage`) in `state`. */
function vmSetup(state = "paused", lineage = "l1", name = "household.work.sibling") {
  const stateDir = tempDir();
  const runtime = new FakeRuntime();
  runtime.containers.set(name, { state, labels: { "household.owner": instanceId(stateDir), "household.vm": lineage } });
  return { stateDir, runtime, name };
}

const fails = (work: () => unknown) => { try { work(); } catch (error) { return (error as Error).message; } throw new Error("did not fail"); };

test("one backup or restore at a time: a live lock refuses, saying who; a dead, failed or silent one is taken over, once", () => {
  const stateDir = tempDir();
  const first = BackupLock.acquire(stateDir, "import", "pending", { now: () => T0, alive });
  expect(fails(() => BackupLock.acquire(stateDir, "export", "pending", { now: () => T0, alive }))).toBe(`a restore is running (pid ${process.pid}, since 2026-11-03T21:15:07.000Z): wait for it to finish (if none runs, this clears at 2026-11-03T21:30:07.000Z)`);
  // Its pid gone: taken over, the old state given back for its cleanup.
  const second = BackupLock.acquire(stateDir, "import", "pending", { now: () => T0, alive: dead });
  expect(second.previous?.nonce).toBe(first.lock.nonce);
  // A heartbeat older than the longest hold: as gone, its pid alive or not.
  const third = BackupLock.acquire(stateDir, "import", "pending", { now: () => T0 + STALE_AFTER_MS, alive, settleMs: 0 });
  expect(third.previous?.nonce).toBe(second.lock.nonce);
  // A holder that failed and said so: stale at once.
  third.lock.fail();
  expect(BackupLock.acquire(stateDir, "export", "pending", { now: () => T0 + STALE_AFTER_MS, alive }).previous?.failed).toBe(true);
});

test("a holder whose lock was taken over (it slept past the limit) stops: it writes nothing, and its release leaves the new holder's lock", () => {
  const stateDir = tempDir();
  const sleeper = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  const taker = BackupLock.acquire(stateDir, "export", "pending", { now: () => T0 + STALE_AFTER_MS + 1, alive, settleMs: 0 }).lock;
  expect(fails(() => sleeper.update({ mode: "daemon" }))).toBe("this backup's or restore's lock was taken over (it was stopped too long): it stopped here; run it again");
  sleeper.release();
  const there = readBackupLock(stateDir);
  expect(there && "state" in there ? there.state.nonce : undefined).toBe(taker.nonce);
  expect(there && "state" in there ? there.state.mode : undefined).toBe("pending");
});

test("an export whose process is there is never taken over, however old its heartbeat (asleep, stopped), said failed or not: its pid gone, it is", () => {
  const stateDir = tempDir();
  const exporter = BackupLock.acquire(stateDir, "export", "daemon", { now: () => T0, alive });
  for (const late of [STALE_AFTER_MS + 1, 10 * STALE_AFTER_MS]) {
    expect(fails(() => BackupLock.acquire(stateDir, "import", "pending", { now: () => T0 + late, alive, settleMs: 0 }))).toBe(`a backup is running (pid ${process.pid}, since 2026-11-03T21:15:07.000Z): wait for it to finish (if none runs, this clears once process ${process.pid} ends)`);
  }
  // It goes on as it was: its own check before publishing finds the lock still its own.
  expect(() => exporter.lock.update({})).not.toThrow();
  // One that said it failed, its process still there: held all the same.
  exporter.lock.fail();
  expect(fails(() => BackupLock.acquire(stateDir, "import", "pending", { now: () => T0, alive }))).toContain("a backup is running");
  expect(BackupLock.acquire(stateDir, "import", "pending", { now: () => T0 + STALE_AFTER_MS + 1, alive: dead }).previous?.nonce).toBe(exporter.lock.nonce);
});

test("a stale lock taken over by many processes at once: exactly one wins, the others are refused by it", async () => {
  // A few rounds: a race between takers shows only now and then.
  for (let round = 0; round < 6; round++) {
    const stateDir = tempDir();
    // Its holder failed and said so: stale for every taker at once.
    writeFileSync(join(stateDir, "backup.lock"), JSON.stringify({ pid: process.pid, nonce: "0".repeat(32), kind: "import", mode: "standalone", started: "2026-11-03T21:15:07.000Z", heartbeat: Date.now(), failed: true }));
    const outputs = await raceTakers("backup", stateDir);
    expect(outputs.filter((output) => output === "won")).toHaveLength(1);
    expect(outputs.filter((output) => output !== "won").every((output) => output.startsWith("refused: a backup is running"))).toBe(true);
    expect(readdirSync(stateDir)).toEqual([]);
  }
}, 60_000);

test("a taker that dies while it makes a lock leaves none, never an empty one: the next start or taker goes on without the owner", async () => {
  const crash = join(import.meta.dir, "backup-lock-crash.ts");
  const stateDir = tempDir();
  const backup = Bun.spawn(["bun", crash, "backup", stateDir], { stdout: "pipe", stderr: "pipe" });
  expect(await backup.exited).toBe(9);
  expect(readBackupLock(stateDir)).toBeUndefined();
  expect(() => refuseStartForBackup(stateDir)).not.toThrow();
  BackupLock.acquire(stateDir, "export", "pending").lock.release();
  // The same for a file lock (the parked store's): the next editor takes it at once.
  const store = join(tempDir(), "store");
  const file = Bun.spawn(["bun", crash, "file", store], { stdout: "pipe", stderr: "pipe" });
  expect(await file.exited).toBe(9);
  expect(existsSync(`${store}.lock`)).toBe(false);
  expect(await withFileLock(store, async () => "taken", 100)).toBe("taken");
});

test("a takeover's mutex its taker left (it died mid-takeover) is cleared by the next taker, which then takes the stale lock", () => {
  const stateDir = tempDir();
  const first = BackupLock.acquire(stateDir, "export", "pending", { now: () => T0, alive }).lock;
  writeFileSync(join(stateDir, "backup.lock.takeover"), "999");
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(stateDir, "backup.lock.takeover"), old, old);
  const { lock, previous } = BackupLock.acquire(stateDir, "import", "pending", { now: () => T0, alive: dead });
  expect(previous?.nonce).toBe(first.nonce);
  expect(readdirSync(stateDir)).toEqual(["backup.lock"]);
  lock.release();
  expect(readdirSync(stateDir)).toEqual([]);
});

test("a lock that cannot be read refuses, naming the file; `takeBackupLock` says whether it made the state dir", () => {
  const stateDir = tempDir();
  writeFileSync(join(stateDir, "backup.lock"), "garbage");
  utimesSync(join(stateDir, "backup.lock"), new Date(T0), new Date(T0));
  expect(fails(() => BackupLock.acquire(stateDir, "export", "pending"))).toBe(`${join(stateDir, "backup.lock")} cannot be read (not JSON): if no backup or restore runs, run \`house import --abandon --yes\` to clear it: it keeps that file aside as backup.lock.unreadable-<time> and puts nothing back (look for *.bak-* files beside the config and the database)`);
  const fresh = join(tempDir(), "state");
  expect(takeBackupLock(fresh, "import").madeStateDir).toBe(true);
});

test("the freezer records a VM before it pauses it, drops it once resumed, and keeps one whose resume failed", async () => {
  const { stateDir, runtime, name } = vmSetup("running");
  const seen: unknown[] = [];
  const freezer = new Freezer(stateDir, { container: runtime.container.bind(runtime), unpause: runtime.unpause.bind(runtime), pause: async (vm) => { seen.push(readFrozen(stateDir)); await runtime.pause(vm); } }, { freezer: "cli", nonce: "n1" }, () => new Date(T0));
  await freezer.freeze(name, (await runtime.container(name))!);
  expect(seen).toEqual([{ record: { freezer: "cli", pid: process.pid, nonce: "n1", entries: [{ vm: name, lineage: "l1", since: "2026-11-03T21:15:07.000Z" }] } }]);
  await freezer.thaw(name);
  expect(readFrozen(stateDir)).toBeUndefined();
  await freezer.freeze(name, (await runtime.container(name))!);
  runtime.fail.add("unpause");
  await expect(freezer.thaw(name)).rejects.toThrow("msb resume failed");
  expect(readFrozen(stateDir)).toMatchObject({ record: { entries: [{ vm: name, unresumed: true }] } });
  expect(backupFindings(stateDir, T0, dead)).toEqual([{ ok: false, text: `backup: bot work/sibling (VM ${name}) was paused for a backup (since 2026-11-03T21:15:07.000Z) and could not be resumed: msb resume ${name} (the next start, export or import tries again)` }]);
});

test("what a holder that is gone left: its VMs resumed (still ours, paused, the same VM), its staging swept; a live holder's own left alone", async () => {
  const { stateDir, runtime, name } = vmSetup("paused", "l1");
  runtime.containers.set("household.work.remade", { state: "paused", labels: { "household.owner": instanceId(stateDir), "household.vm": "l2" } });
  runtime.containers.set("household.work.foreign", { state: "paused", labels: { "household.owner": "someone-else", "household.vm": "l3" } });
  runtime.containers.set("household.work.running", { state: "running", labels: { "household.owner": instanceId(stateDir), "household.vm": "l4" } });
  const entries = [
    { vm: name, lineage: "l1", since: "t" },
    { vm: "household.work.remade", lineage: "l-old", since: "t" }, // made again under the name since: not that one
    { vm: "household.work.foreign", lineage: "l3", since: "t" },
    { vm: "household.work.running", lineage: "l4", since: "t" }, // resumed by someone else already
    { vm: "household.work.gone", since: "t" },
  ];
  writeFrozen(stateDir, { freezer: "cli", pid: 1, nonce: "live", entries });
  mkdirSync(join(stateDir, "backup-staging", "x"), { recursive: true });
  await cleanUpAfter(stateDir, runtime, () => {}, "live");
  expect(runtime.calls).toEqual([]); // the live holder's own: left alone
  expect(existsSync(join(stateDir, "backup-staging"))).toBe(false);
  const lines: string[] = [];
  await cleanUpAfter(stateDir, runtime, (line) => lines.push(line));
  expect(runtime.calls).toEqual([`unpause ${name}`]);
  expect(lines).toEqual([`resumed bot work/sibling (VM ${name}): a backup paused it (since t) and stopped before it resumed it`]);
  expect(readFrozen(stateDir)).toBeUndefined();
  // One that fails to resume stays, for doctor.
  runtime.containers.get(name)!.state = "paused";
  writeFrozen(stateDir, { freezer: "daemon", pid: 1, entries: [{ vm: name, lineage: "l1", since: "t" }] });
  runtime.fail.add("unpause");
  await cleanUpAfter(stateDir, runtime, () => {});
  expect(readFrozen(stateDir)).toEqual({ record: { freezer: "daemon", pid: 1, entries: [{ vm: name, lineage: "l1", since: "t", unresumed: true }] } });
});

test("a daemon's start: refused while an export without a daemon or an import runs, or after a restore cut off; a daemon-mode export's pauses left to it; a gone one's resumed", async () => {
  const { stateDir, runtime, name } = vmSetup("paused");
  for (const [kind, mode] of [["export", "pending"], ["export", "standalone"], ["import", "standalone"]] as const) {
    const { lock } = BackupLock.acquire(stateDir, kind, mode, { now: () => T0, alive });
    await expect(backupAtDaemonStart(stateDir, runtime, () => {}, T0, alive)).rejects.toThrow(`a ${kind === "export" ? "backup" : "restore"} is running (pid ${process.pid}, since 2026-11-03T21:15:07.000Z): start Household once it is done`);
    lock.release();
  }
  // A daemon-mode export runs: the start goes on, and leaves the export's own pause alone.
  const { lock } = BackupLock.acquire(stateDir, "export", "daemon", { now: () => T0, alive });
  writeFrozen(stateDir, { freezer: "cli", pid: process.pid, nonce: lock.nonce, entries: [{ vm: name, lineage: "l1", since: "t" }] });
  await backupAtDaemonStart(stateDir, runtime, () => {}, T0, alive);
  expect(runtime.calls).toEqual([]);
  // That export gone: its pause is resumed.
  await backupAtDaemonStart(stateDir, runtime, () => {}, T0, dead);
  expect(runtime.calls).toEqual([`unpause ${name}`]);
  lock.release();
  // A restore cut off midway.
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  cut.update({ phase: { name: "committing", suffix: "20261103T211507Z", at: "2026-11-03T21:15:07.000Z", moved: [], written: [], homes: [] } });
  cut.fail();
  const says = "a restore stopped midway at 2026-11-03T21:15:07.000Z: run `house import --force <file>` again, or `house import --abandon` to put back what it moved aside (*.bak-20261103T211507Z)";
  await expect(backupAtDaemonStart(stateDir, runtime, () => {}, T0, alive)).rejects.toThrow(says);
  expect(fails(() => takeBackupLock(stateDir, "export"))).toBe(says);
  expect(backupFindings(stateDir, T0, alive)).toEqual([{ ok: false, text: `backup: ${says}` }]);
});

test("`house import --abandon`: puts back what was moved aside, sets the restored files aside, lists what it cannot put back; then Household may start", async () => {
  const stateDir = tempDir();
  const config = join(tempDir(), "household.yaml");
  const database = join(stateDir, "household.db");
  const auth = join(tempDir(), "codex-auth", "codex");
  for (const [path, text] of [[config, "restored config"], [`${config}.bak-S`, "my config"], [database, "restored db"], [`${database}.bak-S`, "my db"]] as const) writeFileSync(path, text);
  mkdirSync(auth, { recursive: true });
  writeFileSync(join(auth, "auth.json"), "restored auth");
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  const missing = join(stateDir, "install.key");
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [{ path: config, aside: `${config}.bak-S`, done: true }, { path: database, aside: `${database}.bak-S`, done: true }, { path: missing, aside: `${missing}.bak-S`, done: true }], written: [{ path: config, done: true }, { path: database, done: true }, { path: auth, done: true }], homes: [{ path: "volume household.work.sibling.home", done: true }, { path: "volume household.work.stool.home" }] } });
  cut.fail();
  const lines: string[] = [];
  // An original it moved aside is missing: all else put back and set aside, but Household stays stopped until the owner
  // accepts that (`--yes`), the way out said.
  const way = `check the config and the database as they are now, then run \`house import --abandon --yes\` to accept that and let Household start (what the abandon set aside is kept as *.abandoned-S, never deleted)`;
  expect(fails(() => abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive }))).toBe(`1 of what the restore moved aside was not found (above), so Household stays stopped: ${way}`);
  expect(() => refuseStartForBackup(stateDir, T0, dead)).toThrow(`a restore's abandon found what it had moved aside missing (${missing}.bak-S), so Household stays stopped: ${way}`);
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive: dead, yes: true });
  expect(readFileSync(config, "utf8")).toBe("my config");
  expect(readFileSync(`${config}.abandoned-S`, "utf8")).toBe("restored config");
  expect(readFileSync(database, "utf8")).toBe("my db");
  expect(readFileSync(join(`${auth}.abandoned-S`, "auth.json"), "utf8")).toBe("restored auth");
  expect(existsSync(auth)).toBe(false);
  expect(lines).toContain(`not found: ${missing}.bak-S — it cannot be put back; there is no ${missing}`);
  expect(lines).toContain("replaced by the restore, cannot be put back: volume household.work.sibling.home");
  // Only the homes it did replace are said.
  expect(lines.join("\n")).not.toContain("household.work.stool.home");
  expect(lines).toContain("parked data the restore wrote stays parked (house status lists it)");
  expect(lines.at(-1)).toBe("abandoned, 1 of what it moved aside not found (above), accepted: Household can start; check its config before you do");
  // The phase is cleared: the start goes on.
  expect(readBackupLock(stateDir)).toBeUndefined();
  await backupAtDaemonStart(stateDir, new FakeRuntime(), () => {}, T0, alive);
  expect(fails(() => abandonImport(stateDir, () => {}))).toBe("no restore was cut off: nothing to abandon");
});

test("`--abandon` refuses while a restore runs or when none was cut off midway; a lock it cannot read is cleared only with --yes", () => {
  const stateDir = tempDir();
  const running = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  expect(fails(() => abandonImport(stateDir, () => {}, { now: T0, alive }))).toBe(`a restore is running (pid ${process.pid}, since 2026-11-03T21:15:07.000Z): nothing to abandon while it runs`);
  running.update({ phase: { name: "checking" } });
  expect(fails(() => abandonImport(stateDir, () => {}, { now: T0, alive: dead }))).toBe("no restore was cut off midway (the last one stopped before it changed anything): nothing to abandon");
  writeFileSync(join(stateDir, "backup.lock"), "garbage");
  expect(fails(() => abandonImport(stateDir, () => {}))).toStartWith(`${join(stateDir, "backup.lock")} cannot be read (not JSON), so what the restore moved aside is not known`);
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { yes: true, now: T0 });
  expect(readBackupLock(stateDir)).toBeUndefined();
  // Kept aside, never deleted: what it holds may still be read by hand.
  const kept = join(stateDir, "backup.lock.unreadable-20261103T211507Z");
  expect(readFileSync(kept, "utf8")).toBe("garbage");
  expect(lines).toEqual([`cleared ${join(stateDir, "backup.lock")} (kept as ${kept}): nothing was put back; look for *.bak-* files beside the config and the database`]);
});

test("status and doctor say a backup running, one stopped, and a VM it left paused", () => {
  const stateDir = tempDir();
  const { lock } = BackupLock.acquire(stateDir, "export", "daemon", { now: () => T0, alive });
  writeFrozen(stateDir, { freezer: "cli", pid: process.pid, nonce: lock.nonce, entries: [{ vm: "household.work.sibling", since: "t" }] });
  expect(backupFindings(stateDir, T0, alive)).toEqual([
    { ok: true, text: `backup: a backup is running (pid ${process.pid}, since 2026-11-03T21:15:07.000Z)` },
    { ok: true, text: "backup: bot work/sibling (VM household.work.sibling) is paused while its files are copied (since t)" },
  ]);
  expect(backupFindings(stateDir, T0, dead)).toEqual([
    { ok: true, text: `backup: an export stopped (pid ${process.pid}, since 2026-11-03T21:15:07.000Z); the next export, import or start clears it` },
    { ok: true, text: "backup: bot work/sibling (VM household.work.sibling) was left paused by a backup that stopped (since t): the next start, export or import resumes it (or: msb resume household.work.sibling)" },
  ]);
});


test("a frozen VM whose state cannot be read is kept, and said, never dropped as gone", async () => {
  const { stateDir, runtime, name } = vmSetup("paused");
  writeFrozen(stateDir, { freezer: "daemon", pid: 1, entries: [{ vm: name, lineage: "l1", since: "t" }] });
  const lines: string[] = [];
  await cleanUpAfter(stateDir, { ...runtime, container: async () => { throw new Error("msb list failed"); }, pause: runtime.pause.bind(runtime), unpause: runtime.unpause.bind(runtime) }, (line) => lines.push(line));
  expect(readFrozen(stateDir)).toEqual({ record: { freezer: "daemon", pid: 1, entries: [{ vm: name, lineage: "l1", since: "t" }] } });
  expect(lines).toEqual([`bot work/sibling (VM ${name}): a backup paused it (since t); its state could not be read, so it may still be paused (house doctor)`]);
});

test("an abandon cut off itself keeps the record as far as it got; run again, it goes on; never over an earlier abandoned copy; what was never moved is left", async () => {
  const stateDir = tempDir();
  const folder = tempDir();
  const config = join(folder, "household.yaml");
  const locked = join(tempDir(), "locked");
  mkdirSync(locked);
  const database = join(locked, "household.db");
  const never = join(folder, "never.key");
  for (const [path, text] of [[config, "restored config"], [`${config}.bak-S`, "my config"], [`${config}.abandoned-S`, "an earlier abandon's"], [database, "restored db"], [`${database}.bak-S`, "my db"], [never, "mine, never moved"]] as const) writeFileSync(path, text);
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [
    { path: database, aside: `${database}.bak-S`, done: true }, { path: config, aside: `${config}.bak-S`, done: true }, { path: never, aside: `${never}.bak-S` },
  ], written: [{ path: database, done: true }, { path: config, done: true }], homes: [] } });
  cut.fail();
  chmodSync(locked, 0o500); // the database's folder cannot be written: the abandon stops at its first step
  try {
    expect(() => abandonImport(stateDir, () => {}, { now: T0, alive })).toThrow();
  } finally {
    chmodSync(locked, 0o700);
  }
  // Its record is the restore's, whole, as it took it over.
  const there = readBackupLock(stateDir);
  expect(there && "state" in there && there.state.phase?.name === "committing" ? there.state.phase.moved.map(({ path }) => path) : []).toEqual([database, config, never]);
  expect(readFileSync(config, "utf8")).toBe("restored config");
  await expect(backupAtDaemonStart(stateDir, new FakeRuntime(), () => {}, T0, alive)).rejects.toThrow("a restore stopped midway");
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive });
  expect(readFileSync(database, "utf8")).toBe("my db");
  expect(readFileSync(config, "utf8")).toBe("my config");
  expect(readFileSync(`${config}.abandoned-S-2`, "utf8")).toBe("restored config");
  expect(readFileSync(`${config}.abandoned-S`, "utf8")).toBe("an earlier abandon's");
  expect(readFileSync(never, "utf8")).toBe("mine, never moved");
  expect(lines.at(-1)).toBe("abandoned: Household is as it was before the restore");
  expect(readBackupLock(stateDir)).toBeUndefined();
});

test("abandon decides by the disk (A): a move done but never recorded is put back; a write done but never recorded is set aside", () => {
  const stateDir = tempDir();
  const folder = tempDir();
  const config = join(folder, "household.yaml");
  const auth = join(folder, "codex-auth", "codex");
  writeFileSync(`${config}.bak-S`, "my config"); // moved aside, its record's write failed: not marked done
  mkdirSync(auth, { recursive: true });
  writeFileSync(join(auth, "auth.json"), "restored auth"); // written, not marked done
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [{ path: config, aside: `${config}.bak-S` }], written: [{ path: config }, { path: auth }], homes: [] } });
  cut.fail();
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive });
  expect(readFileSync(config, "utf8")).toBe("my config");
  expect(readFileSync(join(`${auth}.abandoned-S`, "auth.json"), "utf8")).toBe("restored auth");
  expect(lines.at(-1)).toBe("abandoned: Household is as it was before the restore");
});

test("an abandon that stops says what to do", () => {
  const stateDir = tempDir();
  const locked = join(tempDir(), "locked");
  mkdirSync(locked);
  const database = join(locked, "household.db");
  writeFileSync(`${database}.bak-S`, "my db");
  writeFileSync(database, "restored db");
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [{ path: database, aside: `${database}.bak-S`, done: true }], written: [], homes: [] } });
  cut.fail();
  chmodSync(locked, 0o500);
  try {
    expect(() => abandonImport(stateDir, () => {}, { now: T0, alive })).toThrow("Fix that, then run `house import --abandon` again (it goes on from where it stopped)");
  } finally {
    chmodSync(locked, 0o700);
  }
});

test("a home a cut-off restore left half extracted is said by doctor, and removed by --abandon or the next start", async () => {
  const stateDir = tempDir();
  const half = (root: string) => {
    const stage = join(stateDir, root, ".household-home-restore-ab12");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "home.tar"), Buffer.alloc(3 * 1024 ** 2));
    return stage;
  };
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [], written: [], homes: [{ path: "volume household.work.sibling.home", done: true }] } });
  cut.fail();
  const home = half("homes");
  const skills = half("house-skills");
  // Its working copy too (the archive it unpacked): while it is cut off, a start and an export refuse, so neither is said.
  const copy = newStaging(stateDir, "import", "f".repeat(32));
  writeFileSync(join(copy, "household.yaml"), "keys");
  const said = backupFindings(stateDir, T0, dead).map(({ text }) => text);
  const removes = "`house import --abandon`, or the restore run again to its end (`house import --force <file>`), removes it";
  expect(said).toContain(`backup: a restore that stopped left part of a home at ${home} (3 MB): ${removes}`);
  expect(said).toContain(`backup: a restore that stopped left part of a home at ${skills} (3 MB): ${removes}`);
  expect(said).toContain(`backup: a backup or restore that stopped left its working copy at ${copy} (it holds the config's keys and every home): ${removes}`);
  expect(() => refuseStartForBackup(stateDir, T0, dead)).toThrow("a restore stopped midway");
  expect(() => takeBackupLock(stateDir, "export", { now: () => T0, alive: dead })).toThrow("a restore stopped midway");
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive });
  expect(existsSync(home) || existsSync(skills) || existsSync(copy)).toBe(false);
  expect(lines).toContain("removed the cut-off restore's working copy");
  expect(backupFindings(stateDir, T0, dead)).toEqual([]);
  expect(lines).toContain(`removed what a cut-off restore left of a home: ${home}`);
  // A home it did replace: said so, at the end too.
  expect(lines.at(-1)).toBe("abandoned: Household is as it was before the restore, but for the homes it replaced (above)");
  // Left again (a restore cut off before it recorded anything): the next start removes it.
  const again = half("homes");
  const { runtime } = vmSetup("running");
  await backupAtDaemonStart(stateDir, runtime, () => {});
  expect(existsSync(again)).toBe(false);
  expect(backupFindings(stateDir, T0, dead)).toEqual([]);
});

test("doctor says what an earlier Household's export or import left in the system's temporary folder, and never removes it", () => {
  const stateDir = tempDir();
  const tmp = tempDir();
  mkdirSync(join(tmp, "household-import-AbCd12"));
  writeFileSync(join(tmp, "household-export-not-a-folder"), "");
  mkdirSync(join(tmp, "something-else"));
  // Empty (an import killed before it unpacked anything): said as it is, a warning, never "it holds every home".
  expect(backupFindings(stateDir, T0, dead, tmp)).toEqual([{ ok: true, text: `backup: an export or import of an earlier Household left an empty working folder at ${join(tmp, "household-import-AbCd12")} (no files in it): remove it once no export or import runs` }]);
  mkdirSync(join(tmp, "household-import-AbCd12", "archive", "volumes"), { recursive: true });
  mkdirSync(join(tmp, "household-import-AbCd12", "tls"));
  expect(backupFindings(stateDir, T0, dead, tmp)[0]!.text).toContain("an empty working folder");
  // Only what holds no secret (the list of contents, shared skills): a warning that says what it has.
  writeFileSync(join(tmp, "household-import-AbCd12", "archive", "manifest.json"), "{}");
  mkdirSync(join(tmp, "household-import-AbCd12", "archive", "skills"));
  writeFileSync(join(tmp, "household-import-AbCd12", "archive", "skills", "work.tar"), "x".repeat(2048));
  expect(backupFindings(stateDir, T0, dead, tmp)).toEqual([{ ok: true, text: `backup: an export or import of an earlier Household left part of a working copy at ${join(tmp, "household-import-AbCd12")} (2 files, 3 KB: shared skills, the backup's list of contents; no keys, data or homes): remove it once no export or import runs` }]);
  // Keys and homes: a failure, naming them.
  writeFileSync(join(tmp, "household-import-AbCd12", "archive", "household.yaml"), "keys: {}");
  writeFileSync(join(tmp, "household-import-AbCd12", "archive", "volumes", "household.work.sibling.home.tar"), "home");
  writeFileSync(join(tmp, "household-import-AbCd12", "archive", "volumes", "household.work.other.home.tar"), "home");
  expect(backupFindings(stateDir, T0, dead, tmp)).toEqual([{ ok: false, text: `backup: an export or import of an earlier Household left its working copy at ${join(tmp, "household-import-AbCd12")} (5 files, 3 KB: the config with its keys, 2 homes, shared skills, the backup's list of contents): remove it once no export or import runs` }]);
  // A file of no part of a backup Household knows: it may hold anything, so it fails too.
  const other = join(tmp, "household-export-Zz9");
  mkdirSync(other);
  writeFileSync(join(other, "partial.tmp"), "?");
  expect(backupFindings(stateDir, T0, dead, tmp).find((finding) => finding.text.includes(other))).toEqual({ ok: false, text: `backup: an export or import of an earlier Household left its working copy at ${other} (1 file, 1 KB: 1 other file or folder): remove it once no export or import runs` });
  expect(existsSync(join(tmp, "household-import-AbCd12"))).toBe(true);
  expect(existsSync(other)).toBe(true);
  // Status asks without it (a shared folder, read by doctor only).
  expect(backupFindings(stateDir, T0, dead)).toEqual([]);
});

const VOLUME = "household.work.sibling.home";

/** A state dir whose bot has a home holding `memory`, and a home archive of `restored` to restore over it. */
async function homeToRestore(memory = "the old home", restored = "the restored home") {
  const stateDir = tempDir();
  const root = join(stateDir, "homes");
  mkdirSync(join(root, VOLUME), { recursive: true });
  writeFileSync(join(root, VOLUME, "memory.md"), memory);
  const source = join(tempDir(), "home");
  mkdirSync(source);
  writeFileSync(join(source, "memory.md"), restored);
  const tar = join(tempDir(), "home.tar");
  expect((await runCommand(["tar", "-cf", tar, "-C", source, "."])).ok).toBe(true);
  return { stateDir, root, home: join(root, VOLUME), tar };
}

const stagesIn = (root: string) => readdirSync(root).filter((name) => name.startsWith(".household-home-restore-"));

/**
 * A restore cut off midway, its record naming `homes` (the lock it leaves, failed, as committing), begun at `at` (by
 * default an hour ago: before any stage a test made, as a restore that made them would have begun).
 */
function cutOff(stateDir: string, homes: string[], at = new Date(Date.now() - 3_600_000).toISOString()) {
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive }).lock;
  cut.update({ phase: { name: "committing", suffix: "S", at, moved: [], written: [], homes: homes.map((volume) => ({ path: `volume ${volume}` })) } });
  cut.fail();
}

test("a restore whose rollback failed keeps the old home in its stage: its --abandon puts it back, never deletes it", async () => {
  const { stateDir, root, home, tar } = await homeToRestore();
  let moves = 0;
  const failing = new HostHomeStorage(root, async (from, to) => {
    // The live home moved aside; then neither the restored one in, nor the old one back.
    if (++moves >= 2) throw Object.assign(new Error("no rename"), { code: "EIO" });
    await rename(from, to);
  });
  await expect(failing.loadVolume(VOLUME, tar)).rejects.toThrow("old Household home retained at");
  expect(existsSync(home)).toBe(false);
  // The import it was part of failed there: cut off, its record naming the home.
  cutOff(stateDir, [VOLUME]);
  const said = backupFindings(stateDir, T0, dead).map(({ text }) => text);
  expect(said.some((text) => text.startsWith(`backup: your previous home of ${VOLUME} is at `) && text.endsWith("moved aside by a restore that stopped: `house import --abandon` puts it back"))).toBe(true);
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive });
  expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("the old home");
  expect(stagesIn(root)).toEqual([]);
  expect(lines.some((line) => line.includes("put back") && line.includes(VOLUME))).toBe(true);
});

test("a restore killed between its two renames: its old home is put back by --abandon or the next start; the half-restored copy goes", async () => {
  const { stateDir, root, home, tar } = await homeToRestore();
  const killMidway = async () => {
    const killed = Bun.spawn(["bun", join(import.meta.dir, "home-restore-killed.ts"), root, VOLUME, tar], { stdout: "pipe", stderr: "pipe" });
    expect(await killed.exited).toBe(9);
    // The owner's only copy of the old home is in the stage now; the home itself is gone.
    expect(existsSync(home)).toBe(false);
    expect(stagesIn(root)).toHaveLength(1);
  };
  // The restore it was part of cut off midway: `--abandon` puts the old home back.
  await killMidway();
  cutOff(stateDir, [VOLUME]);
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive });
  expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("the old home");
  expect(stagesIn(root)).toEqual([]);
  expect(lines.some((line) => line.startsWith(`put back the home a cut-off restore had moved aside: ${root}/.household-home-restore-${VOLUME}.`) && line.endsWith(`/previous → ${home}`))).toBe(true);
  // Again, and its restore's record gone: any other cleanup (a start, an export, an import) removes the half-made copy
  // and keeps the old home where it is, for the owner, never putting it back on its own.
  await killMidway();
  await cleanUpAfter(stateDir, vmSetup("running").runtime, () => {});
  expect(existsSync(home)).toBe(false);
  const [stage] = stagesIn(root);
  expect(readFileSync(join(root, stage!, "previous", "memory.md"), "utf8")).toBe("the old home");
  expect(readdirSync(join(root, stage!))).toEqual(["previous"]);
});

test("two cut-off restores of one home: its --abandon puts back the home its own restore moved aside (its stage named for it), never an older restore's", async () => {
  const { stateDir, root, home, tar } = await homeToRestore("a newer home");
  // An older restore's stage, given up on another way: the home it moved aside kept there, for the owner.
  const older = join(root, `.household-home-restore-${VOLUME}+20261101T090000Z.ab12cd`);
  mkdirSync(join(older, "previous"), { recursive: true });
  writeFileSync(join(older, "previous", "memory.md"), "the oldest home");
  // This restore (its record's suffix "S"), killed between its two renames: the live home is in its own stage.
  const killed = Bun.spawn(["bun", join(import.meta.dir, "home-restore-killed.ts"), root, VOLUME, tar, "S"], { stdout: "pipe", stderr: "pipe" });
  expect(await killed.exited).toBe(9);
  expect(existsSync(home)).toBe(false);
  const mine = stagesIn(root).filter((name) => join(root, name) !== older);
  expect(mine).toHaveLength(1);
  expect(mine[0]).toStartWith(`.household-home-restore-${VOLUME}+S.`);
  cutOff(stateDir, [VOLUME]);
  const said = backupFindings(stateDir, T0, dead).map(({ text }) => text);
  expect(said).toContain(`backup: your previous home of ${VOLUME} is at ${join(root, mine[0]!, "previous")}, moved aside by a restore that stopped: \`house import --abandon\` puts it back`);
  expect(said).toContain(`backup: your previous home of ${VOLUME}, kept by a restore that stopped, is at ${join(older, "previous")}: move it back to ${home}, or delete it`);
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive });
  expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("a newer home");
  expect(readFileSync(join(older, "previous", "memory.md"), "utf8")).toBe("the oldest home");
  expect(lines).toContain(`put back the home a cut-off restore had moved aside: ${join(root, mine[0]!, "previous")} → ${home}`);
  expect(lines).toContain(`kept: your previous home of ${VOLUME}, kept by a restore that stopped, is at ${join(older, "previous")}: move it back to ${home}, or delete it`);
});

/** A stage beside the homes, as a restore left it: the home it moved aside (`previous`, holding `memory`). */
function stageWith(root: string, name: string, memory: string): string {
  const stage = join(root, name);
  mkdirSync(join(stage, "previous"), { recursive: true });
  writeFileSync(join(stage, "previous", "memory.md"), memory);
  return stage;
}

test("an upgrade between two cut-off restores of one home: --abandon puts back what its own restore moved aside, never an older restore's from before stages were named for their restore", async () => {
  const { stateDir, root, home, tar } = await homeToRestore("the latest home");
  // From before the upgrade: a restore cut off, given up on another way; the home it moved aside kept in its stage.
  const older = stageWith(root, `.household-home-restore-${VOLUME}.ab12cd`, "an older home");
  await Bun.sleep(20);
  const began = new Date().toISOString();
  await Bun.sleep(20);
  // This restore (suffix "S"), killed between its renames: the latest home is in its own stage, the home missing.
  const killed = Bun.spawn(["bun", join(import.meta.dir, "home-restore-killed.ts"), root, VOLUME, tar, "S"], { stdout: "pipe", stderr: "pipe" });
  expect(await killed.exited).toBe(9);
  expect(existsSync(home)).toBe(false);
  const mine = join(root, stagesIn(root).find((name) => name.includes("+S."))!);
  cutOff(stateDir, [VOLUME], began);
  const said = backupFindings(stateDir, T0, dead).map(({ text }) => text);
  expect(said).toContain(`backup: your previous home of ${VOLUME} is at ${join(mine, "previous")}, moved aside by a restore that stopped: \`house import --abandon\` puts it back`);
  expect(said).toContain(`backup: your previous home of ${VOLUME}, kept by a restore that stopped, is at ${join(older, "previous")}: move it back to ${home}, or delete it`);
  abandonImport(stateDir, () => {}, { now: T0, alive });
  expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("the latest home");
  expect(readFileSync(join(older, "previous", "memory.md"), "utf8")).toBe("an older home");
});

test("a stage from before stages were named for their restore, made before the cut-off restore began, is never that restore's: kept, not put back", async () => {
  const { stateDir, root, home } = await homeToRestore();
  rmSync(home, { recursive: true });
  const older = stageWith(root, `.household-home-restore-${VOLUME}.ab12cd`, "an older home");
  await Bun.sleep(20);
  cutOff(stateDir, [VOLUME], new Date().toISOString());
  expect(backupFindings(stateDir, T0, dead).map(({ text }) => text)).toContain(`backup: your previous home of ${VOLUME}, kept by a restore that stopped, is at ${join(older, "previous")}: move it back to ${home}, or delete it`);
  abandonImport(stateDir, () => {}, { now: T0, alive });
  expect(existsSync(home)).toBe(false);
  expect(readFileSync(join(older, "previous", "memory.md"), "utf8")).toBe("an older home");
});

test("a restore run again over one cut off, cut off again: of its two stages of one home, --abandon puts back the older, which holds the home it replaced", async () => {
  const { stateDir, root, home } = await homeToRestore();
  rmSync(home, { recursive: true });
  // The first run moved the original home aside; the second (the same restore, its record merged) moved aside what
  // the first had restored. Named so that the newer sorts first by name: the order is their age, never their names.
  const original = stageWith(root, `.household-home-restore-${VOLUME}+S.zz9999`, "the original home");
  await Bun.sleep(20);
  const restored = stageWith(root, `.household-home-restore-${VOLUME}+S.aa0000`, "the first run's restored home");
  cutOff(stateDir, [VOLUME]);
  const said = backupFindings(stateDir, T0, dead).map(({ text }) => text);
  expect(said.filter((text) => text.endsWith("`house import --abandon` puts it back"))).toEqual([`backup: your previous home of ${VOLUME} is at ${join(original, "previous")}, moved aside by a restore that stopped: \`house import --abandon\` puts it back`]);
  abandonImport(stateDir, () => {}, { now: T0, alive });
  expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("the original home");
  expect(readFileSync(join(restored, "previous", "memory.md"), "utf8")).toBe("the first run's restored home");
});

test("a restore begun before an update, run again after it and cut off again: --abandon puts back the original home from its first run's stage, whatever the rerun left", async () => {
  for (const rerun of ["moved aside the first run's copy", "cut off while extracting"] as const) {
    const { stateDir, root, home } = await homeToRestore();
    rmSync(home, { recursive: true });
    const began = new Date().toISOString();
    await Bun.sleep(20);
    // Its first run, by the version before the update, cut off between its renames: the original home in its stage.
    const first = stageWith(root, `.household-home-restore-${VOLUME}.ab12cd`, "the original home");
    await Bun.sleep(20);
    // Its rerun after the update (the record merged: the same suffix, the same start), cut off again.
    const second = rerun === "moved aside the first run's copy"
      ? stageWith(root, `.household-home-restore-${VOLUME}+S.cd34ef`, "the first run's restored home")
      : join(root, `.household-home-restore-${VOLUME}+S.cd34ef`);
    if (rerun === "cut off while extracting") { mkdirSync(second); writeFileSync(join(second, "home.tar"), "half a tar"); }
    cutOff(stateDir, [VOLUME], began);
    const said = backupFindings(stateDir, T0, dead).map(({ text }) => text);
    expect([rerun, said.filter((text) => text.endsWith("`house import --abandon` puts it back"))]).toEqual([rerun, [`backup: your previous home of ${VOLUME} is at ${join(first, "previous")}, moved aside by a restore that stopped: \`house import --abandon\` puts it back`]]);
    abandonImport(stateDir, () => {}, { now: T0, alive });
    expect([rerun, readFileSync(join(home, "memory.md"), "utf8")]).toEqual([rerun, "the original home"]);
    if (rerun === "moved aside the first run's copy") expect(readFileSync(join(second, "previous", "memory.md"), "utf8")).toBe("the first run's restored home");
  }
});

test("an old home kept beside one restored in its place is never deleted: doctor says it, the owner decides", async () => {
  const { stateDir, root, home } = await homeToRestore("the restored home");
  // As a restore killed after both renames leaves it: the restored home in place, the old one in the stage.
  const stage = join(root, `.household-home-restore-${VOLUME}.ab12cd`);
  mkdirSync(join(stage, "previous"), { recursive: true });
  writeFileSync(join(stage, "previous", "memory.md"), "the old home");
  writeFileSync(join(stage, "home.tar"), "half a tar");
  await backupAtDaemonStart(stateDir, vmSetup("running").runtime, () => {});
  expect(readFileSync(join(home, "memory.md"), "utf8")).toBe("the restored home");
  expect(readFileSync(join(stage, "previous", "memory.md"), "utf8")).toBe("the old home");
  expect(existsSync(join(stage, "home.tar"))).toBe(false);
  expect(backupFindings(stateDir, T0, dead).map(({ text }) => text)).toContain(`backup: your previous home of ${VOLUME}, kept by a restore that stopped, is at ${join(stage, "previous")}: move it back to ${home}, or delete it`);
});

test("a daemon's start while an export through it runs leaves that export's working copy; a gone one's goes", async () => {
  const stateDir = tempDir();
  const { lock } = BackupLock.acquire(stateDir, "export", "daemon", { now: () => T0, alive });
  const live = newStaging(stateDir, "export", lock.nonce);
  writeFileSync(join(live, "household.yaml"), "keys");
  const gone = newStaging(stateDir, "export", "0".repeat(32));
  writeFileSync(join(gone, "household.yaml"), "keys");
  await backupAtDaemonStart(stateDir, vmSetup("running").runtime, () => {}, T0, alive);
  expect(readFileSync(join(live, "household.yaml"), "utf8")).toBe("keys");
  expect(existsSync(gone)).toBe(false);
  lock.release();
});

test("a bot deleted and made again under its name never gets the old bot's home a cut-off restore kept: a start keeps it aside", async () => {
  const { stateDir, root, home } = await homeToRestore();
  // A restore cut off between its renames, then given up on another way (its record gone); the bot deleted since, and a
  // new one made under the name, its home folder not made yet.
  const stage = join(root, `.household-home-restore-${VOLUME}.ab12cd`);
  mkdirSync(stage);
  renameSync(home, join(stage, "previous"));
  await backupAtDaemonStart(stateDir, vmSetup("running").runtime, () => {});
  expect(existsSync(home)).toBe(false);
  expect(readFileSync(join(stage, "previous", "memory.md"), "utf8")).toBe("the old home");
  expect(backupFindings(stateDir, T0, dead).map(({ text }) => text)).toContain(`backup: your previous home of ${VOLUME}, kept by a restore that stopped, is at ${join(stage, "previous")}: move it back to ${home}, or delete it`);
  // Its --abandon would put back only the homes its record names: none of another restore's.
  cutOff(stateDir, ["household.work.other.home"]);
  abandonImport(stateDir, () => {}, { now: T0, alive });
  expect(existsSync(home)).toBe(false);
  expect(existsSync(join(stage, "previous"))).toBe(true);
});

test("a home that is a link, even one leading nowhere, is there: doctor says the old home is kept, as the cleanup keeps it", async () => {
  const { stateDir, root, home } = await homeToRestore();
  const stage = join(root, `.household-home-restore-${VOLUME}.ab12cd`);
  mkdirSync(stage);
  renameSync(home, join(stage, "previous"));
  symlinkSync(join(root, "nowhere"), home);
  cutOff(stateDir, [VOLUME]);
  expect(backupFindings(stateDir, T0, dead).map(({ text }) => text)).toContain(`backup: your previous home of ${VOLUME}, kept by a restore that stopped, is at ${join(stage, "previous")}: move it back to ${home}, or delete it`);
  abandonImport(stateDir, () => {}, { now: T0, alive });
  expect(existsSync(join(stage, "previous", "memory.md"))).toBe(true);
});

test("a daemon's copy for an export through it is no left-over while that export runs", () => {
  const stateDir = tempDir();
  const { lock } = BackupLock.acquire(stateDir, "export", "daemon", { now: () => T0, alive });
  mkdirSync(join(stateDir, "backup-staging", `save-${lock.nonce}-ab12`), { recursive: true });
  expect(backupFindings(stateDir, T0, alive).filter(({ text }) => text.includes("working copy"))).toEqual([]);
  lock.release();
});

test("a working copy left beside a lock that cannot be read is removed once that lock is cleared: doctor says so, not that a start removes it", () => {
  const stateDir = tempDir();
  const copy = newStaging(stateDir, "export", "e".repeat(32));
  writeFileSync(join(stateDir, "backup.lock"), "not json");
  expect(() => refuseStartForBackup(stateDir, T0, dead)).toThrow("cannot be read");
  expect(backupFindings(stateDir, T0, dead).map(({ text }) => text)).toContain(`backup: a backup or restore that stopped left its working copy at ${copy} (it holds the config's keys and every home): once the lock is cleared (\`house import --abandon --yes\`, above), the next export, import or start removes it`);
});

test("what an earlier version's working copy holds is read without following a link out of it", () => {
  const copy = join(tempDir(), "household-import-Ln1");
  mkdirSync(copy);
  const elsewhere = tempDir();
  for (const name of ["a.tar", "b.tar", "c.tar"]) writeFileSync(join(elsewhere, name), "x".repeat(4096));
  symlinkSync(elsewhere, join(copy, "volumes"));
  writeFileSync(join(copy, "manifest.json"), "{}");
  // The link is one entry of its own, never what it points at; and a link may hold anything: no harmless copy.
  expect(stagedContents(copy)).toEqual({ files: 2, bytes: expect.any(Number), over: false, parts: ["homes", "the backup's list of contents"], secret: true });
  expect(stagedContents(copy).bytes).toBeLessThan(4096);
});

test("an export's part left on a folder not there now stays recorded and said until it is gone; a record removes only its own export's part", () => {
  const stateDir = tempDir();
  const folder = join(tempDir(), "disk");
  mkdirSync(folder);
  const nonce = "a".repeat(32);
  const partial = partialArchive(stateDir, join(folder, "x.tar.gz"), nonce);
  writeFileSync(partial, "half an archive");
  // The disk is gone (not mounted, say): nothing proves the part gone, so its record stays and doctor says where.
  renameSync(folder, `${folder}-away`);
  sweepStaging(stateDir);
  expect(stagingLeft(stateDir)).toHaveLength(1);
  expect(backupFindings(stateDir, T0, dead).map(({ text }) => text)).toEqual([`backup: an export that stopped left part of its archive at ${partial} (it may hold the config's keys and homes): its folder is not there now (a disk not mounted, say); once it is, the next export, import or start removes it`]);
  // Back: the next sweep removes the part, then its record.
  renameSync(`${folder}-away`, folder);
  sweepStaging(stateDir);
  expect(existsSync(partial)).toBe(false);
  expect(stagingLeft(stateDir)).toEqual([]);
  // A record naming another export's part (another nonce) removes nothing.
  const other = join(folder, `.y.tar.gz.partial-${"b".repeat(32)}`);
  writeFileSync(other, "someone else's");
  mkdirSync(join(stateDir, "backup-staging"), { recursive: true });
  writeFileSync(join(stateDir, "backup-staging", `export-${nonce}-archive`), other);
  sweepStaging(stateDir);
  expect(readFileSync(other, "utf8")).toBe("someone else's");
  expect(stagingLeft(stateDir)).toEqual([]);
});
