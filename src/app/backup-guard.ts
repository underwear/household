import { existsSync, lstatSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { HouseholdError } from "../core/errors";
import { BackupLock, clearStaleLock, cutOffRestore, missingWayOut, readImportIdentity, unreadableWayOut, writeImportIdentity, heldBy, lockLive, pidAlive, partialGone, partialLeft, readBackupLock, readFrozen, stagingLeft, sweepStaging, writeFrozen, BACKUP_LOCK_FILE, FROZEN_FILE, type FrozenRecord, type ImportPhase, type LockState } from "../infra/backup-lock";
import { holdInstanceLock, InstanceLockHeld, type InstanceLock } from "../infra/instance-lock";
import { restoreStages, settleRestoreStages, type RestoreStage } from "../infra/home-storage";
import { houseSkillsRoot } from "../infra/house-skills";
import type { ContainerInfo, ContainerRuntime } from "../infra/runtime";
import { homeRestoresLeft, settleHomeRestores } from "./homes";
import { instanceId, lineageOf, ownerOf } from "./pet-plane";
import { basename, dirname, join } from "node:path";
import { refuseOnRestoreMarker, restoreMarkerProblem } from "./migrate-restore";
import { sweepStagedBeside } from "./backup-data";

/*
 * What keeps a backup's pause from sticking, and one backup or restore at a time (infra/backup-lock.ts): the lock as
 * export, import and a daemon's start meet it, the freezer that records each VM a backup pauses before it pauses it, and
 * the cleanup of what a holder that is gone left (VMs it paused, what it staged). Also `house import --abandon`.
 *
 * The two locks of a state dir, in one order everywhere: the daemon's lock (`daemon.lock`, infra/instance-lock.ts) first,
 * then the backup lock; given up in reverse, on every path. A daemon takes its lock, then reads the backup lock (and
 * gives its own up when that refuses the start). An import and `--abandon` take both (no daemon may run); an export and
 * `house parked` take both with Household stopped, and only the backup lock (daemon mode) when a daemon holds its lock,
 * going through it: a daemon starting meanwhile holds its lock already, so it is waited for, never run beside. Both are
 * try-locks: a refusal names whoever holds the first one that is taken (a daemon, an import, an export, a backup).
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
 * Whether a stage beside the homes is `cut`'s own (the restore cut off midway whose `--abandon` runs): of a home its
 * record names, and named for its suffix. A stage from before stages were named for their restore is taken when it was
 * made after `cut` began: under the backup lock only `cut` made stages since, its first run before an update among them
 * (its rerun after it keeps its suffix and when it began). One made before holds an older restore's home, never the one
 * `cut` moved aside. Of a home's own stages, the oldest holds what `cut` replaced (`settleRestoreStages` goes oldest first).
 */
function ownStage(cut: Extract<ImportPhase, { name: "committing" }>): (stage: RestoreStage) => boolean {
  const named = new Set(cut.homes.map(({ path }) => path));
  const began = Date.parse(cut.at);
  return (stage) => {
    if (stage.volume === undefined || !named.has(`volume ${stage.volume}`)) return false;
    if (stage.restore !== undefined) return stage.restore === cut.suffix;
    return Number.isFinite(began) && stage.made >= began;
  };
}

/** What restores cut off left half-extracted: beside the bots' homes, and beside the workspaces' shared skills. */
const restoresLeft = (stateDir: string) => [...homeRestoresLeft(stateDir), ...restoreStages(houseSkillsRoot(stateDir))];

/** The old home a restore cut off kept, and what the owner may do with it (a home is in its place, or none says which). */
const previousWords = (stage: RestoreStage) => stage.target
  ? `your previous home of ${stage.volume}, kept by a restore that stopped, is at ${stage.previous}: move it back to ${stage.target}, or delete it`
  : `a previous home, kept by a restore that stopped, is at ${stage.previous}: move it back to the home it was, or delete it`;

/**
 * Settles what a restore cut off left beside the homes (`settleRestoreStages`): its half-made copy removed, the old home
 * it moved aside kept for the owner, but put back by that restore's own `--abandon` (`mayPutBack`: the homes its record
 * names), where the home is still missing. Only where no restore runs (under the backup lock: an export, an import,
 * `--abandon`; or a daemon's start, which no import runs beside). Nothing else puts one back: by then the name may be
 * another bot's.
 */
function sweepRestores(stateDir: string, log: (line: string) => void, mayPutBack?: (stage: RestoreStage) => boolean): void {
  for (const { stage, removedCopy, putBack, kept } of [...settleHomeRestores(stateDir, mayPutBack), ...settleRestoreStages(houseSkillsRoot(stateDir))]) {
    if (removedCopy) log(`removed what a cut-off restore left of a home: ${stage.path}`);
    if (putBack) log(`put back the home a cut-off restore had moved aside: ${stage.previous} → ${stage.target}`);
    if (kept) log(`kept: ${previousWords(stage)}`);
  }
}

/**
 * Resumes what a backup whose holder is gone left paused: each recorded VM still this instance's, still paused, and
 * still the one recorded (its lineage: a VM made again under the name is left alone); and removes what it staged. One
 * that fails to resume stays recorded, for doctor. `liveNonce`: the lock's holder now, whose own record is left alone.
 */
export async function cleanUpAfter(stateDir: string, runtime: Runtime, log: (line: string) => void, liveNonce?: string): Promise<void> {
  sweepStaging(stateDir, liveNonce);
  sweepRestores(stateDir, log);
  const there = readFrozen(stateDir);
  if (!there) return;
  if ("unreadable" in there) return log(`${join(stateDir, FROZEN_FILE)} cannot be read (${there.unreadable}): a VM a backup paused may still be paused (house doctor)`);
  const { record } = there;
  if (record.freezer === "cli" && record.nonce !== undefined && record.nonce === liveNonce) return;
  const mine = instanceId(stateDir);
  const left: FrozenRecord["entries"] = [];
  for (const entry of record.entries) {
    let info: ContainerInfo | undefined;
    try { info = await runtime.container(entry.vm); } catch {
      // Not read (msb failed): not known to be gone, so kept, for the next cleanup and doctor.
      left.push(entry);
      log(`${vmWords(entry.vm)}: a backup paused it (since ${entry.since}); its state could not be read, so it may still be paused (house doctor)`);
      continue;
    }
    if (!info || ownerOf(info) !== mine || info.state !== "paused" || (entry.lineage !== undefined && lineageOf(info) !== entry.lineage)) continue;
    try {
      await runtime.unpause(entry.vm);
      log(`resumed ${vmWords(entry.vm)}: a backup paused it (since ${entry.since}) and stopped before it resumed it`);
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

/**
 * Gives the lock up (a restore's that is committing stays, unless `committed`: a restore cut off midway is recorded
 * there); the state dir too, when taking the lock made it and nothing else is in it.
 */
export function releaseHeld(held: HeldLock, stateDir: string, options: { committed?: boolean } = {}): void {
  held.lock.release(options);
  if (held.madeStateDir) try { rmdirSync(stateDir); } catch { /* something is in it: it stays */ }
}

/**
 * The lock for an export or import, taken before anything asks whether a daemon runs. Another running refuses; a restore
 * cut off midway refuses an export (it is the import's to finish or abandon). A stale one taken over comes back as
 * `previous`: the taker cleans up after it (`cleanUpAfter`) once it has its runtime.
 */
export function takeBackupLock(stateDir: string, kind: LockState["kind"], { mode = "pending", ...options }: Parameters<typeof BackupLock.acquire>[3] & { mode?: LockState["mode"] } = {}): HeldLock {
  // A migration restore not finished: nothing reads or replaces either store until it is (pairs-design-v3.md §3).
  refuseOnRestoreMarker(stateDir);
  // Only an import takes up a restore cut off midway (to finish it, or `--abandon`): anything else waits for that.
  if (kind !== "import") {
    const there = readBackupLock(stateDir);
    if (there && "state" in there && there.state.phase?.name === "committing" && !lockLive(there.state, (options.now ?? Date.now)(), options.alive)) throw new HouseholdError(cutOffRestore(there.state.phase));
  }
  const made = !existsSync(stateDir);
  return { ...BackupLock.acquire(stateDir, kind, mode, options), ...(made ? { madeStateDir: true as const } : {}) };
}

/**
 * The daemon's lock for a command that can also go through a running daemon (an export, `house parked`, a key's
 * removal): held, or "daemon" when a daemon holds it (running, or still starting). Another command holding it refuses,
 * saying which.
 */
export async function holdUnlessDaemon(stateDir: string, holder: "export" | "parked" | "signin"): Promise<InstanceLock | "daemon"> {
  try {
    return await holdInstanceLock(stateDir, { holder, makeDir: true });
  } catch (error) {
    if (error instanceof InstanceLockHeld && error.holder === "daemon") return "daemon";
    throw error;
  }
}

/**
 * Runs `work` holding a command's locks in their order (see above), given up in reverse however it ends (a restore cut
 * off midway keeps its backup lock: `releaseHeld`). `throughDaemon` (an export): with a daemon holding its lock, only the
 * backup lock, in daemon mode (`work` is told); else both, standalone. Otherwise (an import) a daemon refuses.
 */
export async function withBackupLocks<T>(stateDir: string, kind: LockState["kind"], work: (held: HeldLock) => Promise<T>, { throughDaemon = false }: { throughDaemon?: boolean } = {}): Promise<T> {
  const instance = throughDaemon && (kind === "export" || kind === "parked") ? await holdUnlessDaemon(stateDir, kind) : await holdInstanceLock(stateDir, { holder: kind, makeDir: true });
  try {
    const held = takeBackupLock(stateDir, kind, { mode: instance === "daemon" ? "daemon" : "standalone" });
    try {
      return await work(held);
    } finally {
      releaseHeld(held, stateDir);
    }
  } finally {
    if (instance !== "daemon") instance.release();
  }
}

/**
 * Whether a daemon may start, from the lock alone, read only: refused while an export without a daemon or an import
 * runs, after a restore cut off midway, or when the lock cannot be read. Asked first thing (before anything is written,
 * the database opened or migrated), and again once the daemon holds its socket.
 */
export function refuseStartForBackup(stateDir: string, now = Date.now(), alive = pidAlive): void {
  refuseForBackup(stateDir, { now, alive, next: "start", once: "start Household once it is done" });
}

/**
 * `house migrate apply` and `house migrate restore`, under the daemon's lock (the locks' order, above): refused as a
 * start is, with the same ways out, and while any backup or restore runs (one through a daemon too: none runs now).
 */
export function refuseMigrationForBackup(stateDir: string, now = Date.now(), alive = pidAlive, { restoreMarker = true }: { restoreMarker?: boolean } = {}): void {
  refuseForBackup(stateDir, { now, alive, next: "migrate", once: "run `house migrate` again once it is done", anyLive: true, restoreMarker });
}

/**
 * A `house` command's offline change of the config, under the daemon's lock: refused while a migration restore is not
 * finished, while any backup or restore runs, or after a restore cut off midway, as a migration is.
 */
export function refuseEditForBackup(stateDir: string, now = Date.now(), alive = pidAlive): void {
  refuseForBackup(stateDir, { now, alive, next: "change the config", once: "run this again once it is done", anyLive: true });
}

/** The backup lock's refusals of a change Household's data must not see mid-backup or mid-restore (`next`: what to do then). */
function refuseForBackup(stateDir: string, { now, alive, next, once, anyLive = false, restoreMarker = true }: { now: number; alive: (pid: number) => boolean; next: string; once: string; anyLive?: boolean; restoreMarker?: boolean }): void {
  // A migration restore not finished, first: its own mark (`restoreMarker` off only for that restore, which reads it).
  if (restoreMarker) refuseOnRestoreMarker(stateDir);
  const there = readBackupLock(stateDir);
  if (there && "unreadable" in there) throw new HouseholdError(`${join(stateDir, BACKUP_LOCK_FILE)} cannot be read (${there.unreadable}): ${unreadableWayOut(next)}`);
  const state = there?.state;
  if (!state) return;
  const live = lockLive(state, now, alive);
  if (live && (anyLive || state.kind !== "export" || state.mode !== "daemon")) throw new HouseholdError(`${heldBy(state)}: ${once}`);
  if (!live && state.phase?.name === "committing") throw new HouseholdError(cutOffRestore(state.phase));
}

/**
 * A daemon's start, right after it holds its socket (the one instance): refused as `refuseStartForBackup` says; otherwise
 * what a backup that is gone left paused or staged is cleaned up (a daemon's own record is stale at once: it is the only
 * daemon). A daemon-mode export's own pauses are its own.
 */
export async function backupAtDaemonStart(stateDir: string, runtime: Runtime, log: (line: string) => void, now = Date.now(), alive = pidAlive): Promise<void> {
  refuseStartForBackup(stateDir, now, alive);
  const there = readBackupLock(stateDir);
  const state = there && "state" in there ? there.state : undefined;
  const live = state !== undefined && lockLive(state, now, alive);
  await cleanUpAfter(stateDir, runtime, log, live ? state.nonce : undefined);
  // The lock of a backup that is gone, cleaned up after now: cleared (one cut off midway refused the start above).
  if (state && !live && clearStaleLock(stateDir, state.nonce)) log(`cleared the lock of an ${state.kind} that stopped (pid ${state.pid}, since ${state.started})`);
}

/** A database's side files: its write-ahead log and its index, or its rollback journal. */
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"];
/** The database (a `.db` file: no key, config or TLS name has a dot so placed) whose side file `path` is; undefined for anything else. */
const databaseOf = (path: string): string | undefined => {
  const suffix = SQLITE_SIDECARS.find((each) => path.endsWith(each));
  return suffix && path.slice(0, -suffix.length).endsWith(".db") ? path.slice(0, -suffix.length) : undefined;
};
type MovedEntry = Extract<ImportPhase, { name: "committing" }>["moved"][number];
const readdirSafe = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

/** A VM as the owner is told of it: the bot or sideworker it is (`household.<workspace>.<name>`), and its name for msb. */
export function vmWords(vm: string): string {
  const named = /^household\.([^.]+)\.([^.]+)$/.exec(vm);
  return named ? `bot ${named[1]}/${named[2]} (VM ${vm})` : `VM ${vm}`;
}

/** One line of what a backup or restore is doing, or left: `ok: false` for what needs the owner. */
export interface BackupFinding { ok: boolean; text: string }

/** Working copies earlier versions staged in the system's temporary folder `tmp` (this user's folders only). */
function legacyStaging(tmp: string): string[] {
  let names: string[];
  try { names = readdirSync(tmp).filter((name) => /^household-(export|import)-/.test(name)); } catch { return []; }
  const uid = process.getuid?.();
  return names.map((name) => join(tmp, name)).filter((path) => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    return info?.isDirectory() === true && (uid === undefined || info.uid === uid);
  });
}

/** The most entries a look into an earlier version's working copy counts: past it, it says "over". */
const STAGED_COUNT_MAX = 20_000;

/**
 * What a working copy an earlier export or import left holds: its files (up to `STAGED_COUNT_MAX` entries, symlinks
 * not followed) and their size, and the parts of a backup they are of, at its top or in the archive an import unpacked
 * (`archive/`). `secret`: a file of a part that holds keys, data or homes, or of none known (anything may).
 */
export function stagedContents(path: string): { files: number; bytes: number; over: boolean; parts: string[]; secret: boolean } {
  let files = 0, bytes = 0, seen = 0, over = false, secret = false;
  /** The parts with files, and of `volumes` the homes (its entries) that have some. */
  const found = new Set<string>(), homes = new Set<string>();
  /** `within`: where the folder is, from the top of the copy (the archive's top for what is under `archive/`). */
  const walk = (dir: string, within: string[]) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (++seen > STAGED_COUNT_MAX) { over = true; return; }
      const info = lstatSync(join(dir, name), { throwIfNoEntry: false });
      if (!info) continue;
      const at = dir === path && name === "archive" && info.isDirectory() ? [] : [...within, name];
      if (info.isDirectory()) { walk(join(dir, name), at); if (over) return; continue; }
      files++;
      bytes += info.size;
      const part = at[0]!;
      found.add(part);
      if (part === "volumes" && at.length > 1) homes.add(at[1]!);
      // Only what is known to hold no keys, data or homes is harmless: anything else may.
      if (STAGED_PARTS[part]?.secret !== false) secret = true;
    }
  };
  walk(path, []);
  if (over) secret = true;
  const parts: string[] = [];
  for (const [name, { words }] of Object.entries(STAGED_PARTS)) {
    if (!found.has(name)) continue;
    const said = name === "volumes" && homes.size > 0 ? `${homes.size} home${homes.size === 1 ? "" : "s"}` : words;
    if (!parts.includes(said)) parts.push(said);
  }
  const others = [...found].filter((name) => !(name in STAGED_PARTS)).length;
  if (others > 0) parts.push(`${others} other file${others === 1 ? "" : "s"} or folder${others === 1 ? "" : "s"}`);
  return { files, bytes, over, parts, secret };
}

/** A backup's parts, by their name in a working copy, as the owner is told of them; `secret`: it holds keys, data or homes. */
const STAGED_PARTS: Record<string, { words: string; secret: boolean }> = {
  "household.yaml": { words: "the config with its keys", secret: true },
  "household.db": { words: "the database", secret: true },
  "install.key": { words: "the install key", secret: true },
  tls: { words: "the gateway's TLS keys", secret: true },
  data: { words: "sign-in data", secret: true },
  volumes: { words: "homes", secret: true },
  parked: { words: "parked data", secret: true },
  parking: { words: "parked data", secret: true },
  "parked-in": { words: "parked data", secret: true },
  skills: { words: "shared skills", secret: false },
  "manifest.json": { words: "the backup's list of contents", secret: false },
};

/** A size as the owner reads it: KB under a megabyte, else MB. */
const sizeWords = (bytes: number) => (bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KB` : `${Math.ceil(bytes / 1024 ** 2)} MB`);

/** Doctor's line for a working copy an earlier version left at `path`: a failure only when it holds keys, data or homes. */
function legacyFinding(path: string): BackupFinding {
  const { files, bytes, over, parts, secret } = stagedContents(path);
  const remove = "remove it once no export or import runs";
  if (files === 0 && !over) return { ok: true, text: `backup: an export or import of an earlier Household left an empty working folder at ${path} (no files in it): ${remove}` };
  const count = over ? `over ${STAGED_COUNT_MAX.toLocaleString("en-US")} files` : `${files} file${files === 1 ? "" : "s"}, ${sizeWords(bytes)}`;
  const what = parts.length ? `: ${parts.join(", ")}` : "";
  return secret
    ? { ok: false, text: `backup: an export or import of an earlier Household left its working copy at ${path} (${count}${what}): ${remove}` }
    : { ok: true, text: `backup: an export or import of an earlier Household left part of a working copy at ${path} (${count}${what}; no keys, data or homes): ${remove}` };
}

/** What `house status` and `house doctor` say of backups: one running, a restore cut off, VMs a backup left paused. */
export function backupFindings(stateDir: string, now = Date.now(), alive = pidAlive, systemTmp?: string): BackupFinding[] {
  const findings: BackupFinding[] = [];
  // A migration restore not finished comes first: until it is, nothing else runs.
  const marked = restoreMarkerProblem(stateDir);
  if (marked) findings.push({ ok: false, text: `restore: ${marked}` });
  const there = readBackupLock(stateDir);
  let live: LockState | undefined;
  if (there && "unreadable" in there) findings.push({ ok: false, text: `backup: ${join(stateDir, BACKUP_LOCK_FILE)} cannot be read (${there.unreadable}): ${unreadableWayOut()}` });
  else if (there) {
    const { state } = there;
    if (lockLive(state, now, alive)) {
      live = state;
      findings.push({ ok: true, text: `backup: ${heldBy(state)}` });
    } else if (state.phase?.name === "committing") findings.push({ ok: false, text: `backup: ${cutOffRestore(state.phase)}` });
    else findings.push({ ok: true, text: `backup: an ${state.kind} stopped (pid ${state.pid}, since ${state.started}); the next export, import or start clears it` });
  }
  // Who removes what a holder that is gone left, as things are now: while a restore is cut off, a start and an export
  // refuse (only its abandon or a rerun to its end goes); while the lock cannot be read, nothing goes until it is cleared.
  const cutOff = !live && there !== undefined && "state" in there && there.state.phase?.name === "committing";
  const removes = cutOff
    ? "`house import --abandon`, or the restore run again to its end (`house import --force <file>`), removes it"
    : there !== undefined && "unreadable" in there
      ? "once the lock is cleared (`house import --abandon --yes`, above), the next export, import or start removes it"
      : "the next export, import or start removes it";
  // A working copy (every secret) left by a holder that is gone (not the live one's own): said until swept.
  for (const path of stagingLeft(stateDir, live?.nonce)) {
    // An export's record of the archive it was writing: that archive is what it left (beside where it was to go).
    const partial = partialLeft(path);
    if (partial) {
      const away = !lstatSync(dirname(partial), { throwIfNoEntry: false });
      if (!partialGone(partial)) findings.push({ ok: false, text: `backup: an export that stopped left part of its archive at ${partial} (it may hold the config's keys and homes): ${away ? "its folder is not there now (a disk not mounted, say); once it is, the next export, import or start removes it" : removes}` });
      continue;
    }
    findings.push({ ok: false, text: `backup: a backup or restore that stopped left its working copy at ${path} (it holds the config's keys and every home): ${removes}` });
  }
  // What a restore cut off left beside the homes (none is under way: no import holds the lock).
  if (live?.kind !== "import") {
    const cut = there && "state" in there && there.state.phase?.name === "committing" ? there.state.phase : undefined;
    const own = cut && ownStage(cut);
    // Of a home's own stages, the oldest is the one put back (`settleRestoreStages` goes oldest first).
    const claimed = new Set<string>();
    for (const stage of restoresLeft(stateDir)) {
      if (stage.copyBytes > 0) findings.push({ ok: false, text: `backup: a restore that stopped left part of a home at ${stage.path} (${Math.ceil(stage.copyBytes / 1024 ** 2)} MB): ${removes}` });
      if (!stage.previous) continue;
      // Its restore's record still names it, its home missing: that restore's `--abandon` puts it back; else the owner.
      const missing = stage.target !== undefined && !lstatSync(stage.target, { throwIfNoEntry: false });
      const recovers = missing && own !== undefined && own(stage) && !claimed.has(stage.target!);
      if (recovers) claimed.add(stage.target!);
      findings.push({ ok: false, text: recovers
        ? `backup: your previous home of ${stage.volume} is at ${stage.previous}, moved aside by a restore that stopped: \`house import --abandon\` puts it back`
        : `backup: ${previousWords(stage)}` });
    }
  }
  // An earlier Household's export or import staged in the system's temporary folder (`systemTmp`, doctor's); one killed
  // left it there. Never removed here: that folder is shared (another Household's export may be using its own now).
  for (const path of systemTmp === undefined ? [] : legacyStaging(systemTmp)) findings.push(legacyFinding(path));
  const frozen = readFrozen(stateDir);
  if (frozen && "unreadable" in frozen) findings.push({ ok: false, text: `backup: ${join(stateDir, FROZEN_FILE)} cannot be read (${frozen.unreadable}): a bot a backup paused may still be paused; resume each paused one (msb list shows them; msb resume <VM>), then remove that file` });
  else if (frozen) {
    const ours = frozen.record.freezer === "cli" && live !== undefined && frozen.record.nonce === live.nonce;
    for (const entry of frozen.record.entries) {
      if (entry.unresumed) findings.push({ ok: false, text: `backup: ${vmWords(entry.vm)} was paused for a backup (since ${entry.since}) and could not be resumed: msb resume ${entry.vm} (the next start, export or import tries again)` });
      else if (ours) findings.push({ ok: true, text: `backup: ${vmWords(entry.vm)} is paused while its files are copied (since ${entry.since})` });
      else findings.push({ ok: true, text: `backup: ${vmWords(entry.vm)} was left paused by a backup that stopped (since ${entry.since}): the next start, export or import resumes it (or: msb resume ${entry.vm})` });
    }
  }
  return findings;
}

