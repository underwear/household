// The structural single-instance guard (P2.3): one daemon per state dir, decided before anything of it is read.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { holdInstanceLock, instanceLockFile } from "../../src/infra/instance-lock";
import { tempDir } from "../helpers";

test("one holder per state dir: a live one refuses the next, saying which pid and which file; released, it is free again", () => {
  const dir = tempDir();
  const lock = holdInstanceLock(dir, 4242, () => true);
  expect(readFileSync(instanceLockFile(dir), "utf8")).toBe("4242");
  expect(statSync(instanceLockFile(dir)).mode & 0o777).toBe(0o600);
  expect(() => holdInstanceLock(dir, 4343, () => true)).toThrow(`a daemon is already running (pid 4242); if none is, remove ${instanceLockFile(dir)}`);
  lock.release();
  expect(existsSync(instanceLockFile(dir))).toBe(false);
  holdInstanceLock(dir, 4343, () => true).release();
});

test("a lock its holder left (gone, or no pid in it) is taken over; a release never removes another holder's", () => {
  const dir = tempDir();
  writeFileSync(instanceLockFile(dir), "99999");
  const taken = holdInstanceLock(dir, 4242, (pid) => pid !== 99999);
  expect(readFileSync(instanceLockFile(dir), "utf8")).toBe("4242");
  taken.release();
  writeFileSync(instanceLockFile(dir), "");
  const again = holdInstanceLock(dir, 4242, () => true);
  // Someone removed it and another took it meanwhile: this release leaves theirs.
  writeFileSync(instanceLockFile(dir), "5555");
  again.release();
  expect(readFileSync(instanceLockFile(dir), "utf8")).toBe("5555");
});

test("the real process check: this process is alive, so its own lock is held against another pid", () => {
  const dir = tempDir();
  const lock = holdInstanceLock(dir);
  expect(() => holdInstanceLock(dir, process.pid + 1)).toThrow(`(pid ${process.pid})`);
  lock.release();
});
