import { Database } from "bun:sqlite";
import { SIDEWORKER_STATE_KEY } from "./sideworkers";
import { LEGACY_AGENT_KEYS } from "../infra/sqlite-schema";
import { basename } from "node:path";
import { HouseholdError } from "../core/errors";
import { tlsFiles } from "../infra/certificates";
import type { Paths } from "../infra/paths";
import type { ContainerRuntime, StorageRuntime } from "../infra/runtime";
import type { HouseholdVersion } from "./version";
import type { MountedShare } from "../infra/microsandbox-runtime";
import type { DataContributor } from "./backup-data";
import type { HeldLock } from "./backup-guard";
import { z } from "zod";
import { contributorId, distinctOnDisk, printable, relativeFiles, segment } from "../infra/parked-data";

/**
 * A backup is one `.tar.gz` (mode 600) of: `manifest.json`, the config `household.yaml` (with the keys and bot
 * tokens in it), a snapshot of the database `household.db`, Household's CA (certificate and key) as `tls/` —
 * all in plain form, so the archive is as private as the config (TODO, the owner's call: encrypt it) — and the
 * data contributors' data each declares for backups (core/backup-data.ts, app/backup-data.ts) as `data/<id>/`, listed
 * in the manifest with each one's data version (the ones left out on purpose listed too), the parked data a restore set
 * aside as it is (`parked/`, app/parked.ts), this install's own key as `install.key`
 * (what keys everything Household derived from a secret or an id: when each credential last changed, which tokens it
 * made, inboxes' alert ids; the archive already holds the secrets themselves, so a restored Household reads all of it
 * as before: no alert seen anew, no credential's time lost), and the
 * home volume of each pet that has one, as `volumes/<volume>.tar`. Enough for a whole Household on a new Mac:
 * pets keep trusting the same CA. Not the leaf (made again on the next start), the gateway's copies of the keys
 * (made on every start) or the logs. Which pets there are, and so which volumes, is the config's to say. Not a
 * contributor's data that it declares excluded either (the Claude sign-ins, on purpose, since each renewal kills the
 * tokens before it, so a copy is dead within hours): a restored Household signs in again (its keys say so).
 */
export const BACKUP = {
  /**
   * 5: the data contributors' data under `data/<id>/`, listed in the manifest with their versions (`data`), the ones
   * excluded on purpose (`excluded`), and parked data carried on (`parked/`). Formats 3 (no shared skills) and 4 (their
   * data at their own folder's name in the root, `BackupData.legacy`) remain importable.
   */
  format: 5,
  manifest: "manifest.json",
  config: "household.yaml",
  database: "household.db",
  tls: "tls",
  volumes: "volumes",
  skills: "skills",
  /** The contributors' data, `data/<id>/<path>`. */
  data: "data",
  /** Parked data carried on (infra/parked-data.ts), as `parked/<restore>/`. */
  parked: "parked",
  /** This install's own key (`infra/secrets.ts` `installKey`); an archive made before it has none. */
  installKey: "install.key",
} as const;

/** The files of the TLS dir a backup carries: the CA's. */
export const TLS_FILES = [tlsFiles("").caCert, tlsFiles("").caKey].map((path) => basename(path));

/** A contributor's data in an archive: whose, its version, what people call it, its files in `data/<id>/`. */
export interface ManifestData { id: string; version: number; label: string; files: string[] }
/** A contributor whose data no backup carries, on purpose: what people call it, and why. */
export interface ManifestExcluded { id: string; label: string; why: string }

export interface Manifest {
  format: 3 | 4 | typeof BACKUP.format;
  /** ISO time of the export. */
  created: string;
  /** The Household that made it. */
  household: HouseholdVersion;
  /** The database's schema version (`user_version`), to show without opening it. */
  schema: number;
  /** From format 5: each contributor of the Household that made it whose data a backup carries, with its files. */
  data: ManifestData[];
  /** From format 5: each contributor whose data a backup leaves out on purpose. */
  excluded: ManifestExcluded[];
  /** From format 5: the parked data carried on, by restore folder (`parked/<restore>/`). */
  parked: string[];
}

/** Where a volume's tar is in the archive. */
export const volumeEntry = (volume: string) => `${BACKUP.volumes}/${volume}.tar`;

/** Strings of a manifest are printed: short, and nothing that could steer a terminal. */
const SAFE = /^[\w.:+-]{1,64}$/;

/** What format 5 adds to a manifest. */
const formatFive = z.object({
  data: z.array(z.object({ id: contributorId, version: z.number().int().positive(), label: printable(64), files: relativeFiles }).strict()).max(256).refine((entries) => distinctOnDisk(entries.map((entry) => entry.id))),
  excluded: z.array(z.object({ id: contributorId, label: printable(64), why: printable(300) }).strict()).max(256).refine((entries) => distinctOnDisk(entries.map((entry) => entry.id))),
  parked: z.array(segment).max(10_000).refine(distinctOnDisk),
});

