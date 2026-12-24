import { memoryMarkdown } from "../core/memory";
import { HouseholdError } from "../core/errors";
import { ARCHIVED_FILE, type HomeArchive } from "../infra/home-archive";
import type { MemoryStore } from "../infra/memory-store";
import type { DeletionIntent, Deletions } from "./deletions";
import { homeVolume } from "./homes";

/**
 * One keeper of bots' data besides the records: core memory (`memoryBotData`), and each plugin on with `botData`
 * (through the plugin host, as its code). A bot's deletion asks each, in order: what of the bot it archives (one file of
 * the archive, which core writes: no keeper sees a path), then, with the rest of the bot forgotten, to clear it. A
 * workspace's leftovers count the names each still holds.
 */
export interface BotDataHook {
  /** Whose it is: `memory`, or `plugin:<id>`. */
  id: string;
  /** What is kept of the bot's data when its files are archived: a file of the archive, by name (`ARCHIVED_FILE`), and its text. */
  archive?(house: string, pet: string): { file: string; text: string } | undefined | Promise<{ file: string; text: string } | undefined>;
  /** Clears the bot's data; idempotent (a deletion cut off runs it again). */
  purge(house: string, pet: string): void | Promise<void>;
  /** The names of the workspace it holds data of. */
  holds(house: string): string[];
}

/** Core memory as a bots' data hook: archived as `memory.md` (made even when empty, as always), cleared whole. */
export function memoryBotData(store: Pick<MemoryStore, "entries" | "purge" | "pets"> | undefined, now: () => number): BotDataHook {
  return {
    id: "memory",
    archive: (house, pet) => ({ file: "memory.md", text: memoryMarkdown(house, pet, store?.entries(house, pet) ?? [], new Date(now())) }),
    purge: (house, pet) => store?.purge(house, pet),
    holds: (house) => store?.pets(house) ?? [],
  };
}

/**
 * Clears what each keeper holds of the bot, in order, every one asked even when one fails (the first failure thrown: the
 * deletion is tried again, and each purge is idempotent). A deletion runs it right after the records' `forgetBot`, as
 * part of forgetting the records: a step cut off before them leaves the bot's data with them, as it always did.
 */
export async function purgeBotDataOf(hooks: readonly BotDataHook[], house: string, pet: string): Promise<void> {
  let failed: { error: unknown } | undefined;
  for (const hook of hooks) {
    try { await hook.purge(house, pet); } catch (error) { failed ??= { error }; }
  }
  if (failed) throw failed.error;
}

/** What removing a deleted bot's data needs: the intents (each step recorded), its homes on the host, its data's keepers, and the rest. */
export interface BotDataDeps {
  deletions: Pick<Deletions, "all" | "archiveAt" | "homeMoved" | "markAside" | "markMoved">;
  homes: Pick<HomeArchive, "freeArchive" | "writeArchived" | "keep" | "setAside" | "where" | "exists" | "home">;
  /** The keepers of bots' data there are now (core memory, the plugins' on): what is archived of the bot (step 3). */
  hooks: () => readonly BotDataHook[];
  /** The sideworkers whose private homes are the bot's incarnation's (recorded so): they go with its own. */
  workers: (house: string, pet: string, incarnation: string | undefined) => readonly string[];
  /** Whether the bot's own home is its incarnation's (recorded so, or unowned with it the name's latest): never another's. */
  ownsHome: (house: string, pet: string, incarnation: string | undefined) => boolean;
  /** Whether the name is another incarnation's now than the one the intent deletes: then nothing more is touched. */
  superseded: (intent: DeletionIntent) => boolean;
  /** Whether the home under the name has no recorded owner (nothing says whose it is: never taken, nor left as gone). */
  unowned: (house: string, name: string) => boolean;
  /** Whether the homes from before owners were recorded were attributed (until then an unowned home may yet be this bot's). */
  attributed: () => boolean;
  /** The homes under the names, moved away, are no longer recorded as the incarnation's (or its sideworkers'). */
  release: (house: string, names: readonly string[], incarnation: string | undefined) => void;
  /** Runs `work` holding the bot's home lock: no edit of its home through the admin runs meanwhile (`HomeLocks`). */
  locked: <T>(house: string, pet: string, work: () => Promise<T>) => Promise<T>;
  /** Whether a backup is copying the home under the name now: a deletion that would move it lapses until the reload after. */
  backupHeld?: (house: string, name: string) => boolean;
  /**
   * Everything else the name holds, in the records and in memory (`BotScopes`): queue, scheduled tasks, memory,
   * journal, last place, grants, pending approvals, drafts, connections. Idempotent.
   */
  forget: (house: string, pet: string, incarnation: string | undefined) => Promise<void>;
  now: () => number;
}

/** A deletion whose name is another agent's now (a replacement): it stops, having touched nothing more. */
export class SupersededError extends Error {}

/** What became of the bot's files: archived (where, on the host) or deleted. */
export type FilesOutcome = { files: "archived"; archive: string } | { files: "deleted" };

