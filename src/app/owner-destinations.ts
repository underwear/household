import type { Clock } from "../core/clock";
import { HouseholdError } from "../core/errors";
import {
  classifyAnswers,
  classifyLiteral,
  destinationKey,
  destinationRecordSchema,
  DESTINATIONS_KEY_PREFIX,
  hostKey,
  LOCALHOST_ADDRESSES,
  ownerHost,
  resourceLabel,
  screenClassified,
  type Classification,
  type Classified,
  type ClassifiedRecord,
  type DestinationRecord,
  type Screen,
} from "../core/owner-destinations";
import { resolveWithin, type Resolve } from "../infra/public-resolve";
import type { KeyListing, KeyValueStore } from "../infra/sqlite-store";
import type { PortBook } from "./plugin-host";
import type { DestinationTombstones } from "../infra/destination-tombstones";

// The destination screen (p5-design.md §3.6, P5.13): the class of each owner destination, fixed when the owner saves
// or tests it, kept under `destinations.v1.<resource>`; the adoption and staleness outcomes; and `screenOwned`, which
// every request to one goes through. No caller yet: inboxes (P5.5) and Mail (P5.8, P5.9) take it up.

export interface OwnerDestinationsDeps {
  kv: KeyValueStore & Pick<KeyListing, "keysWithPrefix">;
  /** How names resolve (the system's resolver; a spy in tests). */
  resolve: Resolve;
  /** This machine's addresses and its VMs' and containers' subnets, as they are now (`ownAddresses`). */
  own: () => string[];
  /** The ports of this computer no destination may reach: Household's reserved ones, plugins' held ones, the MITM's and previews' in use (`householdPorts`). */
  ports: () => ReadonlySet<number>;
  clock: Clock;
  resolveTimeoutMs?: number;
  /**
   * Where the destinations whose record could not be removed when it had to stop standing are kept across restarts
   * (`void`; infra/destination-tombstones.ts). None: in memory only.
   */
  tombstones?: DestinationTombstones;
}

/** Where a destination stands for its config now. */
export type DestinationState =
  | { state: "classified"; record: ClassifiedRecord }
  /** Refused by the rule when it was classified without the owner (the upgrade, a hand edit): never reached until saved again. */
  | { state: "unavailable"; reason: string }
  /** No record, or one that no longer matches the config: waiting for its address, never reached. */
  | { state: "unclassified" };

/** A destination as the config has it now. */
export interface Destination {
  resource: string;
  host: string;
  port: number;
}

/** The ports `screenOwned` refuses on this computer, as they are at each call: the core's reserved, plugins' held, and those `inUse` names (the MITM's, previews'). */
export function householdPorts(book: PortBook, inUse: () => Iterable<number>): () => ReadonlySet<number> {
  return () => new Set([...book.reserved, ...book.heldPorts(), ...inUse()]);
}

export const WAITING = "waiting for its address";

/** Why a destination cannot have a record (a port or host the config's checks would not let through), in words; none when it can. */
function unkeepable({ resource, host, port }: Destination): string | undefined {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return `port ${port} is not a port: use a number from 1 to 65535`;
  if (host.length === 0 || host.length > 255) return "that host is not a host name or an address";
  if (resource.length === 0 || resource.length > 600) return "that destination has no name Household can keep";
  return undefined;
}

export class OwnerDestinations {
  /** Destinations whose `local` name answered outside its pinned addresses at the last request (doctor says so), with the words. */
  private readonly moved = new Map<string, string>();
  /** Destinations whose record could not be removed when it had to stop standing (`void`): unclassified until it is. */
  private readonly voided = new Set<string>();
  /**
   * How many times the owner's side changed each destination's record (a save, a forget): an adoption that resolved
   * across one writes nothing. The record's value alone cannot tell a forget from nothing when there was no record.
   */
  private readonly generations = new Map<string, number>();

  constructor(private readonly deps: OwnerDestinationsDeps) {
    try { for (const resource of deps.tombstones?.list() ?? []) this.voided.add(resource); } catch { /* none readable: none */ }
  }

