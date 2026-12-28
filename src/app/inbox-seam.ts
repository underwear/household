import { createHash, createHmac } from "node:crypto";
import { HouseholdError } from "../core/errors";
import { inboxesSwitch } from "../core/house-features";
import { InboxPollError, inboxItemSchema, pollResultSchema, type HouseInbox, type InboxItem, type PollResult, type PollSource } from "../core/house-inboxes";
import type { House } from "../core/household";
import { CORE_INBOX_KINDS, fingerprintInput, knownInboxKind, parseKindFields, type SourceFields } from "../core/inbox-kinds";
import type { DescribedInboxSource, InboxCheck, InboxDeliveryOptions, InboxEnvelope } from "../core/plugin";
import type { Poller, SourceFetch } from "../infra/inbox-pollers";
import type { InboxDestinations } from "./inbox-destinations";
import { OwnedRefused, type OwnedTarget } from "./owned-fetch";
import { inboxMasks, ingestItem, remaskItem, type InboxMasks } from "./inbox-masking";

/*
 * The inbox seams (p5-design.md §3.7, P5.5), core's: between an inbox's source kind's provider and the inboxes'
 * consumer, through core. Core reads the owner's config (the envelope and the source), calls the kind's provider with
 * that kind's source alone (and, for core's own kinds, a fetch screened and pinned to the inbox's owner destination),
 * checks what it returns and masks every item before the consumer sees it. The consumer reads envelopes only, polls an
 * inbox by its name, and hands events back: core checks the workspace, the switch, the inbox and the audience, masks
 * them again (a no-op on what the seam masked), and the delivery fixes the sender (`trust: "guest"`), `relayed` and
 * the frame (`Chat.deliverInbox`); the consumer sets none of them. Today's consumer is core's `HouseInboxes`; the
 * plugin `inbox` takes its place in P5.6 through `ctx.inbox`, which is this seam's consumer side.
 */

/**
 * A source kind's provider as the seam calls it: core's own (today's pollers), or a plugin's contribution called as its
 * code (app/plugin-host.ts). `get`: for core's kinds, the fetch of the inbox's owner destination; a plugin reaches it
 * through its own `ctx.net.fetchOwned`. `name`: the inbox's title, which an event may say.
 */
export interface SourceProvider {
  /** Whose it is: core, or a plugin's id. */
  owner: string;
  described: DescribedInboxSource;
  /**
   * `owned`: for a plugin's kind, this inbox's own owner destination (its record's targets) alone, as it stands at each
   * request: what its `fetchOwned` reaches while the call runs, never another inbox's record of the same origin (P5.6
   * review H2), and nothing once the inbox is paused, removed, its source changed or its workspace no longer running.
   */
  poll(source: SourceFields, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, name: string, scope: string, get?: SourceFetch, owned?: () => readonly OwnedTarget[]): Promise<unknown>;
  /** `draft`: a plugin provider's draft destination for this call alone (its `fetchOwned` reaches it while the call runs). */
  test?(source: SourceFields, signal: AbortSignal, name: string, get?: SourceFetch, draft?: readonly OwnedTarget[]): Promise<unknown>;
  /** `inbox`: the inbox it is taken for (what whoever waits for its bot is told, in core's words); never given to a plugin. */
  lease?(source: SourceFields, signal: AbortSignal, waiting: (holder: string) => void, inbox?: { house: string; name: string }): Promise<(() => void) | undefined> | null;
}

/** An inbox's destination refused (unavailable, moved, waiting for its address): the owner's words, and the bots' (no address in them). */
export class InboxDestinationError extends InboxPollError {
  /** What bots are told of it (and what the consumer keeps): no address in it. */
  static readonly BOT_WORDS = "Its address can't be reached as it was saved; the owner sees why in the workspace's Inboxes.";
  readonly botWords = InboxDestinationError.BOT_WORDS;
}

