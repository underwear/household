import { createHash } from "node:crypto";
import { liveBots, type BoundPet } from "../core/connector-bindings";
import { bindingFieldsFailClosed, failClosedEntry, legacyConnectorKey, readConnectorList, type AdoptedBinding, type FailClosedShape } from "../core/connector-lists";
import type { ConnectorWritePolicy } from "../core/connector-write-policy";
import { roleOf } from "../core/agent-profile";
import { HouseholdError } from "../core/errors";
import { PET_NAME_PATTERN } from "../core/names";
import type { ConnectorBindingStore, PendingForget, StoredBinding } from "../infra/connector-binding-store";
import type { KeyValueStore } from "../infra/sqlite-store";

/*
 * Household's own record of which bots use each connection, and how (p4-design.md D6, §3.2, §7.3): the one place every
 * connector kind reads a connection's bots and access from. Each bot is kept with the incarnation it had when chosen,
 * and only that incarnation is bound: a bot deleted and made again under its name never inherits. Its records (owner
 * `connector-host`) unreadable, or not taken in yet at this start, it answers fail-closed: no bot, read only.
 *
 * The connector lists Household 0.21 and older keep (`house.connectors.<kind>.v1`) still hold each connection, its bots
 * and access fail-closed with the mark. At every start, before any connector runs, an entry whose binding fields are
 * anything else is the owner's latest choice in an older Household (a downgrade, edits there, an upgrade again): it is
 * taken in, stamped with today's incarnations, and fail-closed again; a connection gone from its list loses its binding.
 * So access is never wider than the owner's latest choice, in either direction. While a downgrade to a pre-0.22
 * Household is supported, every kind's connections stay in its legacy list: a kind that moved them elsewhere would read
 * here as "every connection gone". Re-adoption, the write guard and the mark retire together, by an appended
 * `connector-host` step, in the release that ends that support.
 */

/** Where re-adoption keeps, verbatim and by kind, a list it could not read (catalogue entry `kept`). */
export const UNREADABLE_CONNECTORS_KEY = "connectors.unreadable.v1";

/** Agents' incarnations, as stamping reads them. */
export interface BindingIncarnations {
  /** The name's live incarnation. */
  current(house: string, name: string): string | undefined;
  /** The name's dormant one (a bot from before incarnations, out of the config). */
  dormant(house: string, name: string): string | undefined;
  /** A live bot incarnation made now for a configured bot that has none (as placement would make it). */
  ensure(house: string, name: string): string | undefined;
}

/** An owner's choice of a connection's bots and access, as a kind hands it over. */
export interface BindingChoice {
  account: string;
  accountId?: string;
  /** The names, each checked by the kind already (a bot it may bind, or one bound already). */
  names: readonly string[];
  writePolicy: ConnectorWritePolicy;
  /** The kind's own binding fields beyond its policy (Mail's), when it has any. */
  fields?: Record<string, unknown>;
  /** The connection this one replaces (a reconnect): its bots keep the incarnations they were bound as. */
  from?: string;
}

/** A workspace as Household is configured with it now: its bots by name. */
export interface ConfiguredHouse { name: string; pets: readonly { name: string; scout?: unknown; sideworker?: unknown }[] }

/** What a start's re-adoption did, for the log and doctor. */
export interface AdoptionReport {
  /** Each binding taken in from an older Household's choice. */
  adopted: { provider: string; house: string; connection: string; account: string }[];
  /** Each binding dropped: its connection gone from its list (disconnected there). */
  removed: { provider: string; house: string; connection: string }[];
  /** Each list that could not be read: nothing of its kind changed. */
  unreadable: { provider: string; why: string }[];
  /** Each bot an older Household bound that was left out: no incarnation of its name could be had (§7.3). */
  left: { provider: string; house: string; connection: string; account: string; name: string }[];
}

