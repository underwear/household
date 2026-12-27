import { describe, expect, test } from "bun:test";

import { memoryOwnerIn, roleOf, type PlacedAgent } from "../../src/core/agent-profile";
import type { House } from "../../src/core/household";
import type { Message } from "../../src/core/message";
import type { PluginContext, PluginRoute, RouteBot, ToolCaller, TurnEvent, TurnTarget } from "../../src/core/plugin";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, type LegacyGrant } from "../../src/app/plugin-host";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import type { BundledPlugin } from "../../src/app/plugins";
import { Turns } from "../../src/app/turns";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * P5.3b (p5-design.md §3.4, D7, M1, M4, M7, N2, n4): `ctx.turns` with fixture plugins over a real database — targets
 * issued by core from handles (idempotent, forged and foreign ids gone), `adopt` inside `turns.afterDrain` only, turns
 * joined to the plugin's transaction and admitted after commit, events after commit at most once, the household's
 * timezone — and the activation's order: the drain, `turns.afterDrain`, the origin's release, registration.
 */

const VERSION = "0.21.3";
const HOUSE = "work";
const TASK = { id: "job-1", name: "Check build", body: "Inspect yesterday's build.", scheduled: "2026-11-05T12:01:00.000Z", repeat: null };

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["bot-tools", "owner-api", "storage", "bot-turns"], provides: { botData: true }, ...household },
});
const bundled = (id: string, module: Record<string, unknown>, household: Record<string, unknown> = {}): BundledPlugin => ({ manifest: manifest(id, household), load: async () => module });

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

/** Who is placed, each name's live incarnation, which bots can't run now, which origins are held. */
class World {
  placed: PlacedAgent[] = [{ house: HOUSE, pet: "sibling" }, { house: HOUSE, pet: "brother" }, { house: HOUSE, pet: "sw-one", sideworker: { parent: "sibling" } }, { house: HOUSE, pet: "r-1", scout: { parent: "sibling" } }, { house: "home", pet: "cousin" }];
  readonly incarnations = new Map<string, string>([["work/sibling", "inc-sibling-1"], ["work/brother", "inc-brother-1"], ["work/sw-one", "inc-sw-1"], ["home/cousin", "inc-cousin-1"]]);
  readonly stopped = new Set<string>();
  readonly held = new Set<string>();
  /** Names the daemon's checks would not clear (a deletion of the name unfinished): no adoption for them. */
  readonly uncleared = new Set<string>();
  timezone = "Europe/Madrid";
  configured(): House[] {
    const houses = [...new Set(this.placed.map((each) => each.house))];
    return houses.map((name) => ({ name, pets: this.placed.filter((each) => each.house === name && roleOf(each) === "bot").map((each) => ({ name: each.pet, title: each.pet })), features: {} }) as unknown as House);
  }
  bot(house: string, pet: string): "ready" | "waiting" | "gone" {
    const agent = this.placed.find((each) => each.house === house && each.pet === pet);
    if (!agent || roleOf(agent) !== "bot") return "gone";
    return this.stopped.has(`${house}/${pet}`) ? "waiting" : "ready";
  }
  /** The bot deleted and made again under its name: a new incarnation. */
  remade(pet: string, house = HOUSE): void { this.incarnations.set(`${house}/${pet}`, `inc-${pet}-${Math.random().toString(36).slice(2)}`); }
}

/** What a test plugin does: each hook the test sets, run with its ctx. */
interface Hooks {
  activate?(ctx: PluginContext): void;
  afterDrain?(ctx: PluginContext): void | Promise<void>;
  tool?(ctx: PluginContext, caller: ToolCaller): unknown;
  route?(ctx: PluginContext, bot: RouteBot | undefined): unknown;
  purge?(ctx: PluginContext, bot: { house: string; name: string }): void;
}