/** `promise`, or a rejection with `words` as soon as `signal` aborts (what it would give is then not waited for). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, words: string): Promise<T> {
  if (signal.aborted) { promise.catch(() => {}); return Promise.reject(new InboxPollError(words)); }
  return new Promise<T>((resolve, reject) => {
    const cut = () => { promise.catch(() => {}); reject(new InboxPollError(words)); };
    signal.addEventListener("abort", cut, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", cut); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", cut); reject(error); });
  });
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * An inbox's own secret for what its alert ids are made of (`alertKey`): the install key's HMAC of its workspace and
 * id. Not of its address (a bot sees alert ids and could test guesses at an address), and the same across a credential
 * rotation; another inbox's, another install's, differ. The upgrade's migration converts kept cursors with it too. A
 * provider gets this, never the install key.
 */
export function alertScope(key: Uint8Array, house: string, inbox: string): string {
  return createHmac("sha256", key).update(`inbox-alerts\0${house}\0${inbox}`).digest("hex");
}

/**
 * Core's fingerprint of a source (§3.7 a): its kind's declared identity (`fingerprintInput`), hashed. An inbox's state
 * resets when it changes; credentials and TLS settings are never in it (a rotation keeps the state).
 */
export const inboxFingerprint = (described: Pick<DescribedInboxSource, "identity">, source: SourceFields): string => hash(fingerprintInput(described, source));

/** Core's own kinds as providers: today's pollers (`poll`, with its `test`), each given the inbox's owner-destination fetch. */
export function coreProviders(poll: Poller): ReadonlyMap<string, SourceProvider> {
  return new Map(CORE_INBOX_KINDS.map((described) => [described.kind, {
    owner: "core",
    described,
    poll: (source, cursor, initial, signal, name, scope, get) => poll(source as PollSource, cursor, initial, signal, name, scope, get),
    // A health check's test checks once and says how it answered (its state untouched); any other reads without
    // acknowledging (a Telegram bot's updates are left for its next poll).
    test: (source, signal, name, get) => (poll.test ?? poll)(source.kind === "health" ? { ...(source as PollSource), failures: 1 } as PollSource : source as PollSource, undefined, source.kind === "health" ? "latest" : "new", signal, name, undefined, get),
  } satisfies SourceProvider]));
}

/**
 * The consumer's side of the seams as `ctx.inbox` reaches it (app/plugin-host.ts adds the plugin's own checks: its run
 * alive, names, ref-shaped ids): core's owner side (`HouseInboxes`) over the seam, so every check is admitted by core,
 * and everything of it (read, save, post, delivery) happens within it, for its incarnation. `ended`: the consumer's run
 * ended (its checks let go); `ownedTargets`: what a provider's `ctx.net.fetchOwned` may reach.
 */
export interface InboxConsumerSide {
  houses(): string[];
  list(house: string): InboxEnvelope[];
  audience(house: string, name: string): string[];
  poll(house: string, name: string, cursor: string | undefined, signal: AbortSignal): Promise<PollResult>;
  lease(house: string, name: string, signal: AbortSignal, waiting: (holder: string) => void): Promise<(() => void) | undefined> | null;
  check<T>(house: string, name: string, work: (check: InboxCheck) => Promise<T>): Promise<T>;
  save(house: string, name: string, generation: number, state: string): boolean;
  post(house: string, name: string, item: unknown, options: InboxDeliveryOptions): Promise<void>;
  deliver(house: string, name: string, pet: string, item: unknown, receivedAt: string | undefined, options: InboxDeliveryOptions): void;
  ownedTargets(kinds: readonly string[]): OwnedTarget[];
  ended(): void;
}

