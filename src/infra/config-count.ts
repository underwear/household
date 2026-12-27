import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";
import { writeWhole } from "./file-lock";

/*
 * The config's write count (pairs-design-v3.md §1): one canonical, monotonic counter of every write of household.yaml by
 * any Household process, beside the file itself (`<file>.writes`), bumped before each write lands. What a config's
 * revision and a paired snapshot's check are made of. Read by one strict rule everywhere: only a count file that is not
 * there is 0; anything else that is not a whole number refuses, never guessed back to 0. No backup carries it and none
 * restores it.
 */

/**
 * The config file itself, a link to it followed (and a link to its folder): what its lock and its write count are named
 * by, so stores given different paths to one file share one count.
 */
export function canonicalConfigPath(path: string): string {
  try { return realpathSync(path); } catch { /* not there yet: its folder, followed */ }
  try { return join(realpathSync(dirname(path)), basename(path)); } catch { return path; }
}

/** Where the config at `path` keeps its write count. */
export const countFileOf = (path: string) => `${canonicalConfigPath(path)}.writes`;

/**
 * How many writes a restore or an import needs left before it starts (at least this many: `preflightConfigCount`). Its
 * recovery (a restore run again, or abandoned) needs room for one only (`preflightRecoveryCount`): each attempt counts at
 * most one write, so a restore begun with the least room left can still be finished or abandoned a thousand times over.
 * With no room for one more write at all, nothing writes the config: refused, said.
 */
export const COUNT_HEADROOM = 1_000;

const COUNT_TEXT = /^(0|[1-9][0-9]*)\n?$/;

/** A count file's text as its count, or why it is none. */
export function parseConfigCount(text: string): number | { damaged: string } {
  if (!COUNT_TEXT.test(text)) return { damaged: "not a whole number" };
  const count = Number(text.trim());
  return Number.isSafeInteger(count) ? count : { damaged: "too large" };
}

/**
 * A count that is not one: never guessed, never reset (a count back at 0 could give an old revision back). What the owner
 * can do keeps it going up: a whole number larger than any it held.
 */
const damaged = (file: string, why: string) =>
  new HouseholdError(`${file} (the config's write count) is damaged (${why}): Household does not guess it. Write into it a whole number larger than any it can have held (1000000000000 is), then try again`);

/** The count from its file's bytes (or the error reading them): 0 only when there is none. Both readers decode alike. */
function countOf(file: string, read: () => Uint8Array): number {
  let bytes: Uint8Array;
  try { bytes = read(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw damaged(file, `it cannot be read: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
  }
  let text: string;
  // Decoded as they are: a byte-order mark kept (and so refused), bytes that are not UTF-8 refused.
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw damaged(file, "not text"); }
  const count = parseConfigCount(text);
  if (typeof count !== "number") throw damaged(file, count.damaged);
  return count;
}

/** How many writes the config at `path` has had (0 before any). Throws on a count file that is damaged. */
export function readConfigCount(path: string): number {
  const file = countFileOf(path);
  return countOf(file, () => readFileSync(file));
}

/** `readConfigCount`, without blocking: the same bytes, the same rule. */
export async function readConfigCountAsync(path: string): Promise<number> {
  const file = countFileOf(path);
  let bytes: Uint8Array | undefined;
  let failure: unknown;
  try { bytes = await Bun.file(file).bytes(); } catch (error) { failure = error; }
  return countOf(file, () => { if (bytes === undefined) throw failure; return bytes; });
}

/** The next count of the config at `path`: one more, refused when there is no room (`headroom` more after it). */
export function nextConfigCount(path: string, current: number, headroom = 0): number {
  if (current + 1 + headroom > Number.MAX_SAFE_INTEGER) throw damaged(countFileOf(path), "no room for more writes");
  return current + 1;
}

/** Refuses, before anything changes, a config whose count is damaged or has fewer than COUNT_HEADROOM writes left. */
export function preflightConfigCount(path: string): void {
  nextConfigCount(path, readConfigCount(path), COUNT_HEADROOM - 1);
}

/** Refuses, before a recovery changes anything, a config whose count is damaged or has no room for one more write. */
export function preflightRecoveryCount(path: string): void {
  nextConfigCount(path, readConfigCount(path));
}

/** Counts one more write of the config at `path`, written whole before the write it counts. Resolves to the new count. */
export function bumpConfigCount(path: string): number {
  const count = nextConfigCount(path, readConfigCount(path));
  writeWhole(countFileOf(path), `${count}\n`);
  return count;
}

/**
 * Replaces the config at `path` whole with `bytes` (600), or removes it (`undefined`), a counted write either way: what an
 * import and a restore write it with. The count first, then a temporary file beside the file itself renamed over it (a
 * reader sees the old file or the new one). The caller holds what keeps every other writer out (the daemon's lock).
 */
export function replaceConfigWhole(path: string, bytes: Uint8Array | undefined): void {
  const real = canonicalConfigPath(path);
  bumpConfigCount(path);
  if (bytes === undefined) {
    rmSync(real, { force: true });
    return;
  }
  const temporary = join(dirname(real), `.${basename(real)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, real);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
