import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { House, Household } from "../core/household";
import { cardText, html, showsWithReference, TOO_LONG_TO_REVIEW } from "../core/card";
import { HouseholdError } from "../core/errors";
import { NAME_PATTERN, PET_NAME_PATTERN } from "../core/names";
import { fieldsOf, parseRoutineForm, routineNetworkWords, routineSchema, ROUTINES_MAX, slotWords, type Routine, type RoutineFields, type RoutineMember } from "../core/routines";
import type { PetIdentity } from "../infra/agent-api";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { McpTool } from "../infra/mcp-server";
import type { OwnerCard } from "./chat";
import type { Scouts } from "./scouts";

/*
 * Routines (scouts phase 2, v3): the owner's saved scout briefs, per workspace, in the database
 * (`scouts.routines.v1.<workspace>`), never household.yaml: an older release ignores the key and can't drop it. A
 * routine grants nothing; a run of one is a `scout_spawn` Household writes, on the full Run card (app/scouts.ts
 * `routineRun`). Bots propose routines as drafts (`scouts.routine-drafts.v1.<workspace>`), which only the owner's Save
 * writes. Both records are bound to the workspace's revision (a workspace deleted and made again under its name finds
 * neither) and name bots by their incarnations (a bot deleted and made again under its name inherits nothing).
 */

export const ROUTINES_PREFIX = "scouts.routines.v1.";
export const ROUTINE_DRAFTS_PREFIX = "scouts.routine-drafts.v1.";
export const routinesKey = (house: string) => `${ROUTINES_PREFIX}${house}`;
export const routineDraftsKey = (house: string) => `${ROUTINE_DRAFTS_PREFIX}${house}`;

/** The most drafts pending in a workspace, and drafts one bot may make in `DRAFT_WINDOW_MS`. */
export const DRAFTS_PENDING_MAX = 10;
export const DRAFTS_PER_BOT = 6;
export const DRAFT_WINDOW_MS = 10 * 60_000;

const member = z.strictObject({ name: z.string().regex(PET_NAME_PATTERN), incarnation: z.string().min(1).max(64) });
const routinesRecord = z.strictObject({ workspace: z.string().min(1).max(128), routines: z.array(routineSchema).max(ROUTINES_MAX) });
const draftSchema = z.strictObject({
  id: z.string().regex(/^rd-[0-9a-f]{10}$/),
  bot: member,
  at: z.number().int().nonnegative(),
  target: z.union([z.strictObject({ id: z.string(), revision: z.number().int().min(1) }), z.strictObject({ absent: z.string().regex(NAME_PATTERN) })]),
  form: routineSchema.omit({ id: true, revision: true, bots: true, createdAt: true, updatedAt: true }),
  bots: z.array(member).max(64),
  from: z.string().max(64).optional(),
  copied: z.array(z.string().max(32)).max(16).optional(),
});
const draftsRecord = z.strictObject({ workspace: z.string().min(1).max(128), drafts: z.array(draftSchema).max(DRAFTS_PENDING_MAX), ledger: z.array(z.strictObject({ bot: z.string(), incarnation: z.string(), at: z.number() })).max(256) });
/** A bot's proposal of a routine, pending the owner's Save. Its id is new for every proposal and never reused. */
export type RoutineDraft = z.infer<typeof draftSchema>;
type Drafts = z.infer<typeof draftsRecord>;

/** A write that expects the very routine the owner looked at: its id (never another under its name) and revision. */
export interface Expected { id?: string; revision?: number }

export interface RoutinesDeps {
  store: KeyValueStore & { transaction<T>(work: () => T): T; keysWithPrefix(prefix: string): string[] };
  /**
   * The workspace's revision now (app/source-accounts.ts: replaced at every creation and deletion through Household);
   * throws when it can't be read (then nothing is read as the workspace's, nor written).
   */
  workspace(house: string): string;
  /** A bot's live incarnation while it is an enabled bot of the workspace (not a helper), else undefined. */
  incarnation(house: string, pet: string): string | undefined;
  /** A bot's live incarnation whether it is turned on or off (a turned-off bot is the same bot, listed still). */
  incarnationAny?(house: string, pet: string): string | undefined;
  configured(): Promise<Household>;
  /** How people call a bot (its title), for cards. */
  title?(house: string, pet: string): string;
  /** A Save card, in the bot's private place only (never a group): its answer, or undefined when it closed first. */
  card?(house: string, pet: string, card: OwnerCard<DraftState>, signal: AbortSignal): Promise<DraftState | undefined>;
  /** Tells a bot, only while `to` is still its name's live incarnation. */
  tell?(house: string, to: RoutineMember, text: string): void;
  log(text: string): void;
  now?(): number;
  /** How long `routine_draft` waits to learn whether its Save card is up before it answers the bot (`CARD_WAIT_MS`). */
  cardWaitMs?: number;
}

/** How long a bot's `routine_draft` waits to learn whether its Save card is up: past it, the bot is told it is being posted. */
export const CARD_WAIT_MS = 10_000;

/**
 * Whether a Save card is up for the owner, as far as Household knows when it answers the bot: `up` (posted), `not-up`
 * (nowhere to post it, its messenger refused it, or it closed first), `uncertain` (its messenger may have posted it,
 * but its answer was lost), `posting` (its post still under way after the wait).
 */
export type CardShown = "up" | "not-up" | "uncertain" | "posting";

/** A Save card's state: pending, then what the press did. */
export type DraftState = { kind: "pending" } | { kind: "saved"; name: string; revision: number } | { kind: "declined" } | { kind: "refused"; why: string };

/** A routine as the owner's views show it: its fields, its bots (each still the one listed, or replaced since). */
export interface RoutineView extends RoutineFields { id: string; revision: number; bots: { name: string; current: boolean; state: MemberState }[]; createdAt: string; updatedAt: string }
/** A listed bot now: the one listed and on (`current`), the one listed but turned off (`disabled`), or another life of its name (`replaced`). */
export type MemberState = "current" | "disabled" | "replaced";

