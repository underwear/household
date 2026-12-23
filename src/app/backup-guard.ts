import { existsSync, lstatSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { HouseholdError } from "../core/errors";
import { BackupLock, cutOffRestore, heldBy, lockLive, pidAlive, readBackupLock, readFrozen, sweepStaging, writeFrozen, BACKUP_LOCK_FILE, FROZEN_FILE, type FrozenRecord, type LockState } from "../infra/backup-lock";
import type { ContainerInfo, ContainerRuntime } from "../infra/runtime";
import { instanceId, lineageOf, ownerOf } from "./pet-plane";
import { join } from "node:path";

/*
 * What keeps a backup's pause from sticking, and one backup or restore at a time (infra/backup-lock.ts): the lock as
 * export, import and a daemon's start meet it, the freezer that records each VM a backup pauses before it pauses it, and
 * the cleanup of what a holder that is gone left (VMs it paused, what it staged). Also `house import --abandon`.
 */

type Runtime = Pick<ContainerRuntime, "container" | "pause" | "unpause">;

/** Who pauses: a command holding the lock (its nonce), or the daemon. */
export interface FreezerId { freezer: FrozenRecord["freezer"]; nonce?: string; pid?: number }

/**
 * Pauses VMs for a backup, each recorded (with its lineage) before it is paused, and resumed, its record dropped, after.
 * One whose resume fails stays recorded (`unresumed`): what resumes it later, or doctor's `msb resume`, finds it.
 */
export class Freezer {
  constructor(private readonly stateDir: string, private readonly runtime: Runtime, private readonly who: FreezerId, private readonly now: () => Date = () => new Date()) {}

  private record(change: (record: FrozenRecord) => FrozenRecord): void {
    const there = readFrozen(this.stateDir);
    const base: FrozenRecord = there && "record" in there && there.record.freezer === this.who.freezer && there.record.nonce === this.who.nonce
      ? there.record
      : { freezer: this.who.freezer, pid: this.who.pid ?? process.pid, ...(this.who.nonce ? { nonce: this.who.nonce } : {}), entries: there && "record" in there ? there.record.entries : [] };
    writeFrozen(this.stateDir, change(base));
  }

  /** Pauses running VM `vm` (`info`: as just read), recorded first. */
  async freeze(vm: string, info: ContainerInfo): Promise<void> {
    this.record((record) => ({ ...record, entries: [...record.entries.filter((entry) => entry.vm !== vm), { vm, lineage: lineageOf(info), since: this.now().toISOString() }] }));
    await this.runtime.pause(vm);
  }

  /** Resumes `vm` (one not paused: nothing to do), its record dropped; one that fails stays recorded as unresumed. */
  async thaw(vm: string): Promise<void> {
    try {
      await this.runtime.unpause(vm);
    } catch (error) {
      this.record((record) => ({ ...record, entries: record.entries.map((entry) => (entry.vm === vm ? { ...entry, unresumed: true as const } : entry)) }));
      throw error;
    }
    this.record((record) => ({ ...record, entries: record.entries.filter((entry) => entry.vm !== vm) }));
  }
}

/**
 * Resumes what a backup whose holder is gone left paused: each recorded VM still this instance's, still paused, and
 * still the one recorded (its lineage: a VM made again under the name is left alone); and removes what it staged. One
 * that fails to resume stays recorded, for doctor. `liveNonce`: the lock's holder now, whose own record is left alone.
 */
export async function cleanUpAfter(stateDir: string, runtime: Runtime, log: (line: string) => void, liveNonce?: string): Promise<void> {
  sweepStaging(stateDir);
  const there = readFrozen(stateDir);
  if (!there) return;
  if ("unreadable" in there) return log(`${join(stateDir, FROZEN_FILE)} cannot be read (${there.unreadable}): a VM a backup paused may still be paused (house doctor)`);
  const { record } = there;
  if (record.freezer === "cli" && record.nonce !== undefined && record.nonce === liveNonce) return;
  const mine = instanceId(stateDir);
  const left: FrozenRecord["entries"] = [];
  for (const entry of record.entries) {
    const info = await runtime.container(entry.vm).catch(() => undefined);
    if (!info || ownerOf(info) !== mine || info.state !== "paused" || (entry.lineage !== undefined && lineageOf(info) !== entry.lineage)) continue;
    try {
      await runtime.unpause(entry.vm);
      log(`resumed ${entry.vm}: a backup paused it (since ${entry.since}) and stopped before it resumed it`);
    } catch {
      left.push({ ...entry, unresumed: true });
    }
  }
  writeFrozen(stateDir, left.length ? { ...record, entries: left } : undefined);
}

/**
 * A lock taken, the stale one it took over (for the taker to clean up after, once it has its runtime), and whether
 * taking it made the state dir (a refusal then leaves no state dir, as it found none).
 */
export interface HeldLock { lock: BackupLock; previous?: LockState; madeStateDir?: true }

/** Gives the lock up; the state dir too, when taking the lock made it and nothing else is in it. */
export function releaseHeld(held: HeldLock, stateDir: string): void {
  held.lock.release();
  if (held.madeStateDir) try { rmdirSync(stateDir); } catch { /* something is in it: it stays */ }
}

/**
 * The lock for an export or import, taken before anything asks whether a daemon runs. Another running refuses; a restore
 * cut off midway refuses an export (it is the import's to finish or abandon). A stale one taken over comes back as
 * `previous`: the taker cleans up after it (`cleanUpAfter`) once it has its runtime.
 */
export function takeBackupLock(stateDir: string, kind: LockState["kind"], options: Parameters<typeof BackupLock.acquire>[3] = {}): HeldLock {
  if (kind === "export") {
    const there = readBackupLock(stateDir);
    if (there && "state" in there && there.state.phase?.name === "committing" && !lockLive(there.state, (options.now ?? Date.now)(), options.alive)) throw new HouseholdError(cutOffRestore(there.state.phase));
  }
  const made = !existsSync(stateDir);
  return { ...BackupLock.acquire(stateDir, kind, "pending", options), ...(made ? { madeStateDir: true as const } : {}) };
}

/**
 * A daemon's start, right after it holds its socket (the one instance): refused while an export without a daemon or an
 * import runs, or after a restore cut off midway; otherwise what a backup that is gone left paused or staged is cleaned
 * up (a daemon's own record is stale at once: it is the only daemon). A daemon-mode export's own pauses are its own.
 */
export async function backupAtDaemonStart(stateDir: string, runtime: Runtime, log: (line: string) => void, now = Date.now(), alive = pidAlive): Promise<void> {
  const there = readBackupLock(stateDir);
  if (there && "unreadable" in there) throw new HouseholdError(`${join(stateDir, BACKUP_LOCK_FILE)} cannot be read (${there.unreadable}): if no backup or restore runs, remove it, then start`);
  const state = there?.state;
  const live = state ? lockLive(state, now, alive) : false;
  if (state && live && (state.kind === "import" || state.mode !== "daemon")) throw new HouseholdError(`${heldBy(state)}: start Household once it is done`);
  if (state && !live && state.phase?.name === "committing") throw new HouseholdError(cutOffRestore(state.phase));
  await cleanUpAfter(stateDir, runtime, log, live ? state!.nonce : undefined);
}

/** One line of what a backup or restore is doing, or left: `ok: false` for what needs the owner. */
export interface BackupFinding { ok: boolean; text: string }

/** What `house status` and `house doctor` say of backups: one running, a restore cut off, VMs a backup left paused. */
export function backupFindings(stateDir: string, now = Date.now(), alive = pidAlive): BackupFinding[] {
  const findings: BackupFinding[] = [];
  const there = readBackupLock(stateDir);
  let live: LockState | undefined;
  if (there && "unreadable" in there) findings.push({ ok: false, text: `backup: ${join(stateDir, BACKUP_LOCK_FILE)} cannot be read (${there.unreadable}): if no backup or restore runs, remove it` });
  else if (there) {
    const { state } = there;
    if (lockLive(state, now, alive)) {
      live = state;
      findings.push({ ok: true, text: `backup: ${heldBy(state)}` });
    } else if (state.phase?.name === "committing") findings.push({ ok: false, text: `backup: ${cutOffRestore(state.phase)}` });
    else findings.push({ ok: true, text: `backup: an ${state.kind} stopped (pid ${state.pid}, since ${state.started}); the next export, import or start clears it` });
  }
  const frozen = readFrozen(stateDir);
  if (frozen && "unreadable" in frozen) findings.push({ ok: false, text: `backup: ${join(stateDir, FROZEN_FILE)} cannot be read (${frozen.unreadable}): a VM a backup paused may still be paused` });
  else if (frozen) {
    const ours = frozen.record.freezer === "cli" && live !== undefined && frozen.record.nonce === live.nonce;
    for (const entry of frozen.record.entries) {
      if (entry.unresumed) findings.push({ ok: false, text: `backup: VM ${entry.vm} was paused for a backup (since ${entry.since}) and could not be resumed: msb resume ${entry.vm}` });
      else if (ours) findings.push({ ok: true, text: `backup: VM ${entry.vm} is paused while its files are copied (since ${entry.since})` });
      else findings.push({ ok: true, text: `backup: VM ${entry.vm} was left paused by a backup that stopped (since ${entry.since}): the next start, export or import resumes it (or: msb resume ${entry.vm})` });
    }
  }
  return findings;
}

/**
 * `house import --abandon`: after a restore cut off midway (its lock stale, committing), puts back what it moved aside
 * (`*.bak-<suffix>`), sets what it had written in their place aside (`*.abandoned-<suffix>`, never deleted), and says what
 * could not be put back (an aside gone, the homes it replaced). Then the lock goes, so Household starts again. A lock
 * that cannot be read is cleared only with `yes`, nothing put back.
 */
export function abandonImport(stateDir: string, log: (line: string) => void, { yes = false, now = Date.now(), alive = pidAlive }: { yes?: boolean; now?: number; alive?: (pid: number) => boolean } = {}): void {
  const there = readBackupLock(stateDir);
  const file = join(stateDir, BACKUP_LOCK_FILE);
  if (!there) throw new HouseholdError("no restore was cut off: nothing to abandon");
  if ("unreadable" in there) {
    if (!yes) throw new HouseholdError(`${file} cannot be read (${there.unreadable}), so what the restore moved aside is not known: nothing can be put back. Run \`house import --abandon --yes\` to clear it anyway, then look for *.bak-* files by hand`);
    rmSync(file, { force: true });
    log(`cleared ${file}: nothing was put back; look for *.bak-* files beside the config and the database`);
    return;
  }
  const { state } = there;
  if (lockLive(state, now, alive)) throw new HouseholdError(`${heldBy(state)}: nothing to abandon while it runs`);
  if (state.phase?.name !== "committing") throw new HouseholdError("no restore was cut off midway (the last one stopped before it changed anything): nothing to abandon");
  const { lock } = BackupLock.acquire(stateDir, "import", "standalone", { now: () => now, alive });
  try {
    const { suffix, moved, written, homes } = state.phase;
    const abandoned = `.abandoned-${suffix}`;
    const setAside = (path: string) => {
      if (!lstatSync(path, { throwIfNoEntry: false })) return;
      renameSync(path, `${path}${abandoned}`);
      log(`set aside what the restore wrote: ${path} → ${path}${abandoned}`);
    };
    const missing: string[] = [];
    for (const { path, aside } of moved) {
      if (!lstatSync(aside, { throwIfNoEntry: false })) {
        missing.push(aside);
        log(`not found: ${aside} — it cannot be put back; ${existsSync(path) ? `${path} stays as the restore wrote it` : `there is no ${path}`}`);
        continue;
      }
      setAside(path);
      renameSync(aside, path);
      log(`put back: ${aside} → ${path}`);
    }
    for (const path of written) if (!moved.some((each) => each.path === path)) setAside(path);
    for (const home of homes) log(`replaced by the restore, cannot be put back: ${home}`);
    log(missing.length ? `abandoned, ${missing.length} of what it moved aside not found (above): Household can start; check its config before you do` : "abandoned: Household is as it was before the restore, but for the homes it replaced (above)");
  } finally {
    lock.release();
  }
}
