import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HouseholdError } from "../core/errors";
import { createWhole, sweepTemporaries } from "./file-lock";

/*
 * One backup or restore at a time per Household: `backup.lock` in the state dir, made exclusively by the export or
 * import that holds it, before it asks whether a daemon runs. It holds the holder's pid, a random nonce, what it is and
 * a heartbeat; a holder rewrites it every HEARTBEAT_MS, reading it first: one that finds another nonce there lost it (it
 * was taken over while it slept) and stops. A lock is stale when its pid is gone, its holder said it failed, or its
 * heartbeat is older than the longest a hold can take (one whose pid is there is watched a while first). A takeover has
 * one winner: under an exclusive mutex (`backup.lock.takeover`), and only while what is there is still the stale one read,
 * the new lock is renamed over it, so the path is never empty for another taker to make one in. A holder's own rewrite
 * and release take the mutex too, and a holder finds a takeover at its next heartbeat.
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
  let text: string;
  try { text = readFileSync(lockFile(stateDir), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { unreadable: (error as NodeJS.ErrnoException).code ?? "error" };
  }
  try {
    const parsed = lockSchema.safeParse(JSON.parse(text));
    return parsed.success ? { state: parsed.data } : { unreadable: "not a lock Household writes" };
  } catch {
    return { unreadable: "not JSON" };
  }
}

/** Whether process `pid` is there: one that is someone else's (EPERM) is. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Whether the lock's holder is there and going on (`alive`: whether a pid is there). */
export const lockLive = (state: LockState, now: number, alive: (pid: number) => boolean = pidAlive): boolean =>
  !state.failed && alive(state.pid) && now - state.heartbeat < STALE_AFTER_MS;

/** What a running backup or restore is, for a refusal: who and since when. */
export const heldBy = (state: LockState) => `${state.kind === "export" ? "a backup" : state.kind === "import" ? "a restore" : "a change of parked data"} is running (pid ${state.pid}, since ${state.started})`;

/** A restore that stopped midway, and what to do: run it again, or put back what it moved aside. */
export const cutOffRestore = (phase: Extract<ImportPhase, { name: "committing" }>) =>
  `a restore stopped midway at ${phase.at}: run \`house import --force <file>\` again, or \`house import --abandon\` to put back what it moved aside (*.bak-${phase.suffix})`;