/** How each kind's list is read and closed again (the registry's `LEGACY_CONNECTOR_LISTS` and `…_ADOPTION`). */
export interface LegacyLists {
  shapes: ReadonlyMap<string, FailClosedShape>;
  adopted: ReadonlyMap<string, (entry: Readonly<Record<string, unknown>>) => AdoptedBinding>;
  /**
   * The field of a kind's entry every save of it renews (Mail's `revision`), by kind: kept in the binding's `fields`,
   * so an older Household's save that left the fail-closed values as they showed reads as a choice too (no bots, read
   * only). A kind without one can't tell such a save from no save: the records hold (p4-design.md §7.3).
   */
  revisions?: ReadonlyMap<string, string>;
}

/** Why a bindings' change is refused now: its records can't be read, or were not taken in yet. */
export const BINDINGS_UNAVAILABLE = "Household's connector records can't be read now, so no bot can use any connector (house doctor says why); nothing was changed";

/**
 * `BINDINGS_UNAVAILABLE`, thrown: the records' trouble, which doctor reports once, never a connector's own. A connector
 * that meets it keeps working (its tools listed, each call answering these words), and is not marked not working.
 */
export class BindingsUnavailable extends HouseholdError {
  constructor() { super(BINDINGS_UNAVAILABLE); }
}

/** An in-memory store of the records: for a connector made alone (tests), and nothing else. */
export class MemoryConnectorBindingStore implements ConnectorBindingStore {
  private readonly rows = new Map<string, StoredBinding>();
  private readonly forgets = new Map<string, PendingForget>();
  private readonly key = (provider: string, house: string, connection: string) => JSON.stringify([provider, house, connection]);
  readable() { return true; }
  list(provider?: string) { return [...this.rows.values()].filter((row) => provider === undefined || row.provider === provider).map((row) => structuredClone(row)); }
  get(provider: string, house: string, connection: string) { const row = this.rows.get(this.key(provider, house, connection)); return row && structuredClone(row); }
  put(binding: StoredBinding) { this.rows.set(this.key(binding.provider, binding.house, binding.connection), structuredClone(binding)); }
  delete(provider: string, house: string, connection: string) { this.rows.delete(this.key(provider, house, connection)); }
  pending(provider?: string) { return [...this.forgets.values()].filter((row) => provider === undefined || row.provider === provider); }
  addPending(row: PendingForget) { const key = this.key(row.provider, row.house, row.connection); if (!this.forgets.has(key)) this.forgets.set(key, { ...row }); }
  deletePending(provider: string, house: string, connection: string) { this.forgets.delete(this.key(provider, house, connection)); }
  atomically<T>(work: () => T): T {
    const rows = new Map(this.rows), forgets = new Map(this.forgets);
    try { return work(); } catch (error) {
      this.rows.clear(); for (const [key, row] of rows) this.rows.set(key, row);
      this.forgets.clear(); for (const [key, row] of forgets) this.forgets.set(key, row);
      throw error;
    }
  }
}

/**
 * The revision of a connection's bots and access as a page or command was shown them (`ConnectorAccount.accessRevision`),
 * and of the account they were shown for (`account`: which one it is; another under the same id is another revision):
 * a save of them gives it back, and is refused once any of it changed since (a bot taken off it elsewhere never given
 * it back by an older view, nor a bot given another account than the one shown). Of the kind, workspace and connection
 * too. `more`: what else the kind's save replaces or binds to (Mail's other grants, its servers' logins, its record's
 * own revision). A digest, never a key's HMAC: nothing secret goes in, and it holds across a restart.
 */
export function accessRevision(kind: string, house: string, account: { id: string; account?: string; bots: readonly string[]; access: ConnectorWritePolicy }, more: unknown = null): string {
  return createHash("sha256").update(JSON.stringify([kind, house, account.id, account.account ?? null, [...account.bots].sort(), account.access, more])).digest("hex").slice(0, 16);
}

/** The words a save over a connection's bots or access changed since says (`accessRevision`). */
export const ACCESS_CHANGED = "This connection's bots or access changed since you looked (another change, or a bot removed): nothing was saved. Look at it again, then make your change.";

