import { randomBytes } from "node:crypto";
import { z } from "zod";
import { HouseholdError } from "../core/errors";
import type { Household } from "../core/household";
import { NotFoundError, type ConfigEvidence, type ConfigStore } from "../infra/config-store";
import { ARCHIVE_NAME } from "../infra/home-archive";
import type { IncarnationStore } from "../infra/incarnation-store";
import type { KeyValueStore } from "../infra/sqlite-store";

/**
 * What asked for an agent's VM to be deleted: the owner removing a bot or a workspace (or a VM kept since its bot left
 * the config by hand), a sideworker closed or a scout run ended.
 */
export type DeletionReason = "bot" | "workspace" | "sideworker" | "scout";

/**
 * What an intent's VM is: a bot's, a sideworker's or a scout run's (its name is the worker's or the run's id). Whatever
 * asked for it (`DeletionReason`), this decides what follows its deletion: a helper's record or run ends with it, and a
 * helper deleted is never placed again.
 */
export type DeletionRole = "bot" | "sideworker" | "scout";

/** Which VM: `id:<lineage>` (see `identityOf` in app/pet-plane.ts). Opaque outside the pet plane. */
export type VmIdentity = string;

/**
 * Where an intent stands. `proposed`: written, with the evidence of the config edit that removes its agent, just before
 * that edit is written, and not in force until it is known to have landed. `asked`: in force; nothing of its VM touched
 * yet. `removing`: its VM was found to be the one asked, of this Household, and is going (its disk recorded). `vm-gone`:
 * the VM went; its disk is left. `purging`: its VM and disk are dealt with (`teardown` says how); what the bot leaves
 * besides (`files`) is being removed.
 */
export type DeletionPhase = "proposed" | "asked" | "removing" | "vm-gone" | "purging";

/**
 * What becomes of a deleted bot's home folder, the owner's choice: `keep` moves it into an archive (with its memory
 * exported there as a file), never attached to a bot again; `delete` deletes it. Either way its memory, scheduled tasks,
 * queued messages, last reply place and pending approvals go, so a bot made later under its name inherits nothing.
 */
export type FilesChoice = "keep" | "delete";
export const FILES_CHOICES: readonly FilesChoice[] = ["keep", "delete"];

/** How an intent's VM and disk went, kept while what its bot leaves besides is removed (`purging`). */
export interface Teardown { vm: "deleted" | "absent"; disk: "deleted" | "absent" | "kept"; diskKept?: string }

/**
 * The owner's (or a helper's own) wish that one agent's VM and its Docker disk go: kept in the records until both are
 * gone, so a failure or a restart in between carries it out later. It covers the VM `vm` names, as it was when asked,
 * and nothing else. Notes that end it without deleting (each shown to the owner, who retries or forgets it):
 * - `skipped`: the VM under its name is not the one asked (replaced, or another Household's); nothing was deleted.
 * - `needsOwner`: a proposal whose config edit cannot be told to have landed or not (the config changed since).
 * - `diskKept`: its VM went, but its disk, of a legacy name, could not be removed in that same pass, and nothing proves
 *   whose it is now; it is kept.
 * `failure`: why its last attempt failed; it is tried again.
 */
export interface DeletionIntent {
  id: string;
  house: string;
  pet: string;
  reason: DeletionReason;
  /** What its VM is (see `DeletionRole`); records from before it say it by their reason (`roleOfIntent`). */
  role?: DeletionRole;
  at: number;
  vm?: VmIdentity;
  phase: DeletionPhase;
  /** The digests of the config text before and after the edit it goes with (`ConfigEvidence`). */
  evidence?: ConfigEvidence;
  /** Household wrote that edit (recorded right after the write, under the config's lock). */
  written?: true;
  /** A helper's, held with its bot's removal: the owner's Retry or Forget of that bot (`parent`) is this one's too. */
  parent?: string;
  /** The Docker disk its VM mounted, recorded once the VM was confirmed. */
  disk?: string;
  failure?: string;
  skipped?: string;
  needsOwner?: string;
  diskKept?: string;
  /**
   * A bot's deletion asked by the owner (`house bot remove`, a workspace's delete): once its VM is gone, its data goes
   * too, and its home is archived or deleted as chosen. None: only its VM and disk (a helper, a kept VM's deletion).
   */
  files?: FilesChoice;
  /** How its VM and disk went, recorded as it entered `purging`. */
  teardown?: Teardown;
  /** The archive its home goes into (`keep`): its folder under the homes' archive, recorded before anything is made there. */
  archive?: string;
  /** Its home was moved into the archive, or aside to be deleted (recorded right after that rename). */
  homeMoved?: true;
  /** Its name's token is gone from the registry (recorded right after, before anything of its VM is touched). */
  revoked?: true;
  /**
   * The incarnation it deletes (`IncarnationStore`), as the name resolved when it was asked: what it retires, and whose
   * sideworkers' homes go with it. None in records from before incarnations: the name's live one when it is carried out.
   */
  incarnation?: string;
  /** Household's own: a former agent's home under the name of a bot added, archived before that bot starts. */
  formerHome?: true;
  /**
   * Recorded before incarnations (marked by state migration 13): it keeps exactly B5's meaning: its VM deleted, as
   * asked and proven by its labels, and nothing more: never bound to whoever has the name now, no token revoked, no
   * disk, no file, no record.
   */
  legacy?: true;
  /**
   * A bot taken out of the config by hand may still be named in it (an inbox's subscribers, a channel): those fields are
   * cleared as the deletion's first step (`pending` until done; a crash resumes it).
   */
  references?: "pending";
  /**
   * The keepers of bots' data (`BotDataHook.id`) the deletion asked as it started on the bot's data: each is cleared at
   * its end, or a pending purge is recorded for one gone meanwhile (its plugin turned off). `failures`: how often each
   * one's purge failed so far; `since`: when each one's first failure was (a plugin's that fails for a day is left pending).
   */
  botData?: { asked: string[]; failures?: Record<string, number>; since?: Record<string, number> };
}

/**
 * A VM of this Household that no placement wants, or what is left of one being deleted, or a deletion waiting for its
 * owner: what the owner sees and acts on. `state`: the VM's runtime state, `placed` when an agent holds its name, `gone`
 * when no VM of it is left. `deletion`: an intent covers it.
 */
export interface KeptVm {
  house: string;
  pet: string;
  state: string;
  vm?: VmIdentity;
  deletion?: { state: "pending" | "failed" | "skipped" | "needs-owner" | "disk-kept"; note?: string; files?: FilesChoice };
}

/**
 * What became of one deletion, resource by resource, as the owner is told: its VM deleted, already gone, skipped (not
 * the one asked: kept), being deleted, failed so far, or waiting for the owner's confirmation; its disk deleted, kept
 * (not proven its, or never touched), or still to go.
 */
export interface DeletionOutcome {
  pet: string;
  /** `superseded`: the name is another agent's now (one put in its place since): nothing of either was touched. */
  vm: "deleted" | "absent" | "skipped" | "pending" | "failed" | "needs-owner" | "superseded";
  /** `absent`: it was gone already. */
  disk: "deleted" | "absent" | "kept" | "pending";
  note?: string;
  /**
   * A bot's deletion that takes its files: its home archived (`archive`: where, on the host) or deleted, with its memory,
   * scheduled tasks, queue and last reply place gone; or not yet (`pending`).
   */
  files?: "archived" | "deleted" | "pending";
  archive?: string;
}

