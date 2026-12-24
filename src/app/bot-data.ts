import { memoryMarkdown } from "../core/memory";
import { HouseholdError } from "../core/errors";
import { ARCHIVED_FILE, type HomeArchive } from "../infra/home-archive";
import type { MemoryStore } from "../infra/memory-store";
import type { DeletionIntent, Deletions } from "./deletions";
import type { PendingRow } from "../infra/plugin-store";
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
  /** What it is, in the owner's words (`memory`, `plugin Notes`). */
  label: string;
  /** The plugin that keeps it, for a plugin's: its archive file is named by its id, and a purge that keeps failing is left pending for it. */
  plugin?: string;
  /**
   * What is kept of the bot's data when its files are archived: a file of the archive and its text. Core names the file:
   * memory's is `memory.md`; a plugin's is `<id>.<ext>` when it names it so, else `<id>_<name>` (an id has no `_`, so no
   * two keepers' files are ever the same). A plugin's name is a plain one (`PLUGIN_ARCHIVED_FILE`).
   */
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
    label: "memory",
    archive: (house, pet) => ({ file: "memory.md", text: memoryMarkdown(house, pet, store?.entries(house, pet) ?? [], new Date(now())) }),
    purge: (house, pet) => store?.purge(house, pet),
    holds: (house) => store?.pets(house) ?? [],
  };
}

/** A plugin's name for its archive file: a plain name, before core names it by the plugin's id. */
export const PLUGIN_ARCHIVED_FILE = /^[a-z0-9][a-z0-9-]{0,39}\.(?:md|txt|json)$/;

/**
 * How long a plugin's purge of a deleted bot's data may keep failing before it is left pending for the plugin (and the
 * deletion goes on): a day, never a count of tries (every saved edit reloads, so tries are spent in seconds). The row
 * then keeps the name from a new bot until it drains (at each reload, while the plugin is on) or the owner finishes it.
 */
export const PURGE_GIVE_UP_MS = 24 * 60 * 60_000;

/** The archive file of a keeper's export, as core names it (see `BotDataHook.archive`); undefined for a name that is none. */
export function archivedName(hook: Pick<BotDataHook, "plugin">, file: unknown): string | undefined {
  if (typeof file !== "string") return undefined;
  if (!hook.plugin) return ARCHIVED_FILE.test(file) ? file : undefined;
  if (!PLUGIN_ARCHIVED_FILE.test(file)) return undefined;
  const name = file.startsWith(`${hook.plugin}.`) ? file : `${hook.plugin}_${file}`;
  return ARCHIVED_FILE.test(name) ? name : undefined;
}

