// A taker of a lock that dies (exit 9) at its first write into a file: a crash between making a file and writing it
// (backup-guard.test.ts). `backup <state dir>`: the backup lock; `file <path>`: a file lock (`withFileLock`).
import { mock } from "bun:test";
import * as fs from "node:fs";

const crash = () => process.exit(9);
mock.module("node:fs", () => ({ ...fs, writeSync: crash, writeFileSync: crash }));
const [kind, path] = process.argv.slice(2);
if (kind === "backup") {
  const { BackupLock } = await import("../../src/infra/backup-lock");
  BackupLock.acquire(path!, "export", "pending");
} else {
  const { withFileLock } = await import("../../src/infra/file-lock");
  await withFileLock(path!, async () => {});
}