/** An intent's outcome so far, from the records (one still there) or what the reload that ended it said (`ended`). */
export function outcomeOf(pet: string, intent: DeletionIntent | undefined, ended: DeletionOutcome | undefined): DeletionOutcome {
  if (ended) return ended;
  if (!intent) return { pet, vm: "pending", disk: "pending" };
  const files = intent.files ? { files: "pending" as const } : {};
  if (intent.needsOwner !== undefined) return { pet, vm: "needs-owner", disk: "kept", note: intent.needsOwner, ...files };
  if (intent.skipped !== undefined) return { pet, vm: "skipped", disk: "kept", note: intent.skipped, ...files };
  if (intent.diskKept !== undefined) return { pet, vm: "deleted", disk: "kept", note: `its disk ${intent.diskKept} is kept: nothing proves whose it is` };
  const failure = intent.failure === undefined ? {} : { note: intent.failure };
  if (intent.phase === "purging" && intent.teardown) {
    const { vm, disk, diskKept } = intent.teardown;
    return { pet, vm, disk, ...(diskKept ? { note: `its disk ${diskKept} is kept: nothing proves whose it is` } : failure), ...files };
  }
  const vm = intent.phase === "vm-gone" ? "deleted" : intent.failure !== undefined ? "failed" : "pending";
  return { pet, vm, disk: "pending", ...failure, ...files };
}

/** What `house bot remove` and the web say of each outcome, truthfully: never both gone unless both are. */
export function outcomeLine(house: string, outcome: DeletionOutcome): string {
  const { pet, vm, disk, note } = outcome;
  const name = `${house}/${pet}`;
  const why = note ? ` (${note})` : "";
  if (vm === "needs-owner") return `${name}: removed from the config; its VM's deletion waits for your confirmation${why}: \`house kept retry ${house} ${pet}\`, or \`house kept rm ${house} ${pet}\` to keep it`;
  if (vm === "skipped") return `${name}: its VM was not deleted${why}; nothing of it was removed`;
  if (vm === "superseded") return `${name}: not deleted: the name is another bot's now${why}; nothing was removed`;
  if (vm === "pending" || vm === "failed") return `${name}: its VM is ${vm === "failed" ? "not deleted yet" : "being deleted"}${why}; each reload tries again (\`house kept\` shows how it goes)`;
  const vmText = vm === "deleted" ? "its VM was deleted" : "its VM was gone already";
  const diskText = disk === "deleted" ? "its Docker disk deleted" : disk === "absent" ? "its Docker disk was gone already" : disk === "pending" ? "its Docker disk not yet" : `its Docker disk kept${why}`;
  return `${name}: ${vmText}, ${diskText}${filesText(outcome)}`;
}

/**
 * What became of a deleted bot's files, as `outcomeLine` ends: nothing for a deletion that does not take them. Why they
 * are not gone yet is the outcome's note, unless that is its disk's.
 */
function filesText({ files, archive, disk, note }: DeletionOutcome): string {
  // What a plugin keeps of it (its memory, when memory is on) is the plugins': those on export and clear it with this,
  // one off later (the removal's `later` line says so).
  if (files === "archived") return `; its home folder is archived in ${archive ?? "Household's archive of homes"}, with what the plugins that are on keep of it; its scheduled tasks, its queued messages and those plugins' data of it are cleared`;
  if (files === "deleted") return "; its home folder is deleted; its scheduled tasks, its queued messages and the data the plugins that are on keep of it are cleared";
  if (files === "pending") return `; its files not yet${note && disk !== "kept" ? ` (${note})` : ""}: each reload tries again (\`house kept\` shows how it goes)`;
  return "";
}

/** A removal refused because what it was asked about changed since it was listed (HTTP 409). */
export class StaleRemovalError extends HouseholdError {}

/** One agent a removal asks to delete: its VM (none: it has none, and only its bot's files go), and for a bot, its files. */
export interface RemovalItem { house: string; pet: string; reason: DeletionReason; role: DeletionRole; vm?: VmIdentity; files?: FilesChoice; parent?: string; incarnation?: string }

/** Where the deletions are recorded. */
export const DELETIONS_KEY = "deletions.v1";
const KEY = DELETIONS_KEY;
/** What deletions set aside in the homes' `.deleting` to be removed, by name: the only record that lets anything there go. */
const ASIDE_KEY = "deletions.aside.v1";
const intentSchema = z.object({
  id: z.string().min(1),
  house: z.string().min(1),
  pet: z.string().min(1),
  reason: z.enum(["bot", "workspace", "sideworker", "scout"]),
  role: z.enum(["bot", "sideworker", "scout"]).optional(),
  at: z.number(),
  vm: z.string().min(1).optional(),
  phase: z.enum(["proposed", "asked", "removing", "vm-gone", "purging"]),
  evidence: z.object({ before: z.string(), after: z.string() }).optional(),
  written: z.literal(true).optional(),
  parent: z.string().min(1).optional(),
  disk: z.string().min(1).optional(),
  failure: z.string().optional(),
  skipped: z.string().optional(),
  needsOwner: z.string().optional(),
  diskKept: z.string().optional(),
  files: z.enum(["keep", "delete"]).optional(),
  teardown: z.object({ vm: z.enum(["deleted", "absent"]), disk: z.enum(["deleted", "absent", "kept"]), diskKept: z.string().min(1).optional() }).optional(),
  archive: z.string().regex(ARCHIVE_NAME).optional(),
  homeMoved: z.literal(true).optional(),
  revoked: z.literal(true).optional(),
  incarnation: z.string().min(1).optional(),
  formerHome: z.literal(true).optional(),
  references: z.literal("pending").optional(),
  legacy: z.literal(true).optional(),
  botData: z.object({ asked: z.array(z.string().min(1)).max(200), failures: z.record(z.string(), z.number().int().min(0)).optional(), since: z.record(z.string(), z.number().int().min(0)).optional() }).optional(),
});
const named = (house: string, pet: string) => (intent: Pick<DeletionIntent, "house" | "pet">) => intent.house === house && intent.pet === pet;
const inConfig = (household: Household, house: string, pet: string) => !!household.houses.find((each) => each.name === house)?.pets.some((each) => each.name === pet);
/** Ended without deleting, for the owner to retry or forget. */
const settledAside = (intent: DeletionIntent) => intent.skipped !== undefined || intent.needsOwner !== undefined || intent.diskKept !== undefined;
const withoutUndefined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as T;

/**
 * The deletion intents, persisted in the records. Every change is written first and taken in memory only once written:
 * a failed write leaves both as they were. Entries the records hold that are not intents are kept as they are, written
 * back with every change, and counted (`unreadable`); records that are not readable at all are never overwritten:
 * every change is refused until someone looks (house doctor says so), and nothing is deleted meanwhile.
 */
export class Deletions {
  private intents: DeletionIntent[] = [];
  private readonly invalid: unknown[] = [];
  private readonly broken: boolean;

