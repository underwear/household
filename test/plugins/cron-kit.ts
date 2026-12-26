import { afterEach } from "bun:test";

import { memoryOwnerIn, roleOf, type PlacedAgent } from "../../src/core/agent-profile";
import type { House } from "../../src/core/household";
import type { Message } from "../../src/core/message";
import type { PluginContext } from "../../src/core/plugin";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, type LegacyGrant } from "../../src/app/plugin-host";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { LEGACY_GRANTS, legacyBotRows, type BundledPlugin } from "../../src/app/plugins";
import { Turns } from "../../src/app/turns";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import cronManifest from "../../src/plugins/cron/package.json" with { type: "json" };
import type { CronScheduler } from "../../src/plugins/cron/scheduler";
import { tempDir } from "../helpers";

/*
 * The scheduled tasks plugin (src/plugins/cron) run by a plugin host of its own on Household's database, with scheduled
 * turns' core side (`Turns`) over a world of placed bots and a clock the test moves: its tools as a bot calls them (who
 * calls is Household's), its owner routes (and their old paths), its scheduler ticked by hand, its bots' data.
 */

export const HOUSE = "work";
export const START = Date.parse("2026-11-05T12:00:00Z");

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

/** Who is placed, each name's live incarnation, which bots can't run now, which origins are held, each workspace's switches. */
export class World {
  constructor(placed?: PlacedAgent[]) {
    if (placed) {
      this.placed = placed;
      for (const agent of placed) this.incarnations.set(`${agent.house}/${agent.pet}`, `inc-${agent.pet}-1`);
    }
  }
  placed: PlacedAgent[] = [{ house: HOUSE, pet: "a" }, { house: HOUSE, pet: "b" }, { house: HOUSE, pet: "sw", sideworker: { parent: "a" } }, { house: "home", pet: "c" }];
  readonly incarnations = new Map<string, string>([["work/a", "inc-a-1"], ["work/b", "inc-b-1"], ["work/sw", "inc-sw-1"], ["home/c", "inc-c-1"]]);
  readonly stopped = new Set<string>();
  readonly held = new Set<string>();
  /** Names the daemon's checks would not clear (a deletion of the name unfinished): no adoption for them. */
  readonly uncleared = new Set<string>();
  readonly features = new Map<string, Record<string, boolean>>();
  timezone = "UTC";
  configured(): House[] {
    const houses = [...new Set(this.placed.map((each) => each.house))];
    return houses.map((name) => ({ name, pets: this.placed.filter((each) => each.house === name && roleOf(each) === "bot").map((each) => ({ name: each.pet, title: each.pet })), features: this.features.get(name) ?? {} }) as unknown as House);
  }
  bot(house: string, pet: string): "ready" | "waiting" | "gone" {
    const agent = this.placed.find((each) => each.house === house && each.pet === pet);
    if (!agent || roleOf(agent) !== "bot") return "gone";
    return this.stopped.has(`${house}/${pet}`) ? "waiting" : "ready";
  }
  /** The bot deleted and made again under its name: a new incarnation. */
  remade(pet: string, house = HOUSE): void { this.incarnations.set(`${house}/${pet}`, `inc-${pet}-${Math.random().toString(36).slice(2)}`); }
}

const stores: SqliteStore[] = [];
const hosts: PluginHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stopAll();
  for (const store of stores.splice(0)) store.close();
});

export interface CronKitOptions {
  /** The database (a fresh one in memory by default). */
  path?: string;
  world?: World;
  legacy?: Readonly<Record<string, LegacyGrant>>;
  /** Each bot's deletion's drain as Household runs it (none by default). */
  drain?: (plugin: string, hook: unknown) => Promise<unknown>;
}

