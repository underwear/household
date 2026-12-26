import { z } from "zod";
import { contributorId, distinctOnDisk, printable, relativeFiles, segment } from "../../../src/infra/parked-data";

/*
 * The archive manifest reader of Household 0.22.0 to 0.23.1 (src/app/backup.ts at v0.23.1, its `formatFive` and
 * `parseManifest`, copied as they were; 0.22.0's is the same), with its own helpers (src/infra/parked-data.ts, unchanged
 * since, and `PLUGIN_ID`, the same expression): what a backup made now must still pass for those versions to restore it.
 * Its errors are plain `Error`s here; the words are theirs.
 */

const FORMAT = 5;
const PLUGIN_ID = /^(?!.*--)[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const SAFE = /^[\w.:+-]{1,64}$/;

const formatFive = z.object({
  data: z.array(z.object({ id: contributorId, version: z.number().int().positive(), label: printable(64), files: relativeFiles }).strict()).max(256).refine((entries) => distinctOnDisk(entries.map((entry) => entry.id))),
  excluded: z.array(z.object({ id: contributorId, label: printable(64), why: printable(300) }).strict()).max(256).refine((entries) => distinctOnDisk(entries.map((entry) => entry.id))),
  parked: z.array(segment).max(10_000).refine(distinctOnDisk),
  plugins: z.array(z.object({
    id: z.string().regex(PLUGIN_ID), version: z.string().regex(SAFE), source: z.enum(["bundled", "local"]), dataVersion: z.number().int().min(0).max(1_000_000),
  }).strict()).max(256).optional(),
});

export function parseManifestV023(text: string): unknown {
  let manifest: { format?: unknown; created?: unknown; household?: { version?: unknown; commit?: unknown }; schema?: unknown } | null;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error("not a Household backup: manifest.json is not JSON");
  }
  const format = manifest?.format;
  if (typeof format === "number" && Number.isInteger(format) && format > FORMAT && SAFE.test(String(format))) {
    throw new Error(`archive format ${format} is from a newer Household (this one reads up to ${FORMAT}): update Household first`);
  }
  if (format !== 3 && format !== 4 && format !== FORMAT) throw new Error(`archive format ${SAFE.test(String(format)) ? format : "?"} is not one this Household reads (${FORMAT})`);
  const { created, household, schema } = manifest!;
  const safe = (value: unknown): value is string => typeof value === "string" && SAFE.test(value);
  const commit = household?.commit;
  if (!safe(created) || !safe(household?.version) || !(commit === undefined || safe(commit)) || typeof schema !== "number" || !Number.isInteger(schema)) {
    throw new Error("not a Household backup: manifest.json lacks its time, Household version or schema");
  }
  const base = { format, created, household: { version: household.version, commit }, schema } as const;
  if (format !== FORMAT) return { ...base, data: [], excluded: [], parked: [] };
  const added = formatFive.safeParse(manifest);
  if (!added.success) throw new Error("not a Household backup: manifest.json does not list its data, what it leaves out and what is parked as Household writes them");
  return { ...base, ...added.data };
}
