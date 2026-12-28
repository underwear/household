import type { LegacySweepDeps, LegacySweepSpec } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import { NAME_PATTERN } from "../core/names";
import { listPlainFolder, plainEntryKind, readPlainBytes, removePlainEntry, renamePlainEntry } from "./plain-folder";

/*
 * What older builds left in a credential source's folder (p6-design.md P6.4a H8), swept conservatively at its start by
 * the rules of infra/plain-folder.ts: every folder on the way a plain one named exactly (checked before each step down,
 * never through a link), a link removed as a link, never followed. Two kinds of leftovers, by verified name only:
 * - attempt folders in the source's folder (`attempts`): never promoted to a key's store, so removed whole, whatever is
 *   in them;
 * - an old writer's scratch in a key's folder (`scratch`): its store copy (`scratchStore`, a path inside it) is compared,
 *   bounded and byte for byte, with the key's store. Identical (or no regular copy at all: links, Codex's own logs and
 *   caches): the scratch goes. A distinct regular copy (a rotation a crash cut off) is kept: renamed once to
 *   `keptPrefix…` beside it, so it is said once (`kept`) and never looked at again, never adopted over the key's store.
 * Each key's sweep holds its store's lock; a key whose deletion is pending is left to core's deletion.
 */

export type { LegacySweepDeps, LegacySweepSpec };

/** What a store's bytes are, as read: the bytes, nothing there, or not readable (no proof of anything). */
type Read = Buffer | "absent" | "unreadable";
const readOf = (bytes: Promise<Buffer | undefined>): Promise<Read> => bytes.then((got) => got ?? "absent", () => "unreadable" as const);

/**
 * One scratch folder of key `key`: removed when it holds no regular copy of the store, or one proven redundant (two
 * successful reads, byte for byte equal to the key's store); kept (renamed) otherwise, an unreadable or oversized copy
 * included: what could not be compared is never taken for a copy.
 */
async function sweepScratch(root: string, key: string, scratch: string, canonical: Read, spec: LegacySweepSpec): Promise<"removed" | "kept"> {
  const shown = `key '${key}'s old renewal folder`;
  const kind = await plainEntryKind(root, [key, scratch], shown);
  if (kind === "absent") return "removed";
  if (kind !== "folder") { await removePlainEntry(root, [key, scratch], shown); return "removed"; }
  // Down to the copy one folder at a time: a link on the way is removed as a link (with nothing compared through it).
  let copy: Read = "absent";
  const path = [key, scratch];
  for (const [index, step] of spec.scratchStore.entries()) {
    path.push(step);
    const at = await plainEntryKind(root, path, shown);
    const last = index === spec.scratchStore.length - 1;
    if (at === "absent") break;
    if (at === "link" || at === "other") { await removePlainEntry(root, path, shown); break; }
    if (!last && at !== "folder") break;
    if (last && at === "file") copy = await readOf(readPlainBytes(root, path, spec.max, shown));
  }
  const redundant = copy === "absent" || (copy instanceof Buffer && canonical instanceof Buffer && copy.equals(canonical));
  if (!redundant) {
    await renamePlainEntry(root, [key, scratch], `${spec.keptPrefix}${scratch.slice(scratch.lastIndexOf("-") + 1)}`, shown);
    return "kept";
  }
  await removePlainEntry(root, [key, scratch], shown);
  return "removed";
}

/** Source folder `root` swept of what older builds left (see above). Never throws: what fails waits for the next start. */
export async function sweepLegacy(root: string, spec: LegacySweepSpec, deps: LegacySweepDeps): Promise<void> {
  let entries: string[] | undefined;
  try { entries = await listPlainFolder(root, [], "a sign-in folder"); } catch { return; }
  for (const entry of entries ?? []) {
    try {
      if (spec.attempts.test(entry)) { await removePlainEntry(root, [entry], "an old sign-in attempt"); continue; }
      if (!NAME_PATTERN.test(entry) || deps.removing?.(entry)) continue;
      if ((await plainEntryKind(root, [entry], "a sign-in folder")) !== "folder") continue;
      await deps.lock(entry, async () => {
        if (deps.removing?.(entry)) return;
        const inside = await listPlainFolder(root, [entry], `key '${entry}'s folder`);
        const scratches = (inside ?? []).filter((name) => spec.scratch.test(name));
        if (!scratches.length) return;
        const canonical: Read = (await plainEntryKind(root, [entry, spec.store], "a store")) === "file"
          ? await readOf(readPlainBytes(root, [entry, spec.store], spec.max, "a store")) : "absent";
        let kept = false;
        for (const scratch of scratches) if ((await sweepScratch(root, entry, scratch, canonical, spec)) === "kept") kept = true;
        if (kept) deps.kept?.(entry);
      });
    } catch (error) {
      if (!(error instanceof HouseholdError)) continue; // the next start sweeps again
    }
  }
}
