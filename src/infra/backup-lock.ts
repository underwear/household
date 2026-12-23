import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HouseholdError } from "../core/errors";

/*
 * One backup or restore at a time per Household: `backup.lock` in the state dir, made exclusively by the export or
 * import that holds it, before it asks whether a daemon runs. It holds the holder's pid, a random nonce, what it is and
 * a heartbeat; a holder rewrites it every HEARTBEAT_MS, reading it first: one that finds another nonce there lost it (it
 * was taken over while it slept) and stops. A lock is stale when its pid is gone, its holder said it failed, or its
 * heartbeat is older than the longest a hold can take; a stale one is taken over by renaming it aside (only one taker
 * can), so two holders never both go on.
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

const moved = z.object({ path: z.string().min(1), aside: z.string().min(1) }).strict();
/** An import's phase: checking (nothing changed yet), or committing (what it moves aside, writes and replaces). */
const phaseSchema = z.discriminatedUnion("name", [
  z.object({ name: z.literal("checking") }).strict(),
  z.object({
    name: z.literal("committing"),
    /** The `.bak-<suffix>` of what it moved aside. */
    suffix: z.string().min(1),
    at: z.string().min(1),
    /** Each path it moves aside, and where to. */
    moved: z.array(moved),
    /** Each path it writes (where nothing was, or in the place of what it moved aside). */
    written: z.array(z.string().min(1)),
    /** The bots' homes it replaces: no undoing those. */
    homes: z.array(z.string().min(1)),
  }).strict(),
]);
const lockSchema = z.object({
  pid: z.number().int().positive(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  kind: z.enum(["export", "import"]),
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
export const heldBy = (state: LockState) => `a ${state.kind === "export" ? "backup" : "restore"} is running (pid ${state.pid}, since ${state.started})`;

/** A restore that stopped midway, and what to do: run it again, or put back what it moved aside. */
export const cutOffRestore = (phase: Extract<ImportPhase, { name: "committing" }>) =>
  `a restore stopped midway at ${phase.at}: run \`house import --force <file>\` again, or \`house import --abandon\` to put back what it moved aside (*.bak-${phase.suffix})`;

/** Writes `text` to `path` whole: a temporary file beside it, then renamed over it (600). */
function writeWhole(path: string, text: string): void {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

export interface LockOptions {
  now?: () => number;
  alive?: (pid: number) => boolean;
  pid?: number;
}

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
      let fd: number | undefined;
      try { fd = openSync(file, "wx", 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      if (fd !== undefined) {
        try { writeSync(fd, JSON.stringify(state)); } finally { closeSync(fd); }
        return { lock: new BackupLock(stateDir, state, now) };
      }
      const there = readBackupLock(stateDir);
      if (there === undefined) continue; // gone meanwhile
      if ("unreadable" in there) {
        // Being written this instant reads as nothing; one that stays unreadable is someone's to look at.
        if (Date.now() - (lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) < 2_000) { Bun.sleepSync(20); continue; }
        throw new HouseholdError(`${file} cannot be read (${there.unreadable}): if no backup or restore runs, remove it`);
      }
      if (lockLive(there.state, now(), options.alive)) throw new HouseholdError(`${heldBy(there.state)}: wait for it to finish`);
      // Stale: renamed aside, which only one taker can do; then made anew as above.
      const aside = `${file}.stale-${randomBytes(4).toString("hex")}`;
      try { renameSync(file, aside); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // another took it over
        throw error;
      }
      try {
        fd = openSync(file, "wx", 0o600);
      } catch (error) {
        rmSync(aside, { force: true });
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try { writeSync(fd, JSON.stringify(state)); } finally { closeSync(fd); }
      rmSync(aside, { force: true });
      return { lock: new BackupLock(stateDir, state, now), previous: there.state };
    }
  }

  get state(): Readonly<LockState> { return this.current; }
  get nonce(): string { return this.current.nonce; }

  /** Rewrites it with `patch`, after reading it: one that holds another nonce is lost, and nothing is written. */
  update(patch: Partial<Pick<LockState, "mode" | "phase" | "failed">>): void {
    if (this.lost) throw this.lost;
    const there = readBackupLock(this.stateDir);
    if (!there || "unreadable" in there || there.state.nonce !== this.current.nonce) {
      this.lost = new HouseholdError("this backup's or restore's lock was taken over (it was stopped too long): it stopped here; run it again");
      throw this.lost;
    }
    const next: LockState = { ...this.current, ...patch, heartbeat: this.now() };
    writeWhole(lockFile(this.stateDir), JSON.stringify(next));
    this.current = next;
  }

  /** Says it is alive every HEARTBEAT_MS until released; once it finds the lock lost, tells `onLost` and stops. */
  beat(onLost: (error: Error) => void): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try { this.update({}); } catch (error) { this.stop(); onLost(error as Error); }
    }, HEARTBEAT_MS);
    this.timer.unref?.();
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Gives it up: removed, if it is still this holder's. */
  release(): void {
    this.stop();
    const there = readBackupLock(this.stateDir);
    if (there && "state" in there && there.state.nonce === this.current.nonce) rmSync(lockFile(this.stateDir), { force: true });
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