const newId = (prefix: string) => `${prefix}-${randomBytes(5).toString("hex")}`;

export class Routines {
  private readonly now: () => number;
  /** Each pending draft's Save card, while it is up: closed when the draft is saved, declined, replaced or voided. */
  private readonly cards = new Map<string, { house: string; control: AbortController }>();
  constructor(private readonly deps: RoutinesDeps) { this.now = deps.now ?? Date.now; }

  // ---- The records ----

  /**
   * The workspace's routines as kept; [] when it has none, or when its record belongs to an earlier workspace of the
   * name (another revision: it is reconciled away); undefined when it can't be read (then nothing writes over it).
   */
  private read(house: string): Routine[] | undefined {
    const raw = this.deps.store.get(routinesKey(house));
    if (raw === undefined) return [];
    let parsed;
    try { parsed = routinesRecord.safeParse(JSON.parse(raw)); } catch { return undefined; }
    if (!parsed.success) return undefined;
    let revision: string;
    try { revision = this.deps.workspace(house); } catch { return undefined; }
    return parsed.data.workspace === revision ? parsed.data.routines as Routine[] : [];
  }
  /** For an edit: an unreadable record refuses it, left as it is (never read as none). */
  private editable(house: string): Routine[] {
    const routines = this.read(house);
    if (!routines) throw new HouseholdError(`The routines of workspace ${house} can't be read: nothing was changed, and the record is kept as it is`);
    return routines;
  }
  private write(house: string, routines: readonly Routine[]): void {
    const checked = routinesRecord.parse({ workspace: this.deps.workspace(house), routines });
    if (checked.routines.length) this.deps.store.set(routinesKey(house), JSON.stringify(checked));
    else this.deps.store.delete(routinesKey(house));
  }
  private readDrafts(house: string): Drafts | undefined {
    const raw = this.deps.store.get(routineDraftsKey(house));
    let revision: string;
    try { revision = this.deps.workspace(house); } catch { return undefined; }
    const empty = { workspace: revision, drafts: [], ledger: [] };
    if (raw === undefined) return empty;
    let parsed;
    try { parsed = draftsRecord.safeParse(JSON.parse(raw)); } catch { return undefined; }
    if (!parsed.success) return undefined;
    return parsed.data.workspace === revision ? parsed.data : empty;
  }
  private editableDrafts(house: string): Drafts {
    const drafts = this.readDrafts(house);
    if (!drafts) throw new HouseholdError(`The routine drafts of workspace ${house} can't be read: nothing was changed, and the record is kept as it is`);
    return drafts;
  }
  private writeDrafts(house: string, drafts: Drafts): void {
    const checked = draftsRecord.parse({ ...drafts, workspace: this.deps.workspace(house) });
    if (checked.drafts.length || checked.ledger.length) this.deps.store.set(routineDraftsKey(house), JSON.stringify(checked));
    else this.deps.store.delete(routineDraftsKey(house));
  }

  /** The workspace's routines; an unreadable record offers none (fails closed). */
  entries(house: string): Routine[] { return this.read(house) ?? []; }
  /** Whether the workspace's routines can be read (the owner's views say so when not). */
  readable(house: string): boolean { return this.read(house) !== undefined; }
  get(house: string, name: string): Routine | undefined { return this.entries(house).find((each) => each.name === name); }

  /** A bot's live incarnation now, while it is an enabled bot (what a prefill's bot is checked against). */
  liveIncarnation(house: string, pet: string): string | undefined { return this.deps.incarnation(house, pet); }

  /** Whether `m` is still the bot it was listed as: its name's live incarnation, an enabled bot. */
  private current(house: string, m: RoutineMember): boolean { return this.deps.incarnation(house, m.name) === m.incarnation; }

  /** What a listed bot is now (`MemberState`). */
  memberState(house: string, m: RoutineMember): MemberState {
    if (this.current(house, m)) return "current";
    return this.deps.incarnationAny?.(house, m.name) === m.incarnation ? "disabled" : "replaced";
  }

  view(house: string, routine: Routine): RoutineView {
    return { ...fieldsOf(routine), id: routine.id, revision: routine.revision, bots: routine.bots.map((each) => { const state = this.memberState(house, each); return { name: each.name, current: state === "current", state }; }), createdAt: new Date(routine.createdAt).toISOString(), updatedAt: new Date(routine.updatedAt).toISOString() };
  }

  /**
   * The routine `name` for bot `c`, resolved in the caller's workspace only (never one named in arguments): only when
   * the caller is listed on it as the very incarnation it is now. Undefined otherwise, whether or not one exists.
   */
  forCaller(c: PetIdentity, name: unknown): Routine | undefined {
    if (typeof name !== "string") return undefined;
    const live = this.deps.incarnation(c.house, c.pet);
    if (live === undefined || (c.incarnation !== undefined && c.incarnation !== live)) return undefined;
    return this.entries(c.house).find((each) => each.name === name && each.bots.some((m) => m.name === c.pet && m.incarnation === live));
  }
  /** The routines bot `c` may use now (`forCaller` for each). */
  usable(c: PetIdentity): Routine[] {
    const live = this.deps.incarnation(c.house, c.pet);
    if (live === undefined || (c.incarnation !== undefined && c.incarnation !== live)) return [];
    return this.entries(c.house).filter((each) => each.bots.some((m) => m.name === c.pet && m.incarnation === live));
  }

