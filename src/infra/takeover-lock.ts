import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, rmSync } from "node:fs";
import { HouseholdError } from "../core/errors";
import { createWhole, elapsedSince, sweepTemporaries, temporaryOf, writeWhole } from "./file-lock";

/*
 * The takeover machinery of Household's two state-dir locks, `daemon.lock` (infra/instance-lock.ts) and `backup.lock`
 * (infra/backup-lock.ts). Each lock says who holds it and when it is stale, and words its own refusals; this file
 * makes sure a lock has one holder whatever runs at once.
 *
 * A lock is one file holding its holder's record with a random nonce. It is made exclusively and whole (`createWhole`:
 * written aside, hard-linked in place), so it is never empty or partial, whenever its maker dies. Everything else that
 * changes it happens under the lock's takeover mutex (`<lock>.takeover`), after checking that the file is still what it
 * was judged to be: a takeover writes over a stale lock only while it is the very text judged stale, in one rename (the
 * path is never empty, so no other taker makes a lock in between, and a write that fails leaves the stale lock as it
 * was); a holder's rewrite and its release, only while the lock holds its nonce. So a fresh lock is never moved aside,
 * and never has to be put back.
 *
 * The mutex holds its taker's nonce; its taker removes it, only while it is still its own, and checks that right before
 * it writes. A taker that died holding it leaves it: once older than TAKEOVER_MS (or dated clearly in the future: a clock
 * stepped back; a fraction of a millisecond ahead is a file just written), it is cleared by one clearer at a time (`<lock>.takeover.clear`, made exclusively), which moves it aside
 * and deletes it only if it is the very mutex judged dead, else links it back.
 *
 * What is left: a taker stalled (not dead) past TAKEOVER_MS loses its mutex to a clearer. It finds that out at its check
 * before writing; only a stall ending between that check and its write (two system calls) would let two write. And a
 * clearer that dies between making `.clear` and removing it (two system calls) leaves it until it is TAKEOVER_MS old,
 * then it is cleared as a mutex is, without a clearer of its own.
 */

/** How long a taker may hold the mutex: far longer than a takeover takes (reads, a probe, a write); past it, it is gone. */
export const TAKEOVER_MS = 10_000;

/** How many times a taker goes round before it gives up on a lock that keeps changing. */
const ROUNDS = 500;

const newNonce = () => randomBytes(16).toString("hex");

