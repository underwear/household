import { createHash } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HouseholdError } from "../core/errors";
import { readConfigCount } from "./config-count";
import { snapshotDatabase } from "./db-snapshot";
import { writeWhole } from "./file-lock";

/*
 * Paired snapshots (pairs-design-v3.md §2): household.yaml and household.db as they were at one instant, never a config
 * of one moment beside a database of another. Taken without the config's lock, by reads in a strict order (the write
 * count, the config's bytes, the database's snapshot, the config's bytes again, the count again): equal counts mean no
 * store wrote the config in between (each bumps the count before its write lands), equal bytes mean none that had
 * bumped it before landed in between. Otherwise taken again, and refused after a few tries. A config edited by hand from
 * A to B and back to A, with no store writing in between, is not seen (it reads as A throughout).
 */

/** The files of a snapshot, in its folder. */
export const PAIR = { config: "household.yaml", database: "household.db", proof: "pair.json", lineage: "approvals.run" } as const;

/** The steps of a snapshot, in order, each after its read: what a test pauses or kills it at. */
export type PairStep = "count-1" | "config-1" | "database" | "config-2" | "count-2";

/** What a snapshot staged: the config's bytes (none: there is no config), the database's schema (none: no database). */
export interface StagedPair {
  config: Buffer | undefined;
  database: { schema: number } | undefined;
  /** The config's write count it was taken at (evidence only). */
  writes: number;
}

/** A file's bytes, or none when it is not there; anything else that keeps it from being read refuses. */
function bytesOrAbsent(path: string): Buffer | undefined {
  try { return readFileSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new HouseholdError(`${path} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"}): nothing was copied`);
  }
}

/** Whether a database is there: none, with none of its side files either, is none; side files alone are no state to guess. */
function databaseThere(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })) return true;
  const left = ["-wal", "-shm", "-journal"].filter((suffix) => lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }));
  if (left.length) throw new HouseholdError(`there is no ${path} but its ${left.join(", ")}: Household does not guess what its database held; nothing was copied`);
  return false;
}

/**
 * Copies the config and the database into `dir` (new files there, 600) as they were at one instant (see above): the
 * config's bytes as read, the database by `VACUUM INTO`. One that is not there is recorded as none (only a file that
 * is not there: anything else refuses). Tried `attempts` times while the config keeps changing, then refused with nothing
 * left in `dir`. `step` is told each read, in order (tests).
 */
export function snapshotPair(paths: { configFile: string; database: string }, dir: string, { attempts = 3, step }: { attempts?: number; step?: (name: PairStep, attempt: number) => void } = {}): StagedPair {
  const config = join(dir, PAIR.config), database = join(dir, PAIR.database);
  const drop = () => { rmSync(config, { force: true }); rmSync(database, { force: true }); };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const before = readConfigCount(paths.configFile);
    step?.("count-1", attempt);
    const first = bytesOrAbsent(paths.configFile);
    step?.("config-1", attempt);
    if (first !== undefined) writeFileSync(config, first, { mode: 0o600, flag: "wx" });
    let schema: number | undefined;
    try {
      if (databaseThere(paths.database)) schema = snapshotDatabase(paths.database, database);
      step?.("database", attempt);
      const second = bytesOrAbsent(paths.configFile);
      step?.("config-2", attempt);
      const after = readConfigCount(paths.configFile);
      step?.("count-2", attempt);
      const same = before === after && (first === undefined ? second === undefined : second !== undefined && first.equals(second));
      if (same) {
        if (first !== undefined) chmodSync(config, 0o600);
        return { config: first, database: schema === undefined ? undefined : { schema }, writes: before };
      }
    } catch (error) {
      drop();
      throw error;
    }
    drop();
  }
  throw new HouseholdError(`the config kept changing while it was copied with the database (${attempts} tries): run it again`);
}

/** How much of a file is read at a time: a database of many GiB is hashed and copied without holding it whole. */
const CHUNK = 1024 * 1024;

/** The sha256 of a file's bytes, hex, read a chunk at a time. */
export function sha256File(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(CHUNK);
  const fd = openSync(path, "r");
  try {
    for (let read; (read = readSync(fd, buffer, 0, CHUNK, null)) > 0;) hash.update(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Copies `source` into the new file `target` (made exclusively, 600 from its first byte), a chunk at a time, hashing what
 * it copies: refused, and `target` removed, unless that is `sha256`. `chunk` is told after each chunk written (tests).
 */
export function copyChecked(source: string, target: string, sha256: string, chunk?: () => void): void {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(CHUNK);
  const from = openSync(source, "r");
  try {
    const to = openSync(target, "wx", 0o600);
    try {
      for (let read; (read = readSync(from, buffer, 0, CHUNK, null)) > 0;) {
        hash.update(buffer.subarray(0, read));
        for (let done = 0; done < read;) done += writeSync(to, buffer, done, read - done);
        chunk?.();
      }
      fsyncSync(to);
    } finally {
      closeSync(to);
    }
    chmodSync(target, 0o600); // the owner's alone, whatever the umask left
  } catch (error) {
    rmSync(target, { force: true });
    throw error;
  } finally {
    closeSync(from);
  }
  // What was read, then the copy as it now is on disk, closed: both must be the digest, or nothing is installed from it.
  if (hash.digest("hex") !== sha256 || sha256File(target) !== sha256) {
    rmSync(target, { force: true });
    throw new HouseholdError(`${source} does not match its digest (or its copy did not come out whole): nothing more was installed`);
  }
}


const digest = z.string().regex(/^[0-9a-f]{64}$/);
/** A file of a snapshot: its bytes' digest, or none there (`absent`). */
const entrySchema = z.union([z.strictObject({ sha256: digest }), z.strictObject({ absent: z.literal(true) })]);
export type PairEntry = z.infer<typeof entrySchema>;

/** A migration folder's proof (`pair.json`): what it holds, each file's digest or its absence, written last. */
export const proofSchema = z.strictObject({
  format: z.literal(1),
  config: entrySchema,
  database: entrySchema,
  /** The approval lineage (`approvals.run`) beside them: only a pre-restore backup carries it. */
  lineage: entrySchema.optional(),
  /** The database's schema (none: no database). */
  schema: z.number().int().nonnegative().nullable(),
  /** The config's write count it was taken at: evidence only, never restored. */
  writes: z.number().int().nonnegative(),
  taken: z.string().min(1).max(40),
});
export type PairProof = z.infer<typeof proofSchema>;

/** The entry of `name` in `dir`: its digest, or absent when it is not there. */
export function entryOf(dir: string, name: string): PairEntry {
  return lstatSync(join(dir, name), { throwIfNoEntry: false }) ? { sha256: sha256File(join(dir, name)) } : { absent: true };
}

/** Writes `proof` as `dir`'s `pair.json`, whole: the last file of a migration folder. */
export function writeProof(dir: string, proof: PairProof): void {
  writeWhole(join(dir, PAIR.proof), `${JSON.stringify(proof, null, 2)}\n`);
}

/** A folder's proof, or why it is none: missing (`undefined`), or not one Household writes. */
export function readProof(dir: string): PairProof | undefined | { unreadable: string } {
  let text: string;
  try { text = readFileSync(join(dir, PAIR.proof), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { unreadable: (error as NodeJS.ErrnoException).code ?? "error" };
  }
  try {
    const parsed = proofSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : { unreadable: "not a proof Household writes" };
  } catch {
    return { unreadable: "not JSON" };
  }
}
