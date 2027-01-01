// Restores a parked entry and dies (exit 9) at a chosen point (backup-hardening.test.ts): `write`, at the first write of
// a restored file's bytes; `published`, right after the files are in place, at the first change of the parked data;
// `drop-index`, as a dropped entry's index replaces the old one; `drop-rm`, as a dropped entry's files are removed.
// `parked-restore-crash.ts <mode> <state dir> <config file> <entry>`.
import { mock } from "bun:test";
import * as fs from "node:fs";
import { sep } from "node:path";

const [mode, stateDir, configFile, id] = process.argv.slice(2);
const parked = `${sep}parked${sep}`;
const crash = () => process.exit(9);
const outside = new Set<number>();
// The real ones, taken before the mock: a mocked module's namespace is updated in place.
const real = { ...fs };
mock.module("node:fs", () => ({
  ...real,
  // A file opened outside the state dir (the sign-in store's): its first write dies.
  openSync: (path: fs.PathLike, flags?: fs.OpenMode, permissions?: fs.Mode) => {
    const fd = real.openSync(path, flags ?? "r", permissions);
    if (mode === "write" && !String(path).startsWith(stateDir!)) outside.add(fd);
    return fd;
  },
  writeSync: (fd: number, ...rest: unknown[]) => (outside.has(fd) ? crash() : (real.writeSync as (...args: unknown[]) => number)(fd, ...rest)),
  renameSync: (from: fs.PathLike, to: fs.PathLike) => {
    if (mode === "published" && String(from).includes(parked)) crash();
    if (mode === "drop-index" && String(to).endsWith(`${sep}parked.json`)) crash();
    return real.renameSync(from, to);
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
await restoreParked(stateDir!, configFile!, id!, keys, backupContributors(knownCredentialSources()));
process.exit(0);