  /**
   * Bots by name bound to their live incarnations, now: each an enabled bot of the workspace; none named, every enabled
   * bot there is (the default, materialized as the routine is saved).
   */
  private members(house: House, names: readonly string[] | undefined, listed: readonly RoutineMember[] = []): RoutineMember[] {
    const enabled = house.pets.filter((pet) => pet.enabled !== false).map((pet) => pet.name);
    const wanted = names ?? enabled;
    return wanted.map((name) => {
      // One listed already, still that very bot (turned off for now, say): kept as it is listed.
      const kept = listed.find((m) => m.name === name && this.memberState(house.name, m) !== "replaced");
      if (kept) return { ...kept };
      const incarnation = enabled.includes(name) ? this.deps.incarnation(house.name, name) : undefined;
      if (incarnation === undefined) throw new HouseholdError(`bots: ${name} is no enabled bot of workspace ${house.name} (or it is not running yet)`);
      return { name, incarnation };
    });
  }
  private async house(house: string): Promise<House> {
    const found = (await this.deps.configured()).houses.find((each) => each.name === house);
    if (!found) throw new HouseholdError("Unknown workspace");
    return found;
  }
  /** `expected.revision` given: the routine must be at it still (someone else's save meanwhile refuses this one). */
  private static expect(routine: Routine, expected: Expected | undefined): void {
    if (expected?.id !== undefined && routine.id !== expected.id) throw new HouseholdError(`routine ${routine.name} is not the one you looked at (it was deleted and made again since): nothing was saved; look again`);
    if (expected?.revision !== undefined && routine.revision !== expected.revision) throw new HouseholdError(`routine ${routine.name} changed since (revision ${routine.revision} now, not ${expected.revision}): nothing was saved; look again`);
  }

  /** The owner makes a routine: its bots as named, or every enabled bot now. */
  async create(houseName: string, input: unknown): Promise<Routine> {
    const form = parseRoutineForm(input);
    const house = await this.house(houseName);
    const bots = this.members(house, form.bots);
    const made = this.deps.store.transaction(() => {
      const routines = this.editable(houseName);
      if (routines.some((each) => each.name === form.name)) throw new HouseholdError(`a routine named ${form.name} exists already`);
      if (routines.length >= ROUTINES_MAX) throw new HouseholdError(`workspace ${houseName} has ${ROUTINES_MAX} routines already: delete one first`);
      const now = this.now();
      const routine: Routine = { ...fieldsOf(form), id: newId("rt"), revision: 1, bots, createdAt: now, updatedAt: now };
      this.write(houseName, [...routines, routine]);
      return routine;
    });
    // Drafts it makes stale go once it is written (their bots told, their cards closed: never inside the transaction).
    this.voidStale(houseName);
    return made;
  }

  /**
   * The owner edits routine `name` (its name may change with it): its id kept, its revision moved. `bots` given: bound
   * afresh to the bots as they are now; left out, its bots stay as listed.
   */
  async update(houseName: string, name: string, input: unknown, expected?: Expected): Promise<Routine> {
    const form = parseRoutineForm(input);
    const house = await this.house(houseName);
    const bots = form.bots ? this.members(house, form.bots, this.get(houseName, name)?.bots) : undefined;
    const saved = this.deps.store.transaction(() => {
      const routines = this.editable(houseName);
      const routine = routines.find((each) => each.name === name);
      if (!routine) throw new HouseholdError(`no routine named ${name}`);
      Routines.expect(routine, expected);
      if (form.name !== name && routines.some((each) => each.name === form.name)) throw new HouseholdError(`a routine named ${form.name} exists already`);
      const next: Routine = { ...fieldsOf(form), id: routine.id, revision: routine.revision + 1, bots: bots ?? routine.bots, createdAt: routine.createdAt, updatedAt: this.now() };
      this.write(houseName, routines.map((each) => (each === routine ? next : each)));
      return next;
    });
    this.voidStale(houseName);
    return saved;
  }

  async rename(houseName: string, name: string, to: unknown, expected?: Expected): Promise<Routine> {
    if (typeof to !== "string" || !NAME_PATTERN.test(to)) throw new HouseholdError("name: lowercase letters, digits and dashes, starting with a letter (at most 31)");
    const routine = this.get(houseName, name);
    if (!routine) throw new HouseholdError(`no routine named ${name}`);
    return this.update(houseName, name, { ...fieldsOf(routine), name: to }, expected);
  }

  remove(houseName: string, name: string, expected?: Expected): void {
    this.deps.store.transaction(() => {
      const routines = this.editable(houseName);
      const routine = routines.find((each) => each.name === name);
      if (!routine) throw new HouseholdError(`no routine named ${name}`);
      Routines.expect(routine, expected);
      this.write(houseName, routines.filter((each) => each !== routine));
    });
    this.voidStale(houseName);
  }

  // ---- Deletions ----

  /**
   * A deleted bot (`BotScopes`): taken off every routine of its workspace (each one it was on moves its revision, so a
   * draft based on it is stale), and every draft it made or that would list it goes, its card closed. Idempotent; a bot
   * made again under its name inherits nothing (it has another incarnation anyway).
   */
  forgetBot(house: string, pet: string, incarnation?: string): void {
    // The deleted one only, when it is known: a bot the owner listed since under the name (another life of it) stays.
    const gone = (m: RoutineMember) => m.name === pet && (incarnation === undefined || m.incarnation === incarnation);
    const dropped = this.deps.store.transaction((): RoutineDraft[] => {
      const routines = this.read(house);
      if (routines?.some((each) => each.bots.some(gone))) {
        const now = this.now();
        this.write(house, routines.map((each) => (each.bots.some(gone) ? { ...each, bots: each.bots.filter((m) => !gone(m)), revision: each.revision + 1, updatedAt: now } : each)));
      }
      const drafts = this.readDrafts(house);
      const ledgered = (each: { bot: string; incarnation: string }) => gone({ name: each.bot, incarnation: each.incarnation });
      if (drafts && (drafts.drafts.some((draft) => gone(draft.bot) || draft.bots.some(gone)) || drafts.ledger.some(ledgered))) {
        const out = drafts.drafts.filter((draft) => gone(draft.bot) || draft.bots.some(gone));
        this.writeDrafts(house, { ...drafts, drafts: drafts.drafts.filter((draft) => !out.includes(draft)), ledger: drafts.ledger.filter((each) => !ledgered(each)) });
        return out;
      }
      return [];
    });
    for (const draft of dropped) this.closeCard(draft.id);
    // A draft of another bot's based on a routine whose revision moved just now is stale: it goes too.
    this.voidStale(house);
  }

