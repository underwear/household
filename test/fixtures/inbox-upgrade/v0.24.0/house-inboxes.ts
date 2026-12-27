// v0.24.0's inbox consumer (src/app/house-inboxes.ts at the v0.24.0 tag), kept verbatim but for its imports and its read
// of the inboxes switch (core's own reader now): the poll loop a downgrade runs over the plugin's data
// (test/plugins/inbox-downgrade.test.ts).
import type { InboxEventStore } from "./inbox-event-store";
import { HouseholdError } from "../../../../src/core/errors";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { InboxPollError, inboxMetadataSchema, inboxTarget, inboxUrlUnits, inboxUrlView, maskCredentialQueries, maskUrlUnits, houseInboxSchema, pollResultSchema, sourceCredentials, withoutCredentials, type HouseInbox, type InboxItem, type PollSource, type InboxState, type InboxView } from "../../../../src/core/house-inboxes";
import { describeCredential } from "../../../../src/app/credentials";
import { maskItem, type Maskers } from "../../../../src/app/inbox-masking";

import { redactValues } from "../../../../src/core/redact";
import type { House } from "../../../../src/core/household";
import { inboxesSwitch } from "../../../../src/core/house-features";
// v0.24 read the switch through `houseFeatures(h).inboxes` (default off); core keeps reading it as `inboxesSwitch` now.
const houseFeatures = (house: { features?: Record<string, boolean> }) => ({ inboxes: inboxesSwitch(house) });
import { pausedWords } from "../../../../src/core/resource-state";
import type { KeyValueStore } from "../../../../src/infra/sqlite-store";
import { pollInbox, type Poller } from "../../../../src/infra/inbox-pollers";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sourceIdentity = (source: HouseInbox["source"]) => {
  if (source.kind === "telegram-bot") return hash({ kind: source.kind, bot: source.token.split(":")[0] });
  const { password, headers, security, tlsCertificate, ...identity } = source as HouseInbox["source"] & { password?: string; headers?: Record<string, string>; security?: string; tlsCertificate?: string };
  return hash(identity);
};
const empty = (fingerprint: string): InboxState => ({ fingerprint, initialized: false, seen: [], pending: [], recent: [], nextCheck: 0, failures: 0 });
const stateKey = (house: string, name: string) => `house.inboxes.v1.${house}/${name}`;

/** One host poller per mailbox. Persist source progress and pending delivery before any chat/VM work. */
/** An inbox's hold of its bot's lock: the source it holds it for; who it has waited a while for; its letting go once held. */
interface Lease {
  source: string;
  abort: AbortController;
  waiting?: string;
  release?: () => void;
}

