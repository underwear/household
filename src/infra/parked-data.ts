import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { validRelative } from "../core/backup-data";

/*
 * Data a restore set aside, never dropped and never written where Household uses it: a contributor's this Household
 * does not have, or of a newer version than it reads, and what an archive held that nothing restored claims (a home no
 * bot of the restored Household has). In Household's state (`parked/`), which no bot's VM ever mounts, one folder per
 * restore that parked anything: its index (`parked.json`) and one folder per entry with its files. A backup carries it
 * on as it is; only the owner's explicit action takes it back or removes it.
 */

/** Where parked data is kept: in the state dir. */
export const parkedRoot = (stateDir: string) => join(stateDir, "parked");
/** Each restore folder's index. */
export const PARKED_INDEX = "parked.json";
/** No index Household writes comes near this (a hundred thousand files' names): a larger one is not read. */
export const MAX_INDEX_BYTES = 32 * 1024 ** 2;

/** Text an archive gives that is printed: one short line, nothing that steers a terminal. */
export const printable = (max: number) => z.string().min(1).max(max).regex(/^[^\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$/);
/** A name that is also a folder's: one plain segment. */
export const segment = z.string().refine((name) => validRelative(name) && !name.includes("/"));
/** A contributor's id, which names its folders (`data/<id>/`, a parked entry): lower case, so no two meet on any disk. */
export const contributorId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
/** Names as a case-insensitive, Unicode-normalising disk (macOS) compares them. */
const folded = (name: string) => name.normalize("NFD").toLowerCase();
/** Whether no two of `names` are one file on such a disk. */
export const distinctOnDisk = (names: readonly string[]) => new Set(names.map(folded)).size === names.length;
/** Files relative to their folder: plain segments, no two the same file on any disk. */
export const relativeFiles = z.array(z.string().refine(validRelative)).max(100_000).refine(distinctOnDisk);

/** Why an entry is parked: no contributor of this Household's has it, its data is newer, nothing restored claims it. */
export type ParkedReason = "unknown" | "newer" | "unclaimed";

const entrySchema = z.object({
  name: segment,
  label: printable(64),
  reason: z.enum(["unknown", "newer", "unclaimed"]),
  /** A contributor's data: whose, at which version. */
  data: z.object({ id: contributorId, version: z.number().int().positive() }).strict().optional(),
  files: relativeFiles,
}).strict();
const indexSchema = z.object({
  /** The backup it came from. */
  archive: z.object({ created: printable(64), household: printable(64) }).strict(),
  parkedAt: printable(64),
  entries: z.array(entrySchema).min(1).max(1000).refine((entries) => distinctOnDisk(entries.map((entry) => entry.name))),
}).strict();

export type ParkedEntry = z.infer<typeof entrySchema>;
export type ParkedIndex = z.infer<typeof indexSchema>;

/** A restore folder's index, as written; undefined when it is not one. */
export function parseParkedIndex(text: string): ParkedIndex | undefined {
  try {
    const parsed = indexSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Every file a restore folder holds as its index lists them: the index, then each entry's under its name. */
export const indexedFiles = (index: ParkedIndex): string[] => [PARKED_INDEX, ...index.entries.flatMap((entry) => entry.files.map((file) => `${entry.name}/${file}`))];

/** A restore folder in `root`: its name and index, or why it cannot be read. */
export type ParkedRestore = { restore: string; index: ParkedIndex } | { restore: string; problem: string };

/** The restore folders in `root` (none when there is no root), in name order; dotfiles and the like are not Household's. */
export function readParked(root: string): ParkedRestore[] {
  const present = lstatSync(root, { throwIfNoEntry: false });
  if (!present) return [];
  if (!present.isDirectory()) return [{ restore: ".", problem: "it is not a plain folder" }];
  return readdirSync(root).filter((name) => !name.startsWith(".")).sort().map((restore): ParkedRestore => {
    if (!lstatSync(join(root, restore)).isDirectory()) return { restore, problem: "it is not a plain folder" };
    const file = join(root, restore, PARKED_INDEX);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) return { restore, problem: `it has no plain ${PARKED_INDEX}` };
    if (info.size > MAX_INDEX_BYTES) return { restore, problem: `its ${PARKED_INDEX} is larger than Household writes one` };
    const index = parseParkedIndex(readFileSync(file, "utf8"));
    return index ? { restore, index } : { restore, problem: `its ${PARKED_INDEX} is not one Household reads` };
  });
}