  /** A workspace removed: both its records go (one made again under its name starts with none). */
  forget(house: string): void {
    this.closeCards(house);
    this.deps.store.delete(routinesKey(house));
    this.deps.store.delete(routineDraftsKey(house));
  }

  /**
   * The records brought in line with a config as written (`houses`): those of a workspace no longer there go, and so do
   * those kept for an earlier workspace of the name (its revision moved). Run on every config write and reload, and by
   * a CLI edit made with Household stopped.
   */
  follow(houses: readonly Pick<House, "name">[]): void {
    for (const prefix of [ROUTINES_PREFIX, ROUTINE_DRAFTS_PREFIX]) {
      for (const key of this.deps.store.keysWithPrefix(prefix)) {
        const name = key.slice(prefix.length);
        if (!houses.some((house) => house.name === name)) { this.forget(name); continue; }
        try {
          const kept = JSON.parse(this.deps.store.get(key) ?? "null") as { workspace?: unknown } | null;
          if (kept && typeof kept.workspace === "string" && kept.workspace !== this.deps.workspace(name)) { this.closeCards(name); this.deps.store.delete(key); }
        } catch { /* unreadable: left as it is, offering nothing */ }
      }
    }
  }

  // ---- Drafts ----

  /** The workspace's pending drafts. */
  drafts(house: string): RoutineDraft[] { return this.readDrafts(house)?.drafts ?? []; }
  draft(house: string, id: string): RoutineDraft | undefined { return this.drafts(house).find((each) => each.id === id); }

  /** The routine a bot may use, by its id (`forCaller`'s rules). */
  private forCallerById(c: PetIdentity, id: string): Routine | undefined {
    const live = this.deps.incarnation(c.house, c.pet);
    if (live === undefined || (c.incarnation !== undefined && c.incarnation !== live)) return undefined;
    return this.entries(c.house).find((each) => each.id === id && each.bots.some((m) => m.name === c.pet && m.incarnation === live));
  }

  /**
   * Who a draft would list, as the owner reads it, against the routine it changes (`base`), by incarnation: each one
   * kept as listed, added, a new bot under a name listed before (`returning`), or one listed before and replaced since,
   * kept off (`off`); and those it takes off.
   */
  private membership(house: string, bots: readonly RoutineMember[], base?: Routine): { members: { name: string; state: "kept" | "added" | "returning" | "off" | "disabled" }[]; removed: string[] } {
    const now = (m: RoutineMember) => { const state = this.memberState(house, m); return state === "current" ? "kept" as const : state === "disabled" ? "disabled" as const : "off" as const; };
    const members = bots.map((m) => {
      const before = base?.bots.find((each) => each.name === m.name);
      const state = before?.incarnation === m.incarnation ? now(m) : before ? "returning" as const : base ? "added" as const : now(m);
      return { name: m.name, state };
    });
    const removed = (base?.bots ?? []).filter((m) => !bots.some((each) => each.name === m.name)).map((m) => m.name);
    return { members, removed };
  }

  /** What a draft proposes, as the owner's views show it: every field, the routine it would change as it is now, and who it would list. */
  draftView(house: string, draft: RoutineDraft) {
    const base = "id" in draft.target ? this.entries(house).find((each) => each.id === (draft.target as { id: string }).id) : undefined;
    const { members, removed } = this.membership(house, draft.bots, base);
    return { id: draft.id, bot: draft.bot.name, at: new Date(draft.at).toISOString(), ...draft.form, bots: draft.bots.map((each) => each.name), members, removed, ...(draft.from ? { from: draft.from } : {}), ...(draft.copied?.length ? { copied: draft.copied } : {}),
      ...(base ? { current: this.view(house, base) } : {}),
      target: "id" in draft.target ? { id: draft.target.id, name: base?.name ?? null, revision: draft.target.revision, stale: !base || base.revision !== draft.target.revision } : { new: draft.target.absent, stale: this.entries(house).some((each) => each.name === (draft.target as { absent: string }).absent) } };
  }