/** What of contributor `contributor`'s declaration a manifest would not take (its import would refuse it); none: undefined. */
export function contributorProblem(contributor: Pick<DataContributor, "id" | "data">): string | undefined {
  if (!contributorId.safeParse(contributor.id).success) return "id";
  if (!printable(64).safeParse(contributor.data.label).success) return "label";
  if (contributor.data.kind === "excluded" && !printable(300).safeParse(contributor.data.why).success) return "reason for leaving its data out";
  return undefined;
}

/** Reads an archive's manifest: a format this Household reads. */
export function parseManifest(text: string): Manifest {
  let manifest: { format?: unknown; created?: unknown; household?: { version?: unknown; commit?: unknown }; schema?: unknown } | null;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new HouseholdError("not a Household backup: manifest.json is not JSON");
  }
  const format = manifest?.format;
  if (format === 1) throw new HouseholdError("archive format 1 is from before secrets were included; export again");
  if (format === 2) throw new HouseholdError("archive format 2 is from before keys-in-config: unpack it by hand (its secrets/ go into household.yaml as keys and tokens)");
  if (typeof format === "number" && Number.isInteger(format) && format > BACKUP.format && SAFE.test(String(format))) {
    throw new HouseholdError(`archive format ${format} is from a newer Household (this one reads up to ${BACKUP.format}): update Household first`);
  }
  if (format !== 3 && format !== 4 && format !== BACKUP.format) throw new HouseholdError(`archive format ${SAFE.test(String(format)) ? format : "?"} is not one this Household reads (${BACKUP.format})`);
  const { created, household, schema } = manifest!;
  const safe = (value: unknown): value is string => typeof value === "string" && SAFE.test(value);
  const commit = household?.commit;
  if (!safe(created) || !safe(household?.version) || !(commit === undefined || safe(commit)) || typeof schema !== "number" || !Number.isInteger(schema)) {
    throw new HouseholdError("not a Household backup: manifest.json lacks its time, Household version or schema");
  }
  const base = { format, created, household: { version: household.version, commit }, schema } as const;
  if (format !== BACKUP.format) return { ...base, data: [], excluded: [], parked: [] };
  const added = formatFive.safeParse(manifest);
  if (!added.success) throw new HouseholdError("not a Household backup: manifest.json does not list its data, what it leaves out and what is parked as Household writes them");
  return { ...base, ...added.data };
}

/** Local time as `YYYYMMDD-HHMM`. */
export function stamp(date: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}`;
}

/** What export and import need. */
export interface BackupDeps {
  paths: Paths;
  runtime: StorageRuntime & Pick<ContainerRuntime, "container" | "pause" | "unpause" | "listContainers"> & {
    /** What each VM mounts, by msb's records (`MicrosandboxRuntime.mountedShares`): who writes a home being copied. */
    mountedShares?(): { shares: readonly MountedShare[]; unknown?: string };
  };
  /** Progress, a line at a time. */
  log: (line: string) => void;
  now?: () => Date;
  /** Where export and import stage their files (the system's temporary folder unless given). */
  tmpDir?: string;
  /** The backup lock (app/backup-guard.ts), taken by the caller before it asked for a daemon; else export or import takes it. */
  lock?: HeldLock;
  /** How often the lock's heartbeat is written (`HEARTBEAT_MS` unless given: tests make it short). */
  heartbeatMs?: number;
  /** The data contributors (app/backup-data.ts): the registry's credential sources unless given (tests give others). */
  contributors?: readonly DataContributor[];
}

/** Workers can write their parent's home and their private sessions are not part of portable backups yet. */
export function sideworkerBackupStamp(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const value = (key: string) => db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value;
    // The sideworkers' records: in the agents' records from B15 on (a closed one's is removed), under the old key in a
    // database from before (an archive's, before it is migrated).
    const agents = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get();
    const running = agents ? db.query<{ n: number }, []>("SELECT count(*) AS n FROM agents WHERE role = 'sideworker'").get()!.n : JSON.parse(value(LEGACY_AGENT_KEYS.sideworkers) ?? "[]").length;
    if (running) throw new HouseholdError("Close all sideworkers before backup or restore: they share bot files and their sessions are not included in backups yet.");
    // Used names persist after close, so a worker created and closed during export also invalidates it.
    return value(`${SIDEWORKER_STATE_KEY}.used-names`) ?? "[]";
  } finally { db.close(); }
}