export interface InboxSeamDeps {
  /** Core's own kinds' providers (`coreProviders`). */
  core: ReadonlyMap<string, SourceProvider>;
  /** The active plugins' providers, by kind (their kinds only, never one core describes). */
  plugins?: () => ReadonlyMap<string, SourceProvider>;
  /** Inboxes' owner destinations: core's kinds' requests go to them screened and pinned. None: unscreened (a unit test of the seam). */
  destinations?: InboxDestinations;
  /** Where events go once core has checked them: the post into the channel's inbox place, the delivery to a bot (`Chat`). */
  deliver: { post(house: string, inbox: HouseInbox, item: InboxItem): Promise<void>; pet(house: string, inbox: HouseInbox, pet: string, item: InboxItem, receivedAt?: string, generation?: number): void };
  /** The inbox's live incarnation (`InboxIncarnationStore`): what a delivery given none is of. None: no generations here. */
  generationOf?(house: string, name: string): number | undefined;
  /** This install's key (`installKey`): what keys an inbox's own secret (`alertScope`), never given to a provider. */
  key: Uint8Array;
  /** Subscribers by incarnation (D-37): an audience is a subscriber whose incarnation, as the config was taken, is live now. None: every subscriber. */
  incarnations?: { of(house: string, pet: string): string | undefined; live(id: string): boolean };
  /** Core's lock of a messenger bot, for a core kind that names one (`described.messengerBot`): none does since P5.7. */
  hold?: (source: PollSource, inbox: { house: string; name: string }, signal: AbortSignal, waiting: (holder: string) => void) => Promise<(() => void) | undefined> | null;
  /** The plugin on now that reads `kind` but can run none of its programs (python3 missing): its label and why. */
  stalled?: (kind: string) => { label: string; reason: string } | undefined;
  /** The installed plugin, not on now (off, or not working), that provides `kind`: what an inbox of it is said with. */
  needs?: (kind: string) => { id: string; label: string; failed?: boolean } | undefined;
  /**
   * The bot a source of a kind that names one reads (`<platform>:<bot>`, the registry's `inboxBot`), or undefined when it
   * can't be told: such a source is not read (no lock can be taken for it, P5.7 review m2). None: not weighed (a test).
   */
  inboxBot?: (source: SourceFields) => string | undefined;
}

/** Why a source can't be read now, as the owner reads it: its kind's plugin installed but not on, or none reads it. */
function noProviderWords(kind: string, needs: InboxSeamDeps["needs"]): string {
  let plugin: { id: string; label: string; failed?: boolean } | undefined;
  try { plugin = needs?.(kind); } catch { plugin = undefined; }
  if (plugin) return `not checked: it needs plugin ${plugin.label}, which is ${plugin.failed ? "not working" : `off (Settings → Plugins, or \`house plugin enable ${plugin.id}\`)`}; its settings and events are kept`;
  return `not checked: no plugin on now reads ${kind} sources; its settings and events are kept`;
}

/**
 * What a poll or a test of `kind` says, failed, when its plugin can run none of its programs (python3 missing): that,
 * with what brings it back, instead of the plugin's words for a failed read (which would send the owner to the server).
 */
function stalledWords(kind: string, stalled: InboxSeamDeps["stalled"]): string | undefined {
  let found: { label: string; reason: string } | undefined;
  try { found = stalled?.(kind); } catch { found = undefined; }
  return found && `Not checked: plugin ${found.label} can't read it, because ${found.reason}. Install python3 where Household runs; the next check finds it`;
}

/** What is said of a source whose kind names a bot that can't be told from it. */
const UNKEYED_WORDS = "not checked: its bot can't be told from its token (a bot's id is at most 20 digits); edit its token";

export class InboxSeam {
  /** The running workspaces, as the config was last taken. */
  private houses: House[] = [];
  /** Each subscriber's incarnation as the config was last taken, by `house/pet`. */
  private subscribed = new Map<string, string | undefined>();

  constructor(private readonly deps: InboxSeamDeps) {}

  /** The running workspaces as the config is taken (paused ones are not: nothing of theirs is read or delivered). */
  setHouses(houses: House[]): void {
    this.houses = houses;
    // Bound to who they are now. A bot held back (its name's earlier deletion still under way) has no incarnation yet:
    // what is polled meanwhile is not delivered to it (it gets the events that come after it is placed).
    this.subscribed = new Map(houses.flatMap((house) => (house.inboxes ?? []).flatMap((inbox) => inbox.pets.map((pet) => [`${house.name}/${pet}`, this.deps.incarnations?.of(house.name, pet)] as const))));
  }

  /** The inboxes with a destination's record kept (none without destinations). */
  recorded(): { house: string; name: string }[] {
    try { return this.deps.destinations?.recorded() ?? []; } catch { return []; }
  }