/** A host running the scheduled tasks plugin, its scheduler on the test's clock (ticked by `tick`, never by a timer). */
export function cronKit(options: CronKitOptions = {}) {
  const stateDir = tempDir();
  const world = options.world ?? new World();
  // As `runDaemon` opens it: the records count and delete plugins' legacy bot rows (scheduled tasks').
  const store = new SqliteStore(options.path ?? ":memory:", undefined, legacyBotRows(options.legacy ?? LEGACY_GRANTS));
  stores.push(store);
  const clock = { now: START };
  const lines: string[] = [];
  const admitted: { house: string; bot: string; message: Message }[] = [];
  const state: { scheduler?: CronScheduler; ctx?: PluginContext } = {};
  const plugin: BundledPlugin = {
    manifest: cronManifest,
    load: async () => {
      const module = await import("../../src/plugins/cron/daemon.ts");
      return {
        migrations: module.migrations,
        activate: (ctx: PluginContext) => {
          state.ctx = ctx;
          state.scheduler = undefined;
          return module.activateWith(ctx, { now: () => clock.now, every: () => {}, started: (scheduler) => { state.scheduler = scheduler; } });
        },
      };
    },
  };
  const holder: { host?: PluginHost } = {};
  const turns = new Turns({
    store: store.turns, targets: store.turnTargets,
    // The daemon's predicate, with the workspace's switch of the plugin that owns the turns (Scheduled tasks).
    bot: (house, bot) => {
      const state = world.bot(house, bot);
      return state === "ready" && !holder.host!.originSwitchOn("cron", world.configured().find((each) => each.name === house)) ? "waiting" : state;
    },
    originHeld: (origin) => world.held.has(origin),
    admit: (house, bot, message) => { admitted.push({ house, bot, message }); },
    timezone: () => world.timezone,
    incarnationOf: (house, bot) => world.incarnations.get(`${house}/${bot}`),
    cleared: (house, bot) => !world.uncleared.has(`${house}/${bot}`),
    now: () => clock.now,
  });
  const host = new PluginHost({
    stateDir, version: "0.24.0", bundled: [plugin], records: new MemoryRecords(), legacy: options.legacy ?? LEGACY_GRANTS,
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => world.configured(),
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => { throw new Error("no local plugins here"); },
    storage: store.pluginStorage(() => "aside"), kv: store,
    ...(options.drain ? { drain: options.drain } : {}),
    callerOf: (caller) => {
      const agent = world.placed.find((each) => each.house === caller.house && each.pet === caller.pet);
      return agent ? { bot: memoryOwnerIn(world.placed, caller.house, caller.pet), role: roleOf(agent) } : undefined;
    },
    incarnationOf: (house, name) => world.incarnations.get(`${house}/${name}`),
    holds: { hold: (origin) => { world.held.add(origin); }, release: (origin) => { world.held.delete(origin); } },
    turns,
    timezone: () => world.timezone,
    // Turned off and on again at once: no window for a continuation's write to its key-value records (§2.6 b).
    timeouts: { refreshWindow: 0 },
  });
  holder.host = host;
  hosts.push(host);
  const owner = pluginOwnerApi({ host, config: { load: async () => ({ houses: world.configured() }) as never }, aliases: LEGACY_GRANTS.cron?.botRoutes ?? [] });
  const toolOf = (name: string) => host.toolProviders().flatMap((provider) => provider.tools()).find((tool) => tool.name === name);
  return {
    host, world, store, clock, lines, admitted, turns,
    /** The owner's API to the plugin's routes (and their old paths), as the daemon dispatches it; undefined for any other path. */
    owner,
    get scheduler() { return state.scheduler; },
    get ctx() { return state.ctx; },
    /** The host started as Household starts it: every registry origin held first, then the plugins on. */
    async start(sections: Record<string, unknown> = {}) {
      host.discover();
      await host.prepare(sections);
      host.holdOwnedOrigins();
      await host.activateAll();
    },
    /** The plugin turned on or off (household.yaml's `plugins.cron.enabled`). */
    async set(enabled: boolean) { await host.reconcile({ cron: { enabled } }); },
    /** One tick of its scheduler, at the clock's time moved on by `ms` first. */
    tick(ms = 0) {
      clock.now += ms;
      if (!state.scheduler) throw new Error("the scheduler has not started");
      state.scheduler.tick();
    },
    toolOf,
    /** A bot's call of a cron tool, as Household resolved who calls (its relay identity): the answer's text. */
    async call(name: string, pet: string, args: Record<string, unknown> = {}, house = HOUSE): Promise<string> {
      const incarnation = world.incarnations.get(`${house}/${pet}`);
      const tool = toolOf(name);
      if (!tool) throw new Error(`no tool ${name}`);
      return await tool.call({ house, pet, ...(incarnation ? { incarnation } : {}) }, args, new AbortController().signal) as string;
    },
    /** The owner's API: the answer's status and JSON. */
    async api(method: string, path: string, body?: unknown) {
      const answer = await owner(new Request(`http://admin${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }));
      return { status: answer!.status, body: await answer!.json() as any };
    },
  };
}
export type CronKit = ReturnType<typeof cronKit>;

/** A bot's tasks under its own path in the owner's API, the plugin's (or the old one, `crons`, aliased for a release). */
export const tasksAt = (pet: string, rest = "", house = HOUSE) => `/api/houses/${house}/pets/${pet}/plugins/cron/tasks${rest}`;