/** A plugin of id `id` (its jobs in `p_<id>__jobs`) whose behaviour is `hooks`'; `turns: false` contributes no afterDrain. */
function plugin(id: string, hooks: Hooks, options: { turns?: boolean } = {}) {
  const state: { ctx?: PluginContext } = {};
  const module = {
    migrations: [`CREATE TABLE p_${id}__jobs (id TEXT PRIMARY KEY, house TEXT NOT NULL, pet TEXT NOT NULL, target TEXT, state TEXT NOT NULL)`],
    activate: (ctx: PluginContext) => {
      state.ctx = ctx;
      hooks.activate?.(ctx);
      const routes: PluginRoute[] = [{ method: "POST", path: `/api/houses/:house/pets/:pet/plugins/${id}/jobs`, handle: async (_request, _params, bot) => Response.json({ result: await hooks.route?.(ctx, bot) ?? null }) }];
      return {
        tools: { tools: () => [{ name: `${id}_go`, description: "Runs the test's hook.", inputSchema: { type: "object" as const }, call: async (caller: ToolCaller) => JSON.stringify(await hooks.tool?.(ctx, caller) ?? null) }] },
        routes,
        botData: { purge: (bot: { house: string; name: string }) => { hooks.purge?.(ctx, bot); }, holds: () => [] },
        ...(options.turns === false ? {} : { turns: { afterDrain: () => hooks.afterDrain?.(ctx) } }),
      };
    },
  };
  return { module, state };
}

interface Setup { bundled: BundledPlugin[]; legacy?: Record<string, LegacyGrant>; withTurns?: boolean; drain?: (plugin: string, hook: unknown) => Promise<unknown> }

function setup(options: Setup) {
  const stateDir = tempDir();
  const world = new World();
  const store = new SqliteStore(":memory:");
  const lines: string[] = [];
  const order: string[] = [];
  const admitted: { house: string; bot: string; message: Message }[] = [];
  const turns = new Turns({
    store: store.turns, targets: store.turnTargets, bot: (house, bot) => world.bot(house, bot),
    originHeld: (origin) => world.held.has(origin),
    admit: (house, bot, message) => { admitted.push({ house, bot, message }); },
    timezone: () => world.timezone,
    incarnationOf: (house, bot) => world.incarnations.get(`${house}/${bot}`),
    cleared: (house, bot) => !world.uncleared.has(`${house}/${bot}`),
  });
  const legacy: Record<string, LegacyGrant> = options.legacy ?? { tasks: { grants: ["bot-turns"], origins: ["cron"], adoptFrom: { table: "p_tasks__jobs", house: "house", bot: "pet", target: "target" } } };
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: options.bundled, records: new MemoryRecords(), legacy,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => world.configured(),
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    storage: store.pluginStorage(() => "unused"),
    drain: options.drain ?? (async (plugin) => { order.push(`drain ${plugin}`); }),
    callerOf: (caller) => {
      const agent = world.placed.find((each) => each.house === caller.house && each.pet === caller.pet);
      return agent ? { bot: memoryOwnerIn(world.placed, caller.house, caller.pet), role: roleOf(agent) } : undefined;
    },
    incarnationOf: (house, name) => world.incarnations.get(`${house}/${name}`),
    holds: {
      hold: (origin) => { world.held.add(origin); order.push(`hold ${origin}`); },
      release: (origin) => { world.held.delete(origin); order.push(`release ${origin}`); },
    },
    ...(options.withTurns === false ? {} : { turns }),
    timezone: () => world.timezone,
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
  });
  return { host, world, store, lines, order, admitted, turns };
}

async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  host.holdOwnedOrigins();
  await host.activateAll();
}
const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
const off = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: false }]));
const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;
const toolOf = (host: PluginHost, name: string) => host.toolProviders().flatMap((provider) => provider.tools()).find((tool) => tool.name === name);
/** The plugin's tool, called by `pet` with its relay identity. */
const callTool = async (host: PluginHost, world: World, name: string, pet: string, house = HOUSE) => {
  const incarnation = world.incarnations.get(`${house}/${pet}`);
  return toolOf(host, name)!.call({ house, pet, ...(incarnation ? { incarnation } : {}) }, {});
};
const caught = (fn: () => unknown): string => { try { fn(); return "no error"; } catch (error) { return (error as Error).message; } };
const unfinished = (store: SqliteStore, pet = "sibling") => store.unfinished(HOUSE, pet).map((message) => message.id);