  /**
   * Why inbox `inbox`'s address can't be used now, as its destination's record says (its host in it: the owner's words
   * alone), or undefined: none refused as recorded (a refusal at a request's own time is known only to the check that met it).
   */
  refusal(house: string, inbox: HouseInbox): string | undefined {
    try {
      const view = this.deps.destinations?.view(house, inbox);
      return view?.state === "unavailable" ? view.reason : undefined;
    } catch { return undefined; }
  }

  /** An inbox retired (its deletion applied): its destination's record goes too. */
  retired(house: string, name: string): void {
    try { this.deps.destinations?.forget(house, name); } catch { /* removed at its next save, or void by the match rule */ }
  }

  /** The provider of `kind` now: core's for its kinds; an active plugin's for its own. */
  provider(kind: string): SourceProvider | undefined {
    return this.deps.core.get(kind) ?? this.deps.plugins?.().get(kind);
  }

  /** The description of `kind`, by whoever provides it now. */
  described(kind: string): DescribedInboxSource | undefined {
    return this.provider(kind)?.described;
  }

  /**
   * What core knows of `kind` whoever reads it now (P5.6): its own description of a kind household.yaml has held
   * (`KNOWN_INBOX_KINDS`: what is masked, shown and fingerprinted of it never depends on a plugin being on), else its
   * provider's; none for a kind no one describes now (what is kept of it is then left as it is).
   */
  description(kind: string): DescribedInboxSource | undefined {
    return knownInboxKind(kind) ?? this.described(kind);
  }

  /** Whether the seam can lock what a source reads (a messenger bot): core's lock, or a plugin provider's `lease`. */
  get leasing(): boolean {
    // A provider of a kind that names a messenger bot counts, lease or not: its sources are read under a lock or not at all.
    return this.deps.hold !== undefined || [...(this.deps.plugins?.().values() ?? [])].some((provider) => provider.lease !== undefined || provider.described.messengerBot !== undefined);
  }

  /** Whether the subscriber is an audience now: its incarnation as the config was taken, still live. */
  admits(house: string, pet: string): boolean {
    if (!this.deps.incarnations) return true;
    const id = this.subscribed.get(`${house}/${pet}`);
    return id !== undefined && this.deps.incarnations.live(id);
  }

  /** The inbox as configured in a running workspace; throws otherwise. */
  config(house: string, name: string): HouseInbox {
    const inbox = this.houses.find((each) => each.name === house)?.inboxes?.find((each) => each.name === name);
    if (!inbox) throw new HouseholdError("Inbox not found");
    return inbox;
  }

  /** An inbox's subscribers admitted now (`admits`), quiet ones included (they get its history, never woken). */
  audienceOf(house: string, pets: readonly string[]): string[] {
    return pets.filter((pet) => this.admits(house, pet));
  }

  /** Core's fingerprint of an inbox's source, by its kind's description (core's for today's kinds). */
  fingerprint(source: SourceFields): string {
    const described = this.description(source.kind);
    // A kind no one describes now has no identity to read: its state is kept as it is until its provider is back.
    return described ? inboxFingerprint(described, source) : hash({ kind: source.kind, unavailable: true });
  }

  /** What masks an inbox's items: its kind's described credentials and URL destination, from the owner's config. */
  masks(inbox: Pick<HouseInbox, "source">): InboxMasks {
    const described = this.description(inbox.source.kind);
    if (!described) throw new InboxPollError(`Its source kind ${inbox.source.kind} is unavailable now`);
    return inboxMasks(inbox.source, described);
  }

  /**
   * The source as its provider is handed it: its kind's own fields parsed by the kind's schema (core's kinds are parsed
   * as the config is read), its `kind` beside them; never another inbox's, never the envelope.
   */
  private sourceFor(provider: SourceProvider, inbox: Pick<HouseInbox, "source">): SourceFields {
    // Core's kinds, and those household.yaml has always held (the http family, plugin Inboxes' since P5.6): as the config
    // parsed them, by core's own schema of them; another kind by its provider's.
    if (provider.owner === "core" || knownInboxKind(inbox.source.kind)) return inbox.source;
    const parsed = parseKindFields(provider.described.schema, inbox.source);
    if (!parsed.ok) throw new InboxPollError("This inbox's source settings are not ones its kind takes now: edit them in the workspace's Inboxes");
    return { kind: inbox.source.kind, ...parsed.fields };
  }