  constructor(private readonly store: KeyValueStore, private readonly now: () => number = Date.now, private readonly newId: () => string = () => randomBytes(8).toString("hex")) {
    let raw: unknown = [];
    let broken = false;
    try { raw = JSON.parse(store.get(KEY) ?? "[]"); } catch { broken = true; }
    if (!broken && !Array.isArray(raw)) broken = true;
    this.broken = broken;
    if (broken) return;
    for (const entry of raw as unknown[]) {
      const parsed = intentSchema.safeParse(entry);
      if (parsed.success) this.intents.push(parsed.data as DeletionIntent);
      else this.invalid.push(entry);
    }
  }

  /** Entries the records hold that are no intents (kept as they are), and whether the records cannot be read at all. */
  unreadable(): { entries: number; broken: boolean } { return { entries: this.invalid.length, broken: this.broken }; }

  private write(next: DeletionIntent[]): void {
    if (this.broken) throw new HouseholdError("Household's records of what to delete cannot be read: nothing is deleted until they are looked at (house doctor)");
    this.store.set(KEY, JSON.stringify([...next, ...this.invalid]));
    this.intents = next;
  }
  private change(id: string, patch: (intent: DeletionIntent) => DeletionIntent): void {
    if (!this.intents.some((intent) => intent.id === id)) return;
    this.write(this.intents.map((intent) => (intent.id === id ? withoutUndefined(patch(intent)) : intent)));
  }

  /**
   * Records intents not in force yet, with the evidence of the config edit that removes their agents, before that edit
   * is written (`confirm` once it was, `drop` if it failed). A crash in between leaves them to `settle`.
   */
  propose(items: readonly RemovalItem[], evidence: ConfigEvidence): string[] {
    const made = items.map(({ house, pet, reason, role, vm, files, parent, incarnation }): DeletionIntent => ({ id: this.newId(), house, pet, reason, role, at: this.now(), ...(vm ? { vm } : {}), phase: "proposed", evidence, ...(files ? { files } : {}), ...(parent ? { parent } : {}), ...(incarnation ? { incarnation } : {}) }));
    this.write([...this.intents, ...made]);
    return made.map((intent) => intent.id);
  }
  /** Household wrote the edit: the proof `settle` needs to put these in force after a crash. */
  written(ids: readonly string[]): void {
    this.write(this.intents.map((intent) => (ids.includes(intent.id) && intent.phase === "proposed" ? { ...intent, written: true as const } : intent)));
  }
  /**
   * The config edit was written, but recording that it was failed: these wait for the owner (`needsOwner`), never
   * dropped (the removal did land) and never in force on their own.
   */
  needOwner(ids: readonly string[], note: string): void {
    this.write(this.intents.map((intent) => (ids.includes(intent.id) && intent.phase === "proposed" ? { ...intent, needsOwner: note } : intent)));
  }
  /** The config edit landed: in force. */
  confirm(ids: readonly string[]): void {
    this.write(this.intents.map((intent) => (ids.includes(intent.id) && intent.phase === "proposed" ? { ...intent, phase: "asked" } : intent)));
  }
  /** The config edit failed: gone. */
  drop(ids: readonly string[]): void {
    this.write(this.intents.filter((intent) => !ids.includes(intent.id)));
  }
  /**
   * Proposals left by a removal that did not finish (a crash, a failed write), by the config file's digest now. Called on
   * the reload queue, as removals run: no removal is under way while it runs.
   * - its edit's text (`evidence.after`), Household's own write of it recorded (`written`), and its agent gone from
   *   `household` (for a workspace: the workspace gone): the edit landed, in force;
   * - the text before it (`evidence.before`): it did not land (or was undone), dropped;
   * - anything else (edits since, or the same text with no record that Household wrote it: a hand edit can make it
   *   too): nothing tells; kept for the owner (`needsOwner`), and nothing is deleted.
   * Resolves to the ids now in force.
   */
  settle(household: Household, digest: string): string[] {
    const open = this.intents.filter((intent) => intent.phase === "proposed" && intent.needsOwner === undefined);
    if (open.length === 0) return [];
    const gone = (intent: DeletionIntent) => intent.reason === "workspace" ? !household.houses.some((each) => each.name === intent.house) : !inConfig(household, intent.house, intent.pet);
    const landed = open.filter((intent) => intent.written && intent.evidence?.after === digest && gone(intent));
    const notLanded = open.filter((intent) => intent.evidence?.before === digest && !landed.includes(intent));
    this.write(this.intents.flatMap((intent) => {
      if (!open.includes(intent)) return [intent];
      if (landed.includes(intent)) return [{ ...intent, phase: "asked" as const }];
      if (notLanded.includes(intent)) return [];
      return [{ ...intent, needsOwner: "the config changed since this removal was asked: Household cannot tell whether it went through" }];
    }));
    return landed.map((intent) => intent.id);
  }