/** The text of `path`; undefined when it is not there (or cannot be read). */
export function readText(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

/**
 * How long ago `path` was written (0 when it is not there): a file just written, its time a fraction of a millisecond
 * ahead of the clock, is 0; one dated clearly in the future (a clock stepped back since) is long ago (`elapsedSince`).
 */
export function ageOf(path: string, now: () => number = Date.now): number {
  const at = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;
  return at === undefined ? 0 : elapsedSince(at, now());
}

/** The takeover mutex, held: whether it is still this taker's, and its release (only while it is). */
export interface Mutex {
  still(): boolean;
  release(): void;
}

/** The lock's mutex: `<lock>.takeover`. */
export const mutexOf = (lock: string) => `${lock}.takeover`;

/**
 * Takes the mutex of `lock` now, or undefined when another holds it. One a dead taker left is cleared on the way (by one
 * clearer), for the next try to take. No folder for it (no state dir yet): nothing to take turns over.
 */
export function tryMutex(lock: string, now: () => number = Date.now): Mutex | undefined {
  const mutex = mutexOf(lock);
  const nonce = newNonce();
  let made: boolean;
  try { made = createWhole(mutex, nonce); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { still: () => true, release: () => {} };
    throw error;
  }
  if (!made) {
    clearDead(mutex, now);
    return undefined;
  }
  const still = () => readText(mutex) === nonce;
  return { still, release: () => { if (still()) rmSync(mutex, { force: true }); } };
}

/** How long a taker waits for the mutex, by the machine's own clock: far past a dead taker's clearing (M5). */
const MUTEX_WAIT_MS = 3 * TAKEOVER_MS;
const mutexStuck = (lock: string) => new HouseholdError(`${mutexOf(lock)} has stayed for over ${MUTEX_WAIT_MS / 1000} s: if no backup, restore or start of Household is running, remove it, then try again`);

/** `tryMutex`, waited for (a live taker holds it for milliseconds; a dead one's is cleared after TAKEOVER_MS); never forever. */
export function waitMutex(lock: string, now: () => number = Date.now): Mutex {
  const until = performance.now() + MUTEX_WAIT_MS;
  for (;;) {
    const mutex = tryMutex(lock, now);
    if (mutex) return mutex;
    if (performance.now() > until) throw mutexStuck(lock);
    Bun.sleepSync(5);
  }
}

/** `waitMutex`, without blocking. */
export async function awaitMutex(lock: string, now: () => number = Date.now): Promise<Mutex> {
  const until = performance.now() + MUTEX_WAIT_MS;
  for (;;) {
    const mutex = tryMutex(lock, now);
    if (mutex) return mutex;
    if (performance.now() > until) throw mutexStuck(lock);
    await Bun.sleep(5);
  }
}

/** Clears `mutex` if its taker is gone (older than TAKEOVER_MS), one clearer at a time. */
function clearDead(mutex: string, now: () => number): void {
  const seen = readText(mutex);
  if (seen === undefined || ageOf(mutex, now) <= TAKEOVER_MS) return;
  const clear = `${mutex}.clear`;
  const nonce = newNonce();
  if (!createWhole(clear, nonce)) {
    // Another clears it now; or a clearer died midway and left this, as old by now: cleared as a mutex is.
    const left = readText(clear);
    if (left !== undefined && ageOf(clear, now) > TAKEOVER_MS) removeIfStill(clear, left);
    return;
  }
  try {
    // No other clearer moves it meanwhile. What is there is the dead mutex judged, unless its taker woke, let it go and
    // a new taker made one since: read again, and checked again once moved (`removeIfStill`).
    if (readText(mutex) === seen && ageOf(mutex, now) > TAKEOVER_MS) removeIfStill(mutex, seen);
  } finally {
    if (readText(clear) === nonce) rmSync(clear, { force: true });
  }
}

/** Removes `path` if it is still `text`: moved aside (a rename takes it once) and deleted if it is; else linked back. */
function removeIfStill(path: string, text: string): void {
  const aside = temporaryOf(path, "aside");
  try { renameSync(path, aside); } catch { return; } // another moved it
  if (readText(aside) !== text) {
    try { linkSync(aside, path); } catch { /* another was made meanwhile: that one holds */ }
  }
  rmSync(aside, { force: true });
}

/** What a lock makes of the file there now (`judge`): none, being written, held (what refuses), or stale. */
export type Verdict<H> =
  | "gone"
  | "wait"
  | { held: H }
  /** Its text as judged, and the judgement asked again under the mutex (as it is now), if it can change. */
  | { stale: string; still?: () => boolean };

/** A lock taken, or held by another (the lock's own refusal). `replaced`: the stale lock's text it was written over. */
export type Taking<H> = { taken: true; replaced?: string } | { held: H };

/** Writes `text` over `lock` if it is still `stale` (its very text), still judged so, and the mutex is still this taker's. */
function replaceIfStill(lock: string, stale: string, text: string, mutex: Mutex, still: () => boolean = () => true): boolean {
  if (readText(lock) !== stale || !still() || !mutex.still()) return false;
  writeWhole(lock, text);
  return true;
}

/** A lock taken: what crashes left beside it, its mutex and the mutex's clearer swept. */
function taken<H>(lock: string, replaced?: string): Taking<H> {
  for (const path of [lock, mutexOf(lock), `${mutexOf(lock)}.clear`]) sweepTemporaries(path);
  return replaced === undefined ? { taken: true } : { taken: true, replaced };
}

/** A new holder's record: as it is, or made from the stale lock's text it replaces (undefined: none was there). */
export type LockText = string | ((replaced: string | undefined) => string);
const textFor = (text: LockText, replaced?: string) => (typeof text === "string" ? text : text(replaced));

/**
 * Takes `lock` holding `text` (its holder's record, or made from the stale record it replaces, in the same write):
 * made when there is none; else `judge`d, and a stale one written over under the mutex (`replaceIfStill`); a held one
 * returned for the lock to refuse with. A file being written this instant reads as no lock for a moment ("wait"):
 * looked at again shortly.
 */
export function takeLock<H>(lock: string, text: LockText, judge: () => Verdict<H>, now: () => number = Date.now): Taking<H> {
  for (let round = 0; round < ROUNDS; round++) {
    if (createWhole(lock, textFor(text))) return taken(lock);
    const verdict = judge();
    if (verdict === "gone") continue;
    if (verdict === "wait") { Bun.sleepSync(20); continue; }
    if ("held" in verdict) return verdict;
    const mutex = waitMutex(lock, now);
    try {
      if (replaceIfStill(lock, verdict.stale, textFor(text, verdict.stale), mutex, verdict.still)) return taken(lock, verdict.stale);
    } finally {
      mutex.release();
    }
  }
  throw new HouseholdError(`${lock} keeps changing as it is taken: try again`);
}

/** `takeLock` for a lock judged without blocking (a probe); `onJudged`, tests only: a stall under the mutex. */
export async function takeLockAsync<H>(lock: string, text: string, judge: () => Promise<Verdict<H>>, { now = Date.now, onJudged }: { now?: () => number; onJudged?: () => void | Promise<void> } = {}): Promise<Taking<H>> {
  for (let round = 0; round < ROUNDS; round++) {
    if (createWhole(lock, text)) return taken(lock);
    const verdict = await judge();
    if (verdict === "gone") continue;
    if (verdict === "wait") { await Bun.sleep(20); continue; }
    if ("held" in verdict) return verdict;
    const mutex = await awaitMutex(lock, now);
    try {
      if (readText(lock) !== verdict.stale) continue;
      await onJudged?.();
      if (replaceIfStill(lock, verdict.stale, text, mutex, verdict.still)) return taken(lock, verdict.stale);
    } finally {
      mutex.release();
    }
  }
  throw new HouseholdError(`${lock} keeps changing as it is taken: try again`);
}

/**
 * Under the mutex: the lock rewritten with `text`, or removed (`undefined`), only while `own` says it is still this
 * holder's (its nonce); whether it was (false: another took it over, or it is gone).
 */
export function changeIfOwn(lock: string, own: (text: string) => boolean, text: string | undefined, now: () => number = Date.now): boolean {
  const mutex = waitMutex(lock, now);
  try {
    const there = readText(lock);
    if (there === undefined || !own(there) || !mutex.still()) return false;
    if (text === undefined) rmSync(lock, { force: true });
    else writeWhole(lock, text);
    return true;
  } finally {
    mutex.release();
  }
}