  /**
   * Why an inbox can't be read now, in the owner's words (no plugin on reads its kind; its settings not ones its kind
   * takes), or undefined when it can (`available`).
   */
  unavailableWords(inbox: Pick<HouseInbox, "source">): string | undefined {
    const provider = this.provider(inbox.source.kind);
    // Its kind's plugin installed but not on: said by the plugin, and what brings it back (as a channel of it is).
    if (!provider) return noProviderWords(inbox.source.kind, this.deps.needs);
    try { this.sourceFor(provider, inbox); } catch { return `not checked: its source settings are not ones ${provider.described.label} takes now; edit them in this inbox`; }
    if (this.unkeyed(provider, inbox)) return UNKEYED_WORDS;
    return undefined;
  }

  /** Whether `inbox`'s source names a messenger bot that can't be told from it (no lock can be taken for it: not read). */
  private unkeyed(provider: SourceProvider, inbox: Pick<HouseInbox, "source">): boolean {
    if (!provider.described.messengerBot || !this.deps.inboxBot) return false;
    try { return this.deps.inboxBot(inbox.source) === undefined; } catch { return true; }
  }

  /** Whether an inbox can be read now: its kind's provider is active and takes its source's settings. */
  available(inbox: Pick<HouseInbox, "source">): boolean {
    const provider = this.provider(inbox.source.kind);
    if (!provider) return false;
    try { this.sourceFor(provider, inbox); } catch { return false; }
    return !this.unkeyed(provider, inbox);
  }

  /**
   * Whether core's fingerprint of inbox `inbox`'s source counts now (re-check M6): its kind described (core's own for the
   * kinds household.yaml has always held, whoever reads them), and, while a provider reads it, its settings ones that
   * provider takes (an upgrade that changed its schema: what is kept is left as it is, never taken for a new source).
   */
  fingerprinted(inbox: Pick<HouseInbox, "source">): boolean {
    if (!this.description(inbox.source.kind)) return false;
    return !this.provider(inbox.source.kind) || this.available(inbox);
  }

  /** An inbox as its consumer reads it: the envelope, core's fingerprint, and whether it can be read; no field of its source. */
  envelope(inbox: HouseInbox): InboxEnvelope {
    return {
      name: inbox.name, title: inbox.title, enabled: inbox.enabled, intervalSeconds: inbox.intervalSeconds, channel: inbox.channel,
      pets: [...inbox.pets], quiet: [...inbox.quiet], delivery: inbox.delivery, initial: inbox.initial,
      // A kind no one describes now, or settings its provider does not take now, has no fingerprint (null): what is kept
      // of it is left as it is, and counted as kept (P5.6, open item 2; re-check M6).
      kind: inbox.source.kind, fingerprint: this.fingerprinted(inbox) ? this.fingerprint(inbox.source) : null, available: this.available(inbox),
    };
  }

  /** A running workspace's inboxes, envelopes only (M8). */
  list(house: string): InboxEnvelope[] {
    return (this.houses.find((each) => each.name === house)?.inboxes ?? []).map((inbox) => this.envelope(inbox));
  }

  /**
   * An inbox's audience now (§3.7 c): subscribed in the owner's config, at the incarnation they had when it was taken,
   * and bots of the workspace in that very config (the inbox's own snapshot, as P5.5 judged them; never the one bots were
   * placed by before, which a reload passes only once it has placed them: re-check 2, H1). One still being placed is
   * in it: its delivery waits, refused by the channel, and goes at a retry.
   */
  audience(house: string, name: string): string[] {
    const bots = this.houses.find((each) => each.name === house)?.pets ?? [];
    return this.audienceOf(house, this.config(house, name).pets).filter((pet) => bots.some((each) => each.name === pet));
  }