  /**
   * In force at once (no config edit goes with it): a helper's close or end, or a kept VM's deletion. The same VM asked
   * again is the same intent, tried afresh; intents of the name skipped or with a disk kept are replaced by this asking.
   * One waiting for the owner (`needsOwner`) is never replaced nor put in force here: only the owner's Retry does that.
   * Resolves to its id.
   */
  request(house: string, pet: string, reason: DeletionReason, role: DeletionRole, vm: VmIdentity, files?: FilesChoice, incarnation?: string, references?: "pending"): string {
    const same = this.intents.find((intent) => named(house, pet)(intent) && intent.phase !== "proposed" && intent.vm === vm && !settledAside(intent));
    const rest = this.intents.filter((intent) => intent === same || !(named(house, pet)(intent) && settledAside(intent) && intent.needsOwner === undefined));
    if (same) {
      const chosen = choose(same, files);
      this.write(rest.map((intent) => (intent === same ? withoutUndefined({ ...intent, failure: undefined, ...chosen, ...(references && !same.legacy ? { references } : {}) }) : intent)));
      if (same.legacy && role === "bot") this.filesBeside(house, pet, files, references, incarnation);
      return same.id;
    }
    const made: DeletionIntent = { id: this.newId(), house, pet, reason, role, at: this.now(), vm, phase: "asked", ...(files && role === "bot" ? { files } : {}), ...(incarnation ? { incarnation } : {}), ...(references ? { references } : {}) };
    this.write([...rest, made]);
    return made.id;
  }
  /**
   * A whole plan, in force at once, recorded in one write: all of it or (the write failing) none. Settled records of
   * its names (skipped, a disk kept) are replaced by it. Resolves to the ids, in its order.
   */
  requestBatch(items: readonly RemovalItem[]): string[] {
    const names = new Set(items.map(({ house, pet }) => `${house}/${pet}`));
    const rest = this.intents.filter((intent) => !(names.has(`${intent.house}/${intent.pet}`) && settledAside(intent) && intent.needsOwner === undefined));
    const made = items.map(({ house, pet, reason, role, vm, files, incarnation }): DeletionIntent => ({ id: this.newId(), house, pet, reason, role, at: this.now(), ...(vm ? { vm } : {}), phase: "asked", ...(files && role === "bot" ? { files } : {}), ...(incarnation ? { incarnation } : {}) }));
    this.write([...rest, ...made]);
    return made.map((intent) => intent.id);
  }
  /**
   * In force at once, covering no VM: the files of a bot taken out of the config by hand whose VM is gone. The same
   * asked again (one with no VM still in force) is the same intent. Resolves to its id.
   */
  requestFiles(house: string, pet: string, files: FilesChoice, incarnation?: string, formerHome?: true, references?: "pending"): string {
    const same = this.intents.find((intent) => named(house, pet)(intent) && intent.vm === undefined && intent.files !== undefined && intent.phase !== "proposed" && !settledAside(intent) && !intent.legacy);
    if (same) {
      choose(same, files);
      if (references) this.change(same.id, (intent) => ({ ...intent, references }));
      return same.id;
    }
    const made: DeletionIntent = { id: this.newId(), house, pet, reason: "bot", role: "bot", at: this.now(), phase: "asked", files, ...(incarnation ? { incarnation } : {}), ...(formerHome ? { formerHome } : {}), ...(references ? { references } : {}) };
    this.write([...this.intents, made]);
    return made.id;
  }
  /**
   * A helper whose bot's (`parent`) removal, or its own, waits for the owner: held with it, waiting too (`needsOwner`),
   * never deleted on its own. Nothing when the name has an intent already.
   */
  hold(house: string, pet: string, reason: DeletionReason, role: DeletionRole, vm: VmIdentity, parent: string | undefined, note: string): void {
    if (this.intents.some(named(house, pet))) return;
    this.write([...this.intents, { id: this.newId(), house, pet, reason, role, at: this.now(), vm, phase: "proposed", needsOwner: note, ...(parent ? { parent } : {}) }]);
  }
  /** Whether the name's removal waits for the owner's confirmation. */
  waiting(house: string, pet: string): boolean { return this.intents.some((intent) => named(house, pet)(intent) && intent.needsOwner !== undefined); }
  /**
   * The owner's Retry for the name's intents (those of VM `vm`, when given): failed ones tried again now; a skipped one
   * looked at again; one waiting for the owner put in force, as the owner's decision, with the helpers held with it.
   * Never a disk kept.
   */
  retry(house: string, pet: string, vm?: VmIdentity, files?: FilesChoice, references?: "pending", incarnation?: string): void {
    const confirmed = this.intents.some((intent) => named(house, pet)(intent) && (vm === undefined || intent.vm === vm) && intent.needsOwner !== undefined && intent.diskKept === undefined);
    // The owner's choice for its files, given with a `bot remove`: taken by its bot's intents that have none yet.
    const own = (intent: DeletionIntent) => named(house, pet)(intent) && (vm === undefined || intent.vm === vm);
    const chosen = new Map(this.intents.filter((intent) => own(intent) && intent.diskKept === undefined && roleOfIntent(intent) === "bot").map((intent) => [intent, choose(intent, files)]));
    this.write(this.intents.map((intent) => {
      const held = confirmed && intent.house === house && intent.parent === pet && intent.needsOwner !== undefined;
      if ((!own(intent) && !held) || intent.diskKept !== undefined) return intent;
      const choice = { ...chosen.get(intent), ...(references && own(intent) && roleOfIntent(intent) === "bot" && !intent.legacy ? { references } : {}) };
      if (intent.needsOwner !== undefined) return withoutUndefined({ ...intent, phase: "asked" as const, needsOwner: undefined, failure: undefined, ...choice });
      if (intent.phase === "proposed") return intent;
      return withoutUndefined({ ...intent, failure: undefined, skipped: undefined, ...choice });
    }));
    this.filesBeside(house, pet, files, references, incarnation);
  }
  /**
   * A files choice given on a name whose bot's deletion was recorded before incarnations (`legacy`, its VM alone): a
   * deletion of its own for the files, bound to the name's bot as it is now (`incarnation`), carried out once the VM
   * one is done. Nothing when a deletion of this name already takes the files.
   */
  private filesBeside(house: string, pet: string, files: FilesChoice | undefined, references: "pending" | undefined, incarnation: string | undefined): void {
    if (!files) return;
    const mine = this.intents.filter((intent) => named(house, pet)(intent) && roleOfIntent(intent) === "bot" && !settledAside(intent) && intent.phase !== "proposed");
    if (!mine.some((intent) => intent.legacy) || mine.some((intent) => !intent.legacy && intent.files !== undefined)) return;
    this.requestFiles(house, pet, files, incarnation, undefined, references);
  }
  /**
   * The owner's Forget: the name's intents set aside (of VM `vm`, when given) are dropped, with the helpers held with
   * it. Touches no VM, nor disk: they stay kept, listed to delete.
   */
  forget(house: string, pet: string, vm?: VmIdentity): void {
    const own = (intent: DeletionIntent) => named(house, pet)(intent) && (vm === undefined || intent.vm === vm) && settledAside(intent);
    const forgotten = this.intents.some((intent) => own(intent) && intent.needsOwner !== undefined);
    this.write(this.intents.filter((intent) => !own(intent) && !(forgotten && intent.house === house && intent.parent === pet && intent.needsOwner !== undefined)));
  }

  mark(id: string, phase: "removing" | "vm-gone", disk?: string): void { this.change(id, (intent) => ({ ...intent, phase, ...(disk ? { disk } : {}) })); }
  /** Its VM and disk are dealt with, as `teardown` says: what its bot leaves besides is removed next (`files`). */
  purging(id: string, teardown: Teardown): void { this.change(id, (intent) => ({ ...intent, phase: "purging", teardown: withoutUndefined({ ...teardown }), failure: undefined })); }
  /** The archive its home goes into, recorded before anything is made there (written once: a later call keeps it). */
  archiveAt(id: string, archive: string): void { this.change(id, (intent) => ({ ...intent, archive: intent.archive ?? archive })); }
  /** The incarnation it deletes, for a record from before incarnations (written once: a later call keeps the first). */
  bind(id: string, incarnation: string): void { this.change(id, (intent) => ({ ...intent, incarnation: intent.incarnation ?? incarnation })); }
  /** The config fields that named its bot are cleared (`references`). */
  referencesCleared(id: string): void { this.change(id, (intent) => withoutUndefined({ ...intent, references: undefined })); }
  /** Their names' tokens are gone from the registry for good. */
  revoked(ids: readonly string[]): void {
    if (!this.intents.some((intent) => ids.includes(intent.id) && !intent.revoked)) return;
    this.write(this.intents.map((intent) => (ids.includes(intent.id) ? { ...intent, revoked: true as const } : intent)));
  }
  /** Its home went into the archive, or aside to be deleted. */
  homeMoved(id: string): void { this.change(id, (intent) => ({ ...intent, homeMoved: true as const })); }
  /** The keepers of bots' data it asks (written once: a later call keeps the first). */
  botDataAsked(id: string, asked: readonly string[]): void { this.change(id, (intent) => ({ ...intent, botData: intent.botData ?? { asked: [...asked] } })); }
  /** One more failure of `hook`'s purge, at `at`: how many there were, with it, and when the first was. */
  botDataFailed(id: string, hook: string, at: number): { count: number; since: number } {
    let count = 0, since = at;
    this.change(id, (intent) => {
      const failures = { ...intent.botData?.failures };
      const first = { ...intent.botData?.since };
      count = (failures[hook] ?? 0) + 1;
      failures[hook] = count;
      since = first[hook] ??= at;
      return { ...intent, botData: { asked: intent.botData?.asked ?? [], failures, since: first } };
    });
    return { count, since };
  }
  fail(id: string, failure: string): void { this.change(id, (intent) => ({ ...intent, failure })); }
  skip(id: string, skipped: string): void { this.change(id, (intent) => ({ ...intent, skipped, failure: undefined })); }
  /** Its VM went; its disk is kept (`diskKept`): nothing more is done for it. */
  keepDisk(id: string, disk: string): void { this.change(id, (intent) => ({ ...intent, diskKept: disk, failure: undefined })); }
  /** Carried out: its VM and disk are gone (or it covered none). */
  done(id: string): void { if (this.intents.some((intent) => intent.id === id)) this.write(this.intents.filter((intent) => intent.id !== id)); }

