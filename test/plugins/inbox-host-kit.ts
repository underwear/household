import { afterEach } from "bun:test";
import { mailProviders } from "./inbox-kit";
import type { PluginProcesses } from "../../src/app/plugin-processes";
import { HouseInboxes, type InboxOptions } from "../../src/app/house-inboxes";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, type LegacyGrant } from "../../src/app/plugin-host";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { bundledPlugins, LEGACY_GRANTS, legacyBotRows, type BundledPlugin } from "../../src/app/plugins";
import type { BotReservations } from "../../src/app/bot-reservations";
import { coreInboxBot } from "../../src/app/kinds";
import type { OutboundDialer } from "../../src/infra/outbound";
import { telegramOrigins } from "./telegram-kit";
import type { House } from "../../src/core/household";
import type { HouseInbox, InboxItem, PollSource } from "../../src/core/house-inboxes";
import type { SourceProvider } from "../../src/app/inbox-seam";
import type { PluginContext } from "../../src/core/plugin";
import type { Poller } from "../../src/infra/inbox-pollers";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import inboxManifest from "../../src/plugins/inbox/package.json" with { type: "json" };
import type { InboxScheduler } from "../../src/plugins/inbox/scheduler";
import { tempDir } from "../helpers";

/*
 * The inboxes plugin (src/plugins/inbox) run by a plugin host of its own on Household's database, its consumer side
 * core's `HouseInboxes` as the daemon wires it (`consumer` the host's word, the origin `inbox` held and released by the
 * host), its loop ticked by hand on the test's clock: what the plugin turned off and on, its tools as a bot calls them,
 * its journal, its routes and the upgrade's adoption are tried on.
 */

export const START = Date.parse("2026-12-20T12:00:00Z");

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

const stores: SqliteStore[] = [];
const hosts: PluginHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stopAll();
  for (const store of stores.splice(0)) store.close();
});

export interface InboxHostOptions {
  /** The database (a fresh one in memory by default). */
  path?: string;
  /** The running workspaces (their bots, channels, inboxes and switches). */
  houses: House[];
  /** Core's pollers of the kinds it provides. */
  poll?: Poller;
  /** Each subscriber's live incarnation (none: every subscriber is an audience). */
  incarnations?: Map<string, string>;
  options?: InboxOptions;
  legacy?: Readonly<Record<string, LegacyGrant>>;
  /**
   * Each delivery queued in the database's messages too, as Chat queues one (`house-inbox:<inbox>:<id>:<bot>`, origin
   * `inbox`, its generation beside it): what an older Household reads after a downgrade.
   */
  queue?: boolean;
  /** The host's own times (a drain's wait, say), beside the kit's. */
  timeouts?: { inFlight?: number; deactivate?: number };
  /** What each post into the channel waits for first (a slow messenger), if anything. */
  postGate?: () => Promise<void> | undefined;
  /** Its activation throws (a broken build): the plugin is failed. */
  failActivate?: boolean;
  /**
   * A stand-in for the plugin's own readers of its kinds (the http family), as the daemon's `inboxPoller` stands in:
   * their seam's checks run as ever, the plugin's reads replaced. None: its own readers (through `fetchOwned`).
   */
  pluginReads?: Poller;
  /**
   * The bundled Telegram plugin in the same host (P5.7: it provides `telegram-bot`), its Bot API the fake at `api`
   * (Household's outbound override), its bots' locks `reservations`.
   */
  telegram?: { api: string; reservations?: BotReservations; plugin?: BundledPlugin; dialer?: OutboundDialer };
  /** Sees every value core hands the inboxes' plugin through `ctx.inbox` (arguments of its callbacks, answers) and `ctx.kv`. */
  spy?: (value: unknown) => void;
  /**
   * The bundled Mail plugin in the same host (P5.9: it provides `imap` and `pop3`), its program run through `processes`
   * (Household's runs, its destinations screened by the inboxes' own targets). Give `options.destinations` too, so its
   * runs reach the inbox's server as its record pins it.
   */
  mail?: { processes: PluginProcesses };
}