describe("the activation's order (N2; P5.3a review: the release after turns.afterDrain)", () => {
  test("activate, the drain, turns.afterDrain (the origin still held, waited for), then the origin's release, then registration", async () => {
    const holder: { host?: PluginHost; world?: World; order?: string[] } = {};
    const fixture = plugin("tasks", {
      activate: () => { holder.order!.push("activate"); },
      afterDrain: async () => {
        holder.order!.push(`afterDrain starts, cron ${holder.world!.held.has("cron") ? "held" : "released"}`);
        await Bun.sleep(20);
        holder.order!.push(`afterDrain returns, tools ${toolOf(holder.host!, "tasks_go") ? "registered" : "not registered"}`);
      },
    });
    const { host, world, order } = setup({ bundled: [bundled("tasks", fixture.module)] });
    Object.assign(holder, { host, world, order });
    // Registration as the host marks it (the start marker's `registered`, after which a death is no longer the plugin's start's).
    const marker = (host as unknown as { deps: { marker: { registered(id: string): void } } }).deps.marker;
    const realRegistered = marker.registered.bind(marker);
    marker.registered = (id) => { order.push(`registered ${id}`); realRegistered(id); };
    await start(host, on("tasks"));
    expect(view(host, "tasks").state).toBe("active");
    expect(order).toEqual([
      "hold cron", "activate", "drain tasks", "afterDrain starts, cron held", "afterDrain returns, tools not registered",
      "release cron", "registered tasks",
    ]);
    expect(toolOf(host, "tasks_go")).toBeDefined();
    // Turned off and on again: held at its disable, released again only after its next afterDrain.
    await host.reconcile(off("tasks"));
    await host.finishing("tasks"); // its finish runs outside the reload (p6-design.md §4.7): on again once it is over
    order.length = 0;
    await host.reconcile(on("tasks"));
    expect(order).toEqual(["activate", "drain tasks", "afterDrain starts, cron held", "afterDrain returns, tools not registered", "release cron", "registered tasks"]);
  });

  test("an afterDrain that throws, or runs out of time, fails the plugin: its origin stays held, nothing registered", async () => {
    const throwing = plugin("tasks", { afterDrain: () => { throw new Error("its jobs table is unreadable"); } });
    const first = setup({ bundled: [bundled("tasks", throwing.module)] });
    await start(first.host, on("tasks"));
    expect(view(first.host, "tasks")).toMatchObject({ state: "failed" });
    expect(view(first.host, "tasks").reason).toContain("turns.afterDrain");
    expect(first.world.held.has("cron")).toBe(true);
    expect(first.order).not.toContain("release cron");
    expect(toolOf(first.host, "tasks_go")).toBeUndefined();

    const slow = plugin("tasks", { afterDrain: () => new Promise<void>(() => {}) });
    const second = setup({ bundled: [bundled("tasks", slow.module)] });
    await start(second.host, on("tasks"));
    expect(view(second.host, "tasks")).toMatchObject({ state: "failed", reason: "its turns.afterDrain did not finish within 0.5 s" });
    expect(second.world.held.has("cron")).toBe(true);
    expect(toolOf(second.host, "tasks_go")).toBeUndefined();
  });

  test("a turns contribution needs bot-turns, afterDrain and core's side; bot-turns needs an origin from the registry", async () => {
    const noGrant = plugin("quiet", {});
    const noFunction = { activate: () => ({ turns: { afterDrain: "later" } }) };
    const { host } = setup({
      bundled: [bundled("quiet", noGrant.module, { grants: ["bot-tools", "owner-api", "storage"] }), bundled("tasks", noFunction)],
    });
    await start(host, on("quiet", "tasks"));
    expect(view(host, "quiet")).toMatchObject({ state: "failed", reason: "it contributes turns without the grant bot-turns" });
    expect(view(host, "tasks")).toMatchObject({ state: "failed", reason: "its turns contribution has no afterDrain()" });

    const none = setup({ bundled: [bundled("tasks", plugin("tasks", {}).module)], withTurns: false });
    await start(none.host, on("tasks"));
    expect(view(none.host, "tasks")).toMatchObject({ state: "failed", reason: "it contributes turns, and this Household runs no scheduled turns for it" });
    // An origin that is not scheduled turns' (an inbox's): no ctx.turns, and its turns contribution has nothing to stand on.
    const inboxOrigin = setup({ bundled: [bundled("tasks", plugin("tasks", { activate: (ctx) => { if (ctx.turns) throw new Error("given ctx.turns"); } }).module)], legacy: { tasks: { grants: ["bot-turns"], origins: ["inbox"] } } });
    await start(inboxOrigin.host, on("tasks"));
    expect(view(inboxOrigin.host, "tasks")).toMatchObject({ state: "failed", reason: "it contributes turns, and this Household runs no scheduled turns for it" });
    const originless = setup({ bundled: [bundled("tasks", plugin("tasks", {}).module)], legacy: { tasks: { grants: ["bot-turns"] } } });
    await start(originless.host, on("tasks"));
    expect(view(originless.host, "tasks")).toMatchObject({ state: "failed", reason: "its manifest: it asks for the grant bot-turns, and Household's registry gives it no origin of messages" });
  });
});

