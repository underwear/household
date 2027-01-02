import { lstatSync, readdirSync } from "node:fs";
import { PLUGIN_ID } from "../core/plugin-manifest";
import { basename, join } from "node:path";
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
/**
 * A plugin of the Household that made it (p4-design.md §7.5): its id, version, whether it shipped with Household or was
 * added, and its data's version (its owner's, 0 for none). Its data is in the database; its code never is in a backup.
 */
export interface ManifestPlugin { id: string; version: string; source: "bundled" | "local"; dataVersion: number }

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
  /**
   * The plugins of the Household that made it, when it says (added within format 5: its top level is no strict object,
   * so an older Household reads past it).
   */
  plugins?: ManifestPlugin[];
  /**
   * The plugins whose data in this backup holds secret material (their manifest's `data.holdsSecrets`: a GitHub App's
   * private keys), listed only when they have data here: export and import say to keep the archive as safely as the
   * secrets it already holds (p4-design.md §5.3, §7.5). A top-level key of its own, never a member of the strict entries
   * of `plugins`: Household 0.22 and 0.23 read past an unknown top-level key, and would refuse an unknown member there.
   */
  pluginsHoldingSecrets?: string[];
  /**
   * The config's and the database's digests as the archive holds them (pairs-design-v3.md §2): what an import checks
   * before it changes anything; `writes`, the config's write count it was taken at, is evidence only, never restored.
   * Within format 5 (a top-level key an older Household reads past); none in an archive made before it.
   */
  pair?: { config: string; database: string; writes?: number };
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
  plugins: z.array(z.object({
    id: z.string().regex(PLUGIN_ID), version: z.string().regex(SAFE), source: z.enum(["bundled", "local"]), dataVersion: z.number().int().min(0).max(1_000_000),
  }).strict()).max(256).optional(),
  pluginsHoldingSecrets: z.array(z.string().regex(PLUGIN_ID)).max(256).optional(),
  pair: z.strictObject({ config: z.string().regex(/^[0-9a-f]{64}$/), database: z.string().regex(/^[0-9a-f]{64}$/), writes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }).optional(),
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
  // A pair's proof is format 5's: one in an older format, or one present but not as Household writes it, is no backup.
  if (Object.hasOwn(manifest!, "pair") && (format !== BACKUP.format || !formatFive.shape.pair.safeParse((manifest as { pair?: unknown }).pair).success || (manifest as { pair?: unknown }).pair === undefined)) {
    throw new HouseholdError("not a Household backup: manifest.json has a pair record that is not one Household writes");
  }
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
  /** The backup lock (app/backup-guard.ts), taken by the caller before it asked for a daemon; else export or import takes it. */
  lock?: HeldLock;
  /** Told at named steps (tests: a change made, or a kill, at that point): an export's `before-snapshot`, `snapshot`. */
  step?: (name: string) => void | Promise<void>;
  /** The bytes free on the disk of a folder (the system's word unless given: tests give less). */
  freeBytes?: (path: string) => number;
  /** How often the lock's heartbeat is written (`HEARTBEAT_MS` unless given: tests make it short). */
  heartbeatMs?: number;
  /** The data contributors (app/backup-data.ts): the registry's credential sources unless given (tests give others). */
  contributors?: readonly DataContributor[];
  /** The plugins this Household ships (the registry's unless given): what an export lists besides the local ones. */
  bundled?: readonly { manifest: unknown }[];
  /**
   * The sign-in stores' folders beside household.yaml (the registry's unless given: tests give others): a restore is
   * refused while any of their keys holds a stage or a candidate (p68-design.md A3), `--force` included.
   */
  signinFolders?: readonly string[];
}

/** What a tar of everything under `dir` takes (what a restore counts): each entry's 512-byte header, each file rounded up to 512. */
export function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += 512 + (entry.isDirectory() ? sizeOf(path) : Math.ceil(lstatSync(path).size / 512) * 512);
  }
  return total;
}

/**
 * What export and import say of the plugins whose data in a backup may hold secret material (`Manifest.pluginsHoldingSecrets`:
 * a plugin that has kept data, whether or not any of it is left: the snapshot is not read for it),
 * by `label` (its name for the owner, else its id): one line, or none.
 */
export function holdsSecretsNote(ids: readonly string[], label: (id: string) => string | undefined = () => undefined): string | undefined {
  const holding = ids.map((id) => { const name = label(id); return name && name !== id ? `${name} (${id})` : id; });
  if (!holding.length) return undefined;
  return `this backup may hold the secrets of plugin${holding.length === 1 ? "" : "s"} ${holding.join(", ")} (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds`;
}

/** The household field of bundled plugin `id`'s manifest, as it ships (unchecked: read for what a backup tells). */
export const bundledHousehold = (bundled: readonly { manifest: unknown }[], id: string): { id?: unknown; label?: unknown; data?: unknown } | undefined =>
  bundled.map(({ manifest }) => (manifest as { household?: { id?: unknown; label?: unknown; data?: unknown } } | undefined)?.household).find((household) => household?.id === id);

/** Bundled plugin `id`'s name for the owner, if it ships one. */
export const pluginLabel = (bundled: readonly { manifest: unknown }[], id: string): string | undefined => { const label = bundledHousehold(bundled, id)?.label; return typeof label === "string" ? label : undefined; };