  /**
   * A bot proposes a routine (`routine_draft`): `edit` names one it is listed on by the id and revision it read (checked
   * again here, before anything of it is read: a routine changed or made again meanwhile refuses the draft), else a new
   * one under the form's name. Its bots: those it names, each bound now; none named, the routine's as they are kept
   * (their incarnations, a replaced one staying off), or the proposing bot for a new one. Each proposal gets a new id and
   * its own Save card, in the bot's private place only. A newer draft of the same bot for the same routine replaces its
   * older one (that card closed). Returns its id, and whether its card is up (`shown`, settled within `cardWaitMs`):
   * the bot is never told a card waits when it does not.
   */
  propose(c: PetIdentity, input: { form: RoutineFields; edit?: { id: string; revision: number }; bots?: readonly string[]; from?: string; copied?: string[] }): { draft: string; shown: Promise<CardShown> } {
    const live = this.deps.incarnation(c.house, c.pet);
    if (live === undefined || (c.incarnation !== undefined && c.incarnation !== live)) throw new HouseholdError("Only an enabled bot may propose a routine");
    const me: RoutineMember = { name: c.pet, incarnation: live };
    let target: RoutineDraft["target"];
    let base: Routine | undefined;
    if (input.edit !== undefined) {
      base = this.forCallerById(c, input.edit.id);
      if (!base) throw new HouseholdError("no routine by that name that you may use");
      if (base.revision !== input.edit.revision) throw new HouseholdError(`routine ${base.name} changed while you proposed this (revision ${base.revision} now): read it again (scouts) and propose again`);
      target = { id: base.id, revision: base.revision };
    } else {
      // Only a routine this bot may use is named back to it; whether any other exists is none of its business (a draft
      // for a name taken already is shown to the owner as such, and saving it is refused).
      const mine = this.forCaller(c, input.form.name);
      if (mine) throw new HouseholdError(`you may use a routine named ${input.form.name} already: propose a change to it with routine: "${input.form.name}"`);
      target = { absent: input.form.name };
    }
    const named = input.bots?.map((name) => { const incarnation = this.deps.incarnation(c.house, name); if (incarnation === undefined) throw new HouseholdError(`bots: ${name} is no enabled bot of this workspace`); return { name, incarnation }; });
    const bots = named ?? (base ? base.bots.map((m) => ({ ...m })) : [me]);
    const form = fieldsOf(input.form);
    const draft: RoutineDraft = { id: newId("rd"), bot: me, at: this.now(), target, form, bots, ...(input.from ? { from: input.from } : {}), ...(input.copied?.length ? { copied: [...input.copied] } : {}) };
    // The card is made now, whole: one too long to show in full refuses the draft, before anything is kept.
    const text = this.cardText(c.house, draft, base);
    const replaced = this.deps.store.transaction(() => {
      const drafts = this.editableDrafts(c.house);
      const now = this.now();
      const ledger = drafts.ledger.filter((each) => now - each.at < DRAFT_WINDOW_MS);
      if (ledger.filter((each) => each.bot === me.name && each.incarnation === me.incarnation).length >= DRAFTS_PER_BOT) throw new HouseholdError(`at most ${DRAFTS_PER_BOT} routine drafts in 10 minutes: wait, and ask your human`);
      const key = (each: RoutineDraft) => ("id" in each.target ? `id:${each.target.id}` : `new:${each.target.absent}`);
      const older = drafts.drafts.filter((each) => each.bot.name === me.name && each.bot.incarnation === me.incarnation && key(each) === key(draft));
      const rest = drafts.drafts.filter((each) => !older.includes(each));
      if (rest.length >= DRAFTS_PENDING_MAX) throw new HouseholdError(`workspace ${c.house} has ${DRAFTS_PENDING_MAX} routine drafts waiting for your human already`);
      this.writeDrafts(c.house, { ...drafts, drafts: [...rest, draft], ledger: [...ledger, { bot: me.name, incarnation: me.incarnation, at: now }].slice(-256) });
      return older;
    });
    for (const each of replaced) this.closeCard(each.id);
    return { draft: draft.id, shown: this.ask(c.house, draft, text) };
  }

  /**
   * The draft's Save card, posted in its bot's private place; Save and Decline act on the draft as it is then. Resolves
   * to whether it is up (`CardShown`): once it is posted, once it is not (its messenger refused it, nowhere to post it,
   * closed first), or `posting` after `cardWaitMs`.
   */
  private ask(house: string, draft: RoutineDraft, text: string): Promise<CardShown> {
    if (!this.deps.card) return Promise.resolve("not-up");
    const { promise, resolve } = Promise.withResolvers<CardShown>();
    const timer = setTimeout(() => resolve("posting"), this.deps.cardWaitMs ?? CARD_WAIT_MS);
    timer.unref?.();
    const settle = (shown: CardShown) => { clearTimeout(timer); resolve(shown); };
    const control = new AbortController();
    this.cards.set(draft.id, { house, control });
    const card: OwnerCard<DraftState> = {
      text, format: "html", start: { kind: "pending" },
      view: (state) => state.kind === "pending" ? { choices: [["Save"], ["Decline"]] }
        : { text: `${text}\n\n<b>${html(state.kind === "saved" ? `Saved: routine ${state.name}, revision ${state.revision}.` : state.kind === "declined" ? "Declined. Nothing was saved." : `Not saved: ${state.why}`)}</b>`, outcome: state.kind, said: true },
      press: (state) => state,
      act: async (state, index) => {
        if (state.kind !== "pending") return state;
        // This card's own press: what it does (save, decline) never closes it as withdrawn; its outcome is shown instead.
        if (this.cards.get(draft.id)?.control === control) this.cards.delete(draft.id);
        if (index !== 0) { try { this.decline(house, draft.id); } catch (error) { return { kind: "refused", why: error instanceof Error ? error.message : "it could not be declined" }; } return { kind: "declined" }; }
        try { const saved = this.save(house, draft.id); return { kind: "saved", name: saved.name, revision: saved.revision }; }
        catch (error) { return { kind: "refused", why: error instanceof HouseholdError ? error.message : "it could not be saved" }; }
      },
      cancelledText: () => `${text}\n\n<b>Withdrawn: this proposal was replaced, saved or declined elsewhere, or is no longer valid. Nothing was saved from this card.</b>`,
      // Up only while this card is still the draft's own, and only once the chat is done with the post: a card closed
      // (replaced, saved, declined) as it landed, or one its channel lost right after, is not up (GPT F1 review).
      posted: () => queueMicrotask(() => { if (!control.signal.aborted && this.cards.get(draft.id)?.control === control) settle("up"); }),
      // A lost answer is not a refusal: the card may be there (`uncertain`), never said to be missing.
      unposted: (why) => settle(why.problem === "uncertain" ? "uncertain" : "not-up"),
    };
    void this.deps.card(house, draft.bot.name, card, control.signal)
      .catch(() => this.deps.log(`routines ${house}: the Save card of draft ${draft.id} could not be shown`))
      // Ended before it was up (closed, refused): not up. Once it was, this changes nothing.
      .finally(() => { settle("not-up"); if (this.cards.get(draft.id)?.control === control) this.cards.delete(draft.id); });
    return promise;
  }
  private closeCard(id: string): void { const card = this.cards.get(id); if (card) { this.cards.delete(id); card.control.abort(); } }
  /** Every Save card of workspace `house` still up closes (the workspace went, or was made again): never read through its records. */
  private closeCards(house: string): void { for (const [id, card] of [...this.cards]) if (card.house === house) this.closeCard(id); }