export class HouseInboxes {
  private houses: House[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private blocked = new Set<string>();
  private finished = new Map<string, Promise<void>>();
  private active = new Map<string, AbortController>();
  /** The source each poll under way reads, by inbox: one whose source changed is stopped (`setHouses`). */
  private reading = new Map<string, string>();
  /** Each inbox's hold of the lock of the messenger bot its source reads (`hold`), by inbox, while it is to read. */
  private readonly leases = new Map<string, Lease>();
  /** The source read under way, by inbox: what a lease that ends waits for before it lets its bot go. */
  private readonly reads = new Map<string, Promise<unknown>>();
  /** The sources found to read no messenger's bot, by inbox: read with no lock. */
  private readonly noBot = new Map<string, string>();
  /** Set first by `stop`: nothing is checked, admitted or locked any more. */
  private stopped = false;

  constructor(
    private readonly store: KeyValueStore,
    private readonly deliver: {
      post(house: string, inbox: HouseInbox, item: InboxItem): Promise<void>;
      pet(house: string, inbox: HouseInbox, pet: string, item: InboxItem, receivedAt?: string): void;
    },
    private readonly poll: Poller = pollInbox,
    private readonly now: () => number = Date.now,
    private readonly history?: InboxEventStore,
    /** This install's own key (`infra/secrets.ts` `installKey`): what keys an inbox's alert ids (`alertScope`). */
    private readonly key: Uint8Array = new Uint8Array(),
    /**
     * Subscribers by incarnation (D-37): each subscriber's resolved as the config is taken (`setHouses`); an event's
     * audience is only a subscriber whose incarnation then is live now. A bot being deleted (retired) is no audience
     * from its deletion's start, and a bot made again under its name gets nothing of its predecessor's subscription
     * until the next config names it. None: every subscriber.
     */
    private readonly incarnations?: { of(house: string, pet: string): string | undefined; live(id: string): boolean },
    /**
     * Takes the lock of the messenger bot a source reads (`BotReservations.hold`) for the inbox's whole run, waiting as
     * long as it takes (`waiting`: told who holds it, once that has taken a while), resolving to its letting go (called
     * once the inbox stopped and its last read settled); undefined: stopped (`signal`) first. Null at once: the source
     * reads no bot. None: nothing else reads bots here.
     */
    private readonly hold?: (source: PollSource, inbox: { house: string; name: string }, signal: AbortSignal, waiting: (holder: string) => void) => Promise<(() => void) | undefined> | null,
  ) {}
  /** Each subscriber's incarnation as the config was last taken, by `house/pet`. */
  private subscribed = new Map<string, string | undefined>();
  /** Edits under way, by inbox: what `forgetBot` waits for. */
  private readonly editing = new Map<string, Promise<unknown>>();
  /** Whether the subscriber is an audience now: its incarnation as the config was taken, still live. */
  private admits(house: string, pet: string): boolean {
    if (!this.incarnations) return true;
    const id = this.subscribed.get(`${house}/${pet}`);
    return id !== undefined && this.incarnations.live(id);
  }
  /** The inbox's subscribers admitted now (`admits`). */
  private audience(house: string, pets: readonly string[]): string[] { return pets.filter((pet) => this.admits(house, pet)); }
  /**
   * The paused workspaces' inboxes as their config is written, each workspace with why it is paused (`setPaused`): for
   * the owner to see and edit only. Never checked, polled, leased or delivered from: no bot of it has access.
   */
  private pausedHouses = new Map<string, { reason: string; inboxes: readonly HouseInbox[] }>();
  /** Why each workspace `setPaused` holds is paused, by name: kept until a reload that completes lets it go. */
  pausedReasons(): ReadonlyMap<string, string> {
    return new Map([...this.pausedHouses].map(([house, { reason }]) => [house, reason]));
  }
  /** The paused workspaces (by name: why, and their inboxes as written), as the reload that pauses them leaves them. */
  setPaused(paused: ReadonlyMap<string, { reason: string; inboxes: readonly HouseInbox[] }>) {
    this.pausedHouses = new Map(paused);
  }
  /**
   * Why the workspace is paused, if it is one `setPaused` holds and no running one of its name is set: the one pause
   * state its inboxes go by, for what they show (`list`) and what reads them (`run`, a connection test's admission).
   */
  pausedReason(house: string): string | undefined {
    return this.houses.some(h => h.name === house) ? undefined : this.pausedHouses.get(house)?.reason;
  }
  setHouses(houses: House[]) {
    this.houses = houses;
    // Bound to who they are now. A bot held back (its name's earlier deletion still under way) has no incarnation yet:
    // what is polled meanwhile is not delivered to it (it gets the events that come after it is placed).
    this.subscribed = new Map(houses.flatMap((house) => (house.inboxes ?? []).flatMap((inbox) => inbox.pets.map((pet) => [`${house.name}/${pet}`, this.incarnations?.of(house.name, pet)] as const))));
    for (const [key, controller] of this.active) {
      const found = houses.filter(h => houseFeatures(h).inboxes).flatMap(h => (h.inboxes ?? []).map(i => ({ key: stateKey(h.name, i.name), inbox: i }))).find(i => i.key === key);
      // Gone, paused, or reading another source now (a bot's token changed): its poll under way stops.
      if (!found?.inbox.enabled || JSON.stringify(found.inbox.source) !== this.reading.get(key)) {
        controller.abort();
      }
    }
    this.lease(houses);
  }

  /**
   * Each inbox that is to read a messenger's bot holds the bot's lock for as long as it is (checked or not): taken as it
   * starts, in the background, and kept between its checks, so nothing else reads the bot meanwhile. One that is no
   * longer to (gone, paused, its workspace's inboxes off, another source) lets it go once its read under way settled.
   */
  private lease(houses: House[]): void {
    if (this.stopped) return; // stopped: no lock is taken again (a reload still under way)
    const wanted = new Map(houses.filter(h => houseFeatures(h).inboxes).flatMap(h => (h.inboxes ?? []).filter(i => i.enabled).map(i => [stateKey(h.name, i.name), { house: h.name, inbox: i }] as const)));
    for (const [key, lease] of this.leases) {
      const want = wanted.get(key);
      if (want && JSON.stringify(want.inbox.source) === lease.source) continue;
      this.leases.delete(key);
      lease.abort.abort();
      const pending = this.reads.get(key);
      void (async () => {
        await pending?.catch(() => undefined);
        lease.release?.();
      })();
    }
    if (!this.hold) return;
    for (const [key, { house, inbox }] of wanted) {
      if (this.leases.has(key)) continue;
      const abort = new AbortController();
      const lease: Lease = { source: JSON.stringify(inbox.source), abort };
      const taking = this.hold(inbox.source, { house, name: inbox.name }, abort.signal, (holder) => { lease.waiting = holder; });
      if (taking === null) { // it reads no messenger's bot
        this.noBot.set(key, lease.source);
        continue;
      }
      this.leases.set(key, lease);
      void taking.then((release) => {
        if (!release) return;
        if (abort.signal.aborted) return release();
        lease.release = release;
        lease.waiting = undefined;
      });
    }
  }

  /**
   * Whether inbox `key` may read `source` now: it holds the lock of the bot the source reads, for that very source, or
   * the source reads no bot (or nothing else reads bots here). Never once stopped.
   */
  private mayRead(key: string, source: PollSource): boolean {
    if (this.stopped) return false;
    const lease = this.leases.get(key);
    if (lease) return lease.release !== undefined && lease.source === JSON.stringify(source);
    return !this.hold || this.noBot.get(key) === JSON.stringify(source);
  }

  /** The inbox as set to run; `orPaused`: or as written in a paused workspace (for an owner's edit, never a check). */
  private config(house: string, name: string, orPaused = false) {
    const inbox = this.houses.find(h => h.name === house)?.inboxes?.find(i => i.name === name)
      ?? (orPaused && this.pausedReason(house) !== undefined ? this.pausedHouses.get(house)?.inboxes.find(i => i.name === name) : undefined);
    if (!inbox) throw new HouseholdError("Inbox not found");
    return inbox;
  }
  private state(house: string, inbox: HouseInbox): InboxState {
    const fingerprint = sourceIdentity(inbox.source);
    const raw = this.store.get(stateKey(house, inbox.name));
    const saved = raw ? JSON.parse(raw) as InboxState : undefined;
    return saved?.fingerprint === fingerprint ? saved : empty(fingerprint);
  }
  /** That inbox `key` waits for its bot, read by another reader of this Household, once that has taken a while. */
  private waiting(key: string): { waiting?: string } {
    const lease = this.leases.get(key);
    return lease && !lease.release && lease.waiting ? { waiting: `waiting for ${lease.waiting} to stop reading this bot` } : {};
  }
  /**
   * The workspace's inboxes with how each stands. A paused workspace's are its config's as written, with its state as
   * kept and why it is paused (`status.paused`): shown, never checked meanwhile.
   */
  list(house: string): InboxView[] {
    const paused = this.pausedReason(house);
    const inboxes = paused === undefined ? this.houses.find(h => h.name === house)?.inboxes ?? [] : this.pausedHouses.get(house)!.inboxes;
    return inboxes.map(inbox => {
      // Served as kept: masked once, as it came in (`redact`).
      const { cursor, seen, pending, fingerprint, notifications, ...status } = this.state(house, inbox);
      const source = inbox.source;
      // Write-only: no credential leaves, only what describes it.
      return {
        inbox: { ...inbox, source: withoutCredentials(source) },
        // What it watches, from the URL as shown (its hidden parts never in it).
        target: inboxTarget(source) ?? null,
        urlHidden: "url" in source && inboxUrlView(source.url).hidden,
        credentials: Object.fromEntries(sourceCredentials(source).map(({ at, value, token }) => [at, describeCredential(value, token ? "token" : "opaque")])),
        status: { ...status, pendingCount: pending.length, running: this.active.has(stateKey(house, inbox.name)), ...this.waiting(stateKey(house, inbox.name)), ...(paused === undefined ? {} : { paused }) },
      };
    });
  }
  /**
   * The name an inbox has today, for one a bot still knows by the name it had before a rename (`INBOX_RENAMES_KEY`):
   * only when no inbox of the workspace has that name now (one made since under the old name is itself).
   */
  currentName(house: string, name: string): string {
    if (this.houses.find(h => h.name === house)?.inboxes?.some(inbox => inbox.name === name)) return name;
    const raw = this.store.get(INBOX_RENAMES_KEY);
    const renames = raw ? JSON.parse(raw) as { house: string; from: string; to: string }[] : [];
    return renames.find(each => each.house === house && each.from === name)?.to ?? name;
  }
  async edit<T>(house: string, name: string, action: () => Promise<T>, remove = false): Promise<T> {
    const key = stateKey(house, name);
    if (this.blocked.has(key)) throw new HouseholdError("Inbox settings are being saved");
    this.blocked.add(key);
    const work = (async () => {
      this.active.get(key)?.abort();
      await this.finished.get(key);
      const result = await action();
      if (remove) this.store.delete(key);
      return result;
    })();
    this.editing.set(key, work);
    try { return await work; } finally { this.blocked.delete(key); if (this.editing.get(key) === work) this.editing.delete(key); }
  }
  /**
   * A deleted bot is no longer an audience of the events its workspace's inboxes still have to deliver (`names`: the
   * inboxes with state kept, configured or not): a bot made again under its name, subscribed anew, gets none of them.
   * Each state is changed under its inbox's edit lock, so no check under way writes it back.
   */
  async forgetBot(house: string, pet: string, names: readonly string[]): Promise<void> {
    const listed = (raw: string | undefined) => {
      const state = raw ? JSON.parse(raw) as Partial<InboxState> : undefined;
      return [...(state?.pending ?? []), ...(state?.notifications ?? [])].some((entry) => entry.pets.includes(pet));
    };
    for (const name of names) {
      const key = stateKey(house, name);
      if (!listed(this.store.get(key))) continue;
      // An edit of the inbox under way (its settings being saved) is waited for, never a reason to fail the deletion.
      while (this.blocked.has(key)) await this.editing.get(key)?.catch(() => {});
      await this.edit(house, name, async () => {
        const raw = this.store.get(key);
        if (!listed(raw)) return;
        const state = JSON.parse(raw!) as InboxState;
        for (const entry of [...state.pending, ...(state.notifications ?? [])]) entry.pets = entry.pets.filter((each) => each !== pet);
        this.store.set(key, JSON.stringify(state));
      });
    }
  }
  assertChange(house: string, input: HouseInbox) {
    const old = this.config(house, input.name, true);
    if ((this.state(house, old).pending.length || this.state(house, old).notifications?.length) && (input.channel !== old.channel || sourceIdentity(input.source) !== sourceIdentity(old.source)))
      throw new HouseholdError("Deliver pending events before changing the source or channel, or remove this inbox to discard its pending events.");
  }
  async test(input: HouseInbox): Promise<{ count: number; message: string }> {
    const inbox = houseInboxSchema.parse(input);
    let result;
    try { result = pollResultSchema.parse(await (this.poll.test ?? this.poll)(inbox.source.kind === "health" ? { ...inbox.source, failures: 1 } : inbox.source, undefined, inbox.source.kind === "health" ? "latest" : "new", AbortSignal.timeout(65_000), inbox.title)); }
    catch (error) { throw new HouseholdError(redact(inbox, { id: "error", title: "", text: error instanceof InboxPollError ? error.message : "Connection failed. Check the endpoint, TLS, credentials and expected source format." }).text); }
    // What the source said goes through the same redactor as anything it says when polled.
    const title = result.items[0] ? redact(inbox, result.items[0]).title : "Endpoint checked";
    return { count: result.items.length, message: inbox.source.kind === "health" ? `${title}. No events delivered; monitoring state unchanged.` : "Connection works. No events posted, no bot notified, and no polling cursor changed." };
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
  }
  async stop() {
    // First: no check is started or admitted from now (a manual one, a tick), and no lock taken again.
    this.stopped = true;
    clearInterval(this.timer); this.timer = undefined;
    for (const controller of this.active.values()) controller.abort();
    await Promise.all(this.finished.values());
    // Each lock let go once its read under way has settled.
    await Promise.all([...this.leases].map(async ([key, lease]) => {
      lease.abort.abort();
      await this.reads.get(key)?.catch(() => undefined);
      lease.release?.();
    }));
    this.leases.clear();
  }
  tick() {
    if (this.stopped) return;
    // A workspace with inboxes off keeps their settings and pending events; nothing is checked or delivered.
    for (const house of this.houses.filter(h => houseFeatures(h).inboxes)) for (const inbox of house.inboxes ?? []) {
      if (this.active.size >= 4) return;
      // One waiting for its bot (another reader holds it) is not checked meanwhile: no error, no backoff.
      if (!this.blocked.has(stateKey(house.name, inbox.name)) && inbox.enabled && this.mayRead(stateKey(house.name, inbox.name), inbox.source) && this.state(house.name, inbox).nextCheck <= this.now() && !this.active.has(stateKey(house.name, inbox.name))) void this.run(house.name, inbox.name).catch(() => {});
    }
  }
  async run(house: string, name: string) {
    if (this.stopped) throw new HouseholdError("Household is stopping"); // nothing is admitted once it is
    const paused = this.pausedReason(house);
    if (paused !== undefined) throw new HouseholdError(`This workspace ${pausedWords(paused)}`);
    const inbox = this.config(house, name);
    if (!houseFeatures(this.houses.find(h => h.name === house)!).inboxes) throw new HouseholdError("Inboxes are off in this workspace. Turn them on in Settings.");
    if (!inbox.enabled) throw new HouseholdError("Resume this inbox before polling");
    const key = stateKey(house, name);
    if (this.blocked.has(key)) throw new HouseholdError("Inbox settings are being saved");
    if (this.active.has(key)) throw new HouseholdError("This inbox is already being checked");
    if (this.active.size >= 4) throw new HouseholdError("Other inboxes are being checked; try again shortly");
    if (!this.mayRead(key, inbox.source)) throw new HouseholdError(this.waiting(key).waiting ? `This inbox is ${this.waiting(key).waiting}` : "This inbox waits for its bot, which another part of this Household still reads");
    const state = this.state(house, inbox);
    const controller = new AbortController();
    this.active.set(key, controller);
    this.reading.set(key, JSON.stringify(inbox.source));
    let finish!: () => void;
    this.finished.set(key, new Promise<void>(resolve => { finish = resolve; }));
    const save = () => this.store.set(key, JSON.stringify(state));
    const current = () => {
      controller.signal.throwIfAborted();
      const current = this.config(house, name);
      if (JSON.stringify(current) !== JSON.stringify(inbox)) throw new Error("Inbox changed during poll");
    };
    try {
      state.lastCheck = new Date(this.now()).toISOString();
      save();
      // Drain first: a failed channel cannot consume unbounded source pages.
      await this.drain(house, inbox, state, save, current);
      current();
      // A source that reads a messenger's bot reads it only while the inbox holds the bot's lock (`lease`).
      // Every read of a bot under its lock, held for this very source: none without it, ever.
      if (!this.mayRead(key, inbox.source)) throw new HouseholdError("This inbox waits for its bot, which another part of this Household still reads");
      const reading = this.poll(inbox.source, state.cursor, inbox.initial, controller.signal, inbox.title, alertScope(this.key, house, inbox.name));
      this.reads.set(key, reading);
      let read: unknown;
      try {
        read = await reading;
      } finally {
        if (this.reads.get(key) === reading) this.reads.delete(key);
      }
      const result = pollResultSchema.parse(read);
      current();
      const baseline = !state.initialized && inbox.initial === "new" && !result.baselineHandled;
      const seen = new Set(state.seen);
      for (const raw of result.items) {
        const id = hash([state.fingerprint, raw.id]);
        if (seen.has(id)) continue;
        seen.add(id);
        if (baseline) continue;
        const item = redact(inbox, raw);
        // Source IDs are opaque and never need to be shown to a VM.
        item.id = id;
        const received = this.now();
        const pets = this.audience(house, inbox.pets);
        this.history?.record(house, { ...inbox, pets }, item, received);
        state.pending.push({ receivedAt: new Date(received).toISOString(), item, channel: inbox.channel, pets, delivery: inbox.delivery, delivered: [] });
        state.recent.unshift({ id, title: item.title, at: new Date(this.now()).toISOString(), status: "queued" });
      }
      state.seen = [...seen].slice(-5000);
      state.recent = state.recent.slice(0, 50);
      state.cursor = result.cursor;
      state.initialized = true;
      state.lastSuccess = new Date(this.now()).toISOString();
      save();
      await this.drain(house, inbox, state, save, current);
      if (state.incident) this.notifyProblem(house, inbox, state, "recovered");
      state.error = undefined;
      state.failures = 0;
      state.problemSince = undefined;
      state.incident = undefined;
    } catch (error) {
      // Do not persist provider/transport exceptions (they can include credentials).
      if (!controller.signal.aborted) {
        state.error = redact(inbox, { id: "error", title: "", text: error instanceof InboxPollError ? error.message : "Check or delivery failed. Verify credentials, source format, channel and bot placement; pending events will retry." }).text;
        state.problemSince ??= new Date(this.now()).toISOString();
        state.failures += 1;
        if (state.failures >= 3 && !state.incident) {
          state.incident = randomUUID();
          this.notifyProblem(house, inbox, state, "failed");
        }
      }
    } finally {
      state.nextCheck = this.now() + Math.max(inbox.intervalSeconds, Math.min(3600, inbox.intervalSeconds * Math.max(1, Math.min(8, 2 ** state.failures)))) * 1000;
      // Respect intervals longer than the retry cap on successful polls.
      if (!state.failures) state.nextCheck = this.now() + inbox.intervalSeconds * 1000;
      try {
        save();
        // Operational notices bypass the source-event queue and messenger network delivery.
        // A broken channel post must not prevent subscribed pets learning about the outage.
        if (!controller.signal.aborted && state.notifications?.length) {
          const notices = { ...state, pending: state.notifications, recent: [] };
          try { await this.drain(house, inbox, notices, save, current); } catch { /* durable retry on next check */ }
        }
      } finally {
        this.active.delete(key);
        this.reading.delete(key);
        this.finished.delete(key);
        finish();
      }
    }
    return this.list(house).find(v => v.inbox.name === name)!;
  }
  private notifyProblem(house: string, inbox: HouseInbox, state: InboxState, status: "failed" | "recovered") {
    const at = new Date(this.now()).toISOString();
    const item: InboxItem = {
      id: `poller-status:${state.incident}:${status}`,
      // By the inbox's name, never its address.
      title: status === "failed" ? `«${inbox.title}» needs attention` : `«${inbox.title}» recovered`,
      text: status === "failed"
        ? `${state.failures} consecutive checks failed. New data may be delayed. ${state.error ? `${state.error.replace(/\.?$/, ".")} ` : ""}Automatic retries continue; review this inbox in the workspace's Inboxes.`
        : "Checks and event delivery are working again. Polling has resumed normally.",
      occurredAt: at,
      metadata: { kind: "poller_status", status, consecutiveFailures: state.failures, problemSince: state.problemSince ?? at },
    };
    (state.notifications ??= []).push({ item, channel: inbox.channel, pets: this.audience(house, inbox.pets), delivery: "silent", receivedAt: at, delivered: [] });
  }
  private async drain(house: string, inbox: HouseInbox, state: InboxState, save: () => void, current: () => void) {
    while (state.pending.length) {
      current();
      const pending = state.pending[0]!;
      // Explicit destination changes affect future events only. Never silently reroute an old message.
      if (pending.channel !== inbox.channel) throw new Error("Pending events belong to the previous channel");
      this.history?.record(house, { ...inbox, pets: this.audience(house, pending.pets), delivery: pending.delivery ?? "announce" }, pending.item, Date.parse(pending.receivedAt ?? state.recent.find(e => e.id === pending.item.id)?.at ?? new Date(this.now()).toISOString()));
      if (!pending.posted) {
        await this.deliver.post(house, { ...inbox, delivery: pending.delivery ?? "announce" }, pending.item);
        pending.posted = true; save();
      }
      for (const pet of pending.pets) {
        current();
        if (pending.delivered.includes(pet) || !inbox.pets.includes(pet) || !this.admits(house, pet)) continue;
        // A quiet subscriber has the event in its history (recorded above) and is not woken for it.
        if (inbox.quiet?.includes(pet)) { pending.delivered.push(pet); save(); continue; }
        const configured = this.houses.find(h => h.name === house)?.pets.find(p => p.name === pet);
        if (!configured) { pending.delivered.push(pet); save(); continue; }
        this.deliver.pet(house, { ...inbox, delivery: pending.delivery ?? "announce" }, pet, pending.item, pending.receivedAt ?? state.recent.find(e => e.id === pending.item.id)?.at);
        pending.delivered.push(pet); save();
      }
      const recent = state.recent.find(i => i.id === pending.item.id);
      if (recent) recent.status = "delivered";
      state.pending.shift(); save();
    }
  }
}
/**
 * What masks an event's own link of `inbox`'s (`inboxRedactor`): a link that would not be a whole link once masked (it
 * echoes the inbox's address, a query secret, a credential) is dropped (""), never cut to its site.
 */
export function inboxLinkRedactor(inbox: Pick<HouseInbox, "source">): (url: string) => string {
  const clean = inboxRedactor(inbox);
  return (url) => {
    const masked = clean(url);
    return masked.includes(MARK) ? "" : masked;
  };
}

/**
 * What masks a text of `inbox`'s once, as it comes in (titles, errors, events): its credentials (a token, a password,
 * a header's value) anywhere and at any length, as written, URL-encoded and in base64; exact echoes of its URL
 * (`inboxUrlUnits`, `maskUrlUnits`). A bot never gets an inbox's address: what a source echoes of it is masked here.
 */
export function inboxRedactor(inbox: Pick<HouseInbox, "source">): (text: string) => string {
  const source = inbox.source;
  const values = "token" in source ? [source.token] : "password" in source ? [source.password, `${source.username}:${source.password}`]
    : Object.values(source.headers).flatMap(v => [v, v.replace(/^(Bearer|Basic) /i, "")]);
  // A source that requests under its URL (an API base): what it echoes of those requests too.
  const units = "url" in source ? inboxUrlUnits(source.url, source.kind === "grafana" || source.kind === "datadog") : undefined;
  // Once, from the text as the source sent it: each step puts in `CUT` (no unit or value matches it), the marker
  // only at the end, so no step looks into what another masked, and a marker the source wrote is text like any other.
  return (text) => {
    // The URL's units first: a value inside one (a token segment) masked before would break the unit around it.
    const unitsMasked = maskCredentialQueries(units ? maskUrlUnits(text, units, CUT) : text, CUT);
    return redactValues(unitsMasked, [...values, ...units?.values ?? []], CUT, 1).split(CUT).join(MARK);
  };
}
const MARK = "[redacted credential]";
/** Where something was masked, until the marker goes in (a NUL the source sent comes out a marker too). */
const CUT = "\u0000";

/**
 * An inbox's own secret for what its alert ids are made of (`alertKey`): the install key's HMAC of its workspace and
 * id. Not of its address (a bot sees alert ids and could test guesses at an address), and the same across a credential
 * rotation; another inbox's, another install's, differ. The upgrade's migration converts kept cursors with it too.
 */
export function alertScope(key: Uint8Array, house: string, inbox: string): string {
  return createHmac("sha256", key).update(`inbox-alerts\0${house}\0${inbox}`).digest("hex");
}

/** The renames a state migration planned (`renameUrlInboxes`), kept: a crash finds the same plan again, and an old name stays an alias bots may still use. */
export const INBOX_RENAMES_KEY = "inboxes.renames.v1";

/**
 * Prevent a source that echoes its authentication material or its own address from forwarding it into a chat or VM,
 * or into what is kept and shown: titles, errors, the event itself.
 */
function redact(inbox: HouseInbox, item: InboxItem): InboxItem {
  // Its content fields only (`maskItem`): its id is its identity (dedup, delivered marks, refs) and stays as it is.
  const masked = maskItem(item, inboxMaskers(inbox));
  const metadata = masked.metadata ? inboxMetadataSchema.safeParse(masked.metadata) : undefined;
  // A link masked away is no link (`inboxLinkRedactor`).
  const { url, ...rest } = masked;
  return { ...rest, ...(url ? { url } : {}), ...(metadata ? { metadata: metadata.success ? metadata.data : { truncated: true } } : {}), title: masked.title.slice(0,300), text: masked.text.slice(0,16000) };
}

/** What masks what `inbox` sent, as it is kept (`inbox-masking.ts`): its texts and its links. */
export function inboxMaskers(inbox: Pick<HouseInbox, "source">): Maskers {
  return { text: inboxRedactor(inbox), link: inboxLinkRedactor(inbox) };
}