export class ConnectorBindings {
  /** Whether this start took the older Households' choices in (`adopt`): until then it answers fail-closed. */
  private adopted: boolean;
  /** Why the last re-adoption failed, while it has not succeeded since. */
  private failure: string | undefined;
  /** The workspaces as configured now: which names are configured bots (a bot with no incarnation yet gets one). */
  private houses: readonly ConfiguredHouse[] = [];
  /** The last re-adoption's report. */
  private report: AdoptionReport = { adopted: [], removed: [], unreadable: [], left: [] };
  private readonly now: () => number;

  /**
   * `store`: the records, none when they could not be opened (then every answer is fail-closed); `adopted`: whether
   * there is nothing to take in (a connector made alone); `now`: the clock its rows are stamped by.
   */
  /**
   * `legacy`: the older Households' lists and how each kind's is read: until this start took them in, a bot's deletion
   * takes its name off their entries too (`forget`), as their own `forgetBot` did.
   */
  constructor(private readonly store: ConnectorBindingStore | undefined, private readonly incarnations: BindingIncarnations, options: { adopted?: boolean; now?: () => number; legacy?: { kv: KeyValueStore; lists: LegacyLists } } = {}) {
    this.adopted = options.adopted === true;
    this.now = options.now ?? Date.now;
    this.legacy = options.legacy;
  }
  private readonly legacy: { kv: KeyValueStore; lists: LegacyLists } | undefined;

  /**
   * Records for a connector made alone (tests): in memory, nothing to take in, each name's incarnation `of` it; a name
   * `of` knows none for is never bound (fail-closed).
   */
  static alone(of: (house: string, name: string) => string | undefined): ConnectorBindings {
    return new ConnectorBindings(new MemoryConnectorBindingStore(), { current: of, dormant: () => undefined, ensure: of }, { adopted: true });
  }

  /** Whether its records can be read and were taken in at this start: else no bot is bound, and access is read only. */
  usable(): boolean {
    return this.adopted && this.store !== undefined && this.readable();
  }

  private readable(): boolean {
    try { return this.store?.readable() === true; } catch { return false; }
  }

  /** Why it answers fail-closed now, in the owner's words; undefined while it doesn't. */
  trouble(): string | undefined {
    if (!this.store || !this.readable()) return "Household's connector records can't be read: no bot can use any connector";
    if (this.failure !== undefined) return `Household could not take in the connectors' bots chosen in an older Household (${this.failure}): no bot can use any connector until it does (it tries again at each reload)`;
    if (!this.adopted) return "Household has not read the connectors' bots yet: no bot can use any connector until it has";
    return undefined;
  }

  /** The last re-adoption's report (what it took in, dropped, and could not read). */
  lastAdoption(): AdoptionReport { return this.report; }

  /** A connection's binding as kept; none while it answers fail-closed. */
  binding(provider: string, house: string, connection: string): StoredBinding | undefined {
    if (!this.usable()) return undefined;
    try { return this.store!.get(provider, house, connection); } catch { return undefined; }
  }

  /**
   * The names bound to a connection that are still the bots chosen: each at its live incarnation now (`liveBots`). What
   * every call and claim is checked against; none while it answers fail-closed.
   */
  bots(provider: string, house: string, connection: string): string[] {
    const binding = this.binding(provider, house, connection);
    return binding ? liveBots(binding.pets, (name) => this.incarnations.current(house, name)) : [];
  }

  /** Every binding of `provider`'s connections in workspace `house`; none while it answers fail-closed. */
  connectionsOf(provider: string, house: string): StoredBinding[] {
    if (!this.usable()) return [];
    try { return this.store!.list(provider).filter((row) => row.house === house); } catch { return []; }
  }

  /** A connection's write policy: read only for one with no binding, or while it answers fail-closed. */
  policy(provider: string, house: string, connection: string): ConnectorWritePolicy {
    return this.binding(provider, house, connection)?.writePolicy ?? "disabled";
  }

  /** A connection's own binding fields beyond its policy (Mail's); none for one with no binding, or fail-closed. */
  fields(provider: string, house: string, connection: string): Readonly<Record<string, unknown>> | undefined {
    return this.binding(provider, house, connection)?.fields;
  }