/**
 * Removes what a deleted bot leaves besides its VM and disk, once both are dealt with (its intent `purging`): steps 3 to
 * 5 of a deletion, holding the bot's home lock, each idempotent, each change recorded before the next, so a crash
 * anywhere resumes:
 * 3. keeping its files: what each keeper of its data archives of it written into the archive (its memory as `memory.md`;
 *    the archive's name recorded before anything is made there), while that data is still there;
 * 4. its home, and its sideworkers' private homes, moved into the archive, or set aside to delete, one rename each
 *    (recorded as `homeMoved` once all went); set aside, they are deleted by the daemon's sweep, in the background
 *    (one that cannot be is a leftover: it never holds the name);
 * 5. everything else of its name forgotten (`forget`: the records, with each keeper's data of it, `purgeBotDataOf`, then
 *    the live services); a home made under its name meanwhile (by anything but the admin, which the lock holds back) set
 *    aside too.
 * Its intent is done (step 6) by the caller, once this resolves. Before `homeMoved`, steps 3 and 4 run again whole: the
 * memory is still there (nothing is placed under the name while its intent is in force), and a home already moved is
 * not looked for again. After it, only 5 runs again: a memory gone is never exported over the one saved.
 */
export async function purgeBotData(deps: BotDataDeps, id: string): Promise<FilesOutcome> {
  const current = (): DeletionIntent => {
    const found = deps.deletions.all().find((intent) => intent.id === id);
    if (!found?.files) throw new Error("no deletion of a bot's files under that id");
    return found;
  };
  const { house, pet } = current();
  // A home being copied for a backup (its own, or a worker's): asked before its lock (never waited for on this queue).
  const copying = () => {
    const names = [pet, ...deps.workers(house, pet, current().incarnation)];
    if (names.some((name) => deps.backupHeld?.(house, name))) throw new HouseholdError(`${house}/${pet}: its home is being backed up: the deletion goes on at the next reload`);
  };
  copying();
  return deps.locked(house, pet, async () => {
    copying();
    let intent = current();
    // Before each step: still the incarnation it deletes (dormant, live and being deleted, or retired by it).
    const check = () => { if (deps.superseded(current())) throw new SupersededError(`${house}/${pet} is another bot's now`); };
    check();
    const volume = homeVolume(house, pet);
    const workers = deps.workers(house, pet, intent.incarnation);
    // Its own home, when it is its own: one another agent under the name owns now is never taken.
    const own = deps.ownsHome(house, pet, intent.incarnation);
    // A home there with no owner recorded may be this bot's or not: it is neither taken nor reported gone. The deletion
    // stays in force (the name held) until the owner has moved it away.
    if (!own && !intent.homeMoved && deps.unowned(house, pet) && await deps.homes.exists(volume)) {
      if (!deps.attributed()) throw new HouseholdError(`its home folder ${deps.homes.home(volume)} is from before this version: the deletion waits until Household has attributed the old home folders (it retries at each reload)`);
      throw new HouseholdError(`its home folder ${deps.homes.home(volume)} has no recorded owner, so nothing says it is this bot's: it is left as it is, and the name stays held; move that folder away (or delete it) and the deletion goes on at the next reload`);
    }
    if (intent.files === "keep" && !intent.homeMoved) {
      if (!intent.archive) {
        deps.deletions.archiveAt(id, await deps.homes.freeArchive(house, pet, deps.now()));
        intent = current();
      }
      check();
      const written = new Set<string>();
      for (const hook of deps.hooks()) {
        const kept = await hook.archive?.(house, pet);
        if (kept === undefined) continue;
        if (!kept || typeof kept.file !== "string" || typeof kept.text !== "string" || !ARCHIVED_FILE.test(kept.file) || written.has(kept.file)) {
          throw new HouseholdError(`${hook.id}: what it archives of ${house}/${pet} is not one file of its own (a plain name ending .md, .txt or .json, and text): the deletion is tried again at the next reload`);
        }
        written.add(kept.file);
        await deps.homes.writeArchived(intent.archive!, kept.file, kept.text);
        check();
      }
      if (own) await deps.homes.keep(volume, intent.archive!);
      for (const worker of workers) { check(); await deps.homes.keep(homeVolume(house, worker), intent.archive!, `sideworkers/${worker}`); }
      deps.deletions.homeMoved(id);
    } else if (intent.files === "delete" && !intent.homeMoved) {
      // Each recorded as to be removed before it is set aside: the sweep (in the background, never holding the name)
      // removes only what is recorded so.
      // and marked moved once it is (`homeMoved`): only then does the sweep remove it.
      const asides: string[] = [];
      if (own) {
        check();
        deps.deletions.markAside(id);
        await deps.homes.setAside(volume, id);
        asides.push(id);
      }
      for (const worker of workers) {
        if (!(await deps.homes.exists(homeVolume(house, worker)))) continue;
        check();
        deps.deletions.markAside(`${id}-sw-${worker}`);
        await deps.homes.setAside(homeVolume(house, worker), `${id}-sw-${worker}`);
        asides.push(`${id}-sw-${worker}`);
      }
      deps.deletions.homeMoved(id);
      deps.deletions.markMoved(asides);
    }
    deps.release(house, [...(own ? [pet] : []), ...workers], intent.incarnation);
    check();
    await deps.forget(house, pet, intent.incarnation);
    // Belt and braces: a home made again under its name before its intent is done is not the new bot's to find (one
    // another agent under the name owns now is that one's, and stays).
    if (await deps.homes.exists(volume) && deps.ownsHome(house, pet, intent.incarnation)) {
      const again = `${id}-again-${deps.now()}`;
      deps.deletions.markAside(again);
      await deps.homes.setAside(volume, again);
      deps.deletions.markMoved([again]);
    }
    return intent.files === "keep" ? { files: "archived", archive: deps.homes.where(intent.archive!) } : { files: "deleted" };
  });
}
