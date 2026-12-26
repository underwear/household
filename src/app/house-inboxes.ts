import type { InboxEventStore } from "../infra/inbox-event-store";
import { HouseholdError } from "../core/errors";
import { createHash, randomUUID } from "node:crypto";
import { InboxPollError, inboxTarget, inboxUrlView, houseInboxSchema, pollResultSchema, sourceCredentials, withoutCredentials, type HouseInbox, type InboxItem, type PollSource, type InboxState, type InboxView } from "../core/house-inboxes";
import { describeCredential } from "./credentials";
import { inboxMasks, ingestItem, type InboxMasks, type Maskers } from "./inbox-masking";

import type { House } from "../core/household";
import { houseFeatures } from "../core/house-features";
import { pausedWords } from "../core/resource-state";
import type { KeyValueStore } from "../infra/sqlite-store";
import { pollInbox, type Poller } from "../infra/inbox-pollers";
import { coreProviders, InboxDestinationError, InboxSeam, type SourceProvider } from "./inbox-seam";
import type { InboxDestinations } from "./inbox-destinations";
export { alertScope, inboxFingerprint } from "./inbox-seam";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** What decides who gets an inbox's events: enabled, its bots and quiet ones ("removed": none of that name). */
const deliverySignature = (inbox: Pick<HouseInbox, "enabled" | "pets" | "quiet"> | undefined): string => (inbox ? JSON.stringify({ enabled: inbox.enabled, pets: [...inbox.pets].sort(), quiet: [...inbox.quiet].sort() }) : "removed");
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
  /**
   * Inboxes written (by the owner's API) in a way the running config may not show yet (its reload still under way),
   * by what decides who gets their events (`deliverySignature`: enabled, bots, quiet ones; "removed"): each such inbox
   * neither checked nor delivered from the moment it was written (`written`) until a config taken matches it.
   */
  private readonly writtenAs = new Map<string, { signature: string; seq: number }>();
  /** How many inbox writes were told (`written`): what a reload's read of the config is marked with (`writeMark`). */
  private writes = 0;

  constructor(
    private readonly store: KeyValueStore,
    /** Where events go once core's seam has checked them (`InboxSeam`): the channel's inbox place, a bot. */
    deliver: {
      post(house: string, inbox: HouseInbox, item: InboxItem): Promise<void>;
      pet(house: string, inbox: HouseInbox, pet: string, item: InboxItem, receivedAt?: string): void;
    },
    /** Core's own kinds' pollers: the seam's providers of today's kinds (`coreProviders`). */
    poll: Poller = pollInbox,
    private readonly now: () => number = Date.now,
    private readonly history?: InboxEventStore,
    /** This install's own key (`infra/secrets.ts` `installKey`): what keys an inbox's alert ids (`alertScope`). */
    key: Uint8Array = new Uint8Array(),
    /**
     * Subscribers by incarnation (D-37): each subscriber's resolved as the config is taken (`setHouses`); an event's
     * audience is only a subscriber whose incarnation then is live now. A bot being deleted (retired) is no audience
     * from its deletion's start, and a bot made again under its name gets nothing of its predecessor's subscription
     * until the next config names it. None: every subscriber.
     */
    incarnations?: { of(house: string, pet: string): string | undefined; live(id: string): boolean },
    /**
     * Takes the lock of the messenger bot a source reads (`BotReservations.hold`) for the inbox's whole run, waiting as
     * long as it takes (`waiting`: told who holds it, once that has taken a while), resolving to its letting go (called
     * once the inbox stopped and its last read settled); undefined: stopped (`signal`) first. Null at once: the source
     * reads no bot. None: nothing else reads bots here.
     */
    hold?: (source: PollSource, inbox: { house: string; name: string }, signal: AbortSignal, waiting: (holder: string) => void) => Promise<(() => void) | undefined> | null,
    /**
     * The rest of the seam (p5-design.md §3.7): inboxes' owner destinations (core's kinds' requests screened and pinned
     * to them) and the active plugins' source providers. None: unscreened, core's kinds alone (a unit test).
     */
    options: { destinations?: InboxDestinations; plugins?: () => ReadonlyMap<string, SourceProvider> } = {},
  ) {
    this.seam = new InboxSeam({
      core: coreProviders(poll), deliver, key,
      ...(incarnations ? { incarnations } : {}), ...(hold ? { hold } : {}),
      ...(options.destinations ? { destinations: options.destinations } : {}), ...(options.plugins ? { plugins: options.plugins } : {}),
    });
  }
  /**
   * The inbox seams this consumer reads through (core's, §3.7): its polls, leases, posts and deliveries go through
   * them, and so do `ctx.inbox`'s (the consumer plugin's, from P5.6).
   */
  readonly seam: InboxSeam;
  /** Edits under way, by inbox: what `forgetBot` waits for. */
  private readonly editing = new Map<string, Promise<unknown>>();
  /** Whether the subscriber is an audience now: its incarnation as the config was taken, still live (core's rule, the seam's). */
  private admits(house: string, pet: string): boolean { return this.seam.admits(house, pet); }
  /** The inbox's subscribers admitted now (`admits`). */
  private audience(house: string, pets: readonly string[]): string[] { return this.seam.audienceOf(house, pets); }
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
  /**
   * Inbox `name` of workspace `house` as written (`house` as written: none of that name when it was removed). Until the
   * running config takes it, it holds at once whenever its delivery differs from the running config's (paused,
   * removed, other bots or quiet ones: anything checking it now is stopped); a write the running config already
   * matches (a title, a resume of an inbox running) holds nothing. Only that inbox: no other is decided by it.
   */
  written(house: { name: string; inboxes?: readonly HouseInbox[] }, name: string): void {
    const key = stateKey(house.name, name);
    const signature = deliverySignature((house.inboxes ?? []).find((each) => each.name === name));
    const running = deliverySignature(this.houses.find((each) => each.name === house.name)?.inboxes?.find((each) => each.name === name));
    const seq = ++this.writes;
    if (signature === running) { this.writtenAs.delete(key); return; }
    this.writtenAs.set(key, { signature, seq });
    this.active.get(key)?.abort();
  }
  /** Inbox writes told so far: a reload marks its read of the config with it (`setHouses`' `readAt`). */
  writeMark(): number { return this.writes; }
  /** Whether inbox `key` is held as written (`written`): checked and delivered from again once the running config takes it. */
  private heldAsWritten(key: string): boolean { return this.writtenAs.has(key); }
  /**
   * `readAt`: the write mark (`writeMark`) as the config these come from was read: every write told before then is in
   * it (a hand edit since included), so none holds any more; one told after holds until a config matches or includes it.
   */
  setHouses(houses: House[], readAt?: number) {
    this.houses = houses;
    // What was written, now in the running config (or in the config it was read from): no longer held here.
    for (const [key, { signature, seq }] of this.writtenAs) {
      const found = houses.flatMap((h) => (h.inboxes ?? []).map((i) => ({ key: stateKey(h.name, i.name), inbox: i }))).find((each) => each.key === key);
      if (deliverySignature(found?.inbox) === signature || (readAt !== undefined && seq <= readAt)) this.writtenAs.delete(key);
    }
    // Bound to who they are now. A bot held back (its name's earlier deletion still under way) has no incarnation yet:
    // what is polled meanwhile is not delivered to it (it gets the events that come after it is placed).
    this.seam.setHouses(houses);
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
    if (!this.seam.leasing) return;
    for (const [key, { house, inbox }] of wanted) {
      if (this.leases.has(key)) continue;
      const abort = new AbortController();
      const lease: Lease = { source: JSON.stringify(inbox.source), abort };
      const taking = this.seam.leaseFor(house, inbox, abort.signal, (holder) => { lease.waiting = holder; });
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
    return !this.seam.leasing || this.noBot.get(key) === JSON.stringify(source);
  }

  /** The inbox as set to run; `orPaused`: or as written in a paused workspace (for an owner's edit, never a check). */
  private config(house: string, name: string, orPaused = false) {
    const inbox = this.houses.find(h => h.name === house)?.inboxes?.find(i => i.name === name)
      ?? (orPaused && this.pausedReason(house) !== undefined ? this.pausedHouses.get(house)?.inboxes.find(i => i.name === name) : undefined);
    if (!inbox) throw new HouseholdError("Inbox not found");
    return inbox;
  }
  private state(house: string, inbox: HouseInbox): InboxState {
    const raw = this.store.get(stateKey(house, inbox.name));
    const saved = raw ? JSON.parse(raw) as InboxState : undefined;
    // A kind no provider describes now (its plugin off): its fingerprint can't be computed, so what is kept stays as it
    // is, never taken for a source change; nothing reads or writes it until its provider is back.
    if (!this.seam.described(inbox.source.kind)) return saved ?? empty("");
    const fingerprint = this.seam.fingerprint(inbox.source);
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
        inbox: { ...inbox, source: withoutCredentials(source, this.seam.described(source.kind)) },
        // What it watches, from the URL as shown (its hidden parts never in it).
        target: inboxTarget(source) ?? null,
        urlHidden: "url" in source && inboxUrlView(source.url).hidden,
        credentials: Object.fromEntries(sourceCredentials(source, this.seam.described(source.kind)).map(({ at, value, token }) => [at, describeCredential(value, token ? "token" : "opaque")])),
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
    // A kind no one describes now (its provider off) has no fingerprint to compare: any change of its source counts.
    const described = this.seam.described(old.source.kind) && this.seam.described(input.source.kind);
    const sourceChanged = described ? this.seam.fingerprint(input.source) !== this.seam.fingerprint(old.source) : JSON.stringify(input.source) !== JSON.stringify(old.source);
    if ((this.state(house, old).pending.length || this.state(house, old).notifications?.length) && (input.channel !== old.channel || sourceChanged))
      throw new HouseholdError("Deliver pending events before changing the source or channel, or remove this inbox to discard its pending events.");
  }
  /** The owner's "Test connection" of a draft of workspace `house`'s (its address classified for this call alone, §3.6). */
  async test(input: HouseInbox, house?: string): Promise<{ count: number; message: string }> {
    const inbox = houseInboxSchema.parse(input);
    let result;
    try { result = await this.seam.test(house, inbox, AbortSignal.timeout(65_000)); }
    catch (error) { throw new HouseholdError(this.errorWords(inbox, error, "Connection failed. Check the endpoint, TLS, credentials and expected source format.")); }
    // What the source said went through the same masking as anything it says when polled (the seam's).
    const title = result.items[0] ? result.items[0].title : "Endpoint checked";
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
      // One whose kind's provider is off is not checked meanwhile either: its state and pending events wait for it.
      if (!this.blocked.has(stateKey(house.name, inbox.name)) && inbox.enabled && !this.heldAsWritten(stateKey(house.name, inbox.name)) && this.seam.available(inbox) && this.mayRead(stateKey(house.name, inbox.name), inbox.source) && this.state(house.name, inbox).nextCheck <= this.now() && !this.active.has(stateKey(house.name, inbox.name))) void this.run(house.name, inbox.name).catch(() => {});
    }
  }
  async run(house: string, name: string) {
    if (this.stopped) throw new HouseholdError("Household is stopping"); // nothing is admitted once it is
    const paused = this.pausedReason(house);
    if (paused !== undefined) throw new HouseholdError(`This workspace ${pausedWords(paused)}`);
    const inbox = this.config(house, name);
    if (!houseFeatures(this.houses.find(h => h.name === house)!).inboxes) throw new HouseholdError("Inboxes are off in this workspace. Turn them on in Settings.");
    if (!inbox.enabled) throw new HouseholdError("Resume this inbox before polling");
    if (this.heldAsWritten(stateKey(house, name))) throw new HouseholdError("This inbox's latest settings are still being applied: try again in a moment");
    if (!this.seam.available(inbox)) throw new HouseholdError(`This inbox's source (${inbox.source.kind}) is unavailable now: its settings and events are kept`);
    const key = stateKey(house, name);
    if (this.blocked.has(key)) throw new HouseholdError("Inbox settings are being saved");
    if (this.active.has(key)) throw new HouseholdError("This inbox is already being checked");
    if (this.active.size >= 4) throw new HouseholdError("Other inboxes are being checked; try again shortly");
    if (!this.mayRead(key, inbox.source)) throw new HouseholdError(this.waiting(key).waiting ? `This inbox is ${this.waiting(key).waiting}` : "This inbox waits for its bot, which another part of this Household still reads");
    const state = this.state(house, inbox);
    // What masks its failure's words, taken while its kind is described (its provider may stop while this runs).
    const masks = this.masksOf(inbox);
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
      // Through core's seam: its provider called with its own source alone, every item it gives masked (§3.7 b).
      const reading = this.seam.pollInbox(house, inbox, state.cursor, controller.signal);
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
        // Masked as the seam took it in: masking it here again would change nothing.
        const item = { ...raw };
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
        state.error = this.errorWords(inbox, error, "Check or delivery failed. Verify credentials, source format, channel and bot placement; pending events will retry.", masks);
        state.problemSince ??= new Date(this.now()).toISOString();
        state.failures += 1;
        if (state.failures >= 3 && !state.incident) {
          state.incident = randomUUID();
          // A destination's words name its host, which bots never get: they are told it can't be reached as saved.
          this.notifyProblem(house, inbox, state, "failed", error instanceof InboxDestinationError ? error.botWords : undefined);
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
  /** What masks an inbox's texts, by its kind's description now; none when no one describes it (its provider off). */
  private masksOf(inbox: HouseInbox): InboxMasks | undefined {
    try { return this.seam.masks(inbox); } catch { return undefined; }
  }

  /**
   * A failure's words as the owner reads them: an inbox source's own (`InboxPollError`) masked with its kind's masks
   * (`masks`, those taken for the run), else `generic`; with no masks to be had, `generic` alone (it names nothing).
   */
  private errorWords(inbox: HouseInbox, error: unknown, generic: string, masks = this.masksOf(inbox)): string {
    if (!(error instanceof InboxPollError) || !masks) return generic;
    return ingestItem({ id: "error", title: "", text: error.message }, masks).text;
  }

  private notifyProblem(house: string, inbox: HouseInbox, state: InboxState, status: "failed" | "recovered", botError = state.error) {
    const at = new Date(this.now()).toISOString();
    const item: InboxItem = {
      id: `poller-status:${state.incident}:${status}`,
      // By the inbox's name, never its address.
      title: status === "failed" ? `«${inbox.title}» needs attention` : `«${inbox.title}» recovered`,
      text: status === "failed"
        ? `${state.failures} consecutive checks failed. New data may be delayed. ${botError ? `${botError.replace(/\.?$/, ".")} ` : ""}Automatic retries continue; review this inbox in the workspace's Inboxes.`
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
        // Through core's seam: the inbox, its switch and the item checked, the item masked again (a no-op on it).
        await this.seam.postItem(house, inbox.name, pending.item, pending.delivery ?? "announce");
        pending.posted = true; save();
      }
      for (const pet of pending.pets) {
        current();
        if (pending.delivered.includes(pet) || !inbox.pets.includes(pet) || !this.admits(house, pet)) continue;
        // A quiet subscriber has the event in its history (recorded above) and is not woken for it.
        if (inbox.quiet?.includes(pet)) { pending.delivered.push(pet); save(); continue; }
        const configured = this.houses.find(h => h.name === house)?.pets.find(p => p.name === pet);
        if (!configured) { pending.delivered.push(pet); save(); continue; }
        // Through core's seam too: the audience checked again there (subscribed, not quiet, its incarnation live).
        this.seam.deliverItem(house, inbox.name, pet, pending.item, pending.receivedAt ?? state.recent.find(e => e.id === pending.item.id)?.at, pending.delivery ?? "announce");
        pending.delivered.push(pet); save();
      }
      const recent = state.recent.find(i => i.id === pending.item.id);
      if (recent) recent.status = "delivered";
      state.pending.shift(); save();
    }
  }
}
/** What masks an event's own link of `inbox`'s at ingestion: a link that would not be a whole link once masked is dropped (""). */
export function inboxLinkRedactor(inbox: Pick<HouseInbox, "source">): (url: string) => string {
  return inboxMasks(inbox.source).ingest.link;
}

/**
 * What masks a text of `inbox`'s once, as it comes in (titles, errors, events): its credentials (a token, a password,
 * a header's value) anywhere and at any length, as written, URL-encoded and in base64; exact echoes of its URL
 * (`inboxUrlUnits`, `maskUrlUnits`). A bot never gets an inbox's address: what a source echoes of it is masked here.
 */
export function inboxRedactor(inbox: Pick<HouseInbox, "source">): (text: string) => string {
  return inboxMasks(inbox.source).ingest.text;
}

/** The renames a state migration planned (`renameUrlInboxes`), kept: a crash finds the same plan again, and an old name stays an alias bots may still use. */
export const INBOX_RENAMES_KEY = "inboxes.renames.v1";

/** What masks what `inbox` sent, as it is kept (`inbox-masking.ts`): its texts and its links. */
export function inboxMaskers(inbox: Pick<HouseInbox, "source">): Maskers {
  return inboxMasks(inbox.source).ingest;
}