  /**
   * Every name bound to any connection of the workspace of `provider`, whatever incarnation it was bound as: what a
   * deletion clears. Throws while its records can't be read (never taken for "none").
   */
  names(provider: string, house: string): string[] {
    if (!this.store || !this.readable()) throw new BindingsUnavailable();
    return [...new Set(this.store.list(provider).filter((row) => row.house === house).flatMap((row) => row.pets.map((pet) => pet.name)))];
  }

  /** The incarnation a name is bound as when chosen now: its live one; else one kept; else a configured bot's new one; else its dormant one. */
  /**
   * A name's incarnation for a binding: its live one; the one it was bound as; for a configured bot with none, a new one
   * (`ensure`: a defensive fallback — a start's reconcile has already given every configured bot one before the lists
   * are taken in, so in a running Household this is reached only by a bot the reconcile left without one); else its
   * dormant one. None: the name is left out.
   */
  private stamp(house: string, name: string, kept?: string): string | undefined {
    if (!PET_NAME_PATTERN.test(name)) return undefined;
    return this.incarnations.current(house, name) ?? kept ?? (this.configured(house, name) ? this.incarnations.ensure(house, name) : undefined) ?? this.incarnations.dormant(house, name);
  }

  private configured(house: string, name: string): boolean {
    return this.houses.some((each) => each.name === house && each.pets.some((pet) => pet.name === name && roleOf(pet) === "bot"));
  }

  /** `names` stamped (a name that can't be is dropped: fail-closed), each once; `kept`: incarnations a name was bound as. */
  private stamped(house: string, names: readonly string[], kept: readonly BoundPet[] = []): BoundPet[] {
    const pets: BoundPet[] = [];
    for (const name of new Set(names)) {
      const incarnation = this.stamp(house, name, kept.find((pet) => pet.name === name)?.incarnation);
      if (incarnation !== undefined) pets.push({ name, incarnation });
    }
    return pets;
  }

  /** Throws unless its records can be read and were taken in: a change made now would be taken from a stale record. */
  private writable(): ConnectorBindingStore {
    if (!this.usable()) throw new BindingsUnavailable();
    return this.store!;
  }

  /** The owner's choice for a connection (a flow's last step, an access edit), each bot stamped with its incarnation now. */
  choose(provider: string, house: string, connection: string, choice: BindingChoice): StoredBinding {
    const store = this.writable();
    const prior = store.get(provider, house, connection);
    const carried = choice.from === undefined ? undefined : store.get(provider, house, choice.from);
    const now = this.now();
    const binding: StoredBinding = {
      provider, house, connection, account: choice.account, ...(choice.accountId !== undefined ? { accountId: choice.accountId } : {}),
      pets: this.stamped(house, choice.names, [...(prior?.pets ?? []), ...(carried?.pets ?? [])]),
      writePolicy: choice.writePolicy, ...(choice.fields !== undefined ? { fields: { ...choice.fields } } : {}),
      createdAt: prior?.createdAt ?? now, updatedAt: now,
    };
    store.put(binding);
    return binding;
  }

  /** A connection's account renamed (its label); nothing else changes. */
  relabel(provider: string, house: string, connection: string, account: string): void {
    const store = this.writable();
    const prior = store.get(provider, house, connection);
    if (prior && prior.account !== account) store.put({ ...prior, account, updatedAt: this.now() });
  }

  /** A connection disconnected (or replaced): its binding goes. Always allowed while its records can be read: it only narrows. */
  remove(provider: string, house: string, connection: string): void {
    if (!this.store || !this.readable()) throw new BindingsUnavailable();
    this.store.delete(provider, house, connection);
  }

  /**
   * A deleted bot: no longer bound to any connection of its workspace of `provider`, whatever incarnation it was bound
   * as. Resolves to the connections it was bound to. Always allowed while its records can be read: it only narrows.
   */
  forget(provider: string, house: string, pet: string): string[] {
    if (!this.store || !this.readable()) {
      this.forgetInLists(provider, house, pet);
      throw new BindingsUnavailable();
    }
    const store = this.store;
    return store.atomically(() => {
      this.forgetInLists(provider, house, pet);
      const touched: string[] = [];
      for (const row of store.list(provider)) {
        if (row.house !== house || !row.pets.some((each) => each.name === pet)) continue;
        store.put({ ...row, pets: row.pets.filter((each) => each.name !== pet), updatedAt: this.now() });
        touched.push(row.connection);
      }
      return touched;
    });
  }