describe("adopt (N2): inside turns.afterDrain only, for a configured bot that still has target-less rows", () => {
  test("refused in activate, a tool, a timer and a route; inside afterDrain, a target for each bot with rows, logged; none for others", async () => {
    const tried: string[] = [];
    const adopted: Record<string, string | undefined> = {};
    const hooks: Hooks = {
      activate: (ctx) => {
        ctx.storage!.run("INSERT INTO p_tasks__jobs (id, house, pet, target, state) VALUES ('j1', 'work', 'sibling', NULL, 'scheduled'), ('j2', 'work', 'brother', 'tt_x', 'scheduled'), ('j3', 'work', 'ghost', NULL, 'scheduled'), ('j4', 'work', 'sw-one', NULL, 'fired')");
        tried.push(caught(() => ctx.turns!.adopt(HOUSE, "sibling")));
      },
      afterDrain: (ctx) => {
        for (const bot of ["sibling", "brother", "ghost", "sw-one"]) adopted[bot] = ctx.turns!.adopt(HOUSE, bot)?.id;
        ctx.timers.timeout(() => { tried.push(caught(() => ctx.turns!.adopt(HOUSE, "sibling"))); }, 1);
      },
      tool: (ctx) => caught(() => ctx.turns!.adopt(HOUSE, "sibling")),
      route: (ctx) => caught(() => ctx.turns!.adopt(HOUSE, "sibling")),
    };
    const fixture = plugin("tasks", hooks);
    const { host, world, lines, store } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    expect(view(host, "tasks").state).toBe("active");
    await Bun.sleep(20);
    const REFUSED = "plugin Tasks: ctx.turns.adopt is only for turns.afterDrain, as it is turned on, and for turns.adopt, Household's adoption pass";
    expect(tried).toEqual([REFUSED, REFUSED]);
    expect(JSON.parse(await callTool(host, world, "tasks_go", "sibling"))).toBe(REFUSED);
    const api = pluginOwnerApi({ host, config: { load: async () => ({ houses: world.configured() }) as never }, helperOf: () => undefined });
    const answer = await api(new Request(`http://admin/api/houses/${HOUSE}/pets/sibling/plugins/tasks/jobs`, { method: "POST" }));
    expect(((await answer!.json()) as { result: string }).result).toBe(REFUSED);
    // Sibling has a target-less scheduled row: adopted at its live incarnation. Brother's rows all have targets; the
    // ghost is configured nowhere; a sideworker has no scheduled turns: none.
    expect(adopted.sibling).toMatch(/^tt_/);
    expect([adopted.brother, adopted.ghost, adopted["sw-one"]]).toEqual([undefined, undefined, undefined]);
    expect(store.turnTargets.get(adopted.sibling!)).toMatchObject({ plugin: "tasks", house: HOUSE, bot: "sibling", incarnation: "inc-sibling-1" });
    expect(lines.filter((line) => line.includes("taken over"))).toEqual(["plugin Tasks: the scheduled tasks of work/sibling are taken over (a turn target issued)"]);
  });

  test("an afterDrain that awaits: a timer firing meanwhile is refused adopt; afterDrain itself, after its await, may", async () => {
    const tried: string[] = [];
    let adopted: string | undefined;
    const hooks: Hooks = {
      activate: (ctx) => {
        ctx.storage!.run("INSERT INTO p_tasks__jobs (id, house, pet, target, state) VALUES ('j1', 'work', 'sibling', NULL, 'scheduled')");
        ctx.timers.timeout(() => { tried.push(caught(() => ctx.turns!.adopt(HOUSE, "sibling"))); }, 5);
      },
      afterDrain: async (ctx) => {
        await Bun.sleep(40);
        adopted = ctx.turns!.adopt(HOUSE, "sibling")?.id;
      },
    };
    const { host } = setup({ bundled: [bundled("tasks", plugin("tasks", hooks).module)] });
    await start(host, on("tasks"));
    expect(view(host, "tasks").state).toBe("active");
    expect(tried).toEqual(["plugin Tasks: ctx.turns.adopt is only for turns.afterDrain, as it is turned on, and for turns.adopt, Household's adoption pass"]);
    expect(adopted).toMatch(/^tt_/);
  });

  test("the re-enable order: the drain purges a deleted bot's rows first, so the bot made again under its name adopts nothing and gets no turn", async () => {
    let adopted: TurnTarget | undefined | "not tried" = "not tried";
    const hooks: Hooks = {
      activate: (ctx) => { ctx.storage!.run("INSERT OR IGNORE INTO p_tasks__jobs (id, house, pet, target, state) VALUES ('old', 'work', 'sibling', NULL, 'scheduled')"); },
      purge: (ctx, bot) => { ctx.storage!.run("DELETE FROM p_tasks__jobs WHERE house = ? AND pet = ?", [bot.house, bot.name]); },
      afterDrain: (ctx) => { adopted = ctx.turns!.adopt(HOUSE, "sibling"); },
    };
    const fixture = plugin("tasks", hooks);
    // The old sibling was deleted while the plugin was off (a pending row); a new sibling has been made since.
    const { host, world, store } = setup({
      bundled: [bundled("tasks", fixture.module)],
      drain: async (_plugin, hook) => { await (hook as { purge(house: string, pet: string): Promise<void> }).purge(HOUSE, "sibling"); },
    });
    world.remade("sibling");
    await start(host, on("tasks"));
    expect(view(host, "tasks").state).toBe("active");
    expect(adopted).toBeUndefined();
    expect(store.turnTargets.countOf(HOUSE, "sibling")).toBe(0);
    expect(unfinished(store)).toEqual([]);
  });
});