  /**
   * What a bot is told of its draft's end. A draft for a new name says nothing of why (a routine it may not use may hold
   * that name: an unlisted bot learns nothing of it); one for a routine it is listed on says why.
   */
  private tellBot(house: string, draft: RoutineDraft, what: "not saved" | "withdrawn", why: string, unsaid = false): void {
    const reason = "id" in draft.target && !unsaid ? `: ${why}` : "";
    this.deps.tell?.(house, draft.bot, `Household: your routine proposal for ${draft.form.name} was ${what}${reason}. This is an internal notice, not a message from your human.`);
  }

  /**
   * The owner saves draft `id` (its card's Save, the API, the CLI): bound to that pending draft, its target routine by
   * id at the revision it was based on (or the name still free), and its bots (each as the routine keeps it, or still the
   * incarnation it named); compared and consumed in one transaction with the routine's write. A draft that no longer
   * holds is dropped, its bot told, and nothing is saved.
   */
  save(house: string, id: string): Routine {
    const outcome = this.deps.store.transaction((): { routine: Routine; draft: RoutineDraft } | { refused: string; draft?: RoutineDraft; unsaid?: boolean } => {
      const drafts = this.editableDrafts(house);
      const draft = drafts.drafts.find((each) => each.id === id);
      if (!draft) return { refused: "this proposal is no longer pending (saved, declined, replaced or withdrawn)" };
      // `unsaid`: a reason that would tell the bot of a routine it may not use (its name taken): the bot hears none.
      const drop = (why: string, unsaid = false) => { this.writeDrafts(house, { ...drafts, drafts: drafts.drafts.filter((each) => each !== draft) }); return { refused: why, draft, ...(unsaid ? { unsaid } : {}) }; };
      const routines = this.editable(house);
      const base = "id" in draft.target ? routines.find((each) => each.id === (draft.target as { id: string }).id) : undefined;
      // A bot it names is still the one it named; one it keeps from the routine is as the routine keeps it (a replaced
      // one stays listed as it was, off, until the owner lists it again).
      const kept = (m: RoutineMember) => !!base?.bots.some((each) => each.name === m.name && each.incarnation === m.incarnation);
      if (!this.current(house, draft.bot) || draft.bots.some((m) => !kept(m) && !this.current(house, m))) return drop("a bot it lists (or the bot that proposed it) was deleted or replaced since");
      const now = this.now();
      let next: Routine[];
      let routine: Routine;
      if ("id" in draft.target) {
        const at = draft.target;
        if (!base) return drop("the routine it would change was deleted since");
        if (base.revision !== at.revision) return drop(`routine ${base.name} changed since it was proposed (revision ${base.revision} now): ask for a new proposal`);
        if (draft.form.name !== base.name && routines.some((each) => each.name === draft.form.name)) return drop(`a routine named ${draft.form.name} exists already`, true);
        routine = { ...fieldsOf(draft.form), id: base.id, revision: base.revision + 1, bots: draft.bots, createdAt: base.createdAt, updatedAt: now };
        next = routines.map((each) => (each === base ? routine : each));
      } else {
        if (routines.some((each) => each.name === draft.form.name)) return drop(`a routine named ${draft.form.name} exists already`);
        if (routines.length >= ROUTINES_MAX) return drop(`workspace ${house} has ${ROUTINES_MAX} routines already`);
        routine = { ...fieldsOf(draft.form), id: newId("rt"), revision: 1, bots: draft.bots, createdAt: now, updatedAt: now };
        next = [...routines, routine];
      }
      this.write(house, next);
      this.writeDrafts(house, { ...drafts, drafts: drafts.drafts.filter((each) => each !== draft) });
      return { routine, draft };
    });
    if (outcome.draft) this.closeCard(id);
    if ("refused" in outcome) {
      if (outcome.draft) this.tellBot(house, outcome.draft, "not saved", outcome.refused, outcome.unsaid);
      throw new HouseholdError(`Not saved: ${outcome.refused}`);
    }
    this.deps.tell?.(house, outcome.draft.bot, `Household: your human saved routine ${outcome.routine.name} (revision ${outcome.routine.revision}). Use it with routine_run. This is an internal notice, not a message from your human.`);
    // Other drafts based on what it changed are stale now: they go.
    this.voidStale(house);
    return outcome.routine;
  }

  /** The owner declines draft `id`: it goes, its bot told. */
  decline(house: string, id: string): void {
    const draft = this.deps.store.transaction(() => {
      const drafts = this.editableDrafts(house);
      const found = drafts.drafts.find((each) => each.id === id);
      if (!found) throw new HouseholdError("this proposal is no longer pending (saved, declined, replaced or withdrawn)");
      this.writeDrafts(house, { ...drafts, drafts: drafts.drafts.filter((each) => each !== found) });
      return found;
    });
    this.closeCard(id);
    this.deps.tell?.(house, draft.bot, `Household: your human declined your routine proposal for ${draft.form.name}. Nothing was saved. This is an internal notice, not a message from your human.`);
  }

  /** Drafts `matches` picks go, their cards closed and their bots told (`tellBot`). */
  private voidDrafts(house: string, matches: (draft: RoutineDraft) => boolean, why: string): void {
    const drafts = this.readDrafts(house);
    const gone = drafts?.drafts.filter(matches) ?? [];
    if (!drafts || !gone.length) return;
    this.writeDrafts(house, { ...drafts, drafts: drafts.drafts.filter((each) => !gone.includes(each)) });
    for (const draft of gone) { this.closeCard(draft.id); this.tellBot(house, draft, "withdrawn", why); }
  }
  /** Drafts whose target changed since (its revision moved, it went, or the name they would take is taken): they go. */
  private voidStale(house: string): void {
    const routines = this.read(house);
    if (!routines) return;
    this.voidDrafts(house, (draft) => "id" in draft.target
      ? !routines.some((each) => each.id === (draft.target as { id: string }).id && each.revision === (draft.target as { revision: number }).revision)
      : routines.some((each) => each.name === (draft.target as { absent: string }).absent), "the routine it was based on changed since");
  }

