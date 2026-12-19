import { randomBytes } from "node:crypto";
import { z } from "zod";
import { HouseholdError } from "../core/errors";
import type { Household } from "../core/household";
import { NotFoundError, type ConfigEvidence, type ConfigStore } from "../infra/config-store";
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
 * the VM went; its disk is left.
 */
export type DeletionPhase = "proposed" | "asked" | "removing" | "vm-gone";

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
  deletion?: { state: "pending" | "failed" | "skipped" | "needs-owner" | "disk-kept"; note?: string };
}

/**
 * What became of one deletion, resource by resource, as the owner is told: its VM deleted, already gone, skipped (not
 * the one asked: kept), being deleted, failed so far, or waiting for the owner's confirmation; its disk deleted, kept
 * (not proven its, or never touched), or still to go.
 */
export interface DeletionOutcome {
  pet: string;
  vm: "deleted" | "absent" | "skipped" | "pending" | "failed" | "needs-owner";
  disk: "deleted" | "kept" | "pending";
  note?: string;
}

/** An intent's outcome so far, from the records (one still there) or what the reload that ended it said (`ended`). */
export function outcomeOf(pet: string, intent: DeletionIntent | undefined, ended: DeletionOutcome | undefined): DeletionOutcome {
  if (ended) return ended;
  if (!intent) return { pet, vm: "pending", disk: "pending" };
  if (intent.needsOwner !== undefined) return { pet, vm: "needs-owner", disk: "kept", note: intent.needsOwner };
  if (intent.skipped !== undefined) return { pet, vm: "skipped", disk: "kept", note: intent.skipped };
  if (intent.diskKept !== undefined) return { pet, vm: "deleted", disk: "kept", note: `its disk ${intent.diskKept} is kept: nothing proves whose it is` };
  const vm = intent.phase === "vm-gone" ? "deleted" : intent.failure !== undefined ? "failed" : "pending";
  return { pet, vm, disk: "pending", ...(intent.failure === undefined ? {} : { note: intent.failure }) };
}

/** What `house bot remove` and the web say of each outcome, truthfully: never both gone unless both are. */
export function outcomeLine(house: string, { pet, vm, disk, note }: DeletionOutcome): string {
  const name = `${house}/${pet}`;
  const why = note ? ` (${note})` : "";
  if (vm === "needs-owner") return `${name}: removed from the config; its VM's deletion waits for your confirmation${why}: \`house kept retry ${house} ${pet}\`, or \`house kept rm ${house} ${pet}\` to keep it`;
  if (vm === "skipped") return `${name}: its VM was not deleted${why}; nothing of it was removed`;
  if (vm === "pending" || vm === "failed") return `${name}: its VM is ${vm === "failed" ? "not deleted yet" : "being deleted"}${why}; each reload tries again (\`house kept\` shows how it goes)`;
  const vmText = vm === "deleted" ? "its VM was deleted" : "its VM was gone already";
  const diskText = disk === "deleted" ? "its Docker disk deleted" : disk === "pending" ? "its Docker disk not yet" : `its Docker disk kept${why}`;
  return `${name}: ${vmText}, ${diskText}`;
}

/** A removal refused because what it was asked about changed since it was listed (HTTP 409). */
export class StaleRemovalError extends HouseholdError {}

