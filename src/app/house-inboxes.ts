import { HouseholdError } from "../core/errors";
import { InboxPollError, inboxTarget, inboxUrlView, houseInboxSchema, sourceCredentials, withoutCredentials, type HouseInbox, type InboxItem, type PollResult, type PollSource, type InboxState, type InboxView } from "../core/house-inboxes";
import { describeCredential } from "./credentials";
import { inboxMasks, ingestItem, type InboxMasks, type Maskers } from "./inbox-masking";

import type { House } from "../core/household";
import { inboxesSwitch } from "../core/house-features";
import type { InboxCheck, InboxDeliveryOptions, InboxEnvelope } from "../core/plugin";
import { pausedWords } from "../core/resource-state";
import type { InboxIncarnationStore, KeyValueStore } from "../infra/sqlite-store";
import { pollInbox, type Poller } from "../infra/inbox-pollers";
import { coreProviders, InboxDestinationError, InboxSeam, type InboxConsumerSide, type SourceProvider } from "./inbox-seam";
import type { InboxDestinations } from "./inbox-destinations";
import { OwnedRequestError } from "./owned-fetch";
export { alertScope, inboxFingerprint } from "./inbox-seam";

const empty = (fingerprint: string): InboxState => ({ fingerprint, initialized: false, seen: [], pending: [], recent: [], nextCheck: 0, failures: 0 });
/** What a source's failed request says (its connection, its time): as core's pollers always said it, without the address. */
const POLL_FAILED = "Poll failed. Check connection, credentials and source format.";
/** What a failed check says when nothing more particular may be said (it names nothing of the source). */
/** An address refused at the last check, its words lost with a restart and its record not saying why now. */
const REFUSED_UNKNOWN = "Its address could not be reached as it was saved at the last check; the next check says why.";
export const GENERIC_FAILURE = "Check or delivery failed. Verify credentials, source format, channel and bot placement; pending events will retry.";
const stateKey = (house: string, name: string) => `house.inboxes.v1.${house}/${name}`;

/**
 * What a reload's read could see of inboxes' incarnations (`HouseInboxes.readPoint`), taken just before it, and the ones
 * that reload gave itself since (`setHouses` records them here): those stay its entries' across all its passes.
 */
export interface InboxRead { readonly mark: number; readonly generations: Map<string, number> }

/** The rest of `HouseInboxes`' collaborators. */
export interface InboxOptions {
  destinations?: InboxDestinations;
  plugins?: () => ReadonlyMap<string, SourceProvider>;
  /** The installed plugin, not on now, that provides a source kind (`PluginHost.offOwner`): what an inbox of it says. */
  needs?: (kind: string) => { id: string; label: string; failed?: boolean } | undefined;
  /** The plugin on now that reads `kind` but can run none of its programs (python3 missing): its label and why. */
  stalled?: (kind: string) => { label: string; reason: string } | undefined;
  /** The bot a source of a kind that names one reads, by the registry (`ChannelRegistry.inboxBot`): one it can't tell is not read. */
  inboxBot?: (source: { kind: string } & Record<string, unknown>) => string | undefined;
  /** `work` with the workspaces as the config is written now, under its lock (`ConfigStore.withCurrent`). None: the reload's own read. */
  current?<T>(work: (houses: readonly House[]) => T): Promise<T>;
  /** A generation of inbox `name` ended (`ended`; none: only events from before generations were kept): its events queued in bots' mailboxes go. */
  withdrawn?(house: string, name: string, ended: number | undefined): void;
  /**
   * The inboxes' consumer (the plugin `inbox`, the registry grant inbox-delivery) as it is now: on, with what checks an
   * inbox now (its `inboxes.checkNow`); or off or not working, with why in the owner's words. None: no consumer known.
   */
  consumer?(): { state: "on"; checkNow?(house: string, name: string): Promise<void> } | { state: "off" | "failed"; words: string };
}

/** A check under way (`HouseInboxes.check`): what stops it, the incarnation it is for, and its end told. */
interface Check {
  controller: AbortController;
  generation: number;
  /** Core's fingerprint of its source as it was admitted (its kind described then): the only one its saves may carry. */
  fingerprint: string;
  /** Its source kind's provider as it was admitted (one activation of it): another one, or none, stops it (`providersChanged`). */
  provider: SourceProvider | undefined;
  finish(): void;
}

/** An inbox's hold of its bot's lock: the source it holds it for; who it has waited a while for; its letting go once held. */
interface Lease {
  source: string;
  /** The provider (one activation of it: its own object) the lock was asked of: another one asks again (review M2). */
  provider: SourceProvider | undefined;
  abort: AbortController;
  waiting?: string;
  release?: () => void;
}

