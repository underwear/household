import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { abandonImport, backupAtDaemonStart, backupFindings, cleanUpAfter, Freezer, takeBackupLock } from "../../src/app/backup-guard";
import { instanceId } from "../../src/app/pet-plane";
import { BackupLock, readBackupLock, readFrozen, STALE_AFTER_MS, writeFrozen } from "../../src/infra/backup-lock";
import { tempDir } from "../helpers";
import { FakeRuntime } from "./fake-runtime";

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
  const first = BackupLock.acquire(stateDir, "export", "pending", { now: () => T0, alive });
  expect(fails(() => BackupLock.acquire(stateDir, "import", "pending", { now: () => T0, alive }))).toBe(`a backup is running (pid ${process.pid}, since 2026-11-03T21:15:07.000Z): wait for it to finish`);
  // Its pid gone: taken over, the old state given back for its cleanup.
  const second = BackupLock.acquire(stateDir, "import", "pending", { now: () => T0, alive: dead });
  expect(second.previous?.nonce).toBe(first.lock.nonce);
  // A heartbeat older than the longest hold: as gone, its pid alive or not.
  const third = BackupLock.acquire(stateDir, "export", "pending", { now: () => T0 + STALE_AFTER_MS, alive });
  expect(third.previous?.nonce).toBe(second.lock.nonce);
  // A holder that failed and said so: stale at once.
  third.lock.fail();
  expect(BackupLock.acquire(stateDir, "export", "pending", { now: () => T0 + STALE_AFTER_MS, alive }).previous?.failed).toBe(true);
});

test("a holder whose lock was taken over (it slept past the limit) stops: it writes nothing, and its release leaves the new holder's lock", () => {
  const stateDir = tempDir();
  const sleeper = BackupLock.acquire(stateDir, "export", "standalone", { now: () => T0, alive }).lock;
  const taker = BackupLock.acquire(stateDir, "export", "pending", { now: () => T0 + STALE_AFTER_MS + 1, alive }).lock;
  expect(fails(() => sleeper.update({ mode: "daemon" }))).toBe("this backup's or restore's lock was taken over (it was stopped too long): it stopped here; run it again");
  sleeper.release();
  const there = readBackupLock(stateDir);
  expect(there && "state" in there ? there.state.nonce : undefined).toBe(taker.nonce);
  expect(there && "state" in there ? there.state.mode : undefined).toBe("pending");
});

test("a lock that cannot be read refuses, naming the file; `takeBackupLock` says whether it made the state dir", () => {
  const stateDir = tempDir();
  writeFileSync(join(stateDir, "backup.lock"), "garbage");
  utimesSync(join(stateDir, "backup.lock"), new Date(T0), new Date(T0));
  expect(fails(() => BackupLock.acquire(stateDir, "export", "pending"))).toBe(`${join(stateDir, "backup.lock")} cannot be read (not JSON): if no backup or restore runs, remove it`);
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
  expect(backupFindings(stateDir, T0, dead)).toEqual([{ ok: false, text: `backup: VM ${name} was paused for a backup (since 2026-11-03T21:15:07.000Z) and could not be resumed: msb resume ${name}` }]);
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
  expect(lines).toEqual([`resumed ${name}: a backup paused it (since t) and stopped before it resumed it`]);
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
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [{ path: config, aside: `${config}.bak-S` }, { path: database, aside: `${database}.bak-S` }, { path: missing, aside: `${missing}.bak-S` }], written: [config, database, auth], homes: ["volume household.work.sibling.home"] } });
  cut.fail();
  const lines: string[] = [];
  abandonImport(stateDir, (line) => lines.push(line), { now: T0, alive });
  expect(readFileSync(config, "utf8")).toBe("my config");
  expect(readFileSync(`${config}.abandoned-S`, "utf8")).toBe("restored config");
  expect(readFileSync(database, "utf8")).toBe("my db");
  expect(readFileSync(join(`${auth}.abandoned-S`, "auth.json"), "utf8")).toBe("restored auth");
  expect(existsSync(auth)).toBe(false);
  expect(lines).toContain(`not found: ${missing}.bak-S — it cannot be put back; there is no ${missing}`);
  expect(lines).toContain("replaced by the restore, cannot be put back: volume household.work.sibling.home");
  expect(lines.at(-1)).toBe("abandoned, 1 of what it moved aside not found (above): Household can start; check its config before you do");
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
  abandonImport(stateDir, (line) => lines.push(line), { yes: true });
  expect(readBackupLock(stateDir)).toBeUndefined();
  expect(lines).toEqual([`cleared ${join(stateDir, "backup.lock")}: nothing was put back; look for *.bak-* files beside the config and the database`]);
});

test("status and doctor say a backup running, one stopped, and a VM it left paused", () => {
  const stateDir = tempDir();
  const { lock } = BackupLock.acquire(stateDir, "export", "daemon", { now: () => T0, alive });
  writeFrozen(stateDir, { freezer: "cli", pid: process.pid, nonce: lock.nonce, entries: [{ vm: "household.work.sibling", since: "t" }] });
  expect(backupFindings(stateDir, T0, alive)).toEqual([
    { ok: true, text: `backup: a backup is running (pid ${process.pid}, since 2026-11-03T21:15:07.000Z)` },
    { ok: true, text: "backup: VM household.work.sibling is paused while its files are copied (since t)" },
  ]);
  expect(backupFindings(stateDir, T0, dead)).toEqual([
    { ok: true, text: `backup: an export stopped (pid ${process.pid}, since 2026-11-03T21:15:07.000Z); the next export, import or start clears it` },
    { ok: true, text: "backup: VM household.work.sibling was left paused by a backup that stopped (since t): the next start, export or import resumes it (or: msb resume household.work.sibling)" },
  ]);
});
