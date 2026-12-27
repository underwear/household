import { HouseholdError } from "../core/errors";
import type { House } from "../core/household";
import type { InboxDestinationView } from "../core/house-inboxes";
import { destinationOf, type SourceFields } from "../core/inbox-kinds";
import { inboxResource, resourceLabel, urlDestination, type Classified, type Screen } from "../core/owner-destinations";
import type { DescribedInboxSource } from "../core/plugin";
import type { SourceFetch } from "../infra/inbox-pollers";
import type { OutboundDialer } from "../infra/outbound";
import { ownedFetch, type OwnedTarget } from "./owned-fetch";
import type { Destination, DestinationState, OwnerDestinations } from "./owner-destinations";

/*
 * Inboxes' owner destinations (p5-design.md §3.6, P5.5): where each inbox's source reaches, from its kind's described
 * destination field (a URL, or a host and a port), classified when the owner saves the inbox (always again), once at
 * the upgrade and whenever the config holds one no record stands for (adoption: `adopt`), and at a poll attempt while
 * unclassified. Every request a source makes goes to it screened by that class and pinned (`fetchFor`): never by name,
 * never by redirect, never through a proxy. A test of an unsaved draft classifies the draft for that call alone.
 */

/** Where an inbox's source reaches: its destination (and the scheme its URL said), or why it can have none (refused). */
export type Reach = { destination: Destination; scheme?: "http:" | "https:" } | { refused: string };

/** A request's time as an inbox source's own timeouts govern it (theirs are shorter): the owned fetch's longest. */
const SOURCE_TIMEOUT_MS = 300_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export interface InboxDestinationsDeps {
  owner: OwnerDestinations;
  /** The described kind of a source's kind (core's or an active provider's), if any. */
  kind(kind: string): DescribedInboxSource | undefined;
  dialer: OutboundDialer;
  log?(line: string): void;
  /**
   * `work` with the workspaces as the config is now, under its lock (`ConfigStore.withCurrent`): what an adoption checks
   * before it keeps a class, so an older snapshot never replaces what a save kept. None: the snapshot it was given.
   */
  current?<T>(work: (houses: readonly House[]) => T): Promise<T>;
}

export class InboxDestinations {
  constructor(private readonly deps: InboxDestinationsDeps) {}

  /** Where an inbox's source reaches as the config has it, or none: a kind with no owner destination, or not described now. */
  reach(house: string, inbox: { name: string; source: SourceFields }): Reach | undefined {
    const described = this.deps.kind(inbox.source.kind);
    const typed = described && destinationOf(described, inbox.source);
    if (!typed) return undefined;
    const resource = inboxResource(house, inbox.name);
    if ("host" in typed) return { destination: { resource, host: typed.host, port: typed.port } };
    const at = urlDestination(typed.url);
    if (!at) return { refused: "its URL is no http or https address" };
    if ("refused" in at) return { refused: at.refused };
    return { destination: { resource, host: at.host, port: at.port }, scheme: new URL(typed.url).protocol as "http:" | "https:" };
  }

  /**
   * The owner saves the inbox (the owner API): its destination classified again, always, with the class and addresses
   * the save's answer shows; refused (or a name that does not resolve now), it throws the words. `commit` keeps its
   * class, and the route calls it **before** it writes the config: a record that can't be written refuses the save with
   * nothing changed. A config write failing after it leaves a record the owner just had classified: for the same host
   * and port, its address now; for another, a record the config doesn't match, void by the match rule (the inbox waits).
   */
  async stage(house: string, inbox: { name: string; source: SourceFields }): Promise<{ view: InboxDestinationView; commit(): void } | undefined> {
    const reach = this.reach(house, inbox);
    if (!reach) return undefined;
    if ("refused" in reach) throw new HouseholdError(`The inbox's address can't be used: ${reach.refused}`);
    const classified = await this.deps.owner.stage(reach.destination);
    // This computer on a port Household (a plugin, the interceptor, a preview) uses now: refused at the save, as every
    // request to it would be now; the screen still refuses a port taken later.
    if (classified.class === "loopback") {
      const screened = await this.deps.owner.screenDraft(reach.destination, classified);
      if ("refused" in screened) throw new HouseholdError(screened.refused);
    }
    return {
      view: { state: "classified", class: classified.class, addresses: classified.addresses },
      commit: () => {
        try { this.deps.owner.commit(reach.destination, classified); } catch {
          throw new HouseholdError("How the inbox's address is reached could not be kept, so nothing was saved: try again");
        }
      },
    };
  }