  /**
   * Until this start took the older Households' lists in: a deleted bot's name taken off every entry of `provider`'s
   * list that is still an older Household's choice (binding fields not fail-closed), as that Household's `forgetBot` did:
   * else re-adoption would bind a bot made again under the name. Only `pets` changes, in place (an entry left as exactly
   * the fail-closed shape gets no bots instead, so it still reads as a choice); it only narrows. Written as is: those
   * entries are the older Household's, not this one's (the write guard is for this one's own). A list that can't be read
   * then is left as it is (nothing can be told of it).
   */
  private forgetInLists(provider: string, house: string, pet: string): void {
    if (this.adopted || !this.legacy) return;
    const shape = this.legacy.lists.shapes.get(provider);
    const raw = shape && this.legacy.kv.get(legacyConnectorKey(provider));
    if (!shape || raw === undefined) return;
    const read = readConnectorList(raw);
    if ("unreadable" in read) return;
    let changed = false;
    const next = read.entries.map((entry) => {
      if (entry.house !== house || bindingFieldsFailClosed(shape, entry) || !Array.isArray(entry.pets) || !entry.pets.includes(pet)) return entry;
      changed = true;
      const narrowed = { ...entry, pets: (entry.pets as unknown[]).filter((name) => name !== pet) };
      // Left as exactly the fail-closed shape (the mark beside the name, read only), it would read as untouched and the
      // records would hold: no bots instead, a choice that only narrows.
      return bindingFieldsFailClosed(shape, narrowed) ? { ...narrowed, pets: [] } : narrowed;
    });
    if (changed) this.legacy.kv.set(legacyConnectorKey(provider), JSON.stringify(next));
  }

  /** `work` in one transaction with the records (a kind's list write and its binding together): all of it, or nothing. */
  atomically<T>(work: () => T): T {
    return this.store ? this.store.atomically(work) : work();
  }

  /** The kind's own binding fields of a connection merged with `fields` (a revision renewed): nothing else changes. */
  patchFields(provider: string, house: string, connection: string, fields: Readonly<Record<string, unknown>>): void {
    const store = this.writable();
    const prior = store.get(provider, house, connection);
    if (prior) store.put({ ...prior, fields: { ...prior.fields, ...fields }, updatedAt: this.now() });
  }

  /**
   * A reload: the workspaces as configured now (which bots are configured, for stamping), and the bindings of a removed
   * workspace's connections dropped. Of those, each whose kind does not run now (`running`: not offered, its plugin off)
   * is kept to forget once it does (`connector_pending`); a running kind forgets its own at this reload (each core kind's
   * `setHouses` does), so its rows kept from before go. Resolves to the connections dropped. Nothing while its records
   * can't be read.
   */
  follow(houses: readonly ConfiguredHouse[], running: (provider: string) => boolean = () => true): { provider: string; house: string; connection: string; pending: boolean }[] {
    this.houses = houses.map((house) => ({ name: house.name, pets: house.pets.map((pet) => ({ name: pet.name, ...(pet.scout ? { scout: pet.scout } : {}), ...(pet.sideworker ? { sideworker: pet.sideworker } : {}) })) }));
    if (!this.store || !this.readable()) return [];
    const store = this.store;
    return store.atomically(() => {
      const dropped: { provider: string; house: string; connection: string; pending: boolean }[] = [];
      for (const row of store.list()) {
        if (houses.some((house) => house.name === row.house)) continue;
        store.delete(row.provider, row.house, row.connection);
        const pending = !running(row.provider);
        if (pending) store.addPending({ provider: row.provider, house: row.house, connection: row.connection, createdAt: this.now() });
        dropped.push({ provider: row.provider, house: row.house, connection: row.connection, pending });
      }
      for (const row of store.pending()) if (running(row.provider)) store.deletePending(row.provider, row.house, row.connection);
      return dropped;
    });
  }