  /**
   * What is set aside in `.deleting` to be removed, as recorded (`moved`: its rename recorded as done); undefined when
   * the records cannot be read (then nothing there is removed, B5's rule: what cannot be read deletes nothing).
   */
  asides(): { name: string; moved?: true }[] | undefined {
    if (this.broken) return undefined;
    try {
      const raw: unknown = JSON.parse(this.store.get(ASIDE_KEY) ?? "[]");
      if (!Array.isArray(raw)) return undefined;
      const entries = raw.map((entry) => (typeof entry === "string" ? { name: entry } : entry)) as { name?: unknown; moved?: unknown }[];
      return entries.every((entry) => typeof entry?.name === "string" && (entry.moved === undefined || entry.moved === true)) ? entries as { name: string; moved?: true }[] : undefined;
    } catch { return undefined; }
  }
  private writeAsides(entries: readonly { name: string; moved?: true }[]): void { this.store.set(ASIDE_KEY, JSON.stringify(entries)); }
  /** Recorded as set aside to be removed, before it is: written first (throws, recording nothing, when it cannot be). */
  markAside(name: string): void {
    const entries = this.asides();
    if (!entries) throw new HouseholdError("Household's records of what to delete cannot be read: nothing is set aside to delete until they are looked at (house doctor)");
    if (!entries.some((entry) => entry.name === name)) this.writeAsides([...entries, { name }]);
  }
  /** Their renames are done (recorded after `homeMoved`): from now on the sweep may remove them. */
  markMoved(names: readonly string[]): void {
    const entries = this.asides();
    if (entries?.some((entry) => names.includes(entry.name) && !entry.moved)) this.writeAsides(entries.map((entry) => (names.includes(entry.name) ? { name: entry.name, moved: true as const } : entry)));
  }
  /**
   * What the sweep may remove: those whose move is recorded as done, or whose deletion is over (no intent of its id is
   * left, so nothing can set it aside any more). Undefined when the records cannot be read.
   */
  removable(): string[] | undefined {
    const entries = this.asides();
    if (!entries || this.broken) return undefined;
    const open = new Set(this.intents.map((intent) => intent.id));
    return entries.filter((entry) => entry.moved || !open.has(entry.name.split("-")[0]!)).map((entry) => entry.name);
  }
  /** Removed for good, or not there with its move done or its deletion over: no longer recorded. */
  clearAsides(names: readonly string[]): void {
    const entries = this.asides();
    if (entries?.some((entry) => names.includes(entry.name))) this.writeAsides(entries.filter((entry) => !names.includes(entry.name)));
  }

  /** Every intent, as copies. */
  all(): DeletionIntent[] { return this.intents.map((intent) => ({ ...intent })); }
  /** The intents in force and not set aside: those a reload carries out, in the order they were asked. */
  active(): DeletionIntent[] { return this.all().filter((intent) => intent.phase !== "proposed" && !settledAside(intent)); }
  /** The name's intents shown to the owner: all but proposals still under way. */
  of(house: string, pet: string): DeletionIntent[] { return this.all().filter((intent) => named(house, pet)(intent) && (intent.phase !== "proposed" || intent.needsOwner !== undefined)); }
  /** Whether an intent in force (not set aside) is still to be carried out for the name. */
  has(house: string, pet: string): boolean { return this.active().some(named(house, pet)); }
}

/**
 * The one test of whether an agent is active, which every way in checks (a delivery's submission, a scheduled task,
 * an inbox's events, the admin's home edits, a sideworker's spawn, a tool call): live, and no deletion of it in force.
 * An incarnation's retirement waits until its VM is confirmed gone; its intake stops as its deletion comes into force.
 * By name: a name that never had an incarnation (a scout run's) is live; one that had is live while it has a live one.
 */
export function activity(incarnations: Pick<IncarnationStore, "byId" | "live" | "current" | "last">, deletions: Pick<Deletions, "has">) {
  const name = (house: string, pet: string): boolean => !deletions.has(house, pet) && (incarnations.current(house, pet) !== undefined || incarnations.last(house, pet) === undefined);
  return {
    name,
    incarnation: (id: string): boolean => { const found = incarnations.byId(id); return !!found && incarnations.live(id) && !deletions.has(found.house, found.name); },
  };
}

/** What an intent's VM is: its role, or for a record from before roles were kept, what its reason says. */
export const roleOfIntent = (intent: Pick<DeletionIntent, "role" | "reason">): DeletionRole =>
  intent.role ?? (intent.reason === "sideworker" || intent.reason === "scout" ? intent.reason : "bot");

/**
 * The owner's choice for a bot's files, given again for an intent that may have one: taken when it has none (a bot's
 * only), the same kept; another refused (409), as the deletion may be removing them already.
 */
function choose(intent: DeletionIntent, files: FilesChoice | undefined): Pick<DeletionIntent, "files"> {
  // One recorded before incarnations never takes a files choice: a separate one does (`filesBeside`).
  if (!files || roleOfIntent(intent) !== "bot" || intent.legacy) return {};
  if (intent.files && intent.files !== files) throw new StaleRemovalError(`${intent.house}/${intent.pet} is being deleted with its files ${intent.files === "keep" ? "kept" : "deleted"} already: that choice stands`);
  return { files };
}

/**
 * The agents a reload must not place, by the deletions it just ran: a name with an intent still in force (failed, or
 * not carried out yet) waits until it is (nothing is placed on a VM to delete, nor on its disk); and a name whose intent
 * was carried out now but asked after the reload read the config, which still had it: the agent was being removed, and
 * the next reload has the config without it. A name asked before (`before`) and put back since is placed, on a new VM.
 */
export function heldForDeletion(before: ReadonlySet<string>, carriedOut: readonly DeletionIntent[], remaining: readonly DeletionIntent[]): Set<string> {
  const key = (intent: DeletionIntent) => `${intent.house}/${intent.pet}`;
  return new Set([...remaining.map(key), ...carriedOut.filter((intent) => !before.has(intent.id)).map(key)]);
}

/** How the owner sees an intent. */
export function deletionView(intent: DeletionIntent): NonNullable<KeptVm["deletion"]> {
  const [state, note]: [NonNullable<KeptVm["deletion"]>["state"], string | undefined] =
    intent.diskKept !== undefined ? ["disk-kept", `its VM was deleted; its Docker disk ${intent.diskKept} is kept, as nothing proves whose it is any more`]
    : intent.needsOwner !== undefined ? ["needs-owner", intent.needsOwner]
    : intent.skipped !== undefined ? ["skipped", intent.skipped]
    : intent.failure !== undefined ? ["failed", intent.failure]
    : ["pending", undefined];
  return { state, ...(note === undefined ? {} : { note }), ...(intent.files ? { files: intent.files } : {}) };
}