  /**
   * The fetch a core kind's source makes for this inbox (its owner destination, screened and pinned at each request),
   * checked first: one unavailable or still waiting for its address (or a mailbox's that moved) is refused with the
   * owner's words before anything runs.
   * Undefined: no destinations here (a unit test), or a kind that reaches no owner address.
   */
  private async fetchOf(house: string, inbox: HouseInbox, draft: boolean, signal: AbortSignal): Promise<SourceFetch | undefined> {
    const destinations = this.deps.destinations;
    if (!destinations) return undefined;
    // What waits on a lookup here (a mailbox's) is cut short by the poll's signal.
    const targets = draft ? await untilAborted(destinations.draft(house, inbox), signal, "Poll cancelled") : destinations.targets(house, inbox);
    if ("refused" in targets) throw new InboxDestinationError(targets.refused);
    if (targets.length === 0) return undefined;
    // Not unavailable (a URL's is classified and screened at its request, once); a draft's is checked at its request.
    // A mailbox's draft (a host and a port, no URL request to screen): screened now, ports included.
    if (draft && !("refused" in targets) && targets.length > 0) {
      const reach = destinations.reach(house, inbox);
      if (reach && "destination" in reach && reach.scheme === undefined) {
        const screened = await untilAborted(targets[0]!.screen(), signal, "Poll cancelled");
        if ("refused" in screened) throw new InboxDestinationError(screened.refused);
      }
    }
    const refused = draft ? undefined : await untilAborted(destinations.ready(house, inbox), signal, "Poll cancelled");
    if (typeof refused === "object") throw new InboxPollError(refused.transient);
    if (refused !== undefined) throw new InboxDestinationError(refused);
    const get = destinations.fetchFor(targets);
    // A refusal by the screen reaches the owner in its words (they name the host only, which bots never get: their
    // notice says only that it can't be reached as saved). A connection that failed stays the source's own failure,
    // said as the pollers always said it, without the address.
    return async (url, init) => {
      try { return await get(url, init); } catch (error) {
        if (error instanceof OwnedRefused && !init.signal.aborted) throw new InboxDestinationError(error.message);
        throw error;
      }
    };
  }

  /**
   * Polls `inbox` (as the consumer took it from the config: a change since stops it) through its kind's provider, with
   * its own source alone and its own secret scope; what comes back is checked and every item masked (ingestion).
   */
  async pollInbox(house: string, inbox: HouseInbox, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
    const provider = this.provider(inbox.source.kind);
    if (!provider) throw new InboxPollError(`Its source kind ${inbox.source.kind} is unavailable now`);
    const source = this.sourceFor(provider, inbox);
    const masks = this.masks(inbox);
    // Its destination checked first whoever provides its kind: one unavailable, waiting for its address or moved is
    // refused with the owner's words before anything runs (a plugin's own requests then go through its fetchOwned,
    // screened and pinned the same way, at each request).
    const fetch = await this.fetchOf(house, inbox, false, signal);
    const get = provider.owner === "core" ? fetch : undefined;
    // A plugin's kind reaches this inbox's own destination alone, screened at each request by its own record, and only
    // while this very inbox (its workspace, its name, its source) is still one to read (re-check H2).
    const owned = provider.owner === "core" ? undefined : () => this.boundTargets(house, inbox);
    let raw: unknown;
    try { raw = await provider.poll(source, cursor, inbox.initial, signal, inbox.title, alertScope(this.deps.key, house, inbox.name), get, owned); } catch (error) {
      const words = signal.aborted ? undefined : stalledWords(inbox.source.kind, this.deps.stalled);
      throw words ? new InboxPollError(words) : error;
    }
    const result = pollResultSchema.parse(raw);
    return { ...result, items: result.items.map((item) => ingestItem(item, masks)) };
  }

  /**
   * The targets of inbox `polled` of workspace `house` as it stands now (p5-design.md §3.6: the config checked at each
   * request): its destination's, while that inbox is still configured with the very source it was polled with, enabled,
   * in a running workspace whose inboxes are on; else none (never another inbox's of the same origin).
   */
  private boundTargets(house: string, polled: HouseInbox): OwnedTarget[] {
    const destinations = this.deps.destinations;
    if (!destinations) return [];
    const running = this.houses.find((each) => each.name === house);
    if (!running || !inboxesSwitch(running)) return [];
    const now = (running.inboxes ?? []).find((each) => each.name === polled.name);
    if (!now?.enabled || JSON.stringify(now.source) !== JSON.stringify(polled.source)) return [];
    const targets = destinations.targets(house, now);
    return "refused" in targets ? [] : targets;
  }