/** A host running the inboxes plugin over core's `HouseInboxes`, its loop on the test's clock (ticked by `tick`). */
export function inboxHostKit(options: InboxHostOptions) {
  const stateDir = tempDir();
  const store = new SqliteStore(options.path ?? ":memory:", undefined, legacyBotRows(options.legacy ?? LEGACY_GRANTS));
  stores.push(store);
  const clock = { now: START };
  const lines: string[] = [];
  const posted: { house: string; inbox: string; item: InboxItem; delivery: string }[] = [];
  const delivered: { house: string; inbox: string; pet: string; item: InboxItem; generation?: number }[] = [];
  const held = new Set<string>();
  const state: { scheduler?: InboxScheduler; ctx?: PluginContext } = {};
  let houses = options.houses;
  const holder: { host?: PluginHost } = {};
  const standIns = new WeakMap<SourceProvider, SourceProvider>();
  const incarnations = options.incarnations;
  const inboxes = new HouseInboxes(store, {
    post: async (house, inbox: HouseInbox, item) => { await options.postGate?.(); posted.push({ house, inbox: inbox.name, item, delivery: inbox.delivery }); },
    pet: (house, inbox, pet, item, _at, generation) => {
      delivered.push({ house, inbox: inbox.name, pet, item, ...(generation === undefined ? {} : { generation }) });
      if (options.queue) store.add(house, pet, { text: item.title, origin: "inbox", ref: `house-inbox:${inbox.name}:${item.id}:${pet}` as never, place: "pet:x@1", ...(generation === undefined ? {} : { inboxGeneration: generation }) });
    },
  }, options.poll ?? (async () => ({ items: [] })), new Uint8Array([7]), incarnations ? { of: (house, pet) => incarnations.get(`${house}/${pet}`), live: (id) => [...incarnations.values()].includes(id) } : undefined, undefined, {
    // As the daemon wires it: the kinds the plugins on provide (the inbox plugin's http family), read through the seam.
    plugins: () => {
      // Mailboxes, plugin Mail's since P5.9: read by the test's `poll`, as core's own kinds were, unless the host runs it.
      const mail = options.mail ? new Map<string, SourceProvider>() : mailProviders(options.poll ?? (async () => ({ items: [] })));
      const providers = holder.host!.inboxProviders();
      const reads = options.pluginReads;
      if (!reads) return new Map([...mail, ...providers]);
      // One stand-in per activation of a provider (its locks are kept by the provider's identity).
      return new Map([...mail, ...[...providers].map(([kind, provider]) => {
        const known = standIns.get(provider) ?? { ...provider, poll: (source, cursor, initial, signal, name, scope) => reads(source as PollSource, cursor, initial, signal, name, scope) } satisfies SourceProvider;
        standIns.set(provider, known);
        return [kind, known] as const;
      })]);
    },
    // An inbox of a kind whose plugin is installed but off says so (as the daemon wires it).
    needs: (kind) => holder.host!.offOwner("inbox", kind),
    // An inbox's bot as the registry would tell it (Telegram's rule, on or off): one it can't tell is not read.
    inboxBot: (source) => coreInboxBot(source),
    ...options.options,
    consumer: () => holder.host!.inboxConsumerNow(),
  });
  const plugin: BundledPlugin = {
    manifest: inboxManifest,
    load: async () => {
      const module = await import("../../src/plugins/inbox/daemon.ts");
      return {
        migrations: module.migrations,
        describe: module.describe,
        activate: (given: PluginContext) => {
          const ctx = options.spy ? spied(given, options.spy) : given;
          state.ctx = ctx;
          state.scheduler = undefined;
          if (options.failActivate) throw new Error("broken build");
          return module.activateWith(ctx, { now: () => clock.now, every: () => {}, started: (scheduler) => { state.scheduler = scheduler; } });
        },
      };
    },
  };
  const telegram = !options.telegram ? [] : options.telegram.plugin ? [options.telegram.plugin] : bundledPlugins().filter((each) => (each.manifest as { household: { id: string } }).household.id === "telegram");
  const mail = !options.mail ? [] : bundledPlugins().filter((each) => (each.manifest as { household: { id: string } }).household.id === "mail");
  const host = new PluginHost({
    stateDir, version: "0.25.0", bundled: [plugin, ...telegram, ...mail], records: new MemoryRecords(), legacy: options.legacy ?? LEGACY_GRANTS,
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => houses,
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => { throw new Error("no local plugins here"); },
    storage: store.pluginStorage(() => "aside"), kv: store,
    inboxes: inboxes.consumer,
    callerOf: (caller) => {
      const house = houses.find((each) => each.name === caller.house);
      return house?.pets.some((pet) => pet.name === caller.pet) ? { bot: caller.pet, role: "bot" } : undefined;
    },
    incarnationOf: (house, name) => incarnations?.get(`${house}/${name}`),
    holds: {
      hold: (origin) => { held.add(origin); if (origin === "inbox") queueMicrotask(() => inboxes.consumerChanged()); },
      release: (origin) => { held.delete(origin); if (origin === "inbox") queueMicrotask(() => inboxes.consumerChanged()); },
    },
    timeouts: { refreshWindow: 0, ...options.timeouts },
    ...(options.mail ? { processes: options.mail.processes } : {}),
    ...(options.telegram ? { outbound: { origins: telegramOrigins(options.telegram.api), ...(options.telegram.dialer ? { dialer: options.telegram.dialer } : {}) }, ...(options.telegram.reservations ? { reservations: options.telegram.reservations } : {}) } : {}),
    // A provider of inbox source kinds on, off or failed: core's inboxes follow with their bots' locks (as the daemon wires it).
    inboxSourcesChanged: () => inboxes.providersChanged(),
  });
  holder.host = host;
  hosts.push(host);
  inboxes.setHouses(houses);
  const owner = pluginOwnerApi({ host, config: { load: async () => ({ houses }) as never } });
  const toolOf = (name: string) => host.toolProviders().flatMap((provider) => provider.tools()).find((tool) => tool.name === name);
  return {
    host, store, clock, lines, posted, delivered, held, inboxes,
    get scheduler() { return state.scheduler; },
    get ctx() { return state.ctx; },
    /** The running workspaces changed (a reload): core takes them, as the daemon's reload does. */
    setHouses(next: House[]) { houses = next; inboxes.setHouses(next); },
    /** The host started as Household starts it: every registry origin held first, then the plugins on. */
    async start(sections: Record<string, unknown> = {}) {
      host.discover();
      await host.prepare(sections);
      host.holdOwnedOrigins();
      await host.activateAll();
    },
    /** The plugin turned on or off (household.yaml's `plugins.inbox.enabled`). */
    // A turn-off is over once its finish is (outside the reload, p6-design.md §4.7): its drain, its deactivate.
    async set(enabled: boolean) { await host.reconcile({ inbox: { enabled } }); await host.finishing("inbox"); await Bun.sleep(0); },
    /** Plugin `id` turned on or off, the others as they are; a turn-off over once its finish is. */
    async setPlugin(id: string, enabled: boolean) { await host.reconcile({ [id]: { enabled } }); await host.finishing(id); await Bun.sleep(0); },
    /** One tick of its loop, at the clock's time moved on by `ms` first; then what it started settles. */
    async tick(ms = 0) {
      clock.now += ms;
      if (!state.scheduler) throw new Error("the loop has not started");
      state.scheduler.tick();
      await Bun.sleep(5);
    },
    toolOf,
    /** A bot's call of an inbox tool, as Household resolved who calls (its relay identity): the answer's text. */
    async call(name: string, pet: string, args: Record<string, unknown> = {}, house = houses[0]!.name): Promise<string> {
      const incarnation = incarnations?.get(`${house}/${pet}`);
      const tool = toolOf(name);
      if (!tool) throw new Error(`no tool ${name}`);
      return await tool.call({ house, pet, ...(incarnation ? { incarnation } : {}) }, args, new AbortController().signal) as string;
    },
    /** The owner's API to the plugin's routes: the answer's status and JSON. */
    async api(method: string, path: string) {
      const answer = await owner(new Request(`http://admin${path}`, { method }));
      return { status: answer!.status, body: await answer!.json() as unknown };
    },
  };
}
export type InboxHostKit = ReturnType<typeof inboxHostKit>;

/**
 * `ctx` with its `inbox` and `kv` seen by `spy`: every argument core hands the plugin's callbacks (a check's own record)
 * and every answer it gives (envelopes, audiences, polls, kept state), as the plugin is given them.
 */
function spied(ctx: PluginContext, spy: (value: unknown) => void): PluginContext {
  const seen = <T>(value: T): T => {
    if (value && typeof (value as { then?: unknown }).then === "function") return (value as unknown as Promise<unknown>).then((resolved) => { spy(resolved); return resolved; }) as T;
    spy(value);
    return value;
  };
  const wrap = <O extends object>(target: O): O => Object.fromEntries(Object.entries(target).map(([name, member]) => [name, typeof member !== "function" ? member : (...args: unknown[]) => seen((member as (...a: unknown[]) => unknown).apply(target, args.map((arg) => (typeof arg === "function" ? (...inner: unknown[]) => { for (const each of inner) spy(each); return (arg as (...a: unknown[]) => unknown)(...inner); } : arg))))])) as O;
  return { ...ctx, ...(ctx.inbox ? { inbox: wrap(ctx.inbox) } : {}), ...(ctx.kv ? { kv: wrap(ctx.kv) } : {}) };
}