describe("targets (M1, n4): issued by core from handles, idempotent; forged, foreign and stale ones gone, nothing written", () => {
  /** A plugin whose tool gives its caller's target, and whose route its bot's; the ctx kept for direct calls. */
  function targeting() {
    return plugin("tasks", {
      tool: (ctx, caller) => { const target = ctx.turns!.target(caller); return { id: target.id, frozen: Object.isFrozen(target) }; },
      route: (ctx, bot) => ctx.turns!.target(bot!).id,
    });
  }

  test("a bot's tool call and the owner's route on its path get the bot's target: the same one each time; a thousand calls, one row", async () => {
    const fixture = targeting();
    const { host, world, store } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    const first = JSON.parse(await callTool(host, world, "tasks_go", "sibling")) as { id: string; frozen: boolean };
    expect(first.frozen).toBe(true);
    expect(store.turnTargets.get(first.id)).toMatchObject({ plugin: "tasks", house: HOUSE, bot: "sibling", incarnation: "inc-sibling-1" });
    const api = pluginOwnerApi({ host, config: { load: async () => ({ houses: world.configured() }) as never }, helperOf: (house, pet) => world.placed.find((each) => each.house === house && each.pet === pet)?.sideworker?.parent });
    const routed = await api(new Request(`http://admin/api/houses/${HOUSE}/pets/sibling/plugins/tasks/jobs`, { method: "POST" }));
    expect(((await routed!.json()) as { result: string }).result).toBe(first.id);
    for (let i = 0; i < 1000; i++) expect(fixture.state.ctx!.turns!.ready(first.id)).toBe("ready");
    for (let i = 0; i < 50; i++) expect(JSON.parse(await callTool(host, world, "tasks_go", "sibling")).id).toBe(first.id);
    expect(store.turnTargets.countOf(HOUSE, "sibling")).toBe(1);
    // Another bot: its own.
    expect(JSON.parse(await callTool(host, world, "tasks_go", "brother")).id).not.toBe(first.id);
  });

  test("a sideworker, a scout run, a copied handle, a stale one: refused", async () => {
    let kept: ToolCaller | undefined;
    const fixture = plugin("tasks", {
      tool: (ctx, caller) => { kept ??= caller; return caught(() => ctx.turns!.target(caller)); },
    });
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    expect(JSON.parse(await callTool(host, world, "tasks_go", "sw-one"))).toBe("plugin Tasks: a sideworker has no scheduled turns of its own");
    expect(JSON.parse(await callTool(host, world, "tasks_go", "r-1"))).toBe("plugin Tasks: a scout run has no scheduled turns of its own");
    const ctx = fixture.state.ctx!;
    expect(caught(() => ctx.turns!.target({ ...kept! }))).toBe("plugin Tasks named a caller Household did not give it");
    expect(caught(() => ctx.turns!.target(kept!))).toBe("plugin Tasks named a caller Household did not give it");
    expect(caught(() => ctx.turns!.target({ house: HOUSE, bot: "sibling", botIncarnation: "inc-sibling-1" }))).toBe("plugin Tasks named a caller Household did not give it");
  });

  test("a forged id, another plugin's, another workspace's bot's, a target-shaped object, a deleted bot's: gone, and schedule writes nothing", async () => {
    const fixture = plugin("tasks", { tool: (ctx, caller) => ctx.turns!.target(caller).id });
    const { host, world, store, admitted } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    const mine = JSON.parse(await callTool(host, world, "tasks_go", "sibling")) as string;
    const theirs = store.turnTargets.issue("other", HOUSE, "sibling", "inc-sibling-1");
    const cousin = store.turnTargets.issue("tasks", "home", "cousin", "inc-cousin-1");
    world.placed = world.placed.filter((each) => each.pet !== "cousin");
    const turns = fixture.state.ctx!.turns!;
    const before = unfinished(store);
    for (const target of ["tt_forged", theirs, cousin, { id: mine }, { id: "tt_forged" }, 42 as unknown as string]) {
      expect(turns.ready(target as string)).toBe("gone");
      expect(caught(() => turns.schedule(target as string, TASK))).toBe("plugin Tasks: the bot this turn target was for is gone (deleted or made again since), or it is no target Household gave it");
    }
    expect(turns.ready(mine)).toBe("ready");
    // Sibling deleted and made again: the old target names no one, and the new sibling gets a new one.
    world.remade("sibling");
    expect(turns.ready(mine)).toBe("gone");
    expect(caught(() => turns.schedule(mine, TASK))).toContain("is gone");
    expect(unfinished(store)).toEqual(before);
    expect(admitted).toEqual([]);
    expect(JSON.parse(await callTool(host, world, "tasks_go", "sibling"))).not.toBe(mine);
  });

  test("ready: waiting while the bot can't run or the origin is held", async () => {
    const fixture = plugin("tasks", { tool: (ctx, caller) => ctx.turns!.target(caller).id });
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    const id = JSON.parse(await callTool(host, world, "tasks_go", "sibling")) as string;
    const turns = fixture.state.ctx!.turns!;
    world.stopped.add("work/sibling");
    expect(turns.ready(id)).toBe("waiting");
    expect(caught(() => turns.schedule(id, TASK))).toBe("bot sibling of workspace work can't take a scheduled turn now (it is stopped, held, or its scheduled turns are held): try again later");
    world.stopped.clear();
    world.held.add("cron");
    expect(turns.ready(id)).toBe("waiting");
    world.held.clear();
    expect(turns.ready(id)).toBe("ready");
  });
});