/** Writes `text` to `path` whole: a temporary file beside it, then renamed over it (600); one that fails leaves nothing. */
function writeWhole(path: string, text: string): void {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Makes `file` (it must not be there) holding `text`, whole: never empty or partial, whenever its maker dies. */
const create = createWhole;

/** How long a takeover may hold its mutex: far longer than one takes (a read, a write); past it, its taker is gone. */
const TAKEOVER_MS = 10_000;

/**
 * Runs `work` holding the takeover's mutex (`<lock>.takeover`, made exclusively): `{ done }`, or undefined when another
 * holds it now (after a short wait). One left by a taker gone mid-takeover is moved aside by exactly one (a rename takes
 * a file once), then dropped. No state dir: nothing to take turns over.
 */
function underMutex<T>(file: string, pid: number, work: () => T): { done: T } | undefined {
  const mutex = `${file}.takeover`;
  let made: boolean;
  try { made = create(mutex, String(pid)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { done: work() };
    throw error;
  }
  if (!made) {
    if (Date.now() - (lstatSync(mutex, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > TAKEOVER_MS) {
      const aside = `${mutex}.${randomBytes(4).toString("hex")}`;
      try {
        renameSync(mutex, aside);
        // What was moved must be the old one: a fresh one (a taker made it after the age was read) goes back.
        if (Date.now() - lstatSync(aside).mtimeMs <= TAKEOVER_MS) try { linkSync(aside, mutex); } catch { /* another made one meanwhile */ }
        rmSync(aside, { force: true });
      } catch { /* another moved it */ }
    } else Bun.sleepSync(5);
    return undefined;
  }
  try { return { done: work() }; } finally { rmSync(mutex, { force: true }); }
}

/** `underMutex`, waited for. */
function waitingMutex<T>(file: string, pid: number, work: () => T): T {
  for (;;) {
    const result = underMutex(file, pid, work);
    if (result) return result.done;
  }
}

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
   * after (a VM its holder left paused, what it left staged).
   */
  static acquire(stateDir: string, kind: LockState["kind"], mode: LockState["mode"], options: LockOptions = {}): { lock: BackupLock; previous?: LockState } {
    const now = options.now ?? Date.now;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const file = lockFile(stateDir);
    for (;;) {
      const state: LockState = { pid: options.pid ?? process.pid, nonce: randomBytes(16).toString("hex"), kind, mode, started: new Date(now()).toISOString(), heartbeat: now() };
      if (create(file, JSON.stringify(state))) { sweepTemporaries(file); return { lock: new BackupLock(stateDir, state, now) }; }
      let there = readBackupLock(stateDir);
      if (there === undefined) continue; // gone meanwhile
      if ("unreadable" in there) {
        // Being written this instant reads as nothing; one that stays unreadable is someone's to look at.
        if (Date.now() - (lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) < 2_000) { Bun.sleepSync(20); continue; }
        throw new HouseholdError(`${file} cannot be read (${there.unreadable}): if no backup or restore runs, run \`house import --abandon --yes\` to clear it`);
      }
      const live = (state: LockState) => lockLive(state, now(), options.alive);
      if (live(there.state)) throw new HouseholdError(`${heldBy(there.state)}: wait for it to finish (if none runs, this clears at ${clearsAt(there.state)})`);
      // Its pid there, only its heartbeat old: watched a while first (its holder may have slept; the clock may have jumped).
      if (!there.state.failed && (options.alive ?? pidAlive)(there.state.pid)) {
        Bun.sleepSync(options.settleMs ?? 2 * HEARTBEAT_MS);
        const again = readBackupLock(stateDir);
        if (!again || "unreadable" in again || again.state.nonce !== there.state.nonce || again.state.heartbeat !== there.state.heartbeat) continue;
        there = again;
      }
      // Stale: replaced under the takeover's mutex, only while what is there is still the stale one read (another taker
      // may have taken it over meanwhile), by a rename over it: the path is never empty, so no other taker makes a lock
      // in between, and one not written (a full disk, say) leaves the stale record where it was.
      const stale = there.state;
      const taken = waitingMutex(file, state.pid, () => {
        const again = readBackupLock(stateDir);
        if (!again || "unreadable" in again || again.state.nonce !== stale.nonce || again.state.heartbeat !== stale.heartbeat || live(again.state)) return false;
        writeWhole(file, JSON.stringify(state));
        return true;
      });
      if (taken) { sweepTemporaries(file); return { lock: new BackupLock(stateDir, state, now), previous: stale }; }
    }
  }

  get state(): Readonly<LockState> { return this.current; }
  get nonce(): string { return this.current.nonce; }

  /** Rewrites it with `patch`, after reading it: one that holds another nonce is lost, and nothing is written. */
  update(patch: Partial<Pick<LockState, "mode" | "phase" | "failed">>): void {
    if (this.lost) throw this.lost;
    // Read and written under the takeover's mutex: no takeover lands between (and is then written over).
    const next = waitingMutex(lockFile(this.stateDir), this.current.pid, () => {
      const there = readBackupLock(this.stateDir);
      if (!there || "unreadable" in there || there.state.nonce !== this.current.nonce) return undefined;
      const next: LockState = { ...this.current, ...patch, heartbeat: this.now() };
      writeWhole(lockFile(this.stateDir), JSON.stringify(next));
      return next;
    });
    if (!next) {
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
    if (this.current.phase?.name === "committing" && !committed) return;
    waitingMutex(lockFile(this.stateDir), this.current.pid, () => {
      const there = readBackupLock(this.stateDir);
      if (there && "state" in there && there.state.nonce === this.current.nonce) rmSync(lockFile(this.stateDir), { force: true });
    });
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

/** Removes what a holder that is gone left staged. */
export function sweepStaging(stateDir: string): void {
  rmSync(join(stateDir, STAGING_DIR), { recursive: true, force: true });
}