  /** A destination classified now, as a save or a test does; nothing kept (a test of an unsaved draft uses it for its one call). */
  async classify(host: string, port: number): Promise<Classification> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { refused: `port ${port} is not a port: use a number from 1 to 65535` };
    const typed = ownerHost(host);
    if ("refused" in typed) return typed;
    if ("localhost" in typed) return { class: "loopback", addresses: [...LOCALHOST_ADDRESSES] };
    if ("literal" in typed) return classifyLiteral(typed.literal, typed.wrapped, this.deps.own());
    const resolved = await resolveWithin(typed.name, this.deps.resolve, this.deps.resolveTimeoutMs);
    if ("failed" in resolved) return { unresolved: resolved.failed };
    return classifyAnswers(resolved.addresses, this.deps.own());
  }

  /**
   * The owner saved what holds a destination (through the owner's API): classified again, always, and kept; refused
   * or not resolving, it throws the words and keeps what was there.
   */
  async save(destination: Destination): Promise<Classified> {
    const classified = await this.stage(destination);
    this.commit(destination, classified);
    return classified;
  }

  /**
   * A save's first half: the destination classified as the owner saves it, nothing kept yet; refused (or a name that
   * does not resolve now) it throws the words. `commit` keeps it once
   * what holds the destination is written, so a save refused after this (or not written) leaves the record as it was.
   */
  async stage(destination: Destination): Promise<Classified> {
    const unkept = unkeepable(destination);
    if (unkept) throw new HouseholdError(unkept);
    const classified = await this.classify(destination.host, destination.port);
    if ("refused" in classified) throw new HouseholdError(`${destination.host}: ${classified.refused}`);
    if ("unresolved" in classified) throw new HouseholdError(classified.unresolved);
    return classified;
  }

  /** A save's second half (`stage`): the class kept for the destination as written now. */
  commit(destination: Destination, classified: Classified): void {
    if (!this.write({ ...destination, class: classified.class, addresses: classified.addresses, savedAt: this.now() })) throw new HouseholdError(`${destination.host}: its class could not be kept`);
    this.bump(destination.resource);
    this.moved.delete(destination.resource);
  }

  /**
   * Adoption and staleness (the first start with a destination's user, each config applied, a poll attempt while
   * unclassified): a record that still matches the config stands; one whose host or port no longer does (a hand edit of
   * household.yaml) is void. Without one standing, the destination is classified as if saved then, never widening:
   * - `exact`, `loopback`, `public`, `local`: kept, marked `adopted` (doctor lists a `local` one);
   * - refused by the rule: kept `unavailable`, with the save's words, until the owner saves it again;
   * - a name that does not resolve now: left unclassified, nothing kept; a later call where it resolves classifies it.
   */
  async adopt(destination: Destination): Promise<DestinationState> {
    // Nothing to key a record by (a port or host no record can hold): unavailable, with the same words at every call.
    const unkept = unkeepable(destination);
    if (unkept) return { state: "unavailable", reason: unkept };
    const key = destinationKey(destination.resource);
    const generation = this.generation(destination.resource);
    const standing = this.state(destination);
    if (standing.state !== "unclassified") return standing;
    // Read after `state`, which may have just removed a record that no longer stands (`void`).
    const before = this.deps.kv.get(key);
    const classified = await this.classify(destination.host, destination.port);
    // Compare and set: whatever changed the record while this resolved (a save, for any host; a forget, with or without
    // a record before) wins, never overwritten by what the owner did not see.
    if (this.deps.kv.get(key) !== before || this.generation(destination.resource) !== generation) return this.state(destination);
    if ("unresolved" in classified) return { state: "unclassified" };
    const base = { ...destination, savedAt: this.now(), adopted: true as const };
    if ("refused" in classified) {
      this.write({ ...base, class: "unavailable", reason: classified.refused });
      return { state: "unavailable", reason: classified.refused };
    }
    const record: ClassifiedRecord = { ...base, class: classified.class, addresses: classified.addresses };
    if (!this.write(record)) return { state: "unavailable", reason: "its class could not be kept" };
    return { state: "classified", record };
  }

  /** Where a destination stands for the config as it is (no resolving): a record that does not match it, or cannot be read, is void. */
  state(destination: Destination): DestinationState {
    // Its record's removal failed (the store refused it): never read as standing; its removal tried again here.
    if (this.voided.has(destination.resource)) {
      try { this.deps.kv.delete(destinationKey(destination.resource)); this.unvoid(destination.resource); } catch { /* tried again at the next read */ }
      return { state: "unclassified" };
    }
    const record = this.read(destination.resource);
    if (!record || record.port !== destination.port || hostKey(record.host) !== hostKey(destination.host)) return { state: "unclassified" };
    return record.class === "unavailable" ? { state: "unavailable", reason: record.reason } : { state: "classified", record };
  }

  /**
   * `screenOwned`: where a request to a destination may connect now, by its class and the always-refused list, every
   * address screened again and a name resolved once (the address to connect to is the one checked). Never reached
   * while unclassified or unavailable.
   */
  async screen(destination: Destination): Promise<Screen> {
    const standing = this.state(destination);
    if (standing.state === "unclassified") return { refused: `${destination.host}: ${WAITING}` };
    if (standing.state === "unavailable") return { refused: `unavailable: ${standing.reason}` };
    return this.screenRecord(standing.record);
  }

  /**
   * `screen` for a destination classified for one call alone (the owner's "Test connection" of an unsaved draft,
   * p5-design.md §3.6 step 2): by that class, screened as a saved one is, nothing kept or noted.
   */
  async screenDraft(destination: Destination, classified: Classified): Promise<Screen> {
    const unkept = unkeepable(destination);
    if (unkept) return { refused: unkept };
    return this.screenRecord({ ...destination, ...classified, savedAt: this.now() }, false);
  }

  private async screenRecord(record: ClassifiedRecord, note = true): Promise<Screen> {
    let answers: string[] | undefined;
    if (record.class === "public" || record.class === "local") {
      const name = ownerHost(record.host);
      if (!("name" in name)) return { refused: `${record.host}: ${WAITING}` };
      const resolved = await resolveWithin(name.name, this.deps.resolve, this.deps.resolveTimeoutMs);
      if ("failed" in resolved) return { refused: resolved.failed, transient: true };
      answers = resolved.addresses;
    }
    const screened = screenClassified(record, answers, this.deps.own(), this.deps.ports());
    if (!note) return screened;
    if (record.class === "local" && "refused" in screened && answers) this.moved.set(record.resource, screened.refused);
    else if (!("refused" in screened)) this.moved.delete(record.resource);
    return screened;
  }

  /** A destination's user removed it (an inbox or a connection deleted): its record goes. */
  forget(resource: string): void {
    this.bump(resource);
    this.moved.delete(resource);
    try { this.deps.kv.delete(destinationKey(resource)); this.unvoid(resource); } catch (error) {
      this.voided.add(resource);
      // Kept past a restart too, beside the database: never read as standing until the removal lands.
      try { this.deps.tombstones?.add(resource); } catch { /* kept in memory alone */ }
      throw error;
    }
  }

  /**
   * A destination's record no longer stands (a save whose class could not be kept): removed, or, when the store refuses
   * that too, never read as standing from now on (until a record is written or its removal lands, tried again at each
   * read). False when the removal could not be confirmed.
   */
  void(resource: string): boolean {
    try { this.forget(resource); return true; } catch { return false; }
  }

  /** A destination's record stands again for what it says (written, or removed): no longer voided, here or in its tombstone. */
  private unvoid(resource: string): void {
    if (!this.voided.delete(resource)) return;
    try { this.deps.tombstones?.remove(resource); } catch { /* a tombstone left reads as unclassified until the next removal: never wider */ }
  }

  private generation(resource: string): number {
    return this.generations.get(resource) ?? 0;
  }

  private bump(resource: string): void {
    this.generations.set(resource, this.generation(resource) + 1);
  }

  /**
   * What status and doctor list of the destinations the config has now: each `local` one classified without the owner
   * seeing it (for one release after the upgrade), each unavailable one, and a `local` name that now resolves elsewhere.
   */
  notes(current: readonly Destination[]): string[] {
    return current.flatMap((destination) => {
      const label = resourceLabel(destination.resource);
      const standing = this.state(destination);
      const moved = this.moved.get(destination.resource);
      if (standing.state === "unavailable") return [`${label}: unavailable: ${standing.reason}`];
      if (standing.state !== "classified") return [];
      const { record } = standing;
      return [
        ...(record.class === "local" && record.adopted ? [`${label}: pinned to ${record.addresses.join(", ")} at the upgrade: save it again if it moves`] : []),
        ...(record.class === "local" && moved ? [`${label}: ${moved}`] : []),
      ];
    });
  }

  /** Every resource with a record kept. */
  resources(): string[] {
    return this.deps.kv.keysWithPrefix(DESTINATIONS_KEY_PREFIX).map((key) => key.slice(DESTINATIONS_KEY_PREFIX.length));
  }

  private read(resource: string): DestinationRecord | undefined {
    const raw = this.deps.kv.get(destinationKey(resource));
    if (raw === undefined) return undefined;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return undefined; }
    const parsed = destinationRecordSchema.safeParse(value);
    // A record for another resource under this key is no record of this one.
    return parsed.success && parsed.data.resource === resource ? parsed.data : undefined;
  }

  /** Keeps a record that reads back as written (its schema, its host); false, keeping nothing, for one that would not. */
  private write(record: DestinationRecord): boolean {
    const parsed = destinationRecordSchema.safeParse(record);
    if (parsed.success) { this.deps.kv.set(destinationKey(record.resource), JSON.stringify(parsed.data)); this.unvoid(record.resource); }
    return parsed.success;
  }

  private now(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }
}