  /**
   * A Save card's text (HTML): the exact target, every proposed field (escaped), which of them were copied from a run,
   * who it would list against who is listed now (by incarnation: kept, added, a new bot under a listed name, replaced
   * and kept off, taken off) and, for an edit, what each changed field is now. Made whole, with room for a channel's
   * reference, or refused (D-50).
   */
  private cardText(house: string, draft: RoutineDraft, base?: Routine): string {
    // A bot as the owner tells it apart: its title, and its name when that differs (two bots may share a title).
    const title = (pet: string) => { const shown = this.deps.title?.(house, pet) ?? pet; return html(shown === pet ? pet : `${shown} (${pet})`); };
    const f = draft.form;
    const copied = new Set(draft.copied ?? []);
    const mark = (field: string) => (copied.has(field) ? " (copied from the run)" : "");
    const was = base ? fieldsOf(base) : undefined;
    const changed = (field: keyof RoutineFields) => !!was && JSON.stringify(was[field] ?? null) !== JSON.stringify(f[field] ?? null);
    const now = (field: keyof RoutineFields, words: string) => (changed(field) ? ` · <i>changed; now:</i> ${words}` : "");
    const slots = (params: RoutineFields["params"]) => Object.entries(params).map(([name, slot]) => `${html(name)}: ${html(slotWords(slot))}`).join(" · ") || "none";
    const size = (s: RoutineFields["size"]) => (s && (s.cpus || s.memoryMiB) ? [s.cpus && `${s.cpus} vCPU`, s.memoryMiB && `${s.memoryMiB} MiB`].filter(Boolean).join(" · ") : "the workspace's default");
    const where = (r: RoutineFields) => (r.placement === "same" ? "in your private chat with the bot that starts it" : "in its own thread there");
    const result = (r: RoutineFields) => (r.report === "pet" ? "to you; the bot gets what you pass" : "to you only");
    const { members, removed } = this.membership(house, draft.bots, base);
    const stateWords = { kept: "", added: " (added)", returning: " (a new bot under a name listed before)", off: " (replaced since: stays off until you list it again)", disabled: " (turned off for now)" } as const;
    const taken = !base && this.entries(house).some((each) => each.name === f.name);
    const facts = [
      `Name: <code>${html(f.name)}</code>${was && changed("name") ? ` · <i>changed; now:</i> <code>${html(was.name)}</code>` : ""}${taken ? " · ⚠️ a routine with this name exists: saving this is refused" : ""}`,
      `Title: ${html(`${f.emoji ? `${f.emoji} ` : ""}${f.title}`)}${changed("title") || changed("emoji") ? ` · <i>changed; now:</i> ${html(`${was?.emoji ? `${was.emoji} ` : ""}${was?.title ?? ""}`)}` : ""}`,
      `Purpose: ${html(f.purpose)}${now("purpose", html(was?.purpose ?? ""))}`,
      `Blanks: ${slots(f.params)}${now("params", was ? slots(was.params) : "")}`,
      `🌐 Network: ${html(routineNetworkWords(f.network))}${mark("network")}${now("network", was ? html(routineNetworkWords(was.network)) : "")}`,
      `🔑 Secrets: ${f.secrets.length ? f.secrets.map((name) => `<code>${html(name)}</code>`).join(", ") : "none"}${mark("secrets")}${now("secrets", was ? was.secrets.map(html).join(", ") || "none" : "")}`,
      `Works: privately, ${where(f)}${mark("placement")}${now("placement", was ? where(was) : "")}`,
      `Reports: ${result(f)}${mark("report")}${now("report", was ? result(was) : "")}`,
      `Size: ${size(f.size)}${mark("size")}${now("size", size(was?.size))}`,
      `Who may use it: ${members.map((m) => `${title(m.name)}${stateWords[m.state]}`).join(", ") || "no bot"}${removed.length ? ` · <i>taken off:</i> ${removed.map(title).join(", ")}` : ""}`,
    ];
    // The title is bold: the routine's name as plain words there (code inside bold is refused by Telegram: QA F1).
    const heading = base ? `${title(draft.bot.name)} wants to change routine ${html(base.name)} (revision ${base.revision})` : `${title(draft.bot.name)} wants to save a new routine`;
    const note = [
      ...(was && changed("task") ? [`The task now:\n<blockquote>${html(was.task)}</blockquote>`] : []),
      `${draft.from ? `Based on scout run ${html(draft.from)}. ` : ""}Every run a bot starts from it still shows you its full Run card, privately.`,
    ].join("\n\n");
    const text = cardText({ title: heading, quote: { label: base && changed("task") ? "Task (proposed)" : "Task", text: f.task }, cut: false, facts, note });
    if (!showsWithReference(text)) throw new HouseholdError(TOO_LONG_TO_REVIEW);
    return text;
  }
}

/** What a bot is told of its proposal's Save card: up, on its way, or not shown (then where its human finds the proposal). */
const DRAFT_SAID: Record<CardShown, string> = {
  up: "Your human has a Save card for it; you are told when they save or decline it.",
  posting: "Household is still posting your human a Save card for it. If it does not arrive, the proposal waits for them in Household's admin, Scouts → Proposed by bots. You are told when they save or decline it.",
  uncertain: "Household posted your human a Save card for it but could not confirm it arrived. Either way the proposal waits for them in Household's admin, Scouts → Proposed by bots (or house routine drafts). You are told when they save or decline it.",
  "not-up": "Household could not show your human a Save card for it in the chat. The proposal is kept: tell your human it waits for them in Household's admin, Scouts → Proposed by bots (or house routine drafts). You are told when they save or decline it.",
};