  /**
   * The owner destinations a provider of `kinds` may reach (its `ctx.net.fetchOwned`, p5-design.md §3.6 step 2): the
   * addresses of the enabled inboxes of those kinds in running workspaces whose inboxes are on, each screened by its
   * class at each request. None without destinations.
   */
  ownedTargets(kinds: readonly string[]): OwnedTarget[] {
    const destinations = this.deps.destinations;
    if (!destinations) return [];
    return this.houses.filter((house) => inboxesSwitch(house)).flatMap((house) => (house.inboxes ?? []).flatMap((inbox) => {
      if (!inbox.enabled || !kinds.includes(inbox.source.kind)) return [];
      const targets = destinations.targets(house.name, inbox);
      return "refused" in targets ? [] : targets;
    }));
  }

  /** The consumer's poll of an inbox by its name (`ctx.inbox.poll`): the one configured now, enabled, its workspace's inboxes on. */
  async poll(house: string, name: string, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
    const inbox = this.readable(house, name);
    return this.pollInbox(house, inbox, cursor, signal);
  }

  /** The owner's "Test connection" of a draft (`house`: its workspace): its destination classified for this call alone; what it says masked. */
  async test(house: string | undefined, draft: HouseInbox, signal: AbortSignal): Promise<PollResult> {
    const provider = this.provider(draft.source.kind);
    // Said as the inbox's status says it (its plugin named, and what brings it back): "Not checked: it needs plugin …".
    if (!provider) { const words = noProviderWords(draft.source.kind, this.deps.needs); throw new InboxPollError(words.charAt(0).toUpperCase() + words.slice(1)); }
    const source = this.sourceFor(provider, draft);
    const masks = this.masks(draft);
    if (this.deps.destinations && house === undefined) throw new HouseholdError("A test names its workspace");
    const get = provider.owner === "core" && house !== undefined ? await this.fetchOf(house, draft, true, signal) : undefined;
    // A plugin's kind: its draft's destination classified for this call alone, carried in the call (its fetchOwned's).
    let targets: readonly OwnedTarget[] | undefined;
    if (provider.owner !== "core" && house !== undefined && this.deps.destinations) {
      // Its preparation (a host and port resolved now) is cut short by the signal; the provider never runs after it.
      const classified = await untilAborted(this.deps.destinations.draft(house, draft), signal, "The test took too long");
      if ("refused" in classified) throw new InboxDestinationError(classified.refused);
      // A server's draft (a host and a port, not a URL: a mailbox): screened now, ports included, before its provider
      // runs, as a core kind's was; its program's run screens it again just before it starts.
      const reach = this.deps.destinations.reach(house, draft);
      if (classified.length > 0 && reach && "destination" in reach && reach.scheme === undefined) {
        const screened = await untilAborted(classified[0]!.screen(), signal, "The test took too long");
        if ("refused" in screened) throw new InboxDestinationError(screened.refused);
      }
      targets = classified;
    }
    if (signal.aborted) throw new InboxPollError("The test took too long");
    // No test of its own: unsupported, never a poll in its place (a poll may acknowledge what it reads at the source).
    if (!provider.test) throw new InboxPollError("This kind of source can't be tested before it is saved: save it, and its first check says how it went");
    // Answered within its time whatever the provider does: one that never settles is let go of at the abort.
    let raw: unknown;
    try { raw = await untilAborted(provider.test(source, signal, draft.title, get, targets), signal, "The test took too long"); } catch (error) {
      const words = signal.aborted ? undefined : stalledWords(draft.source.kind, this.deps.stalled);
      throw words ? new InboxPollError(words) : error;
    }
    const result = pollResultSchema.parse(raw);
    return { ...result, items: result.items.map((item) => ingestItem(item, masks)) };
  }

