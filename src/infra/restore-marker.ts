import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeWhole } from "./file-lock";

/*
 * The mark of a migration restore not finished (pairs-design-v3.md §4): `migrate-restore.json` in the state dir, written
 * whole before the restore changes anything, removed last. It names the verified pair being installed and where to. While
 * it is there (or there and unreadable) nothing starts, exports, imports, migrates or edits: only the restore run again,
 * or its abandon, goes on.
 */

export const RESTORE_MARKER = "migrate-restore.json";
export const restoreMarkerFile = (stateDir: string) => join(stateDir, RESTORE_MARKER);

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const entry = z.union([z.strictObject({ sha256: digest }), z.strictObject({ absent: z.literal(true) })]);
const backupName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/);

const preRestoreName = z.string().regex(/^pre-restore-\d{8}T\d{6}Z(?:-\d+)?$/);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The marker, read as a whole: each field as Household writes it, and the fields together as only a restore or its abandon
 * leaves them (a restore names another backup than its pre-restore pair; its abandon names that pair, both files, its
 * digests the ones bound when the restore began; the config's digest there exactly when both files are restored).
 */
const markerSchema = z.strictObject({
  format: z.literal(1),
  /** The migration backup being installed (`backups/<name>`). */
  backup: backupName,
  /** Both files, or the database alone (`--database-only`). */
  mode: z.enum(["pair", "database-only"]),
  /** What becomes of the approval lineage: reset (any restore), or put back from the pre-restore pair (an abandon). */
  lineage: z.enum(["reset", "restore"]),
  /** The pre-restore pair: what an abandon installs. */
  pre: preRestoreName,
  /** The resolved destinations, as they were when it began: a rerun elsewhere is refused. */
  config: z.string().startsWith("/"),
  database: z.string().startsWith("/"),
  /** What the backup's files held when it began (a rerun installs the same bytes or refuses). */
  digests: z.strictObject({ config: entry.optional(), database: entry }),
  /** The pre-restore pair's files as it was published, its lineage too: an abandon installs exactly that, or refuses. */
  preDigests: z.strictObject({ config: entry, database: entry, lineage: entry }),
  stamp: z.string().min(1).max(40),
}).superRefine((marker, context) => {
  const wrong = (message: string) => context.addIssue({ code: "custom", message });
  if (marker.lineage === "restore" && (marker.mode !== "pair" || marker.backup !== marker.pre)) wrong("an abandon installs its pre-restore pair, both files");
  if (marker.lineage === "reset" && marker.backup === marker.pre) wrong("a restore installs another backup than the pair it took first");
  if ((marker.mode === "pair") !== (marker.digests.config !== undefined)) wrong("the config's digest goes with both files only");
  if (marker.lineage === "restore" && (!same(marker.digests.config, marker.preDigests.config) || !same(marker.digests.database, marker.preDigests.database))) wrong("an abandon installs the pre-restore pair as it was bound");
});
export type RestoreMarker = z.infer<typeof markerSchema>;

/** The marker: none, what it says, or a file there that cannot be read as one. */
export type MarkerRead = undefined | { marker: RestoreMarker } | { unreadable: string };

export function readRestoreMarker(stateDir: string): MarkerRead {
  // The entry itself first: a link (dangling or not), a folder or anything but a plain file there is no absence.
  let entryThere;
  try { entryThere = lstatSync(restoreMarkerFile(stateDir)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { unreadable: (error as NodeJS.ErrnoException).code ?? "error" };
  }
  if (!entryThere.isFile()) return { unreadable: "not a plain file" };
  let text: string;
  try { text = readFileSync(restoreMarkerFile(stateDir), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { unreadable: (error as NodeJS.ErrnoException).code ?? "error" };
  }
  try {
    const parsed = markerSchema.safeParse(JSON.parse(text));
    return parsed.success ? { marker: parsed.data } : { unreadable: "not a mark Household writes" };
  } catch {
    return { unreadable: "not JSON" };
  }
}

/** Writes the marker whole (a reader sees the old one or the new one). */
export function writeRestoreMarker(stateDir: string, marker: RestoreMarker): void {
  writeWhole(restoreMarkerFile(stateDir), `${JSON.stringify(markerSchema.parse(marker), null, 2)}\n`);
}

/** Removes it: the restore, or its abandon, is done. */
export function removeRestoreMarker(stateDir: string): void {
  rmSync(restoreMarkerFile(stateDir), { force: true });
}