  /** `stage` and `commit` at once (a save with nothing else to write). */
  async save(house: string, inbox: { name: string; source: SourceFields }): Promise<InboxDestinationView | undefined> {
    const staged = await this.stage(house, inbox);
    staged?.commit();
    return staged?.view;
  }

  /** Whether two versions of an inbox reach the same destination (an edit that raced a save is refused, not saved unclassified). */
  sameReach(house: string, a: { name: string; source: SourceFields }, b: { name: string; source: SourceFields }): boolean {
    const one = this.reach(house, a), other = this.reach(house, b);
    if (!one || !other) return !one && !other;
    if ("refused" in one || "refused" in other) return "refused" in one && "refused" in other;
    return one.destination.resource === other.destination.resource && one.destination.host === other.destination.host && one.destination.port === other.destination.port && one.scheme === other.scheme;
  }

  /** The inboxes (by workspace and id) with a record kept. */
  recorded(): { house: string; name: string }[] {
    return this.deps.owner.resources().flatMap((resource) => {
      if (!resource.startsWith("inbox:")) return [];
      const rest = resource.slice("inbox:".length), at = rest.indexOf("/");
      return at > 0 ? [{ house: rest.slice(0, at), name: rest.slice(at + 1) }] : [];
    });
  }

  /** An inbox removed: its record goes. */
  forget(house: string, name: string): void {
    this.deps.owner.forget(inboxResource(house, name));
  }

  /**
   * Adoption and staleness (§3.6): every inbox of these (running) workspaces with a destination no record stands for is
   * classified as if saved now, never widening; one whose name does not resolve stays unclassified. Never throws.
   */
  async adopt(houses: readonly House[]): Promise<void> {
    const destinations = houses.flatMap((house) => (house.inboxes ?? []).flatMap((inbox) => {
      const reach = this.reach(house.name, inbox);
      return reach && "destination" in reach ? [reach.destination] : [];
    }));
    await Promise.all(destinations.map(async (destination) => {
      try {
        const state = await this.adoptOne(destination);
        // Said once, as it is classified: a record that stands (every later apply) is not classified again.
        if (state.state === "classified" && state.now && state.record.adopted && state.record.class === "local") this.deps.log?.(`${resourceLabel(destination.resource)}: pinned to ${state.record.addresses.join(", ")} (classified at the upgrade)`);
      } catch (error) { this.deps.log?.(`${resourceLabel(destination.resource)}: its address could not be classified (${error instanceof Error ? error.message : "error"})`); }
    }));
  }

  /**
   * `OwnerDestinations.adopt` for one destination, its class kept only while the config as it is now still holds that
   * very destination (its inbox's host and port): checked under the config's lock, where saves keep theirs.
   */
  private adoptOne(destination: Destination): Promise<DestinationState & { now?: true }> {
    const current = this.deps.current;
    if (!current) return this.deps.owner.adopt(destination);
    const [house, name] = destination.resource.slice("inbox:".length).split("/") as [string, string];
    return this.deps.owner.adopt(destination, (write) => current((houses) => {
      const inbox = houses.find((each) => each.name === house)?.inboxes?.find((each) => each.name === name);
      const now = inbox && this.reach(house, inbox);
      if (now && "destination" in now && now.destination.host === destination.host && now.destination.port === destination.port) write();
    }));
  }

  /** How an inbox's destination stands now (no resolving), as its page shows it; none without one. */
  view(house: string, inbox: { name: string; source: SourceFields }): InboxDestinationView | undefined {
    const reach = this.reach(house, inbox);
    if (!reach) return undefined;
    if ("refused" in reach) return { state: "unavailable", reason: reach.refused };
    const state = this.deps.owner.state(reach.destination);
    if (state.state === "unavailable") return { state: "unavailable", reason: state.reason };
    if (state.state === "unclassified") return { state: "waiting" };
    return { state: "classified", class: state.record.class, addresses: [...state.record.addresses], ...(state.record.adopted ? { adopted: true as const } : {}) };
  }

  /** What status and doctor list of these workspaces' inbox destinations (`OwnerDestinations.notes`, and the ones refused as written). */
  notes(houses: readonly House[]): string[] {
    const reaches = houses.flatMap((house) => (house.inboxes ?? []).flatMap((inbox) => {
      const reach = this.reach(house.name, inbox);
      return reach ? [{ resource: inboxResource(house.name, inbox.name), reach }] : [];
    }));
    return [
      ...reaches.flatMap(({ resource, reach }) => ("refused" in reach ? [`${resourceLabel(resource)}: unavailable: ${reach.refused}`] : [])),
      ...this.deps.owner.notes(reaches.flatMap(({ reach }) => ("destination" in reach ? [reach.destination] : []))),
    ];
  }