const KEY = "deletions.v1";
const intentSchema = z.object({
  id: z.string().min(1),
  house: z.string().min(1),
  pet: z.string().min(1),
  reason: z.enum(["bot", "workspace", "sideworker", "scout"]),
  role: z.enum(["bot", "sideworker", "scout"]).optional(),
  at: z.number(),
  vm: z.string().min(1).optional(),
  phase: z.enum(["proposed", "asked", "removing", "vm-gone"]),
  evidence: z.object({ before: z.string(), after: z.string() }).optional(),
  written: z.literal(true).optional(),
  parent: z.string().min(1).optional(),
  disk: z.string().min(1).optional(),
  failure: z.string().optional(),
  skipped: z.string().optional(),
  needsOwner: z.string().optional(),
  diskKept: z.string().optional(),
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
  propose(items: readonly { house: string; pet: string; reason: DeletionReason; role: DeletionRole; vm: VmIdentity }[], evidence: ConfigEvidence): string[] {
    const made = items.map(({ house, pet, reason, role, vm }): DeletionIntent => ({ id: this.newId(), house, pet, reason, role, at: this.now(), vm, phase: "proposed", evidence }));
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
  request(house: string, pet: string, reason: DeletionReason, role: DeletionRole, vm: VmIdentity): string {
    const same = this.intents.find((intent) => named(house, pet)(intent) && intent.phase !== "proposed" && intent.vm === vm && !settledAside(intent));
    const rest = this.intents.filter((intent) => intent === same || !(named(house, pet)(intent) && settledAside(intent) && intent.needsOwner === undefined));
    if (same) {
      this.write(rest.map((intent) => (intent === same ? withoutUndefined({ ...intent, failure: undefined }) : intent)));
      return same.id;
    }
    const made: DeletionIntent = { id: this.newId(), house, pet, reason, role, at: this.now(), vm, phase: "asked" };
    this.write([...rest, made]);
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
  retry(house: string, pet: string, vm?: VmIdentity): void {
    const confirmed = this.intents.some((intent) => named(house, pet)(intent) && (vm === undefined || intent.vm === vm) && intent.needsOwner !== undefined && intent.diskKept === undefined);
    this.write(this.intents.map((intent) => {
      const own = named(house, pet)(intent) && (vm === undefined || intent.vm === vm);
      const held = confirmed && intent.house === house && intent.parent === pet && intent.needsOwner !== undefined;
      if ((!own && !held) || intent.diskKept !== undefined) return intent;
      if (intent.needsOwner !== undefined) return withoutUndefined({ ...intent, phase: "asked" as const, needsOwner: undefined, failure: undefined });
      if (intent.phase === "proposed") return intent;
      return withoutUndefined({ ...intent, failure: undefined, skipped: undefined });
    }));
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
  fail(id: string, failure: string): void { this.change(id, (intent) => ({ ...intent, failure })); }
  skip(id: string, skipped: string): void { this.change(id, (intent) => ({ ...intent, skipped, failure: undefined })); }
  /** Its VM went; its disk is kept (`diskKept`): nothing more is done for it. */
  keepDisk(id: string, disk: string): void { this.change(id, (intent) => ({ ...intent, diskKept: disk, failure: undefined })); }
  /** Carried out: its VM and disk are gone (or it covered none). */
  done(id: string): void { if (this.intents.some((intent) => intent.id === id)) this.write(this.intents.filter((intent) => intent.id !== id)); }

  /** Every intent, as copies. */
  all(): DeletionIntent[] { return this.intents.map((intent) => ({ ...intent })); }
  /** The intents in force and not set aside: those a reload carries out, in the order they were asked. */
  active(): DeletionIntent[] { return this.all().filter((intent) => intent.phase !== "proposed" && !settledAside(intent)); }
  /** The name's intents shown to the owner: all but proposals still under way. */
  of(house: string, pet: string): DeletionIntent[] { return this.all().filter((intent) => named(house, pet)(intent) && (intent.phase !== "proposed" || intent.needsOwner !== undefined)); }
  /** Whether an intent in force (not set aside) is still to be carried out for the name. */
  has(house: string, pet: string): boolean { return this.active().some(named(house, pet)); }
}

/** What an intent's VM is: its role, or for a record from before roles were kept, what its reason says. */
export const roleOfIntent = (intent: Pick<DeletionIntent, "role" | "reason">): DeletionRole =>
  intent.role ?? (intent.reason === "sideworker" || intent.reason === "scout" ? intent.reason : "bot");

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
  return { state, ...(note === undefined ? {} : { note }) };
}

/** One line on a kept VM (or what is left of one being deleted), for `house status` and `house doctor`. */
export function keptVmLine({ house, pet, state, deletion }: KeptVm): string {
  const name = `bot ${house}/${pet}`;
  const kept = `\`house kept rm ${house} ${pet}\``;
  if (!deletion) return `${name}: ${state}, not in the config: delete it with \`house bot remove ${house} ${pet}\` or add it back (its VM and Docker disk are kept until then)`;
  switch (deletion.state) {
    case "skipped": return `${name}: not deleted, ${deletion.note ?? "its VM is not the one asked"}; nothing was removed (${kept} forgets it)`;
    case "needs-owner": return `${name}: removal not confirmed, ${deletion.note ?? ""}; nothing was deleted (\`house kept retry ${house} ${pet}\` deletes its VM, ${kept} forgets it)`;
    case "disk-kept": return `${name}: ${deletion.note ?? "its Docker disk is kept"} (${kept} forgets it)`;
    case "failed": return `${name}: being deleted, the last try failed (${deletion.note ?? "see house logs --problems"}); each reload tries again, \`house kept retry ${house} ${pet}\` now`;
    default: return `${name}: being deleted`;
  }
}

/** What a removal needs besides the config: the intents, and this Household's VMs, listed inside its own job. */
export interface RemovalDeps {
  config: Pick<ConfigStore, "load" | "removePet" | "deleteHouse">;
  deletions: Pick<Deletions, "propose" | "written" | "needOwner" | "confirm" | "drop" | "request" | "retry" | "forget" | "of" | "has">;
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
}

/**
 * A removal: the config after it, the names whose VMs it asked to delete (`deleting`, with their intents' ids in
 * `intents`, to tell what became of each), and those removed from the config whose deletion waits for the owner's
 * confirmation (`unconfirmed`: the config change landed; the record that Household wrote it could not be kept).
 */
export interface Removal { household: Household; deleting: string[]; intents?: { pet: string; id: string }[]; unconfirmed?: string[] }

const UNCONFIRMED = "the removal was saved in household.yaml, but Household could not record that it wrote it: confirm the deletion of its VM (Retry) or Forget";

/**
 * Runs a config edit with its intents proposed inside it; resolves to the config after it, or, when only the record
 * that Household wrote it failed (the edit landed), to undefined after keeping the proposals for the owner. Any other
 * failure drops the proposals (best effort: `settle` drops any left, the file being the text before) and throws.
 */
async function editWithIntents(deps: RemovalDeps, items: { house: string; pet: string; reason: DeletionReason; role: DeletionRole; vm: VmIdentity }[], edit: (options: { beforeWrite(evidence: ConfigEvidence): void; afterWrite(): void }) => Promise<Household>): Promise<{ household: Household; ids: string[] } | { unconfirmed: true }> {
  let ids: string[] = [];
  let wrote = false;
  try {
    const household = await edit({
      beforeWrite: (evidence) => { if (items.length) ids = deps.deletions.propose(items, evidence); },
      afterWrite: () => { wrote = true; if (ids.length) deps.deletions.written(ids); },
    });
    return { household, ids };
  } catch (error) {
    if (!wrote) {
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
 * The owner removes a bot (`house bot remove`, the web admin), on the reload queue. In the config: its intent is
 * proposed with the evidence of the edit, inside the edit, just before the file is written; then confirmed. Not in the
 * config: a VM kept since it left by hand is deleted (the one listed now), a deletion pending or set aside is tried
 * again. Its home stays.
 */
export async function removeBot(deps: RemovalDeps, house: string, pet: string): Promise<Removal> {
  return deps.exclusive(async () => {
    const loaded = await deps.config.load();
    if (!inConfig(loaded, house, pet)) {
      const kept = keptOf(deps, house, pet);
      if (kept) {
        const id = deps.deletions.request(house, pet, "bot", deps.roleOf(house, pet), kept.vm!);
        return { household: loaded, deleting: [pet], intents: [{ pet, id }] };
      }
      if (deps.deletions.of(house, pet).length) {
        deps.deletions.retry(house, pet);
        return { household: loaded, deleting: deps.deletions.has(house, pet) ? [pet] : [], intents: deps.deletions.of(house, pet).map(({ id }) => ({ pet, id })) };
      }
    }
    const vm = botVm(deps, house, pet);
    if (!vm) return { household: await deps.config.removePet(house, pet), deleting: [] }; // nothing of its own to delete
    // Unknown workspace or bot: its own error.
    const edited = await editWithIntents(deps, [{ house, pet, reason: "bot", role: "bot", vm }], (options) => deps.config.removePet(house, pet, options));
    if ("unconfirmed" in edited) return { household: await deps.config.load(), deleting: [], unconfirmed: [pet] };
    deps.deletions.confirm(edited.ids);
    return { household: edited.household, deleting: [pet], intents: [{ pet, id: edited.ids[0]! }] };
  });
}

/**
 * The owner deletes a workspace, on the reload queue: proposed for every VM of it (its bots', its helpers', any kept),
 * inside the edit, then confirmed. A workspace already gone from the config whose VMs are kept: those are deleted (the
 * ones listed now).
 */
export async function removeWorkspace(deps: RemovalDeps, house: string): Promise<Removal> {
  return deps.exclusive(async () => {
    const configured = (await deps.config.load()).houses.find((each) => each.name === house);
    if (!configured) {
      const kept = deps.kept().filter((vm) => vm.house === house && vm.vm && !vm.deletion && vm.state !== "gone" && vm.state !== "placed");
      if (kept.length === 0) throw new NotFoundError(`unknown workspace '${house}'`);
      const intents = kept.map((vm) => ({ pet: vm.pet, id: deps.deletions.request(house, vm.pet, "workspace", deps.roleOf(house, vm.pet), vm.vm!) }));
      return { household: await deps.config.load(), deleting: kept.map((vm) => vm.pet), intents };
    }
    const names = [...new Set([...configured.pets.map((each) => each.name), ...deps.vms(house)])];
    const items = names.flatMap((pet) => { const vm = deps.vm(house, pet)?.vm; return vm ? [{ house, pet, reason: "workspace" as const, role: deps.roleOf(house, pet), vm }] : []; });
    const edited = await editWithIntents(deps, items, (options) => deps.config.deleteHouse(house, options));
    if ("unconfirmed" in edited) return { household: await deps.config.load(), deleting: [], unconfirmed: items.map((item) => item.pet) };
    deps.deletions.confirm(edited.ids);
    return { household: edited.household, deleting: items.map((item) => item.pet), intents: items.map((item, index) => ({ pet: item.pet, id: edited.ids[index]! })) };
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