  /** A removed workspace's connections still to forget (of `provider`, when given): none while its records can't be read. */
  pendingForgets(provider?: string): PendingForget[] {
    if (!this.store || !this.readable()) return [];
    try { return this.store.pending(provider); } catch { return []; }
  }

  /** One of them forgotten (its plugin's `forget` ran, or the owner chose to go on without it). */
  forgotten(provider: string, house: string, connection: string): void {
    if (!this.store || !this.readable()) throw new BindingsUnavailable();
    this.store.deletePending(provider, house, connection);
  }

  /**
   * Re-adoption (p4-design.md §7.3), once a start, before any connector runs: each list's entries whose binding fields
   * are anything but fail-closed with the mark are the owner's latest choice in an older Household, taken in (each name
   * stamped now: live; a configured bot's new incarnation; a dormant one; else dropped) and fail-closed again; a
   * connection gone from its list loses its binding; a missing list loses every binding of its kind, when there are
   * any; a list that can't be read changes nothing (kept verbatim aside, and doctor says so). All in one transaction:
   * all of it, or nothing. Until it succeeds, every answer is fail-closed; it is tried again at the next reload.
   * Resolves to what it did; throws why it could not.
   */
  adopt(kv: KeyValueStore, lists: LegacyLists, houses: readonly ConfiguredHouse[]): AdoptionReport {
    return this.adoptFrom(kv, lists, houses);
  }