/**
 * `house import --abandon`: after a restore cut off midway (its lock stale, committing), puts back what it moved aside
 * (`*.bak-<suffix>`), sets what it had written in their place aside (`*.abandoned-<suffix>`, never deleted), and says what
 * could not be put back (an aside gone, the homes it replaced), and removes its working copy and what it left half extracted
 * beside the homes. Its progress is the lock's record, kept as it goes: one
 * cut off itself is run again and goes on from there. Then the lock goes, so Household starts again. A lock that cannot
 * be read is cleared only with `yes`, nothing put back.
 */
export function abandonImport(stateDir: string, log: (line: string) => void, { yes = false, now: given, alive = pidAlive, settleMs }: { yes?: boolean; now?: number; alive?: (pid: number) => boolean; settleMs?: number } = {}): void {
  const now = given ?? Date.now();
  refuseOnRestoreMarker(stateDir);
  const there = readBackupLock(stateDir);
  const file = join(stateDir, BACKUP_LOCK_FILE);
  if (!there) throw new HouseholdError("no restore was cut off: nothing to abandon");
  if ("unreadable" in there) {
    if (!yes) throw new HouseholdError(`${file} cannot be read (${there.unreadable}), so what the restore moved aside is not known: nothing can be put back. Run \`house import --abandon --yes\` to clear it anyway, then look for *.bak-* files by hand`);
    // Kept aside, never deleted: what it holds may still say what the restore moved (read by hand).
    let aside = `${file}.unreadable-${new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`;
    for (let n = 2; lstatSync(aside, { throwIfNoEntry: false }); n++) aside = `${aside.replace(/-\d+$/, "")}-${n}`;
    renameSync(file, aside);
    log(`cleared ${file} (kept as ${aside}): nothing was put back; look for *.bak-* files beside the config and the database`);
    return;
  }
  const { state } = there;
  if (lockLive(state, now, alive)) throw new HouseholdError(`${heldBy(state)}: nothing to abandon while it runs`);
  if (state.phase?.name !== "committing") throw new HouseholdError("no restore was cut off midway (the last one stopped before it changed anything): nothing to abandon");
  // A clock that moves unless one is given (M5): a takeover mutex a dead taker left ages, and is cleared.
  const { lock, previous } = BackupLock.acquire(stateDir, "import", "standalone", { now: given === undefined ? Date.now : () => given, alive, ...(settleMs === undefined ? {} : { settleMs }) });
  // What was taken over is the record acted on (another may have changed it since it was read): a cut-off restore's,
  // or nothing to abandon, said so (what was taken over, if any, is no restore's record to lose).
  if (previous?.phase?.name !== "committing") {
    lock.release();
    throw new HouseholdError("the restore's record changed while it was read: run `house import --abandon` again");
  }
  let phase = previous.phase;
  // Said before anything changes (M1): an abandon begun, a retry of the restore it undoes is refused from here on.
  const identity = readImportIdentity(stateDir);
  if (identity && identity.suffix === phase.suffix && !identity.abandoning) writeImportIdentity(stateDir, { ...identity, abandoning: true });
  /** What it moved aside and is not found; `blocked`: that many, not accepted (`yes`): Household stays stopped. */
  let missing = 0, blocked = 0;
  // What the restore left half-extracted beside the homes: of no use, removed (no restore runs: this holds the lock); an
  // old home it had moved aside, of a home its record names and still missing, put back.
  // Of its own stages only (`ownStage`): another restore's of the same home kept an older one.
  sweepRestores(stateDir, log, ownStage(phase));
  // And its working copy (the archive it unpacked, every secret): no holder is left to use it, as doctor said.
  if (stagingLeft(stateDir, lock.nonce).length) {
    sweepStaging(stateDir, lock.nonce);
    log("removed the cut-off restore's working copy");
  }
  // The record carried at once: an abandon cut off itself leaves it, as far as it got.
  lock.update({ phase });
  const save = (next: typeof phase) => { phase = next; lock.update({ phase }); };
  try {
    const abandoned = `.abandoned-${phase.suffix}`;
    const setAside = (path: string) => {
      if (!lstatSync(path, { throwIfNoEntry: false })) return;
      let to = `${path}${abandoned}`;
      for (let n = 2; lstatSync(to, { throwIfNoEntry: false }); n++) to = `${path}${abandoned}-${n}`;
      renameSync(path, to);
      log(`set aside what the restore wrote: ${path} → ${to}`);
    };
    /** Whether a put-back of `entry` was done by an abandon cut off before it recorded it: its original is in place, the restore's copy set aside. */
    const putBackAlready = (entry: MovedEntry) => existsSync(entry.path) && readdirSafe(dirname(entry.path)).some((name) => name === `${basename(entry.path)}${abandoned}` || name.startsWith(`${basename(entry.path)}${abandoned}-`));
    /** Where an original the record names is: its aside (to put back), in place (never moved, or put back already), or lost. */
    const whereIs = (entry: MovedEntry): "aside" | "in place" | "lost" => {
      if (lstatSync(entry.aside, { throwIfNoEntry: false })) return "aside";
      // Never moved (its move planned, not done): it is where it was, if it is there; planned, it was there (M6).
      if (!entry.done) return lstatSync(entry.path, { throwIfNoEntry: false }) ? "in place" : "lost";
      return putBackAlready(entry) ? "in place" : "lost";
    };
    const lost = (entry: MovedEntry) => {
      missing++;
      log(`not found: ${entry.aside} — it cannot be put back; ${existsSync(entry.path) ? `${entry.path} is there now, but whether it is the original or the restore's copy cannot be told from here: check it` : `there is no ${entry.path}`}`);
    };
    const without = (entries: readonly MovedEntry[]) => ({ ...phase, moved: phase.moved.filter((each) => !entries.includes(each)), written: phase.written.filter((each) => !entries.some((entry) => entry.path === each.path)) });
    // A database and its side files are one unit (H2): put back together, or none of them, never an original side file
    // beside another database.
    const units = new Map<string, MovedEntry[]>();
    for (const entry of phase.moved) units.set(databaseOf(entry.path) ?? entry.path, [...(units.get(databaseOf(entry.path) ?? entry.path) ?? []), entry]);
    for (const [main, entries] of units) {
      const where = entries.map(whereIs);
      if (where.includes("lost")) {
        entries.forEach((entry, at) => { if (where[at] === "lost") lost(entry); });
        if (main.endsWith(".db")) log(`kept aside together, not put back: ${entries.filter((_, at) => where[at] === "aside").map((entry) => entry.aside).join(", ") || "nothing"} (a database is put back with its side files or not at all)`);
        // Kept in the record until the owner accepts the loss (`yes`): Household stays stopped on it till then.
        save(yes ? without(entries) : { ...without(entries), moved: phase.moved });
        continue;
      }
      // What is in the place of the unit now and is not an original in place: the restore's, set aside (its side files
      // too, recorded or not: never left beside the original database).
      const members = main.endsWith(".db") ? [main, ...SQLITE_SIDECARS.map((suffix) => `${main}${suffix}`)] : [main];
      for (const path of members) if (!entries.some((entry, at) => entry.path === path && where[at] === "in place")) setAside(path);
      entries.forEach((entry, at) => {
        if (where[at] !== "aside") return;
        renameSync(entry.aside, entry.path);
        log(`put back: ${entry.aside} → ${entry.path}`);
      });
      save(without(entries));
    }
    // What the restore wrote where nothing of the Household's was (no original moved for it): set aside if it is there,
    // recorded written or not (a write done but not recorded).
    for (const entry of [...phase.written]) {
      setAside(entry.path);
      // What its publication left being made beside it (a sign-in's tokens, under a hidden name): removed.
      sweepStagedBeside(entry.path);
      save({ ...phase, written: phase.written.filter((each) => each !== entry) });
    }
    for (const home of phase.homes) if (home.done) log(`replaced by the restore, cannot be put back: ${home.path}`);
    log("parked data the restore wrote stays parked (house status lists it)");
    const replaced = phase.homes.some((home) => home.done);
    if (missing && !yes) blocked = missing;
    else log(missing ? `abandoned, ${missing} of what it moved aside not found (above), accepted: Household can start; check its config before you do` : `abandoned: Household is as it was before the restore${replaced ? ", but for the homes it replaced (above)" : ""}`);
  } catch (error) {
    // Its record stays, as far as it got: run again, it goes on from there.
    lock.fail();
    throw new HouseholdError(`the abandon stopped: ${(error as Error).message}. Fix that, then run \`house import --abandon\` again (it goes on from where it stopped)`);
  }
  if (blocked) {
    // Originals missing: its record stays (naming only them), so Household stays stopped until the owner accepts that.
    lock.fail();
    throw new HouseholdError(`${blocked} of what the restore moved aside ${blocked === 1 ? "was" : "were"} not found (above), so Household stays stopped: ${missingWayOut(phase.suffix)}`);
  }
  lock.release({ committed: true });
  writeImportIdentity(stateDir, undefined);
}
