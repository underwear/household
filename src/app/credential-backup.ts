import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CredentialBackup, CredentialSource } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import type { AgentKey } from "../core/keys";

/*
 * The credential sources' data in a backup, as each declares it (`CredentialSource.backup`): a `per-key` source's
 * `<folder>/<key>/<file>` beside the config, at the same place in the archive. An `excluded` one is never in it.
 */

/** A source whose data a backup carries, one file per key. */
export type BackedUpSource = CredentialSource & { backup: Extract<CredentialBackup, { kind: "per-key" }> };

/** The sources among `sources` whose data a backup carries. */
export const backedUpSources = (sources: Iterable<CredentialSource>): BackedUpSource[] =>
  [...sources].filter((source): source is BackedUpSource => source.backup.kind === "per-key");

/** `source`'s keys among `keys`, each with the account its marker names (a malformed one is none). */
export function sourceKeys(source: Pick<CredentialSource, "provider" | "marker">, keys: AgentKey[]): { name: string; account: string }[] {
  return keys.flatMap(({ name, provider, value }) => {
    const account = provider === source.provider ? source.marker.account(value) : undefined;
    return account ? [{ name, account }] : [];
  });
}

/** Key `name`'s file in `root` (a source's folder): a plain one, of its account. Never follows a symlink, on either export or restore. */
export function readBackedUp(source: BackedUpSource, root: string, name: string, account: string): string {
  const { file: fileName, label, matches } = source.backup;
  const home = join(root, name);
  const file = join(home, fileName);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(home, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new HouseholdError(`${label} ${name}: a plain dedicated ${fileName} is required for backup`);
  }
  let content: string;
  try { content = readFileSync(file, "utf8"); } catch { content = ""; }
  if (!content || !matches(content, account)) throw new HouseholdError(`${label} ${name}: dedicated authentication does not match its configured account`);
  return content;
}

/** Where key `name`'s file goes in `root`: nothing there but plain folders. */
export function assertBackupDestination(source: BackedUpSource, root: string, name: string): void {
  for (const path of [root, join(root, name)]) {
    const present = lstatSync(path, { throwIfNoEntry: false });
    if (present && !present.isDirectory()) throw new HouseholdError(`${source.backup.label} ${name}: dedicated auth directory must be a plain folder`);
  }
}

/** Writes key `name`'s file into `root`, private; never over one that is there. */
export function copyBackedUp(source: BackedUpSource, content: string, root: string, name: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const home = join(root, name);
  mkdirSync(home, { mode: 0o700 });
  const file = join(home, source.backup.file);
  writeFileSync(file, content, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
}
