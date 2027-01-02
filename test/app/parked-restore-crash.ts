// Restores a parked entry and dies (exit 9) at a chosen point, or meets an injected failure (backup-hardening.test.ts):
// - `write`: at the first write of a restored file's bytes (staged);
// - `first-key`: right after the first key's folder is renamed into place (the entry's others not yet);
// - `published`: every key in place, as the journal would say so;
// - `completed`: the journal says so, at the first change of the parked data (the entry's drop);
// - `drop-index`: as a dropped entry's index replaces the old one; `drop-rm`: as a dropped entry's files are removed;
// - `eio-publish`: the first folder sync after a key is put in place fails (EIO), once; the restore's error is exit 3;
// - `eio-aside-force`: with --force, the first folder sync after something is moved aside fails (EIO), once; exit 3.
// `parked-restore-crash.ts <mode> <state dir> <config file> <entry>`.
import { mock } from "bun:test";
import * as fs from "node:fs";
import { basename, sep } from "node:path";

const [mode, stateDir, configFile, id] = process.argv.slice(2);
const parked = `${sep}parked${sep}`;
const crash = () => process.exit(9);
const outside = new Set<number>();
const folders = new Set<number>();
let failNextFolderSync = false;
// The real ones, taken before the mock: a mocked module's namespace is updated in place.
const real = { ...fs };
const journal = (path: fs.PathLike) => basename(String(path)).includes(".restoring.json");
mock.module("node:fs", () => ({
  ...real,
  // A file a restore stages (in the sign-in store): its first write dies.
  openSync: (path: fs.PathLike, flags?: fs.OpenMode, permissions?: fs.Mode) => {
    const fd = real.openSync(path, flags ?? "r", permissions);
    if (mode === "write" && /\.restoring(\/|$)/.test(String(path))) outside.add(fd);
    if (real.lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) folders.add(fd);
    return fd;
  },
  writeSync: (fd: number, ...rest: unknown[]) => (outside.has(fd) ? crash() : (real.writeSync as (...args: unknown[]) => number)(fd, ...rest)),
  fsyncSync: (fd: number) => {
    if (failNextFolderSync && folders.has(fd)) { failNextFolderSync = false; throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" }); }
    return real.fsyncSync(fd);
  },
  renameSync: (from: fs.PathLike, to: fs.PathLike) => {
    if (mode === "published" && String(to).endsWith(".restoring.json") && real.readFileSync(from, "utf8").includes('"complete":true')) crash();
    if (mode === "completed" && String(from).includes(parked) && !journal(from)) crash();
    if (mode === "drop-index" && String(to).endsWith(`${sep}parked.json`)) crash();
    real.renameSync(from, to);
    if (mode === "first-key" && /\.restoring$/.test(basename(String(from)))) crash();
    if (mode === "eio-publish" && /\.restoring$/.test(basename(String(from)))) failNextFolderSync = true;
    if (mode === "eio-aside-force" && String(to).includes(".bak-")) failNextFolderSync = true;
  },
  rmSync: (path: fs.PathLike, options?: fs.RmOptions) => {
    if (mode === "drop-rm" && String(path).includes(parked) && options?.recursive) crash();
    return real.rmSync(path, options);
  },
}));
const { restoreParked } = await import("../../src/app/parked");
const { backupContributors } = await import("../../src/app/backup-data");
const { knownCredentialSources } = await import("../../src/app/agents");
const { householdConfig } = await import("../../src/app/kinds");
const keys = (await householdConfig(configFile!).load()).keys;
try {
  await restoreParked(stateDir!, configFile!, id!, keys, backupContributors(knownCredentialSources()), { force: mode!.endsWith("-force") });
} catch (error) {
  console.error((error as Error).message);
  process.exit(3);
}
process.exit(0);
