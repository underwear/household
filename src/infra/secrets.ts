import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Writes `values` into `target` (0700), a file each (0600), each beside and renamed (the gateway reads them at any
 * moment). Other files stay: `pruneSecrets` removes them once nothing names them.
 */
export function writeSecrets(target: string, values: Record<string, string>): void {
  mkdirSync(target, { recursive: true });
  chmodSync(target, 0o700);
  for (const [name, value] of Object.entries(values)) {
    const tmp = join(target, `.${name}.tmp`);
    writeFileSync(tmp, value, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, join(target, name));
  }
}

/** Deletes the value file `name` of `target`, if it is there (the gateway then has no value for it). */
export function removeSecret(target: string, name: string): void {
  rmSync(join(target, name), { force: true });
}

/** Where this install's own key is kept (`installKey`): in its state folder; a backup carries it (`app/backup.ts`). */
export const installKeyFile = (stateDir: string) => join(stateDir, "credential-times.key");

/**
 * This install's own random key in `file` (0600): made the first time (never overwritten, so two starts agree), read
 * after that. For keyed hashes that must not be confirmable by a guess offline.
 */
export function installKey(file: string, bytes = 32): Buffer {
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, randomBytes(bytes), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const key = readFileSync(file);
  const problem = installKeyProblem(key);
  if (problem) throw new Error(`${file} ${problem}: remove it to make a new one`);
  return key;
}

/** What is wrong with `key` as an install key (`installKey` refuses it), if anything: the rule a restore checks too. */
export function installKeyProblem(key: Uint8Array): string | undefined {
  return key.length < 16 ? "is not a key (too short)" : undefined;
}

/** Removes every file of `target` but `keep`: what the gateway mounts never holds a value no rule names. */
export function pruneSecrets(target: string, keep: string[]): void {
  for (const file of readdirSync(target)) if (!keep.includes(file)) rmSync(join(target, file), { recursive: true, force: true });
}
