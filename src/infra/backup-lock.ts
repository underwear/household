import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { HouseholdError } from "../core/errors";
import { writeWhole } from "./file-lock";
import { ageOf, changeIfOwn, readText, takeLock, type Verdict } from "./takeover-lock";

/*
 * One backup or restore at a time per Household: `backup.lock` in the state dir, made exclusively by the export or
 * import that holds it, before it asks whether a daemon runs. It holds the holder's pid, a random nonce, what it is and
 * a heartbeat; a holder rewrites it every HEARTBEAT_MS, reading it first: one that finds another nonce there lost it (it
 * was taken over while it slept) and stops. A lock is stale when its pid is gone, its holder said it failed, or its
 * heartbeat is older than the longest a hold can take (one whose pid is there is watched a while first). How it is made,
 * taken over (one winner) and rewritten or released (only by its holder): infra/takeover-lock.ts, shared with the
 * daemon's lock. A holder finds a takeover at its next heartbeat.
 *
 * Beside it, the freezer's record (`backup-frozen.json`): each VM a backup paused, written before the pause, so a VM is
 * never left paused by a holder that died. And `backup-staging/`: what a holder copies a target into, swept when its
 * holder is gone.
 */

export const BACKUP_LOCK_FILE = "backup.lock";
export const FROZEN_FILE = "backup-frozen.json";
export const STAGING_DIR = "backup-staging";
/** How often a holder says it is alive. */
export const HEARTBEAT_MS = 10_000;
/** A heartbeat older than this is a holder gone (asleep, its pid reused): the longest a copy can take, and a margin. */
export const STALE_AFTER_MS = 15 * 60_000;