/** What a deletion takes, said where the owner confirms it: its VM, and for a bot's deletion, its data and home. */
const goes = (files: FilesChoice | undefined) => files === undefined ? "its VM" : `its VM, memory, scheduled tasks and queue, and ${files === "keep" ? "archives" : "deletes"} its home folder`;

/** One line on a kept VM (or what is left of one being deleted), for `house status` and `house doctor`. */
export function keptVmLine({ house, pet, state, deletion }: KeptVm): string {
  const name = `bot ${house}/${pet}`;
  const kept = `\`house kept rm ${house} ${pet}\``;
  if (!deletion) return `${name}: ${state}, not in the config: delete it with \`house bot remove ${house} ${pet}\` or add it back (its VM and Docker disk are kept until then)`;
  switch (deletion.state) {
    case "skipped": return `${name}: not deleted, ${deletion.note ?? "its VM is not the one asked"}; nothing was removed (${kept} forgets it)`;
    case "needs-owner": return `${name}: removal not confirmed, ${deletion.note ?? ""}; nothing was deleted (\`house kept retry ${house} ${pet}\` deletes ${goes(deletion.files)}, ${kept} forgets it)`;
    case "disk-kept": return `${name}: ${deletion.note ?? "its Docker disk is kept"} (${kept} forgets it)`;
    case "failed": return `${name}: being deleted, the last try failed (${deletion.note ?? "see house logs --problems"}); each reload tries again, \`house kept retry ${house} ${pet}\` now`;
    default: return `${name}: being deleted`;
  }
}

/** One line on a deleted bot's home folder that could not be removed yet, for `house status` and `house doctor`. */
/** What the owner is told of a home folder nothing says whose it is (`StatusReport.unresolvedHomes`). */
export const unresolvedHomeLine = (home: string) => `the home folder ${home} is from before this version and could not be archived yet: no bot of its name starts, and nothing deletes it; each reload tries again, or move it away yourself`;
export const leftoverHomeLine = (left: string) => `a deleted bot's home folder is left to remove: ${left}; each reload tries again (it holds no bot's name; remove it yourself if it stays)`;

/** What a removal needs besides the config: the intents, and this Household's VMs, listed inside its own job. */
export interface RemovalDeps {
  config: Pick<ConfigStore, "load" | "removePet" | "deleteHouse"> & Partial<Pick<ConfigStore, "referencesProblem">>;
  deletions: Pick<Deletions, "propose" | "written" | "needOwner" | "confirm" | "drop" | "request" | "requestFiles" | "requestBatch" | "retry" | "forget" | "of" | "has">;
  /**
   * Runs `job` alone, on the daemon's reload queue (no VM is created meanwhile), with this Household's VMs listed afresh
   * first: what `kept`, `vm` and `vms` say inside it is the live inventory, never a stale listing.
   */
  exclusive<T>(job: () => Promise<T>): Promise<T>;
  /** This Household's VMs no placement wants, and what is left of those being deleted (`KeptVm`). */
  kept(): readonly KeptVm[];
  /** The VM of this Household under the name: which one, and the placement it was launched for. */
  vm(house: string, pet: string): { vm: VmIdentity; placement?: string } | undefined;
  /** The names of this Household's VMs in a workspace, placed or not. */
  vms(house: string): readonly string[];
  /** What the VM under the name is: a bot's, or a sideworker's or scout run's (by its placement, its record or run). */
  roleOf(house: string, pet: string): DeletionRole;
  /**
   * Whether a running sideworker or scout run holds the name: a bot configured under it (by hand) is held back and has
   * no VM, and the VM of that name is the helper's.
   */
  heldByHelper(house: string, pet: string): boolean;
  /** What became of the intent `id` (of `pet`), as the reloads since it was asked left it. */
  outcome(id: string, pet: string): DeletionOutcome;
  /** Whether a reload (or another removal) runs now: a removal waits for it. */
  busy?(): boolean;
  /** Whether the reloads queued or running now finish within `ms` (none left then): waited for, never longer. */
  idleWithin?(ms: number): Promise<boolean>;
  /** Why the name cannot be a new bot now (in use by a helper, or a deletion of it recorded); undefined when it can. */
  nameInUse(house: string, name: string): string | undefined;
  /** The name's live incarnation, if any (`IncarnationStore`): what a deletion asked now targets. */
  incarnation(house: string, name: string): string | undefined;
  /**
   * What the name is, or last was: a bot, a sideworker or a scout run (running, or by its incarnations and records);
   * undefined when nothing tells.
   */
  nameRole(house: string, name: string): DeletionRole | undefined;
  /** Whether a bot no longer in the config left anything behind: a home, records, sideworkers' homes. */
  leftBehind(house: string, pet: string): Promise<boolean>;
  /** The names of the workspace that may have something of a bot's left (a home, records, an incarnation): each checked by `leftBehind`. */
  leftNames(house: string): Promise<string[]>;
  /** The bot's sideworkers (by their records): their VMs mount its home, so they go with it. */
  sideworkersOf(house: string, pet: string): readonly string[];
  /**
   * Why the bot's home could not be kept (moved into the archive in one rename: on another file system, or not a
   * plain folder), or could not be set aside to delete; undefined when it can, or it has none.
   */
  homeRefusal(house: string, pet: string, files: FilesChoice): Promise<string | undefined>;
}

/**
 * A removal: the config after it, the names whose VMs it asked to delete (`deleting`, with their intents' ids in
 * `intents`, to tell what became of each), and those removed from the config whose deletion waits for the owner's
 * confirmation (`unconfirmed`: the config change landed; the record that Household wrote it could not be kept).
 */
/** The caller's check under the config's lock before a workspace's deletion is written, and what it undoes if it is not. */
export interface RemovalGuard { beforeWrite(): void; notWritten(): void }

/** `deleted`: the workspace's own entry left household.yaml in this removal (never so for leftovers of one gone already). */
export interface Removal { household: Household; deleting: string[]; intents?: { pet: string; id: string }[]; unconfirmed?: string[]; deleted?: true }

const UNCONFIRMED = "the removal was saved in household.yaml, but Household could not record that it wrote it: confirm the deletion of its VM (Retry) or Forget";

/**
 * Runs a config edit with its intents proposed inside it; resolves to the config after it, or, when only the record
 * that Household wrote it failed (the edit landed), to undefined after keeping the proposals for the owner. Any other
 * failure drops the proposals (best effort: `settle` drops any left, the file being the text before) and throws.
 */
async function editWithIntents(deps: RemovalDeps, items: RemovalItem[], edit: (options: { beforeWrite(evidence: ConfigEvidence): void; afterWrite(): void }) => Promise<Household>, guard?: RemovalGuard): Promise<{ household: Household; ids: string[] } | { unconfirmed: true }> {
  let ids: string[] = [];
  let wrote = false;
  try {
    const household = await edit({
      // The caller's own check under the lock first (a refusal there proposes nothing, writes nothing).
      beforeWrite: (evidence) => { guard?.beforeWrite(); if (items.length) ids = deps.deletions.propose(items, evidence); },
      afterWrite: () => { wrote = true; if (ids.length) deps.deletions.written(ids); },
    });
    return { household, ids };
  } catch (error) {
    if (!wrote) {
      guard?.notWritten();
      if (ids.length) try { deps.deletions.drop(ids); } catch { /* settled later: the file is still the text before */ }
      throw error;
    }
    try { deps.deletions.needOwner(ids, UNCONFIRMED); } catch { /* settled later: the edit's text with no mark waits for the owner too */ }
    return { unconfirmed: true };
  }
}