  /**
   * Where a request for this saved inbox's source may go: its destination, screened by its class at each request; one
   * still unclassified is classified first (a poll attempt where its name resolves). None: it reaches no owner address.
   */
  targets(house: string, inbox: { name: string; source: SourceFields }): OwnedTarget[] | { refused: string } {
    const reach = this.reach(house, inbox);
    if (!reach) return [];
    if ("refused" in reach) return { refused: `unavailable: ${reach.refused}` };
    const { destination, scheme } = reach;
    return [{
      scheme: scheme ?? "https:", host: destination.host, port: destination.port,
      screen: async (): Promise<Screen> => {
        if (this.deps.owner.state(destination).state === "unclassified") await this.adoptOne(destination);
        return this.deps.owner.screen(destination);
      },
    }];
  }

  /**
   * Whether a saved inbox's source may run now (before it does), or the owner's words why not: its destination
   * classified (one still waiting is adopted first: a poll attempt where its name resolves) and not unavailable. A
   * mailbox's (a host and a port, reached by its plugin's program) is screened now too, so a rebinding is refused before
   * it runs, and the program's run screens it again just before it starts; a URL's is
   * screened once, at its request, within its deadline. A name that fails to resolve just now is no refusal: the
   * source's own failure (a health check counts it as one failed check).
   */
  async ready(house: string, inbox: { name: string; source: SourceFields }): Promise<string | { transient: string } | undefined> {
    const reach = this.reach(house, inbox);
    if (!reach) return undefined;
    if ("refused" in reach) return `unavailable: ${reach.refused}`;
    const { destination } = reach;
    let state = this.deps.owner.state(destination);
    // A URL's still waiting: classified at its request (`targets`' screen), within its deadline and its health
    // check's time, a name that does not resolve then kept waiting. A mailbox's (a host and a port) now.
    if (state.state === "unclassified" && reach.scheme !== undefined) return undefined;
    if (state.state === "unclassified") state = await this.adoptOne(destination);
    if (state.state === "unclassified") return `${destination.host}: waiting for its address`;
    if (state.state === "unavailable") return `unavailable: ${state.reason}`;
    if (reach.scheme === undefined) {
      const screened = await this.deps.owner.screen(destination);
      // A name that did not resolve just now: a failed check, its helper not run (it would resolve the name itself,
      // unscreened). Words that name no address: they reach the bots' notice too.
      if ("refused" in screened && screened.transient) return { transient: "The server's name could not be found just now; it is checked again at the next check." };
      if ("refused" in screened) return screened.refused;
    }
    return undefined;
  }

  /**
   * The targets of an unsaved draft for the owner's "Test connection": its destination classified now, for that call
   * alone (nothing kept, nothing anyone else may use). Refused or not resolving: the words.
   */
  async draft(house: string, inbox: { name: string; source: SourceFields }): Promise<OwnedTarget[] | { refused: string }> {
    const reach = this.reach(house, inbox);
    if (!reach) return [];
    if ("refused" in reach) return { refused: reach.refused };
    const { destination, scheme } = reach;
    // A URL's draft is classified at its first request, within that request's deadline (a health check's time); a
    // mailbox's now, its helper connecting by itself.
    const classify = async (): Promise<Classified | { refused: string }> => {
      const classified = await this.deps.owner.classify(destination.host, destination.port);
      if ("refused" in classified) return { refused: `${destination.host}: ${classified.refused}` };
      if ("unresolved" in classified) return { refused: classified.unresolved };
      return classified;
    };
    if (scheme === undefined) {
      const classified = await classify();
      if ("refused" in classified) return classified;
      return [{ scheme: "https:", host: destination.host, port: destination.port, screen: () => this.deps.owner.screenDraft(destination, classified) }];
    }
    let classifying: Promise<Classified | { refused: string }> | undefined;
    return [{
      scheme, host: destination.host, port: destination.port,
      screen: async () => {
        const classified = await (classifying ??= classify());
        return "refused" in classified ? classified : this.deps.owner.screenDraft(destination, classified);
      },
    }];
  }

  /**
   * A source's requests, to `targets` only, screened and pinned (`ownedFetch`): as core's pollers make them, a redirect
   * fails the request (they never followed one), and their own timeouts govern.
   */
  fetchFor(targets: readonly OwnedTarget[]): SourceFetch {
    return async (url, init) => {
      const response = await ownedFetch(this.deps.dialer, targets, url, { headers: init.headers, signal: init.signal, timeoutMs: SOURCE_TIMEOUT_MS });
      if (REDIRECTS.has(response.status)) { await response.body?.cancel().catch(() => {}); throw new HouseholdError("the source answered with a redirect, which inbox checks never follow"); }
      return response;
    };
  }
}
