import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/*
 * The owner destinations whose record had to stop standing while Household's database refused to remove it
 * (app/owner-destinations.ts `void`): kept in a file of their own beside the database, so a restart before the removal
 * lands still never reads such a record as standing. A plain JSON list of resources; rewritten whole, atomically.
 */

export interface DestinationTombstones {
  list(): string[];
  add(resource: string): void;
  remove(resource: string): void;
}

export const destinationTombstonesFile = (stateDir: string) => join(stateDir, "destination-tombstones.json");

/** The tombstones in `path`: an unreadable or missing file is none; a write that fails throws (the caller says so). */
export function fileTombstones(path: string): DestinationTombstones {
  const read = (): string[] => {
    try {
      const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
      const list = (saved as { version?: unknown; resources?: unknown } | null)?.resources;
      return Array.isArray(list) ? list.filter((each): each is string => typeof each === "string" && each.length > 0 && each.length <= 600) : [];
    } catch { return []; }
  };
  const write = (resources: string[]) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("the destination tombstones file must be a plain file");
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, resources }) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  };
  return {
    list: read,
    add: (resource) => { const now = read(); if (!now.includes(resource)) write([...now, resource]); },
    remove: (resource) => { const now = read(); if (now.includes(resource)) write(now.filter((each) => each !== resource)); },
  };
}