/** The bot's own VM under the name, if any: never a helper's VM, nor one launched for another placement. */
function botVm(deps: RemovalDeps, house: string, pet: string): VmIdentity | undefined {
  if (deps.heldByHelper(house, pet)) return undefined;
  const found = deps.vm(house, pet);
  return found && (found.placement === undefined || found.placement === "bot") ? found.vm : undefined;
}

/** A kept VM under the name, as listed now (not one being deleted, nor one placed). */
const keptOf = (deps: RemovalDeps, house: string, pet: string) => deps.kept().find((vm) => vm.house === house && vm.pet === pet && vm.vm && !vm.deletion && vm.state !== "gone" && vm.state !== "placed");

/**
 * Refuses a second deletion of a name's files while one is still being carried out (the bot removed, added back
 * meanwhile, removed again): the first one goes on; the bot is removed again once it is done.
 */
function refuseSecond(deps: RemovalDeps, house: string, pet: string): void {
  const pending = deps.deletions.of(house, pet).find((intent) => intent.files !== undefined && intent.phase !== "proposed" && !settledAside(intent));
  if (pending) throw new StaleRemovalError(`${house}/${pet}: an earlier deletion of this name is still being carried out (its files ${pending.files === "keep" ? "kept" : "deleted"}): remove the bot again once it is done (\`house kept\` shows how it goes)`);
}

/** Refuses (before anything is recorded or edited) a removal whose bots' homes cannot go as the owner chose. */
async function checkHomes(deps: RemovalDeps, house: string, pets: readonly string[], files: FilesChoice): Promise<void> {
  for (const pet of pets) {
    const refusal = await deps.homeRefusal(house, pet, files);
    if (refusal) throw new HouseholdError(`${house}/${pet}: ${refusal}; nothing was removed`);
  }
}

/**
 * The owner removes a bot (`house bot remove`, the web admin), on the reload queue, choosing what becomes of its
 * files (`files`). In the config: its intent (with no VM when it has none) is proposed with the evidence of the edit,
 * inside the edit, just before the file is written; then confirmed. Not in the config: a VM kept since it left by hand
 * is deleted (the one listed now), a deletion pending or set aside is tried again, each with the choice. Once its VM is
 * gone, its data goes and its home is archived or deleted (the daemon's reload, `runDeletions`).
 */
export async function removeBot(deps: RemovalDeps, house: string, pet: string, files: FilesChoice): Promise<Removal> {
  return deps.exclusive(async () => {
    const loaded = await deps.config.load();
    if (!inConfig(loaded, house, pet)) {
      // What the name is, or was, decides first: a sideworker or a scout run is never removed as a bot.
      const role = deps.nameRole(house, pet);
      if (role === "sideworker") throw new StaleRemovalError(`'${pet}' is a sideworker in workspace '${house}', not a bot: close it from its bot instead`);
      if (role === "scout") throw new StaleRemovalError(`'${pet}' is a scout run in workspace '${house}', not a bot: it ends on its own, or cancel it`);
      // Taken out by hand, it may still be named elsewhere in the config (an inbox's subscribers, a channel): those go as
      // the deletion's first step (`references`), once its checks passed; never before.
      const references = loaded.houses.some((each) => each.name === house) ? "pending" as const : undefined;
      // What would refuse that step is refused now, before any VM or disk is touched.
      const blocked = references ? await deps.config.referencesProblem?.(house, pet) : undefined;
      if (blocked) throw new HouseholdError(`${house}/${pet}: ${blocked}; nothing was removed`);
      const kept = keptOf(deps, house, pet);
      if (kept) {
        await checkHomes(deps, house, [pet], files);
        const id = deps.deletions.request(house, pet, "bot", "bot", kept.vm!, files, deps.incarnation(house, pet), references);
        // With the files' own deletion when the VM's was recorded before incarnations (`filesBeside`).
        return { household: loaded, deleting: [pet], intents: [{ pet, id }, ...deps.deletions.of(house, pet).filter((intent) => intent.id !== id && intent.files !== undefined && !intent.legacy).map((intent) => ({ pet, id: intent.id }))] };
      }
      // A deletion pending or set aside is tried again (a disk kept is the owner's to forget: nothing to try again).
      if (deps.deletions.of(house, pet).some((intent) => intent.diskKept === undefined)) {
        if (!deps.deletions.of(house, pet).some((intent) => intent.homeMoved)) await checkHomes(deps, house, [pet], files);
        deps.deletions.retry(house, pet, undefined, files, references, deps.incarnation(house, pet));
        return { household: loaded, deleting: deps.deletions.has(house, pet) ? [pet] : [], intents: deps.deletions.of(house, pet).map(({ id }) => ({ pet, id })) };
      }
      // A bot taken out of the config by hand whose VM is gone (or deleted alone, from the list): its files still go,
      // with a deletion that covers no VM.
      if (await deps.leftBehind(house, pet)) {
        await checkHomes(deps, house, [pet], files);
        const id = deps.deletions.requestFiles(house, pet, files, deps.incarnation(house, pet), undefined, references);
        return { household: loaded, deleting: [pet], intents: [{ pet, id }] };
      }
    }
    refuseSecond(deps, house, pet);
    // A bot configured by hand under a running helper's name was never placed, and a VM launched for another placement
    // under its name is not its own: that VM, and the home under the name, are the other agent's. It leaves the config;
    // nothing is deleted.
    const vm = botVm(deps, house, pet);
    if (!vm && (deps.heldByHelper(house, pet) || deps.vm(house, pet))) return { household: await deps.config.removePet(house, pet), deleting: [] };
    if (inConfig(loaded, house, pet)) await checkHomes(deps, house, [pet], files);
    // Its sideworkers' VMs mount its home: they go with it, before its files (held with it while it waits for the owner).
    const workers = [...new Set([...deps.sideworkersOf(house, pet), ...deps.vms(house).filter((name) => deps.vm(house, name)?.placement === `sideworker/${pet}`)])]
      .flatMap((name): RemovalItem[] => { const found = deps.vm(house, name)?.vm; const incarnation = deps.incarnation(house, name); return found && name !== pet ? [{ house, pet: name, reason: "bot", role: "sideworker", vm: found, parent: pet, ...(incarnation ? { incarnation } : {}) }] : []; });
    const incarnation = deps.incarnation(house, pet);
    const items: RemovalItem[] = [{ house, pet, reason: "bot", role: "bot", ...(vm ? { vm } : {}), files, ...(incarnation ? { incarnation } : {}) }, ...workers];
    // Unknown workspace or bot: its own error.
    const edited = await editWithIntents(deps, items, (options) => deps.config.removePet(house, pet, options));
    if ("unconfirmed" in edited) return { household: await deps.config.load(), deleting: [], unconfirmed: items.map((item) => item.pet) };
    deps.deletions.confirm(edited.ids);
    return { household: edited.household, deleting: items.map((item) => item.pet), intents: items.map((item, index) => ({ pet: item.pet, id: edited.ids[index]! })) };
  });
}