  /**
   * Takes what `inbox`'s source needs held for its whole run (a messenger bot's lock): core's lock for a core kind that
   * names a bot, its provider's `lease` for a plugin's; null at once when it needs none.
   */
  leaseFor(house: string, inbox: HouseInbox, signal: AbortSignal, waiting: (holder: string) => void): Promise<(() => void) | undefined> | null {
    const provider = this.provider(inbox.source.kind);
    if (!provider) return null;
    if (provider.owner === "core") return this.deps.hold ? this.deps.hold(inbox.source, { house, name: inbox.name }, signal, waiting) : null;
    const taking = provider.lease ? provider.lease(this.sourceFor(provider, inbox), signal, waiting, { house, name: inbox.name }) : null;
    // A source that names a messenger's bot is read only under that bot's lock: one its provider takes no lock for (no
    // lease, or none for this source) is refused, never read without (P5.7 review m2; Opus m5).
    if (taking === null && provider.described.messengerBot) throw new InboxPollError("Its source reads a bot its provider takes no lock of: it is not read");
    return taking;
  }

  /** The consumer's lease of an inbox by its name (`ctx.inbox.lease`). */
  lease(house: string, name: string, signal: AbortSignal, waiting: (holder: string) => void): Promise<(() => void) | undefined> | null {
    return this.leaseFor(house, this.readable(house, name), signal, waiting);
  }

  /** The inbox configured now in a running workspace whose inboxes are on (core's own reader of the switch, n3), enabled. */
  private readable(house: string, name: string): HouseInbox {
    const found = this.houses.find((each) => each.name === house);
    const inbox = found?.inboxes?.find((each) => each.name === name);
    if (!found || !inbox) throw new HouseholdError("Inbox not found");
    if (!inboxesSwitch(found)) throw new HouseholdError("Inboxes are off in this workspace");
    if (!inbox.enabled) throw new HouseholdError("This inbox is paused");
    return inbox;
  }

  /** An item as core takes it back from the consumer: its shape checked, masked again (a no-op on what the seam masked). */
  private item(inbox: HouseInbox, item: unknown): InboxItem {
    const parsed = inboxItemSchema.safeParse(item);
    if (!parsed.success) throw new HouseholdError("An inbox event is {id, title, text, url?, metadata?, occurredAt?} and nothing else");
    return remaskItem(parsed.data, this.masks(inbox));
  }

  /**
   * Posts an event into its inbox's channel's inbox place, after core's checks (the inbox configured, enabled, its
   * workspace's inboxes on); `delivery`: the mode the event was received under (an edit since does not change it).
   */
  async postItem(house: string, name: string, item: unknown, delivery?: HouseInbox["delivery"]): Promise<void> {
    const inbox = this.readable(house, name);
    await this.deps.deliver.post(house, { ...inbox, delivery: delivery ?? inbox.delivery }, this.item(inbox, item));
  }

  /**
   * Delivers an event to `pet`, after core's checks: the inbox's as `postItem`'s, and the audience: `pet` subscribed
   * in the owner's config, not quiet, at its incarnation as the config was taken, still live (D-37). The sender, its
   * trust (`guest`), `relayed` and the frame are the delivery's (`Chat.deliverInbox`), never the consumer's.
   * `generation`: the inbox's incarnation the item came from (core's consumer: its check's); none: the live one now.
   */
  deliverItem(house: string, name: string, pet: string, item: unknown, receivedAt?: string, delivery?: HouseInbox["delivery"], generation?: number): void {
    const inbox = this.readable(house, name);
    if (!inbox.pets.includes(pet) || inbox.quiet.includes(pet) || !this.admits(house, pet)) throw new HouseholdError(`${pet} is not an audience of this inbox now`);
    if (!this.houses.find((each) => each.name === house)?.pets.some((each) => each.name === pet)) throw new HouseholdError(`${pet} is not a bot of this workspace`);
    if (receivedAt !== undefined && (typeof receivedAt !== "string" || Number.isNaN(Date.parse(receivedAt)) || receivedAt.length > 40)) throw new HouseholdError("receivedAt is a time");
    this.deps.deliver.pet(house, { ...inbox, delivery: delivery ?? inbox.delivery }, pet, this.item(inbox, item), receivedAt, generation ?? this.deps.generationOf?.(house, name));
  }
}