/** What removing a deleted bot's data needs: the intents (each step recorded), its homes on the host, its data's keepers, and the rest. */
export interface BotDataDeps {
  deletions: Pick<Deletions, "all" | "archiveAt" | "homeMoved" | "markAside" | "markMoved" | "botDataAsked" | "botDataFailed">;
  homes: Pick<HomeArchive, "freeArchive" | "writeArchived" | "keep" | "setAside" | "where" | "exists" | "home">;
  /** The keepers of bots' data there are now (core memory, the plugins' on): asked as the step starts and at its end. */
  hooks: () => readonly BotDataHook[];
  /**
   * Records that a plugin still keeps the bot's data (`PluginRecords.addPending`): its plugin was off as the deletion
   * started on the bot's data, or turned off between the archive and the purge, or its purge failed for
   * `PURGE_GIVE_UP_MS`. The plugin drains it (archive, then purge) before anything of it registers when it is next on,
   * and at each reload while it is on.
   */
  pending: (plugin: string, intent: DeletionIntent) => void;
  /** How long a plugin's purge may keep failing before it is left pending (`PURGE_GIVE_UP_MS` unless given: tests). */
  giveUpMs?: number;
  /** The installed plugins that keep bots' data (`provides.botData`) and are not on now: each gets a pending row, its data archived and cleared when it is next on. */
  offKeepers?: () => readonly string[];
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
 *    the archive's name recorded before anything is made there), while that data is still there; the keepers asked are
 *    recorded as the step starts (both choices), so the end clears exactly those;
 * 4. its home, and its sideworkers' private homes, moved into the archive, or set aside to delete, one rename each
 *    (recorded as `homeMoved` once all went); set aside, they are deleted by the daemon's sweep, in the background
 *    (one that cannot be is a leftover: it never holds the name);
 * 5. everything else of its name forgotten (`forget`: the records, then the live services), then each keeper's data of it
 *    cleared (`clearBotData`); a home made under its name meanwhile (by anything but the admin, which the lock holds
 *    back) set aside too.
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
    // The keepers it asks, recorded once: a plugin turned off before the end still has its data cleared, or left pending;
    // one that keeps bots' data and is off now is asked too (its pending row is written once its archive is named).
    const off = () => deps.offKeepers?.() ?? [];
    if (!intent.botData) { deps.deletions.botDataAsked(id, [...deps.hooks().map((hook) => hook.id), ...off().map((plugin) => `plugin:${plugin}`)]); intent = current(); }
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
      // A keeper off now: its data is archived into this archive and cleared when it is next on, before anything of it
      // registers (so one turned on before the end of this deletion has archived it before any purge reaches it).
      for (const plugin of off()) deps.pending(plugin, current());
      const asked = intent.botData?.asked ?? [];
      for (const hook of deps.hooks().filter((each) => asked.includes(each.id))) {
        const kept = await hook.archive?.(house, pet);
        if (kept === undefined) continue;
        const file = kept && typeof kept.text === "string" ? archivedName(hook, kept.file) : undefined;
        if (!file) throw new HouseholdError(`${hook.label}: what it archives of ${house}/${pet} is not one file (a plain name ending .md, .txt or .json, and text): the deletion is tried again at the next reload`);
        await deps.homes.writeArchived(intent.archive!, file, kept.text);
        check();
      }
      if (own) await deps.homes.keep(volume, intent.archive!);
      for (const worker of workers) { check(); await deps.homes.keep(homeVolume(house, worker), intent.archive!, `sideworkers/${worker}`); }
      deps.deletions.homeMoved(id);
    } else if (intent.files === "delete" && !intent.homeMoved) {
      // Each recorded as to be removed before it is set aside: the sweep (in the background, never holding the name)
      // removes only what is recorded so.
      // and marked moved once it is (`homeMoved`): only then does the sweep remove it.
      for (const plugin of off()) deps.pending(plugin, current());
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
    check();
    await clearBotData(deps, id);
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

/**
 * The end of a deletion's step 5: each keeper of bots' data the deletion asked (`DeletionIntent.botData`) clears what it
 * keeps of the bot, then any that came on since (whose pending row, written while it was off, it drained as it came on:
 * archive first). One asked that is gone now (its plugin turned off) is left pending for its plugin (`pending`): a bot
 * made again under the name never finds it, as the next activation drains it first. A purge that fails holds the step
 * (tried again at the next reload, every keeper asked meanwhile) until a plugin's has failed for `PURGE_GIVE_UP_MS`:
 * then it too is left pending for its plugin, and the deletion goes on; the row keeps the name from a new bot while that
 * plugin is on, and drains at each reload. Core memory's purge is retried as long as it fails, as the records are.
 */
async function clearBotData(deps: BotDataDeps, id: string): Promise<void> {
  const intent = deps.deletions.all().find((each) => each.id === id)!;
  const { house, pet } = intent;
  const asked = intent.botData?.asked ?? [];
  const now = deps.hooks();
  let failed: { error: unknown } | undefined;
  for (const hookId of [...asked, ...now.map((hook) => hook.id).filter((each) => !asked.includes(each))]) {
    const hook = now.find((each) => each.id === hookId);
    if (!hook) {
      if (hookId.startsWith("plugin:")) deps.pending(hookId.slice("plugin:".length), intent);
      continue;
    }
    try { await hook.purge(house, pet); } catch (error) {
      const at = deps.now();
      if (hook.plugin && at - deps.deletions.botDataFailed(id, hookId, at).since >= (deps.giveUpMs ?? PURGE_GIVE_UP_MS)) { deps.pending(hook.plugin, intent); continue; }
      failed ??= { error };
    }
  }
  if (failed) throw failed.error;
}

/** What draining a plugin's pending rows needs: its rows, the archives, whether a row's deletion is still under way. */
export interface DrainDeps {
  /** The plugin's rows, oldest first. */
  rows(): readonly PendingRow[];
  remove(id: number): void;
  /** The row's archive was moved or deleted: its export goes into `archive` instead. */
  moved(id: number, archive: string): void;
  homes: Pick<HomeArchive, "archived" | "freeArchive" | "writeArchived" | "where">;
  /** Whether a deletion of the row's bot is still being carried out (its archive may not be made yet). */
  inForce(row: PendingRow): boolean;
  log(line: string): void;
  now(): number;
}

/**
 * Drains a plugin's pending rows (p3-design.md §6.5), oldest first, through its bots' data hook (as its code, under its
 * activation): for each, what it archives of the bot written into the row's archive by core (into a new archive of the
 * name when that one was moved or deleted, said in the log), then its purge, then the row deleted. A row the owner chose
 * to finish without its archive is purged alone; with no hook (the plugin no longer clears bots' data) it is forgotten,
 * the data left in the plugin's tables. The first failure stops it, that row and the rest kept. Resolves to how many it
 * drained.
 */
export async function drainPending(deps: DrainDeps, hook: Pick<BotDataHook, "label" | "plugin" | "archive" | "purge"> | undefined): Promise<number> {
  let drained = 0;
  for (const row of deps.rows()) {
    const name = `${row.house}/${row.pet}`;
    if (!hook) {
      // The owner's way out for a plugin that no longer clears bots' data: the row forgotten, its data left where it is.
      if (row.withoutArchive) {
        deps.remove(row.id);
        drained++;
        deps.log(`bot ${name}: its pending deletion is forgotten, as you chose: the plugin gives no way to clear a bot's data, so what it kept of it stays in its tables`);
        continue;
      }
      throw new HouseholdError(`it keeps data of the deleted bot ${name}, and gives no way to clear it (botData); finishing it without the archive forgets the deletion and leaves that data in its tables`);
    }
    let archived: string | undefined;
    if (!row.withoutArchive && row.archive && hook.archive) {
      const kept = await hook.archive(row.house, row.pet);
      if (kept !== undefined) {
        const file = kept && typeof kept.text === "string" ? archivedName(hook, kept.file) : undefined;
        if (!file) throw new HouseholdError(`what it archives of ${name} is not one file (a plain name ending .md, .txt or .json, and text)`);
        let archive = row.archive;
        // Moved or deleted by the owner since (the deletion is done): a new archive of the name, as a deletion makes one.
        if (!deps.inForce(row) && !(await deps.homes.archived(archive))) {
          const fresh = await deps.homes.freeArchive(row.house, row.pet, deps.now());
          deps.moved(row.id, fresh);
          deps.log(`bot ${name}: its archive ${deps.homes.where(archive)} was moved or deleted: ${hook.label}'s data of it goes into ${deps.homes.where(fresh)}`);
          archive = fresh;
        }
        await deps.homes.writeArchived(archive, file, kept.text);
        archived = archive;
      }
    }
    await hook.purge(row.house, row.pet);
    deps.remove(row.id);
    drained++;
    deps.log(row.withoutArchive
      ? `bot ${name}: its data in ${hook.label} deleted without its archive, as you chose`
      : `bot ${name}: its data in ${hook.label} ${archived ? `archived in ${deps.homes.where(archived)} and ` : ""}cleared`);
  }
  return drained;
}