  private adoptFrom(kv: KeyValueStore, lists: LegacyLists, houses: readonly ConfiguredHouse[]): AdoptionReport {
    if (this.adopted) return this.report;
    this.follow(houses, () => true);
    if (!this.store || !this.readable()) {
      this.failure = undefined;
      throw new HouseholdError("Household's connector records can't be read: no bot can use any connector");
    }
    const store = this.store;
    try {
      const report = store.atomically(() => this.adoptAll(store, kv, lists));
      this.adopted = true;
      this.failure = undefined;
      this.report = report;
      return report;
    } catch (error) {
      this.failure = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private adoptAll(store: ConnectorBindingStore, kv: KeyValueStore, lists: LegacyLists): AdoptionReport {
    const report: AdoptionReport = { adopted: [], removed: [], unreadable: [], left: [] };
    const now = this.now();
    for (const [provider, shape] of lists.shapes) {
      const adopted = lists.adopted.get(provider);
      if (!adopted) throw new Error(`no way to read a ${provider} entry`);
      const raw = kv.get(legacyConnectorKey(provider));
      const rows = store.list(provider);
      if (raw === undefined) {
        dropUnreadable(kv, provider);
        // No list: every connection of the kind disconnected, when the records have any; else nothing to do.
        for (const row of rows) { store.delete(provider, row.house, row.connection); report.removed.push({ provider, house: row.house, connection: row.connection }); }
        continue;
      }
      const read = readConnectorList(raw);
      if ("unreadable" in read) {
        // Never "every connection gone": nothing of its kind changes. Kept verbatim aside, for the owner.
        report.unreadable.push({ provider, why: read.unreadable });
        keepUnreadable(kv, provider, raw);
        continue;
      }
      // Its list reads again: the copy kept aside of it (tokens among them) goes.
      dropUnreadable(kv, provider);
      const revision = lists.revisions?.get(provider);
      let changed = false;
      const next = read.entries.map((entry) => {
        const prior = store.get(provider, entry.house, entry.id);
        // Untouched since 0.22 last wrote it: the records hold. A kind's save renews its revision: one an older
        // Household saved, even leaving the fail-closed values as they showed, is a choice (a false one only narrows).
        const renewed = revision !== undefined && prior?.fields?.[revision] !== undefined && entry[revision] !== prior.fields[revision];
        if (bindingFieldsFailClosed(shape, entry) && !renewed) return entry;
        const choice = adopted(entry);
        const fields = { ...choice.fields, ...(revision !== undefined && typeof entry[revision] === "string" ? { [revision]: entry[revision] } : {}) };
        const pets = this.stamped(entry.house, choice.names);
        // A bot's name with no incarnation to be had (not live, not configured, not dormant) is left out: said, never silent.
        for (const name of new Set(choice.names)) if (PET_NAME_PATTERN.test(name) && !pets.some((pet) => pet.name === name)) report.left.push({ provider, house: entry.house, connection: entry.id, account: choice.account, name });
        store.put({
          provider, house: entry.house, connection: entry.id, account: choice.account, ...(choice.accountId !== undefined ? { accountId: choice.accountId } : {}),
          pets, writePolicy: choice.writePolicy, ...(Object.keys(fields).length ? { fields } : {}),
          createdAt: prior?.createdAt ?? now, updatedAt: now,
        });
        report.adopted.push({ provider, house: entry.house, connection: entry.id, account: choice.account });
        changed = true;
        return failClosedEntry(shape, entry);
      });
      for (const row of rows) {
        if (read.entries.some((entry) => entry.house === row.house && entry.id === row.connection)) continue;
        store.delete(provider, row.house, row.connection);
        report.removed.push({ provider, house: row.house, connection: row.connection });
      }
      if (changed) kv.set(legacyConnectorKey(provider), JSON.stringify(next));
    }
    return report;
  }
}

/** A list that can't be read, kept verbatim aside under its kind (`UNREADABLE_CONNECTORS_KEY`), once per value. */
function keepUnreadable(kv: KeyValueStore, provider: string, raw: string): void {
  let kept: Record<string, unknown> = {};
  const before = kv.get(UNREADABLE_CONNECTORS_KEY);
  if (before !== undefined) {
    try {
      const parsed: unknown = JSON.parse(before);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) kept = parsed as Record<string, unknown>;
    } catch { kept = { previous: before }; }
  }
  if (kept[provider] === raw) return;
  kv.set(UNREADABLE_CONNECTORS_KEY, JSON.stringify({ ...kept, [provider]: raw }));
}

/** A kind's copy kept aside, gone (its list reads again, or every connection of it went). */
function dropUnreadable(kv: KeyValueStore, provider: string): void {
  const before = kv.get(UNREADABLE_CONNECTORS_KEY);
  if (before === undefined) return;
  let kept: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(before);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, provider)) return;
    kept = { ...(parsed as Record<string, unknown>) };
  } catch { return; }
  delete kept[provider];
  if (Object.keys(kept).length) kv.set(UNREADABLE_CONNECTORS_KEY, JSON.stringify(kept));
  else kv.delete(UNREADABLE_CONNECTORS_KEY);
}

/** The line a start logs for each binding taken in from an older Household (status and log, §8.1). */
export const adoptedLine = (label: string, account: string) => `the bots of ${label} account ${account} were taken from your choice in an older Household`;

/**
 * What the records say for status and doctor: why no bot can use any connector (`problem`); each list the last
 * re-adoption could not read, and the connections waiting to be forgotten (`warnings`); each binding this start took
 * in from an older Household (`notes`). `label`: a kind's name for the owner.
 */
export function connectorRecordLines(bindings: ConnectorBindings, label: (provider: string) => string): { problem?: string; warnings: string[]; notes: string[] } {
  const trouble = bindings.trouble();
  const report = bindings.lastAdoption();
  const pending = bindings.pendingForgets();
  return {
    ...(trouble ? { problem: trouble } : {}),
    warnings: [
      ...report.unreadable.map((each) => `the ${label(each.provider)} connections' list can't be read (${each.why}): Household left it and its bots as they were, and kept a copy; no bot can use it until it is fixed or connected again`),
      ...[...new Set(pending.map((row) => row.provider))].map((provider) => `${pending.filter((row) => row.provider === provider).length} ${label(provider)} connection(s) of removed workspaces wait to be forgotten until ${label(provider)} runs again`),
    ],
    notes: report.adopted.map((each) => adoptedLine(label(each.provider), each.account)),
  };
}