/** What `routine_draft` takes besides its target (`routine`), source (`from`) and bots: a routine's fields. */
const DRAFT_FIELDS = ["name", "title", "emoji", "purpose", "task", "params", "network", "secrets", "report", "placement", "cpus", "memoryMiB"];

/**
 * A bot's tools for routines (the workspace's scouts feature switches them on, as the scout tools): start one on its
 * full Run card, and propose one for the owner's Save.
 */
export function routineTools(scouts: Pick<Scouts, "routineRun" | "draftSource">, routines: Routines): McpTool<PetIdentity>[] {
  const str = { type: "string" };
  const make = (name: string, description: string, properties: Record<string, unknown>, required: string[], call: (c: PetIdentity, a: Record<string, unknown>) => unknown): McpTool<PetIdentity> =>
    ({ name, description, inputSchema: { type: "object", additionalProperties: false, properties, required }, call: async (c, a) => JSON.stringify(await call(c, a)) });
  return [
    make("routine_run", "Start one of your human's saved routines (the scouts tool lists those you may use, with their slots). Household fills your params into its task and asks exactly as scout_spawn would: your human sees the full Run card, with the routine named on top, privately. A routine's scout works and reports only in your private chat with your human (or the web chat), never in a group. params: a value for each slot ({date: \"2027-01-05\"}). values, report and placement as scout_spawn takes them.",
      { routine: str, params: { type: "object" }, values: { type: "object", additionalProperties: { type: "string" } }, report: { type: "string", enum: ["pet", "owner"] }, placement: { type: "string", enum: ["same", "thread"] } },
      ["routine"], (c, a) => scouts.routineRun(c, a)),
    make("routine_draft", "Propose a routine (a saved scout brief) for your human to save, or a change to one you may use (routine: its name). Your human gets a Save card, privately; nothing is saved until they press Save. from: a run of yours that is done with success, whose network, secrets, report, placement and size are the defaults. task: the brief with {slot} where each run's value goes (at most 10 lines, 1000 characters besides slots); params: each slot's type and domain: {type: \"choice\", values: [...]}, {type: \"number\", min, max, decimals}, {type: \"date\", from, to} (days from today), {type: \"yesno\"}, {type: \"text\", maxLength}. bots: who may use it (left out: as the routine lists them now, or you for a new one). Returns the draft's id.",
      { routine: str, from: str, name: str, title: str, emoji: str, purpose: str, task: str, params: { type: "object" }, network: { anyOf: [{ type: "string", enum: ["open"] }, { type: "array", items: str, maxItems: 32 }] }, secrets: { type: "array", items: str }, report: { type: "string", enum: ["pet", "owner"] }, placement: { type: "string", enum: ["same", "thread"] }, cpus: { type: "integer", minimum: 1 }, memoryMiB: { type: "integer", minimum: 512, multipleOf: 128 }, bots: { type: "array", items: str } },
      [], async (c, a) => {
        // The routine it would change, first: only one the caller is listed on, checked before anything of it is read.
        // Its id and revision go with the draft: one changed while the run below is looked up refuses it.
        const base = a.routine === undefined ? undefined : routines.forCaller(c, a.routine);
        if (a.routine !== undefined && !base) throw new HouseholdError(`no routine named ${typeof a.routine === "string" ? a.routine : "that"} that you may use`);
        const source = a.from === undefined ? undefined : await scouts.draftSource(c, a.from);
        const given = Object.fromEntries(DRAFT_FIELDS.filter((field) => a[field] !== undefined).map((field) => [field, a[field]]));
        const copied: string[] = [];
        const fromRun: Record<string, unknown> = {};
        if (source) {
          for (const [field, value] of [["network", source.network], ["secrets", source.secrets], ["report", source.report], ["placement", source.placement]] as const) if (given[field] === undefined && value !== undefined) { fromRun[field] = value; copied.push(field); }
          if (given.cpus === undefined && given.memoryMiB === undefined) { fromRun.size = source.size; copied.push("size"); }
          if (given.network === undefined && source.network === undefined) throw new HouseholdError("network: that run's network can't be a routine's (every port, or none recorded): name one");
        }
        const size = given.cpus !== undefined || given.memoryMiB !== undefined ? { size: { ...(given.cpus !== undefined ? { cpus: given.cpus } : {}), ...(given.memoryMiB !== undefined ? { memoryMiB: given.memoryMiB } : {}) } } : {};
        const { cpus: _cpus, memoryMiB: _memory, ...rest } = given;
        const form = parseRoutineForm({ ...(base ? fieldsOf(base) : {}), ...fromRun, ...rest, ...size, ...(a.bots !== undefined ? { bots: a.bots } : {}) });
        const { bots, ...fields } = form;
        const { draft, shown } = routines.propose(c, { form: fields, ...(base ? { edit: { id: base.id, revision: base.revision } } : {}), ...(bots ? { bots } : {}), ...(typeof a.from === "string" ? { from: a.from } : {}), copied });
        // Told only what is so: a card up, one still on its way, one maybe there, or none (the proposal waits in the admin
        // all the same); and never that it waits once this very proposal is no longer pending (replaced, saved, declined).
        const card = await shown;
        if (!routines.draft(c.house, draft)) return { draft, status: "closed", said: "This proposal is no longer waiting: it was replaced by a newer one of yours, or saved, declined or withdrawn already." };
        return { draft, status: "waiting_owner", said: DRAFT_SAID[card], ...(source?.left ? { note: `${source.left} secret${source.left === 1 ? "" : "s"} of that run ${source.left === 1 ? "is" : "are"} not available to scouts now and ${source.left === 1 ? "was" : "were"} left out` } : {}) };
      }),
  ];
}