describe("schedule, status, on (D7, M7): joined to the plugin's transaction, admitted after commit, told after commit", () => {
  async function scheduling() {
    const fixture = plugin("tasks", { tool: (ctx, caller) => ctx.turns!.target(caller).id });
    const context = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(context.host, on("tasks"));
    const id = JSON.parse(await callTool(context.host, context.world, "tasks_go", "sibling")) as string;
    return { ...context, ctx: fixture.state.ctx!, id };
  }

  test("a turn framed by core, admitted after the plugin's transaction commits; one rolled back leaves no message and no admission", async () => {
    const { ctx, id, store, admitted } = await scheduling();
    const message = ctx.storage!.transaction(() => {
      const written = ctx.turns!.schedule(id, TASK);
      ctx.storage!.query("INSERT INTO p_tasks__jobs (id, house, pet, target, state) VALUES (?, 'work', 'sibling', ?, 'fired')").run(String(written), id);
      expect(admitted).toEqual([]);
      return written;
    });
    expect(admitted.map((each) => [each.house, each.bot, each.message.id])).toEqual([[HOUSE, "sibling", message]]);
    const text = admitted[0]!.message.text;
    expect(text.split("\n")[0]).toBe(`<household-task id="job-1">`);
    expect(JSON.parse(text.split("\n")[2]!).task).toMatchObject({ id: "job-1", name: "Check build", local: "2026-11-05 13:01", repeat: null });
    expect(unfinished(store)).toEqual([message]);

    expect(caught(() => ctx.storage!.transaction(() => { ctx.turns!.schedule(id, TASK); throw new Error("its run row failed"); }))).toContain("its run row failed");
    expect(unfinished(store)).toEqual([message]);
    expect(admitted).toHaveLength(1);
    // A task in no shape core frames: refused, nothing written.
    expect(caught(() => ctx.turns!.schedule(id, { ...TASK, scheduled: "soon" }))).toContain("a scheduled turn's task needs id");
    expect(unfinished(store)).toEqual([message]);
  });

  test("status: its origin's messages only; on: each change after commit, once; a listener that throws degrades it, the change committed, later events told", async () => {
    const { ctx, id, store, host } = await scheduling();
    const message = ctx.turns!.schedule(id, TASK);
    const chat = store.add(HOUSE, "sibling", { origin: "chat", text: "hi" });
    expect(ctx.turns!.status([message, chat.id, 999])).toEqual({ [message]: "received" });
    const heard: TurnEvent[] = [];
    let throwOnce = true;
    ctx.turns!.on((event) => {
      if (throwOnce) { throwOnce = false; throw new Error("its table is locked"); }
      heard.push(event);
    });
    expect(store.setStatus(message, "dispatching")).toBe(true);
    expect(ctx.turns!.status([message])).toEqual({ [message]: "dispatching" });
    expect(view(host, "tasks").state).toBe("degraded");
    store.setStatus(message, "delivered");
    store.turns.agentEvent([message], { kind: "turn-finished", text: "done", turn: 1 } as never);
    store.setStatus(message, "answered");
    expect(heard.map((event) => event.kind === "status" ? event.to : event.kind)).toEqual(["delivered", "finished", "answered"]);
    // Turned off: told nothing more.
    await host.reconcile(off("tasks"));
    const before = heard.length;
    const second = store.turns.schedule("cron", HOUSE, "sibling", { ...TASK, timezone: "UTC", now: Date.now() });
    store.setStatus(second.id, "failed");
    expect(heard).toHaveLength(before);
  });

  test("from its disable's first step, target, adopt and schedule refuse; a stale ctx after it is on again too", async () => {
    const { ctx, id, host, store } = await scheduling();
    await host.reconcile(off("tasks"));
    const before = unfinished(store);
    expect(caught(() => ctx.turns!.schedule(id, TASK))).toBe("plugin Tasks is turned off");
    expect(caught(() => ctx.turns!.adopt(HOUSE, "sibling"))).toBe("plugin Tasks is turned off");
    expect(caught(() => ctx.turns!.on(() => {}))).toBe("plugin Tasks is turned off");
    await host.reconcile(on("tasks"));
    expect(caught(() => ctx.turns!.schedule(id, TASK))).toBe("plugin Tasks is turned off");
    expect(unfinished(store)).toEqual(before);
  });
});