/** Each entry says whether it is done (`done`): an import marks it as it goes, an abandon as it undoes it. */
const moved = z.object({ path: z.string().min(1), aside: z.string().min(1), done: z.literal(true).optional() }).strict();
const step = z.object({ path: z.string().min(1), done: z.literal(true).optional() }).strict();
/** An import's phase: checking (nothing changed yet), or committing (what it moves aside, writes and replaces). */
const phaseSchema = z.discriminatedUnion("name", [
  z.object({ name: z.literal("checking") }).strict(),
  z.object({
    name: z.literal("committing"),
    /** The `.bak-<suffix>` of what it moved aside. */
    suffix: z.string().min(1),
    at: z.string().min(1),
    /** Each path it moves aside, and where to (`done` once moved). */
    moved: z.array(moved),
    /** Each path it writes, where nothing was or in the place of what it moved aside (`done` once written). */
    written: z.array(step),
    /** The bots' homes it replaces (`done` once replaced): no undoing those. */
    homes: z.array(step),
  }).strict(),
]);
const lockSchema = z.object({
  pid: z.number().int().positive(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  /** `parked`: `house parked` restoring or removing parked data itself, with Household stopped. */
  kind: z.enum(["export", "import", "parked"]),
  /** `pending` until it knows whether a daemon runs: `daemon` (it copies through the daemon) or `standalone`. */
  mode: z.enum(["pending", "daemon", "standalone"]),
  phase: phaseSchema.optional(),
  started: z.string().min(1),
  heartbeat: z.number().int(),
  /** Its holder failed midway and said so (it is stale whatever its pid). */
  failed: z.literal(true).optional(),
}).strict();

export type ImportPhase = z.infer<typeof phaseSchema>;
export type LockState = z.infer<typeof lockSchema>;

/** The lock as it is: none, its state, or a file there that cannot be read. */
export type LockRead = undefined | { state: LockState } | { unreadable: string };

const lockFile = (stateDir: string) => join(stateDir, BACKUP_LOCK_FILE);

export function readBackupLock(stateDir: string): LockRead {
  // What is at its name, not what a link there leads to (M6): a link, even one leading nowhere, is no lock Household
  // writes, and never reads as none.
  const info = lstatSync(lockFile(stateDir), { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile()) return { unreadable: "it is not a plain file" };
  let text: string;
  try { text = readFileSync(lockFile(stateDir), "utf8"); } catch (error) {
    return { unreadable: (error as NodeJS.ErrnoException).code ?? "error" };
  }
  return parseLock(text);
}

/** The lock's state from its text, or why it is none. */
function parseLock(text: string): Exclude<LockRead, undefined> {
  try {
    const parsed = lockSchema.safeParse(JSON.parse(text));
    return parsed.success ? { state: parsed.data } : { unreadable: "not a lock Household writes" };
  } catch {
    return { unreadable: "not JSON" };
  }
}

/**
 * Which backup a restore cut off midway was installing (M1), beside its lock: `backup-import.json`, written before its
 * first change and gone once it commits or is abandoned. Its restore's suffix, the backup's identity (its manifest's,
 * config's and database's digests), and whether an abandon of it began. Kept apart from the lock's record, which an
 * abandon shrinks as it goes: a retry of another backup, or of one whose abandon began, is refused by it.
 */
export const IMPORT_IDENTITY_FILE = "backup-import.json";
const identitySchema = z.object({ suffix: z.string().min(1), archive: z.string().regex(/^[0-9a-f]{64}$/), abandoning: z.literal(true).optional() }).strict();
export type ImportIdentity = z.infer<typeof identitySchema>;

/** The identity of the restore cut off midway, or undefined when there is none that can be read. */
export function readImportIdentity(stateDir: string): ImportIdentity | undefined {
  const path = join(stateDir, IMPORT_IDENTITY_FILE);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    const parsed = identitySchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

/** Writes it whole (none: removes it). */
export function writeImportIdentity(stateDir: string, identity: ImportIdentity | undefined): void {
  const path = join(stateDir, IMPORT_IDENTITY_FILE);
  if (!identity) return rmSync(path, { force: true });
  writeWhole(path, JSON.stringify(identity));
}

/** Whether process `pid` is there: one that is someone else's (EPERM) is. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * Whether the lock's holder is there and going on (`alive`: whether a pid is there). An export's, while its pid is there,
 * whatever its heartbeat says (one stopped, a laptop asleep, is never taken over: it would publish an archive after
 * another took the lock; pairs-design-v3.md §2), said failed or not: a pid reused only refuses, until that process ends.
 */
export const lockLive = (state: LockState, now: number, alive: (pid: number) => boolean = pidAlive): boolean =>
  alive(state.pid) && (state.kind === "export" || (!state.failed && now - state.heartbeat < STALE_AFTER_MS));

/** What a running backup or restore is, for a refusal: who and since when. */
export const heldBy = (state: LockState) => `${state.kind === "export" ? "a backup" : state.kind === "import" ? "a restore" : "a change of parked data"} is running (pid ${state.pid}, since ${state.started})`;

/**
 * The way out of a lock that cannot be read (Household stays stopped until then): the exact command, and what it keeps
 * aside. Nothing is put back: what the restore moved is not known.
 */
export const unreadableWayOut = (then?: string) =>
  `if no backup or restore runs, run \`house import --abandon --yes\` to clear it${then ? `, then ${then}` : ""}: it keeps that file aside as ${BACKUP_LOCK_FILE}.unreadable-<time> and puts nothing back (look for *.bak-* files beside the config and the database)`;

/** The way out once an abandon found originals missing (Household stays stopped until then): the exact command, and what stays aside. */
export const missingWayOut = (suffix: string) =>
  `check the config and the database as they are now, then run \`house import --abandon --yes\` to accept that and let Household start (what the abandon set aside is kept as *.abandoned-${suffix}, never deleted)`;

/**
 * A restore that stopped midway, and what to do: run it again, or put back what it moved aside. One whose abandon found
 * originals missing (all it had written set aside, only those left in its record): the way to accept that.
 */
export const cutOffRestore = (phase: Extract<ImportPhase, { name: "committing" }>) =>
  phase.written.length === 0 && phase.moved.length > 0
    ? `a restore's abandon found what it had moved aside missing (${phase.moved.map((each) => each.aside).join(", ")}), so Household stays stopped: ${missingWayOut(phase.suffix)}`
    : `a restore stopped midway at ${phase.at}: run \`house import --force <file>\` again, or \`house import --abandon\` to put back what it moved aside (*.bak-${phase.suffix})`;

export interface LockOptions {
  now?: () => number;
  alive?: (pid: number) => boolean;
  pid?: number;
  /**
   * How long a lock whose pid is there but whose heartbeat is old is watched before it is taken over (its holder may
   * only have slept, or the clock jumped): two heartbeats unless given.
   */
  settleMs?: number;
}

/** When a lock that is no longer kept fresh stops counting as running: what a refusal says for a holder gone, its pid taken. */
const clearsAt = (state: LockState) => new Date(state.heartbeat + STALE_AFTER_MS).toISOString();

/** The lock held: its state, kept fresh by its heartbeat, given up by `release` (or left, failed, by `fail`). */
export class BackupLock {
  private timer: ReturnType<typeof setInterval> | undefined;
  private lost: Error | undefined;

  private constructor(private readonly stateDir: string, private current: LockState, private readonly now: () => number) {}

  /**
   * Takes the lock for a `kind` (`mode` as far as it is known). A live one refuses, saying who holds it; one that cannot
   * be read refuses, naming the file. A stale one is taken over: `previous` is its state, for the taker to clean up
   * after (a VM its holder left paused, what it left staged). A restore cut off midway is taken over only by an import
   * (anything else is refused), its record carried in the new lock.
   */
  static acquire(stateDir: string, kind: LockState["kind"], mode: LockState["mode"], options: LockOptions = {}): { lock: BackupLock; previous?: LockState } {
    const now = options.now ?? Date.now;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const file = lockFile(stateDir);
    const state: LockState = { pid: options.pid ?? process.pid, nonce: randomBytes(16).toString("hex"), kind, mode, started: new Date(now()).toISOString(), heartbeat: now() };
    const live = (state: LockState) => lockLive(state, now(), options.alive);
    /** The lock there now: held (by whom), stale (its text), or none; one that cannot be read refuses, unless young. */
    const judge = (): Verdict<LockState> => {
      const text = readText(file);
      // Something at its name that reads as nothing (a link leading nowhere): never taken for none (M6).
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info && !info.isFile()) throw new HouseholdError(`${file} cannot be read (it is not a plain file): ${unreadableWayOut()}`);
      if (text === undefined) return "gone";
      const there = parseLock(text);
      if ("unreadable" in there) {
        // Being written this instant reads as nothing; one that stays unreadable is someone's to look at.
        if (ageOf(file) < 2_000) return "wait";
        throw new HouseholdError(`${file} cannot be read (${there.unreadable}): ${unreadableWayOut()}`);
      }
      if (live(there.state)) return { held: there.state };
      // A restore cut off midway is only an import's to take up (to finish it, or abandon it): decided here, on the very
      // record judged, never by a look before.
      if (there.state.phase?.name === "committing" && kind !== "import") throw new HouseholdError(cutOffRestore(there.state.phase));
      // Its pid there, only its heartbeat old: watched a while first (its holder may have slept; the clock may have jumped).
      if (!there.state.failed && (options.alive ?? pidAlive)(there.state.pid)) {
        Bun.sleepSync(options.settleMs ?? 2 * HEARTBEAT_MS);
        if (readText(file) !== text) return "gone"; // it changed meanwhile: judged anew
      }
      // Asked again under the mutex: its pid there again (reused) and fresh by then counts as held.
      const stale = there.state;
      return { stale: text, still: () => !live(stale) };
    };
    /**
     * The record written: a restore cut off midway that this takes over keeps its record in the same write (its phase:
     * what it moved aside and wrote), so no moment, and no crash, ever leaves a lock without it.
     */
    const stateFor = (replaced: string | undefined): LockState => {
      const there = replaced === undefined ? undefined : parseLock(replaced);
      const phase = there && "state" in there && there.state.phase?.name === "committing" ? there.state.phase : undefined;
      return phase ? { ...state, phase } : state;
    };
    const taking = takeLock(file, (replaced) => JSON.stringify(stateFor(replaced)), judge, now);
    if ("held" in taking) throw new HouseholdError(`${heldBy(taking.held)}: wait for it to finish (${taking.held.kind === "export" ? `if none runs, this clears once process ${taking.held.pid} ends` : `if none runs, this clears at ${clearsAt(taking.held)}`})`);
    const replaced = taking.replaced === undefined ? undefined : parseLock(taking.replaced);
    return { lock: new BackupLock(stateDir, stateFor(taking.replaced), now), ...(replaced && "state" in replaced ? { previous: replaced.state } : {}) };
  }

  get state(): Readonly<LockState> { return this.current; }
  /** Whether a lock's text is this holder's (its nonce). */
  private readonly owns = (text: string): boolean => { const there = parseLock(text); return "state" in there && there.state.nonce === this.current.nonce; };
  get nonce(): string { return this.current.nonce; }

  /** Rewrites it with `patch`, after reading it: one that holds another nonce is lost, and nothing is written. */
  update(patch: Partial<Pick<LockState, "mode" | "phase" | "failed">>): void {
    if (this.lost) throw this.lost;
    // Read and written under the takeover's mutex, only while it is still this holder's: no takeover lands between.
    const next: LockState = { ...this.current, ...patch, heartbeat: this.now() };
    if (!changeIfOwn(lockFile(this.stateDir), this.owns, JSON.stringify(next))) {
      this.lost = new HouseholdError("this backup's or restore's lock was taken over (it was stopped too long): it stopped here; run it again");
      throw this.lost;
    }
    this.current = next;
  }
  /** Says it is alive every HEARTBEAT_MS until released; once it finds the lock lost, tells `onLost` and stops. */
  beat(onLost: (error: Error) => void, everyMs = HEARTBEAT_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try { this.update({}); } catch (error) { this.stop(); onLost(error as Error); }
    }, everyMs);
    this.timer.unref?.();
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Gives it up: removed, if it is still this holder's. A restore's lock that is committing stays (as it is: a restore cut
   * off midway is recorded there) unless `committed` says it finished.
   */
  release({ committed = false }: { committed?: boolean } = {}): void {
    this.stop();
    if (this.current.phase?.name === "committing" && !committed) {
      // Given up unfinished (refused before it went on, say): failed, so it is stale for every reader at once.
      if (!this.current.failed) try { this.update({ failed: true }); } catch { /* lost already: nothing of it is this holder's */ }
      return;
    }
    changeIfOwn(lockFile(this.stateDir), this.owns, undefined);
  }

  /** Leaves it, marked failed: stale for every other reader at once, its phase kept (a restore cut off midway). */
  fail(): void {
    this.stop();
    try { this.update({ failed: true }); } catch { /* lost already: nothing of it is this holder's */ }
  }
}

/** A VM a backup paused: its name, its lineage label (a VM made again under the name has another), since when. */
const frozenEntry = z.object({ vm: z.string().min(1), lineage: z.string().optional(), since: z.string().min(1), unresumed: z.literal(true).optional() }).strict();
const frozenSchema = z.object({
  /** Who paused them: the daemon, or a command (an export) holding the lock with `nonce`. */
  freezer: z.enum(["daemon", "cli"]),
  pid: z.number().int().positive(),
  nonce: z.string().optional(),
  entries: z.array(frozenEntry),
}).strict();
export type FrozenEntry = z.infer<typeof frozenEntry>;
export type FrozenRecord = z.infer<typeof frozenSchema>;

export function readFrozen(stateDir: string): undefined | { record: FrozenRecord } | { unreadable: string } {
  let text: string;
  try { text = readFileSync(join(stateDir, FROZEN_FILE), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { unreadable: (error as NodeJS.ErrnoException).code ?? "error" };
  }
  try {
    const parsed = frozenSchema.safeParse(JSON.parse(text));
    return parsed.success ? { record: parsed.data } : { unreadable: "not a record Household writes" };
  } catch {
    return { unreadable: "not JSON" };
  }
}

/** Writes the record whole; none, or one with no entries, removes it. */
export function writeFrozen(stateDir: string, record: FrozenRecord | undefined): void {
  if (!record || record.entries.length === 0) return rmSync(join(stateDir, FROZEN_FILE), { force: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeWhole(join(stateDir, FROZEN_FILE), JSON.stringify(record));
}

/**
 * Removes what holders that are gone left staged: everything in `backup-staging/` but the working copies of the lock's
 * holder now (`liveNonce`: an export through a running daemon, whose copy a daemon's start must leave).
 */
export function sweepStaging(stateDir: string, liveNonce?: string): void {
  for (const path of stagingLeft(stateDir, liveNonce)) {
    // An export's record of its archive being written (`partialArchive`): that archive goes first, then the record, only
    // once it is known gone (its folder there, the archive not): one on a disk not mounted now stays recorded, and said.
    const partial = partialLeft(path);
    if (partial) {
      rmSync(partial, { force: true });
      if (!partialGone(partial)) continue;
    }
    rmSync(path, { recursive: true, force: true });
  }
  try { rmdirSync(join(stateDir, STAGING_DIR)); } catch { /* a live holder's copy is in it, or it is gone */ }
}

/**
 * A new folder for an export's or import's working copy (the config, the database, keys, homes: every secret), under
 * the state dir's `backup-staging/` (0700), never in a shared temporary folder: one its holder leaves (killed midway)
 * is removed by the next export, import or start (`sweepStaging`), and said by doctor until then.
 */
export function newStaging(stateDir: string, kind: "export" | "import", nonce: string): string {
  const root = join(stateDir, STAGING_DIR);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  // Named for its holder's lock (its nonce): a sweep leaves the live holder's own.
  return mkdtempSync(join(root, `${kind}-${nonce}-`));
}

/** A working copy (`newStaging`) removed, and `backup-staging/` with it when nothing else is in it. */
export function dropStaging(staging: string): void {
  rmSync(staging, { recursive: true, force: true });
  try { rmdirSync(dirname(staging)); } catch { /* something else is in it, or it is gone */ }
}

/** What is in `backup-staging/` now (working copies, a daemon's copies for an export) but the holder's of `liveNonce`. */
export function stagingLeft(stateDir: string, liveNonce?: string): string[] {
  const root = join(stateDir, STAGING_DIR);
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter((name) => liveNonce === undefined || !name.includes(`-${liveNonce}-`)).map((name) => join(root, name));
}

/** Removes the lock of a backup that is gone, not cut off midway, if it is still that one (its nonce): what a start clears. */
export function clearStaleLock(stateDir: string, nonce: string): boolean {
  return changeIfOwn(lockFile(stateDir), (text) => { const there = parseLock(text); return "state" in there && there.state.nonce === nonce; }, undefined);
}

/** The record, in `backup-staging/`, of where an export writes its archive until it is whole (`partialArchive`). */
const ARCHIVE_RECORD = /^export-([0-9a-f]{32})-archive$/;
const archiveRecord = (stateDir: string, nonce: string) => join(stateDir, STAGING_DIR, `export-${nonce}-archive`);

/**
 * Where an export writes its archive until it is whole: a hidden file beside `target`, named for it and for its holder's
 * lock (`.<name>.partial-<nonce>`), made exclusively and readable by the owner only. Recorded in `backup-staging/` before
 * it is made, so one a killed export left is removed by the next export, import or start (`sweepStaging`) and said by
 * doctor until then (`partialLeft`); nothing is ever under the destination's name but a whole archive (`finishArchive`).
 */
export function partialArchive(stateDir: string, target: string, nonce: string): string {
  const root = join(stateDir, STAGING_DIR);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const path = join(dirname(target), `.${basename(target)}.partial-${nonce}`);
  writeWhole(archiveRecord(stateDir, nonce), path);
  try { writeFileSync(path, "", { mode: 0o600, flag: "wx" }); } catch (error) {
    rmSync(archiveRecord(stateDir, nonce), { force: true });
    throw error;
  }
  return path;
}

/**
 * Puts the whole archive at `partial` under its destination's name, never over a file there (`EEXIST`): a hard link,
 * then the partial name goes; where the file system has none, a rename right after a check that nothing is there.
 * Its record goes with it.
 */
export function finishArchive(stateDir: string, nonce: string, partial: string, target: string): void {
  let linked = false;
  try {
    linkSync(partial, target);
    linked = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EXDEV") throw error;
  }
  if (linked) {
    // The archive has its name: done, whatever comes of its partial name. One that cannot go now stays recorded, so the
    // next export, import or start removes it (the archive itself stays, under its own name).
    try { unlinkSync(partial); } catch { return; }
  } else {
    if (lstatSync(target, { throwIfNoEntry: false })) throw Object.assign(new Error(`${target} exists`), { code: "EEXIST" });
    renameSync(partial, target);
  }
  rmSync(archiveRecord(stateDir, nonce), { force: true });
}

/** Whether a partial archive is known gone: its folder is there and it is not (a folder not there now proves nothing). */
export function partialGone(partial: string): boolean {
  return lstatSync(dirname(partial), { throwIfNoEntry: false })?.isDirectory() === true && !lstatSync(partial, { throwIfNoEntry: false });
}

/** An export that gave up: its partial archive (if there) and its record go. */
export function dropArchive(stateDir: string, nonce: string, partial: string): void {
  rmSync(partial, { force: true });
  rmSync(archiveRecord(stateDir, nonce), { force: true });
}

/** The partial archive a record in `backup-staging/` names (`partialArchive`); undefined for anything else there. */
export function partialLeft(record: string): string | undefined {
  const named = ARCHIVE_RECORD.exec(basename(record));
  if (!named) return undefined;
  let path: string;
  try { path = readFileSync(record, "utf8"); } catch { return undefined; }
  // Only a name an export gives its archive, of this very lock: a record never removes anything else.
  return isAbsolute(path) && /^\..+\.partial-[0-9a-f]{32}$/.test(basename(path)) && basename(path).endsWith(`.partial-${named[1]}`) ? path : undefined;
}