/**
 * The inboxes' owner side and core's part of each check (p5-design.md §3.7, P5.6): their incarnations, what the owner
 * sees and edits, the locks of the messenger bots their sources read, and the admission of each check the consumer (the
 * plugin `inbox`, through `ctx.inbox`) runs; every read, save, post and delivery of it within that check, for its
 * incarnation. The consumer persists source progress and pending delivery before any chat or VM work.
 */
export class HouseInboxes {
  private houses: House[] = [];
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
  private readonly noBot = new Map<string, { source: string; provider: SourceProvider | undefined }>();
  /** Set first by `stop`: nothing is checked, admitted or locked any more. */
  private stopped = false;
  /** The checks under way, by inbox (`check`). */
  private readonly checks = new Map<string, Check>();
  /** The owner's words of the last refusal of each inbox's address (`consumerPoll`): what its page says, where bots read less. */
  private readonly refused = new Map<string, string>();

  constructor(
    /** Each inbox's state, written only while the incarnation it was read for is live (`InboxIncarnationStore`). */
    private readonly store: KeyValueStore & InboxIncarnationStore,
    /** Where events go once core's seam has checked them (`InboxSeam`): the channel's inbox place, a bot. */
    deliver: {
      post(house: string, inbox: HouseInbox, item: InboxItem): Promise<void>;
      pet(house: string, inbox: HouseInbox, pet: string, item: InboxItem, receivedAt?: string, generation?: number): void;
    },
    /** Core's own kinds' pollers: the seam's providers of today's kinds (`coreProviders`). */
    poll: Poller = pollInbox,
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
    options: InboxOptions = {},
  ) {
    this.current = options.current;
    this.withdrawn = options.withdrawn;
    this.consumerState = options.consumer;
    this.seam = new InboxSeam({
      core: coreProviders(poll), deliver, key, generationOf: (house, name) => this.store.inboxGeneration(house, name),
      ...(incarnations ? { incarnations } : {}), ...(hold ? { hold } : {}),
      ...(options.destinations ? { destinations: options.destinations } : {}), ...(options.plugins ? { plugins: options.plugins } : {}), ...(options.needs ? { needs: options.needs } : {}), ...(options.stalled ? { stalled: options.stalled } : {}), ...(options.inboxBot ? { inboxBot: options.inboxBot } : {}),
    });
  }
  /**
   * The inbox seams this consumer reads through (core's, §3.7): its polls, leases, posts and deliveries go through
   * them, and so do `ctx.inbox`'s (the consumer plugin's, from P5.6).
   */
  readonly seam: InboxSeam;
  /** The consumer's side as `ctx.inbox` reaches it (the plugin `inbox`): each member core's, every act within a check. */
  readonly consumer: InboxConsumerSide = Object.freeze({
    houses: () => this.consumerHouses(),
    list: (house: string) => this.consumerList(house),
    audience: (house: string, name: string) => this.seam.audience(house, name),
    poll: (house: string, name: string, cursor: string | undefined, signal: AbortSignal) => this.consumerPoll(house, name, cursor, signal),
    lease: (house: string, name: string, signal: AbortSignal, waiting: (holder: string) => void) => this.seam.lease(house, name, signal, waiting),
    check: <T>(house: string, name: string, work: (check: InboxCheck) => Promise<T>) => this.check(house, name, work),
    save: (house: string, name: string, generation: number, state: string) => this.consumerSave(house, name, generation, state),
    post: (house: string, name: string, item: unknown, options: InboxDeliveryOptions) => this.consumerPost(house, name, item, options),
    deliver: (house: string, name: string, pet: string, item: unknown, receivedAt: string | undefined, options: InboxDeliveryOptions) => this.consumerDeliver(house, name, pet, item, receivedAt, options),
    ownedTargets: (kinds: readonly string[]) => this.seam.ownedTargets(kinds),
    ended: () => this.consumerEnded(),
  });
  /** Edits under way, by inbox: what `forgetBot` waits for. */
  private readonly editing = new Map<string, Promise<unknown>>();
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
  /** The config as written now, under its lock (`ConfigStore.withCurrent`): what a cleanup checks before it deletes. */
  private readonly current?: InboxOptions["current"];
  /** Told each generation retired (or replaced), so the bots' mailboxes give none of its events still queued. */
  private readonly withdrawn?: InboxOptions["withdrawn"];
  /**
   * The incarnation each running inbox entry is of, by inbox: the one the read that produced the entry could see
   * (`setHouses`' `read`). A check of an entry goes by it alone, never by the latest of its id: one whose generation is no
   * longer live (removed, made again since) is not checked, and saves nothing. 0: none (stale from the start).
   */
  private bound = new Map<string, number>();
  /**
   * What a reload takes just before it reads the config: the highest generation handed out yet and every live one. The
   * entries that read produces are bound by it (`setHouses`), and its end retires only what it could see (`applied`).
   */
  readPoint(): InboxRead {
    if (this.unavailable() !== undefined) return { mark: 0, generations: new Map() };
    return { mark: this.store.inboxGenerationMark(), generations: new Map(this.store.inboxGenerations().map(({ house, inbox, generation }) => [stateKey(house, inbox), generation])) };
  }
  /**
   * A completed reload: its running workspaces set (`setHouses`, bound by `read`), and every inbox incarnation the
   * config it read (`configured`: every workspace in it, paused ones too) no longer has retired, with its state, its
   * queued events and its destination's record, but only one handed out by the time it read that config (`read.mark`):
   * an inbox made since is never one a reload that could not see it removes. Before anything is deleted, the config as
   * written now is read again under its lock (`current`): an id it has now (put back by hand, saved since) keeps all
   * of it. The first reload after a restart does the same, from what is stored alone.
   */
  applied(houses: House[], configured: readonly House[], read: InboxRead): Promise<void> {
    this.setHouses(houses, read);
    // Inboxes unavailable (their records not upgraded): nothing of them is retired on guesswork.
    if (this.unavailable() !== undefined) return Promise.resolve();
    const has = (list: readonly House[], house: string, name: string) => list.some((each) => each.name === house && (each.inboxes ?? []).some((inbox) => inbox.name === name));
    const clean = (now: readonly House[]) => {
      for (const { house, inbox, generation } of this.store.inboxGenerations()) {
        if (generation <= read.mark && !has(configured, house, inbox) && !has(now, house, inbox)) this.retire(house, inbox, read.mark);
      }
      // A destination's record for an inbox the config no longer has and no incarnation stands for (one removed before
      // incarnations were kept): no newer one exists (one made gets its generation before its record), so it goes too.
      for (const { house, name } of this.seam.recorded()) {
        if (!has(configured, house, name) && !has(now, house, name) && this.store.inboxGeneration(house, name) === undefined) this.seam.retired(house, name);
      }
    };
    if (!this.current) { clean(configured); return Promise.resolve(); }
    return this.current((now) => clean(now));
  }
  /** Why inboxes are unavailable now (`InboxIncarnationStore.inboxesProblem`); none: usable. */
  unavailable(): string | undefined { return this.store.inboxesProblem(); }
  /**
   * Inbox `name`'s incarnation retired, if it is at most `atMost`: its state with it (one transaction), its check under
   * way stopped (what it would save then is no live generation's, so nothing is written), its destination's record
   * gone, and the bots' mailboxes told (`withdrawn`): what is queued of it leaves them; one being given finishes.
   */
  private retire(house: string, name: string, atMost: number): void {
    const ended = this.store.retireInbox(house, name, atMost);
    if (ended === undefined) return;
    this.active.get(stateKey(house, name))?.abort();
    this.seam.retired(house, name);
    this.withdrawn?.(house, name, ended);
  }
  /**
   * The owner made inbox `name` (called inside the config's locked edit, just before it is written): a new incarnation,
   * whatever was kept under its id before gone (its events queued for bots too). It starts clean, and nothing an older
   * one still does reaches it.
   */
  created(house: string, name: string): void {
    const { ended } = this.store.newInboxGeneration(house, name);
    this.withdrawn?.(house, name, ended);
  }
  /**
   * The owner saves inbox `name` (an edit, a resume: called inside the config's locked edit, before its destination's
   * record is kept): it has a live incarnation from now on, the one it had if any.
   */
  saved(house: string, name: string): void {
    this.store.ensureInboxGeneration(house, name);
  }
  /**
   * The owner's removal of inbox `name` was written (called under the config's lock): its incarnation retired now, so
   * no check of it still under way writes anything after. Failing here, the next reload retires it.
   */
  removed(house: string, name: string): void {
    try { this.retire(house, name, Number.MAX_SAFE_INTEGER); } catch { /* the next completed reload retires it */ }
  }
  /** Whether inbox `key`'s running entry is of its live incarnation (`bound`): only then is it checked, and saves. */
  private boundLive(house: string, name: string): number | undefined {
    const generation = this.bound.get(stateKey(house, name));
    return generation !== undefined && generation !== 0 && this.store.inboxGeneration(house, name) === generation ? generation : undefined;
  }
  /**
   * The running workspaces, as read at `read` (`readPoint`, taken just before that read; none: read now). Each entry is
   * bound to the generation that read could see: the one live then; else, for an id that had none (added by hand, or
   * before generations were kept), a new one, unless one was handed out after the read (made through Household since:
   * that is not this entry's, which then is checked no more). One live then and retired since stays bound to it.
   */
  setHouses(houses: House[], read: InboxRead = this.readPoint()) {
    this.houses = houses;
    // Inboxes unavailable: no entry is bound, so none is checked (`boundLive`).
    this.bound = this.unavailable() !== undefined ? new Map() : new Map(houses.flatMap((house) => (house.inboxes ?? []).map((inbox) => {
      const key = stateKey(house.name, inbox.name);
      const seen = read.generations.get(key);
      if (seen !== undefined) return [key, seen] as const;
      const live = this.store.inboxGeneration(house.name, inbox.name);
      // None live: given one now, recorded as this read's own, so its later pass binds the same (never taken for a
      // replacement). One a write made since (higher than the mark, not this read's) is a replacement: stale.
      if (live === undefined) {
        const given = this.store.ensureInboxGeneration(house.name, inbox.name);
        read.generations.set(key, given);
        return [key, given] as const;
      }
      return [key, live <= read.mark ? live : 0] as const;
    })));
    // Bound to who they are now. A bot held back (its name's earlier deletion still under way) has no incarnation yet:
    // what is polled meanwhile is not delivered to it (it gets the events that come after it is placed).
    this.seam.setHouses(houses);
    for (const [key, controller] of this.active) {
      const found = houses.filter(h => inboxesSwitch(h)).flatMap(h => (h.inboxes ?? []).map(i => ({ key: stateKey(h.name, i.name), inbox: i }))).find(i => i.key === key);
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
    // While the consumer is off or not working nothing is read: every lock held for an inbox is let go (§4.3, Off).
    // A source its provider can't read now (off, or settings it does not take) holds no lock either (review M3).
    const wanted = !this.consumerOn() ? new Map<string, { house: string; inbox: HouseInbox }>() : new Map(houses.filter(h => inboxesSwitch(h)).flatMap(h => (h.inboxes ?? []).filter(i => i.enabled && this.seam.available(i)).map(i => [stateKey(h.name, i.name), { house: h.name, inbox: i }] as const)));
    for (const [key, lease] of this.leases) {
      const want = wanted.get(key);
      // The same source, of the same activation of its provider: kept. Another activation asks for its own lock (M2).
      if (want && JSON.stringify(want.inbox.source) === lease.source && this.seam.provider(want.inbox.source.kind) === lease.provider) continue;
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
      const provider = this.seam.provider(inbox.source.kind);
      const abort = new AbortController();
      const lease: Lease = { source: JSON.stringify(inbox.source), provider, abort };
      let taking: Promise<(() => void) | undefined> | null;
      // One inbox's lock that can't be asked for (its provider refusing what it is given) holds up no other inbox and no
      // reload: it holds no lock, reads nothing, and is asked again at the next pass (review M3).
      try { taking = this.seam.leaseFor(house, inbox, abort.signal, (holder) => { lease.waiting = holder; }); } catch { continue; }
      if (taking === null) { // it reads no messenger's bot
        this.noBot.set(key, { source: lease.source, provider });
        continue;
      }
      this.leases.set(key, lease);
      void taking.then((release) => {
        if (!release) return;
        if (abort.signal.aborted) return release();
        lease.release = release;
        lease.waiting = undefined;
      }, () => {
        // Refused asynchronously: no lock, nothing read; the next pass asks again.
        if (this.leases.get(key) === lease) this.leases.delete(key);
      });
    }
  }

  /**
   * Whether inbox `key` may read `source` now: it holds the lock of the bot the source reads, for that very source, or
   * the source reads no bot (or nothing else reads bots here). Never once stopped.
   */
  private mayRead(key: string, source: PollSource): boolean {
    if (this.stopped) return false;
    const provider = this.seam.provider(source.kind);
    const lease = this.leases.get(key);
    if (lease) {
      // Asked of another activation of its provider (turned off and on since): it waits for its own lock, asked now (M2).
      if (lease.provider !== provider) { this.lease(this.houses); return false; }
      return lease.release !== undefined && lease.source === JSON.stringify(source);
    }
    if (!this.seam.leasing) return true;
    const none = this.noBot.get(key);
    if (none?.source === JSON.stringify(source) && none.provider === provider) return true;
    // Not asked yet (its provider came on since the last pass): asked now, read once it is settled.
    this.lease(this.houses);
    const settled = this.noBot.get(key);
    return settled?.source === JSON.stringify(source) && settled.provider === provider;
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
    // A kind no provider describes now (its plugin off), or settings its provider does not take now (an upgrade that
    // changed its schema): no fingerprint of it counts, so what is kept stays as it is, never taken for a source change
    // (its counts shown, its pending events guarded); nothing reads or writes it until its provider takes it again (re-check M6).
    if (!this.seam.fingerprinted(inbox)) return saved ?? empty("");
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
    const inboxes = this.shownInboxes(house);
    // Inboxes unavailable (their records not upgraded): each says why, as its error.
    const problem = this.unavailable();
    // The consumer off or not working: nothing is checked, settings and events are kept (said on each, §6.1).
    const consumer = this.consumerState?.();
    const off = consumer && consumer.state !== "on" ? consumer.words : undefined;
    return inboxes.map(inbox => {
      // Served as kept: masked once, as it came in (`redact`).
      const { cursor, seen, pending, fingerprint, notifications, ...kept } = this.state(house, inbox);
      // An address refused: the owner reads why (its host), where the state keeps the bots' words. The check's own words
      // are in memory only (no host in the plugin's state): after a restart, what the destination's record says now, or
      // that the next check says why (review m4).
      const refusal = kept.error === InboxDestinationError.BOT_WORDS ? this.refusalWords(house, inbox) : undefined;
      // Its source unreadable now (its provider off, or settings it no longer takes): said, its counts kept (review M6).
      const unavailable = off === undefined ? this.seam.unavailableWords(inbox) : undefined;
      const status = refusal === undefined ? kept : { ...kept, error: refusal };
      const source = inbox.source;
      // Write-only: no credential leaves, only what describes it.
      return {
        inbox: { ...inbox, source: withoutCredentials(source, this.seam.description(source.kind)) },
        // What it watches, from the URL as shown (its hidden parts never in it).
        target: inboxTarget(source) ?? null,
        urlHidden: "url" in source && inboxUrlView(source.url).hidden,
        credentials: Object.fromEntries(sourceCredentials(source, this.seam.description(source.kind)).map(({ at, value, token }) => [at, describeCredential(value, token ? "token" : "opaque")])),
        status: { ...status, ...(problem === undefined ? {} : { error: problem }), pendingCount: pending.length, running: this.active.has(stateKey(house, inbox.name)), ...this.waiting(stateKey(house, inbox.name)), ...(paused === undefined ? {} : { paused }), ...(off === undefined ? {} : { off }), ...(unavailable === undefined ? {} : { unavailable }) },
      };
    });
  }
  /**
   * The workspace's inboxes as `list` shows them, whole (credentials too): as set to run, or as written in a paused
   * workspace. What the revision beside each view is of: it matches the config only while the config holds the same.
   */
  shownInboxes(house: string): readonly HouseInbox[] {
    return this.pausedReason(house) === undefined ? this.houses.find(h => h.name === house)?.inboxes ?? [] : this.pausedHouses.get(house)!.inboxes;
  }

  async edit<T>(house: string, name: string, action: () => Promise<T>): Promise<T> {
    const problem = this.unavailable();
    if (problem !== undefined) throw new HouseholdError(problem);
    const key = stateKey(house, name);
    if (this.blocked.has(key)) throw new HouseholdError("Inbox settings are being saved");
    this.blocked.add(key);
    const work = (async () => {
      this.active.get(key)?.abort();
      await this.finished.get(key);
      return await action();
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
        // To the incarnation it was read for (none live: retired, nothing to write).
        const generation = this.store.inboxGeneration(house, name);
        if (generation !== undefined) this.store.saveInboxState(house, name, generation, JSON.stringify(state));
      });
    }
  }
  assertChange(house: string, input: HouseInbox) {
    const old = this.config(house, input.name, true);
    // A kind no one describes now (its provider off), or settings its provider does not take now, has no fingerprint to
    // compare: any change of its source counts (re-check M6).
    const described = this.seam.fingerprinted(old) && this.seam.fingerprinted(input);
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
  async stop() {
    // First: no check is started or admitted from now (a manual one, a tick), and no lock taken again.
    this.stopped = true;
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

  // ---- the consumer's side (p5-design.md §3.7 c; `ctx.inbox` of the plugin with the registry grant inbox-delivery) ----

  /**
   * Whether the inboxes' consumer (the plugin `inbox`) is on now, and what checks an inbox now through it (`checkNow`).
   * None: no consumer known (a unit test of the owner's side alone): every inbox counts as one to read.
   */
  private readonly consumerState?: InboxOptions["consumer"];
  /**
   * Why no check is admitted now though the consumer runs, or undefined (P5.6 re-check H1): it came on in a reload that has
   * not yet applied its config to inboxes (eligibility, the inboxes, the withdrawals: its early pass), so nothing is
   * checked, posted or advanced by the config before; a reload that fails before that keeps it closed.
   */
  private gated: string | undefined;
  /** Close (words) or open (undefined) the admission of checks while a reload turning the consumer on applies its config. */
  gateChecks(words: string | undefined): void {
    this.gated = words;
  }
  /**
   * The same gate for inboxes of source kinds whose provider came (or went) in a reload not yet applied to inboxes (P5.7
   * review H1): their checks are refused (`words`) until that reload's early pass has given core the new inboxes
   * (`openKinds`), so a provider that came on reads nothing by the settings before; a reload that fails first keeps them
   * refused. Every other inbox is checked as ever.
   */
  private readonly gatedKinds = new Map<string, string>();
  gateKinds(kinds: readonly string[], words: string): void {
    for (const kind of kinds) this.gatedKinds.set(kind, words);
  }
  openKinds(): void {
    this.gatedKinds.clear();
  }
  /** Whether the consumer is on (none known: on). Off or failed, no lock is held for an inbox and nothing is checked. */
  private consumerOn(): boolean {
    const consumer = this.consumerState?.();
    return consumer === undefined || consumer.state === "on";
  }
  /**
   * The consumer was turned on, off, or failed (the host's word): the locks follow (released while it is not on, taken
   * again once it is). Called after its run ended, so the checks it left are already let go (`consumerEnded`).
   */
  consumerChanged(): void {
    this.lease(this.houses);
  }
  /**
   * A provider of inbox source kinds came or went (the host's word, as the plugin's state is set: disable step 2, or as it
   * comes on; P5.7 review M2): each check under way whose kind's provider is no longer the one it was admitted with stops
   * now, an administrative stop (its signal aborted: no failure counted, no backoff, no incident; its cursor and the
   * events still waiting kept as saved), never a failure the plugin's going takes for the source's. Then the locks follow.
   */
  providersChanged(): void {
    const inboxes = new Map(this.houses.flatMap((house) => (house.inboxes ?? []).map((inbox) => [stateKey(house.name, inbox.name), inbox] as const)));
    for (const [key, check] of this.checks) {
      const inbox = inboxes.get(key);
      if (!inbox || this.seam.provider(inbox.source.kind) !== check.provider) check.controller.abort();
    }
    this.lease(this.houses);
  }
  /**
   * The consumer's run ended (turned off, failed, Household stopping): its checks are stopped and let go now, whatever its
   * code still does (each `ctx.inbox` member refuses it from its end on), so an owner's edit waiting for one goes on.
   */
  consumerEnded(): void {
    for (const [key, check] of [...this.checks]) {
      check.controller.abort();
      this.letGo(key, check);
    }
    // Its run over: the locks it read bots under go (taken again once it is on).
    this.lease(this.houses);
  }
  /** Check `check` of inbox `key` over: its admission's records gone (only its own), its waiters told. */
  private letGo(key: string, check: Check): void {
    if (this.checks.get(key) !== check) return;
    this.checks.delete(key);
    this.active.delete(key);
    this.reading.delete(key);
    this.finished.delete(key);
    check.finish();
  }

  /** The running workspaces whose inboxes are on (core's own reader of the switch), for the consumer. */
  consumerHouses(): string[] {
    if (this.stopped || this.unavailable() !== undefined) return [];
    return this.houses.filter((house) => inboxesSwitch(house)).map((house) => house.name);
  }

  /** A running workspace's inboxes as the consumer reads them (envelopes, M8), each with the incarnation its entry is bound to while live. */
  consumerList(house: string): InboxEnvelope[] {
    return this.seam.list(house).map((envelope) => {
      const generation = this.boundLive(house, envelope.name);
      return generation === undefined ? envelope : { ...envelope, generation };
    });
  }

  /**
   * One check of inbox `name`, admitted as the owner's "Check now" and the scheduler's ticks always were (same order, same
   * words): its records kept for its run (`active`, `reading`, `finished`: what an edit stops and waits for, what a source
   * change aborts), `work` handed its incarnation, whether that keeps the ids from before incarnations, core's fingerprint
   * of its source and the signal that stops it.
   */
  async check<T>(house: string, name: string, work: (check: InboxCheck) => Promise<T>): Promise<T> {
    if (this.stopped) throw new HouseholdError("Household is stopping"); // nothing is admitted once it is
    const problem = this.unavailable();
    if (problem !== undefined) throw new HouseholdError(problem);
    // Its consumer just turned on, by a reload not yet applied to inboxes: the settings before it check nothing (H1).
    if (this.gated !== undefined) throw new HouseholdError(this.gated);
    const paused = this.pausedReason(house);
    if (paused !== undefined) throw new HouseholdError(`This workspace ${pausedWords(paused)}`);
    const inbox = this.config(house, name);
    // Its kind's provider just came or went, by a reload not yet applied to inboxes: checked by those settings only (H1).
    const kindGate = this.gatedKinds.get(inbox.source.kind);
    if (kindGate !== undefined) throw new HouseholdError(kindGate);
    if (!inboxesSwitch(this.houses.find(h => h.name === house)!)) throw new HouseholdError("Inboxes are off in this workspace. Turn them on in Settings.");
    if (!inbox.enabled) throw new HouseholdError("Resume this inbox before polling");
    if (!this.seam.available(inbox)) throw new HouseholdError(`This inbox's source (${inbox.source.kind}) is unavailable now: its settings and events are kept`);
    const key = stateKey(house, name);
    if (this.blocked.has(key)) throw new HouseholdError("Inbox settings are being saved");
    if (this.active.has(key)) throw new HouseholdError("This inbox is already being checked");
    if (this.active.size >= 4) throw new HouseholdError("Other inboxes are being checked; try again shortly");
    if (!this.mayRead(key, inbox.source)) throw new HouseholdError(this.waiting(key).waiting ? `This inbox is ${this.waiting(key).waiting}` : "This inbox waits for its bot, which another part of this Household still reads");
    // The incarnation this entry is of (its read's): everything it saves goes to that one alone, never to one made after.
    const generation = this.boundLive(house, name);
    if (generation === undefined) throw new HouseholdError("This inbox was just removed or made again: it is checked once that is applied");
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const fingerprint = this.seam.fingerprint(inbox.source);
    const check: Check = { controller, generation, fingerprint, provider: this.seam.provider(inbox.source.kind), finish };
    this.checks.set(key, check);
    this.active.set(key, controller);
    this.reading.set(key, JSON.stringify(inbox.source));
    this.finished.set(key, done);
    try {
      return await work(Object.freeze({ generation, legacyIds: this.store.inboxLegacyIds(generation), fingerprint, signal: controller.signal }));
    } finally {
      this.letGo(key, check);
    }
  }

  /** The check of inbox `name` under way for incarnation `generation`, or a refusal in words: what the consumer acts in. */
  private checkOf(house: string, name: string, generation: unknown): Check {
    const check = this.checks.get(stateKey(house, name));
    if (!check || check.generation !== generation) throw new HouseholdError("An inbox is read, saved and delivered from within its check (ctx.inbox.check) and for its incarnation only");
    return check;
  }

  /** The owner's words of inbox `inbox`'s refused address: the last check's, else its record's now, else a pointer to the next check. */
  private refusalWords(house: string, inbox: HouseInbox): string {
    const known = this.refused.get(stateKey(house, inbox.name));
    if (known !== undefined) return known;
    const recorded = this.seam.refusal(house, inbox);
    if (recorded !== undefined) return this.errorWords(inbox, new InboxPollError(recorded), REFUSED_UNKNOWN);
    return REFUSED_UNKNOWN;
  }

  /**
   * The consumer's poll of inbox `name` within its check: under the lock of the messenger bot its source reads (held for
   * that very source), cut by the check's signal too; what comes back masked (the seam's). A failure rejects with words
   * fit for the owner and the bots alike: an inbox source's own masked, an address refused said without the address
   * (the owner reads why on the inbox's page: `list`), anything else the generic line.
   */
  async consumerPoll(house: string, name: string, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
    const key = stateKey(house, name);
    const check = this.checks.get(key);
    if (!check) throw new HouseholdError("An inbox is read from within its check (ctx.inbox.check)");
    const inbox = this.config(house, name);
    // A source that reads a messenger's bot reads it only while the inbox holds the bot's lock (`lease`).
    // Every read of a bot under its lock, held for this very source: none without it, ever.
    if (!this.mayRead(key, inbox.source)) throw new HouseholdError("This inbox waits for its bot, which another part of this Household still reads");
    // What masks its failure's words, taken while its kind is described (its provider may stop while this runs).
    const masks = this.masksOf(inbox);
    const reading = this.seam.pollInbox(house, inbox, cursor, AbortSignal.any([signal, check.controller.signal]));
    this.reads.set(key, reading);
    try {
      return await reading;
    } catch (error) {
      // Its address refused (unavailable, moved, waiting for it), by the seam's check or at a provider's own request:
      // the owner reads why (its host), bots get words without it.
      if (error instanceof InboxDestinationError || (error instanceof OwnedRequestError && error.refused)) {
        const owners = error instanceof OwnedRequestError ? new InboxPollError(error.words) : error;
        this.refused.set(key, this.errorWords(inbox, owners, GENERIC_FAILURE, masks));
        throw new HouseholdError(InboxDestinationError.BOT_WORDS);
      }
      // A provider's request that failed (its connection, its time): said without the address, as checks always said it.
      if (error instanceof OwnedRequestError) throw new HouseholdError(POLL_FAILED);
      throw new HouseholdError(this.errorWords(inbox, error, GENERIC_FAILURE, masks));
    } finally {
      if (this.reads.get(key) === reading) this.reads.delete(key);
    }
  }

  /**
   * The consumer's save of inbox `name`'s state within its check, for its incarnation: one conditional statement, only
   * while that incarnation is live; never a state of another fingerprint than core's of its source as the check was
   * admitted (its kind described then): so nothing resets what is kept of an inbox whose kind no one describes, and a
   * check whose provider stopped while it ran still saves what it counted, as before (P5.6, open item 2).
   */
  consumerSave(house: string, name: string, generation: number, state: string): boolean {
    const check = this.checkOf(house, name, generation);
    if (typeof state !== "string" || this.unavailable() !== undefined) return false;
    let fingerprint: unknown;
    try { fingerprint = (JSON.parse(state) as { fingerprint?: unknown } | null)?.fingerprint; } catch { return false; }
    if (fingerprint !== check.fingerprint) return false;
    return this.store.saveInboxState(house, name, generation, state);
  }

  /** The consumer's post of an event within its check, for its incarnation (bound and live), through core's seam. */
  async consumerPost(house: string, name: string, item: unknown, options: InboxDeliveryOptions): Promise<void> {
    this.checkOf(house, name, options?.generation);
    if (this.boundLive(house, name) !== options.generation) throw new HouseholdError("Inbox removed or made again during poll");
    await this.seam.postItem(house, name, item, options.delivery);
  }

  /** The consumer's delivery of an event to `pet` within its check, for its incarnation (bound and live), through core's seam. */
  consumerDeliver(house: string, name: string, pet: string, item: unknown, receivedAt: string | undefined, options: InboxDeliveryOptions): void {
    this.checkOf(house, name, options?.generation);
    if (this.boundLive(house, name) !== options.generation) throw new HouseholdError("Inbox removed or made again during poll");
    this.seam.deliverItem(house, name, pet, item, receivedAt, options.delivery, options.generation);
  }

  /**
   * The owner's "Check now" (`POST …/inboxes/:name/poll`): one check of the inbox through the consumer, its answer the
   * inbox as it stands after. Refused in words while Household stops, inboxes are unavailable, its workspace is paused, or
   * the consumer is off or not working (409).
   */
  async run(house: string, name: string): Promise<InboxView> {
    if (this.stopped) throw new HouseholdError("Household is stopping");
    const problem = this.unavailable();
    if (problem !== undefined) throw new HouseholdError(problem);
    const paused = this.pausedReason(house);
    if (paused !== undefined) throw new HouseholdError(`This workspace ${pausedWords(paused)}`);
    this.config(house, name);
    const consumer = this.consumerState?.();
    if (consumer && consumer.state !== "on") throw Object.assign(new HouseholdError(consumer.words), { status: 409 });
    if (!consumer?.checkNow) throw Object.assign(new HouseholdError("Inboxes are not checked here"), { status: 409 });
    await consumer.checkNow(house, name);
    return this.list(house).find(v => v.inbox.name === name)!;
  }

  /** What masks an inbox's texts, by its kind's description now; none when no one describes it (its provider off). */
  private masksOf(inbox: HouseInbox): InboxMasks | undefined {
    try { return this.seam.masks(inbox); } catch { return undefined; }
  }

  /**
   * A failure's words as the owner reads them: an inbox source's own (`InboxPollError`, or a plugin provider's words)
   * masked with its kind's masks (`masks`, those taken for the check), else `generic`; with no masks to be had, `generic`
   * alone (it names nothing).
   */
  private errorWords(inbox: HouseInbox, error: unknown, generic: string, masks = this.masksOf(inbox)): string {
    if (!(error instanceof InboxPollError || error instanceof HouseholdError) || !masks) return generic;
    return ingestItem({ id: "error", title: "", text: error.message }, masks).text;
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