describe("draining (M4): a call in flight across a disable", () => {
  test("a tool call parked before schedule, its plugin turned off meanwhile: schedule refused, nothing written; status still read while it drains", async () => {
    let park: PromiseWithResolvers<void> | undefined;
    const seen: string[] = [];
    const fixture = plugin("tasks", {
      tool: async (ctx, caller) => {
        const target = ctx.turns!.target(caller);
        await park?.promise;
        seen.push(JSON.stringify(ctx.turns!.status([])));
        seen.push(caught(() => ctx.turns!.schedule(target, TASK)));
        seen.push(caught(() => ctx.turns!.target(caller)));
        return "done";
      },
    });
    const { host, world, store, admitted } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    park = Promise.withResolvers<void>();
    const call = callTool(host, world, "tasks_go", "sibling");
    await Bun.sleep(10);
    const disabled = host.reconcile(off("tasks"));
    await Bun.sleep(10);
    park.resolve();
    expect(JSON.parse(await call)).toBe("done");
    await disabled;
    expect(seen).toEqual(["{}", "plugin Tasks is turned off", "plugin Tasks is turned off"]);
    expect(unfinished(store)).toEqual([]);
    expect(admitted).toEqual([]);
  });
});

describe("the household's timezone (§3.4 Timezone): read-only, no grant; told once per change", () => {
  test("timezone() as applied; onTimezone told the new zone once per change, not when unchanged; a listener that throws degrades only it", async () => {
    const zones: string[] = [];
    const fixture = plugin("tasks", { activate: (ctx) => { zones.push(`read ${ctx.household.timezone()}`); ctx.household.onTimezone((zone) => { zones.push(`told ${zone}`); }); } });
    const failing = plugin("other", { activate: (ctx) => { ctx.household.onTimezone(() => { throw new Error("its plan is broken"); }); } }, { turns: false });
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module), bundled("other", failing.module, { grants: ["bot-tools", "owner-api", "storage"] })] });
    await start(host, on("tasks", "other"));
    expect(fixture.state.ctx!.household.timezone()).toBe("Europe/Madrid");
    host.timezoneChanged();
    world.timezone = "Asia/Tokyo";
    host.timezoneChanged();
    host.timezoneChanged();
    expect(fixture.state.ctx!.household.timezone()).toBe("Asia/Tokyo");
    expect(zones).toEqual(["read Europe/Madrid", "told Asia/Tokyo"]);
    expect(view(host, "tasks").state).toBe("active");
    expect(view(host, "other").state).toBe("degraded");
  });
});