/**
 * The owner deletes a workspace, on the reload queue, with one choice for every bot's files: proposed for every VM of
 * it (its bots', its helpers', any kept) and every bot of it with no VM (its files go), inside the edit, then
 * confirmed. A workspace already gone from the config whose VMs are kept: those are deleted (the ones listed now).
 */
export async function removeWorkspace(deps: RemovalDeps, house: string, files: FilesChoice, guard?: RemovalGuard): Promise<Removal> {
  return deps.exclusive(async () => {
    const configured = (await deps.config.load()).houses.find((each) => each.name === house);
    if (!configured) {
      // Taken out of the config by hand: the same plan, from the VMs as listed now (the removal runs after a fresh
      // inventory; one still placed until the next reload counts too) and every bot of it that left something behind
      // (a home, records) with no VM, each checked as `bot remove` would, none whose deletion is under way already.
      // Recorded in one write: all of it, or none.
      const vms = deps.vms(house).flatMap((pet) => { const found = deps.vm(house, pet)?.vm; return found && !deps.deletions.has(house, pet) ? [{ pet, vm: found }] : []; });
      const left: string[] = [];
      for (const pet of await deps.leftNames(house)) {
        if (vms.some((vm) => vm.pet === pet) || deps.heldByHelper(house, pet) || !(await deps.leftBehind(house, pet))) continue;
        left.push(pet);
      }
      if (vms.length === 0 && left.length === 0) throw new NotFoundError(`unknown workspace '${house}'`);
      const bots = [...vms.filter((vm) => deps.roleOf(house, vm.pet) === "bot").map((vm) => vm.pet), ...left];
      for (const pet of bots) refuseSecond(deps, house, pet);
      await checkHomes(deps, house, bots, files);
      const plan: RemovalItem[] = [
        ...vms.map((vm): RemovalItem => { const role = deps.roleOf(house, vm.pet); const incarnation = deps.incarnation(house, vm.pet); return { house, pet: vm.pet, reason: "workspace", role, vm: vm.vm, ...(role === "bot" ? { files } : {}), ...(incarnation ? { incarnation } : {}) }; }),
        ...left.map((pet): RemovalItem => { const incarnation = deps.incarnation(house, pet); return { house, pet, reason: "workspace", role: "bot", files, ...(incarnation ? { incarnation } : {}) }; }),
      ];
      const ids = deps.deletions.requestBatch(plan);
      return { household: await deps.config.load(), deleting: plan.map((item) => item.pet), intents: plan.map((item, index) => ({ pet: item.pet, id: ids[index]! })) };
    }
    const names = [...new Set([...configured.pets.map((each) => each.name), ...deps.vms(house)])];
    const items = names.flatMap((pet): RemovalItem[] => {
      const vm = deps.vm(house, pet)?.vm;
      const role = deps.roleOf(house, pet);
      // A bot of the config with no VM still has files; one held back under a running helper's name has none of its own.
      const bot = role === "bot" && !deps.heldByHelper(house, pet) && (vm !== undefined || configured.pets.some((each) => each.name === pet));
      if (!vm && !bot) return [];
      const incarnation = deps.incarnation(house, pet);
      return [{ house, pet, reason: "workspace", role, ...(vm ? { vm } : {}), ...(bot ? { files } : {}), ...(incarnation ? { incarnation } : {}) }];
    });
    // And every bot of it already gone from the config (and its VM too) that left something behind, as `bot remove`
    // finds it: its files go with the workspace's choice, so one made again in a workspace of that name starts empty.
    // A name with only records left (from before the upgrade, its home archived then) is a bot's unless a running
    // helper (a sideworker, a scout run) has it now.
    for (const pet of await deps.leftNames(house)) {
      if (names.includes(pet) || deps.heldByHelper(house, pet) || !(await deps.leftBehind(house, pet))) continue;
      const incarnation = deps.incarnation(house, pet);
      items.push({ house, pet, reason: "workspace", role: "bot", files, ...(incarnation ? { incarnation } : {}) });
    }
    // One check for every bot of the plan (of the config or gone from it): none whose files' deletion is under way
    // already, with this choice or another, gets a second one.
    for (const item of items) if (item.files) refuseSecond(deps, house, item.pet);
    await checkHomes(deps, house, items.filter((item) => item.files).map((item) => item.pet), files);
    const edited = await editWithIntents(deps, items, (options) => deps.config.deleteHouse(house, options), guard);
    if ("unconfirmed" in edited) return { household: await deps.config.load(), deleting: [], unconfirmed: items.map((item) => item.pet), deleted: true };
    deps.deletions.confirm(edited.ids);
    return { household: edited.household, deleting: items.map((item) => item.pet), intents: items.map((item, index) => ({ pet: item.pet, id: edited.ids[index]! })), deleted: true };
  });
}

/**
 * The owner acts on one entry of the admin's list of kept VMs (`vm`, as listed), never through the config, on the
 * reload queue. A deletion already recorded for that VM comes first, whatever the config says now: `retry` tries it
 * again (one waiting for the owner is put in force: the owner decided), `forget` drops one set aside without touching
 * any VM. Otherwise the kept VM listed is deleted, refused (409) while its name is a bot again or the VM under it is
 * another.
 */
export async function removeKeptVm(deps: RemovalDeps, house: string, pet: string, vm: VmIdentity, action: "delete" | "retry" | "forget" = "delete"): Promise<Removal> {
  return deps.exclusive(async () => {
    const household = await deps.config.load();
    const recorded = deps.deletions.of(house, pet).filter((intent) => intent.vm === vm);
    if (recorded.length) {
      if (action === "forget") { deps.deletions.forget(house, pet, vm); return { household, deleting: [] }; }
      // A deletion of a bot's files never comes into force while a bot of its name is in the config: that one's files
      // would go. Its owner removes it as such, choosing again.
      if (inConfig(household, house, pet) && recorded.some((intent) => intent.files !== undefined && (intent.needsOwner !== undefined || intent.skipped !== undefined))) {
        throw new StaleRemovalError(`${house}/${pet} is a bot in the config: remove it with \`house bot remove\` and choose what happens to its files`);
      }
      deps.deletions.retry(house, pet, vm);
      return { household, deleting: deps.deletions.has(house, pet) ? [pet] : [], intents: recorded.map(({ id }) => ({ pet, id })) };
    }
    if (action !== "delete") throw new StaleRemovalError(`nothing is recorded for the VM of ${house}/${pet} listed: look again`);
    if (inConfig(household, house, pet)) throw new StaleRemovalError(`'${pet}' is a bot of workspace '${house}' again: remove the bot instead`);
    if (!deps.kept().some((each) => each.house === house && each.pet === pet && each.vm === vm && !each.deletion && each.state !== "gone" && each.state !== "placed")) {
      throw new StaleRemovalError(`the VM of ${house}/${pet} is no longer the one listed: look again`);
    }
    const id = deps.deletions.request(house, pet, "bot", deps.roleOf(house, pet), vm);
    return { household, deleting: [pet], intents: [{ pet, id }] };
  });
}
