import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDirectory, memoryOwnerIn, roleOf, type PlacedAgent } from "../../src/core/agent-profile";
import type { House } from "../../src/core/household";
import { FeatureRegistry } from "../../src/core/house-features";
import type { PluginRoute, PluginTool, RouteBot, ToolCaller } from "../../src/core/plugin";
import { agentRoutes } from "../../src/app/agent-routes";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import type { Vouched } from "../../src/app/plugin-handles";
import { PluginHost, PortBook, pluginsDir, type LegacyGrant } from "../../src/app/plugin-host";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import type { BundledPlugin } from "../../src/app/plugins";
import { Revocations } from "../../src/app/revocations";
import type { RelayedPet } from "../../src/infra/agent-api";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { tempDir } from "../helpers";

/*
 * P5.1 (p5-design.md §3.2, D5, M6): caller handles and route bot handles (frozen, recognised by identity, one set per
 * activation generation, checked again at each use), tool roles (`PluginTool.for`) and a switch kept from before as a
 * tool gate (`LegacyGrant.toolSwitch`), with fixture plugins. Registry grants: plugin-registry-grants-p5.test.ts.
 */

const VERSION = "0.21.3";
const HOUSE = "work";

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["bot-tools"], ...household },
});

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

/** The world a handle is checked against: who is placed, each name's live incarnation, the revocations. */
class World {
  placed: PlacedAgent[] = [{ house: HOUSE, pet: "sibling" }, { house: HOUSE, pet: "sw-one", sideworker: { parent: "sibling" } }, { house: HOUSE, pet: "r-1", scout: { parent: "sibling" } }, { house: "home", pet: "cousin" }];
  readonly incarnations = new Map<string, string>([["work/sibling", "inc-sibling-1"], ["work/sw-one", "inc-sw-1"], ["home/cousin", "inc-cousin-1"]]);
  readonly revocations = new Revocations();
  configured(): House[] {
    const houses = [...new Set(this.placed.map((each) => each.house))];
    return houses.map((name) => ({ name, pets: this.placed.filter((each) => each.house === name && roleOf(each) === "bot").map((each) => ({ name: each.pet, title: each.pet })), features: {} }) as unknown as House);
  }
  /** The relay's identity of an agent as its request comes in. */
  relayed(pet: string, house = HOUSE): { house: string; pet: string; incarnation?: string } {
    const incarnation = this.incarnations.get(`${house}/${pet}`);
    return { house, pet, ...(incarnation ? { incarnation } : {}) };
  }
}

interface Options { bundled?: BundledPlugin[]; legacy?: Record<string, LegacyGrant>; world?: World; records?: MemoryRecords; stateDir?: string }

function setup(options: Options = {}) {
  const stateDir = options.stateDir ?? tempDir();
  const world = options.world ?? new World();
  const records = options.records ?? new MemoryRecords();
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: options.bundled ?? [], records, ...(options.legacy ? { legacy: options.legacy } : {}),
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    redact: (text) => text,
    reservedIds: () => [],
    coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => world.configured(),
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    callerOf: (caller) => {
      const agent = world.placed.find((each) => each.house === caller.house && each.pet === caller.pet);
      return agent ? { bot: memoryOwnerIn(world.placed, caller.house, caller.pet), role: roleOf(agent) } : undefined;
    },
    incarnationOf: (house, name) => world.incarnations.get(`${house}/${name}`),
    gate: world.revocations,
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
  });
  return { host, world, records, stateDir, lines };
}

async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  await host.activateAll();
}
const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
const off = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: false }]));
const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;

/** A plugin whose tools keep what they are handed (`seen`) and, while `hold` is set, wait on it: a call still running. */
function holdingPlugin(id: string, extra: { tools?: Partial<PluginTool>[]; routes?: boolean } = {}) {
  const seen: ToolCaller[] = [];
  const bots: (RouteBot | undefined)[] = [];
  let hold: PromiseWithResolvers<void> | undefined;
  const prefix = id.replaceAll("-", "_");
  const tools = (extra.tools ?? [{}]).map((each, index) => ({
    name: `${prefix}_${index === 0 ? "keep" : `t${index}`}`, description: "Keeps its caller.", inputSchema: { type: "object" as const },
    call: async (caller: ToolCaller) => { seen.push(caller); if (hold) await hold.promise; return "kept"; },
    ...each,
  }));
  const routes: PluginRoute[] = [
    { method: "GET", path: `/api/houses/:house/pets/:pet/plugins/${id}/jobs`, handle: async (_request, _params, bot) => { bots.push(bot); if (hold) await hold.promise; return Response.json({ ok: true }); } },
    { method: "GET", path: `/api/plugins/${id}/status`, handle: async (_request, _params, bot) => { bots.push(bot); return Response.json({ ok: true }); } },
  ];
  const module = { activate: () => ({ tools: { tools: () => tools }, ...(extra.routes ? { routes } : {}) }) };
  return {
    module, seen, bots,
    /** Starts holding the next calls; resolves what it held. */
    holdOn: () => { hold = Promise.withResolvers<void>(); return () => { const held = hold!; hold = undefined; held.resolve(); }; },
  };
}

const bundled = (id: string, module: Record<string, unknown>, household: Record<string, unknown> = {}): BundledPlugin => ({ manifest: manifest(id, household), load: async () => module });

/** A plugin's wrapped tool, as the agent API calls it. */
const toolOf = (host: PluginHost, name: string) => host.toolProviders().flatMap((provider) => provider.tools()).find((tool) => tool.name === name)!;

/** Runs `name` for `caller` and, while it is held, `during(handed)`; then lets it finish. */
async function during(host: PluginHost, fixture: ReturnType<typeof holdingPlugin>, name: string, caller: { house: string; pet: string; incarnation?: string }, check: (handed: ToolCaller) => void | Promise<void>): Promise<ToolCaller> {
  const release = fixture.holdOn();
  const before = fixture.seen.length;
  const call = toolOf(host, name).call(caller, {});
  while (fixture.seen.length === before) await Bun.sleep(1);
  const handed = fixture.seen.at(-1)!;
  try { await check(handed); } finally { release(); }
  expect(await call).toBe("kept");
  return handed;
}

const NOT_GIVEN = "plugin Tasks named a caller Household did not give it";

describe("caller handles (D5, M6)", () => {
  test("frozen, with the relay's incarnation of the agent and the live one of its bot; vouched for while its call runs, binding either", async () => {
    const fixture = holdingPlugin("tasks");
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    const bot = await during(host, fixture, "tasks_keep", world.relayed("sibling"), (handed) => {
      expect(Object.isFrozen(handed)).toBe(true);
      expect({ ...handed, signal: undefined }).toEqual({ house: HOUSE, agent: "sibling", bot: "sibling", role: "bot", agentIncarnation: "inc-sibling-1", botIncarnation: "inc-sibling-1", signal: undefined });
      const vouched = host.vouch("tasks", handed, "bot");
      expect(vouched).toMatchObject({ kind: "caller", plugin: "tasks", caller: handed });
      expect(host.vouch("tasks", handed, "agent").kind).toBe("caller");
      // Its fields can't be changed to another bot or workspace.
      expect(() => { (handed as { house: string }).house = "home"; }).toThrow(TypeError);
      expect(handed.house).toBe(HOUSE);
    });
    expect(bot.role).toBe("bot");
    // A sideworker's handle: its own incarnation, and its parent's as its bot's.
    await during(host, fixture, "tasks_keep", world.relayed("sw-one"), (handed) => {
      expect({ agent: handed.agent, bot: handed.bot, role: handed.role, agentIncarnation: handed.agentIncarnation, botIncarnation: handed.botIncarnation }).toEqual({ agent: "sw-one", bot: "sibling", role: "sideworker", agentIncarnation: "inc-sw-1", botIncarnation: "inc-sibling-1" });
      host.vouch("tasks", handed, "agent");
      host.vouch("tasks", handed, "bot");
    });
    // A scout run has no incarnation: it binds its own agent (its run's name is never reused), never a bot's.
    await during(host, fixture, "tasks_keep", world.relayed("r-1"), (handed) => {
      expect([handed.agentIncarnation, handed.botIncarnation, handed.bot]).toEqual([undefined, undefined, "r-1"]);
      host.vouch("tasks", handed, "agent");
      expect(() => host.vouch("tasks", handed, "bot")).toThrow("bot r-1 is no longer the one this call was for");
    });
  });

  test("a copy, one built from arguments, one from a call that is over and another plugin's: refused", async () => {
    const tasks = holdingPlugin("tasks");
    const other = holdingPlugin("other");
    const { host, world } = setup({ bundled: [bundled("tasks", tasks.module), bundled("other", other.module)] });
    await start(host, on("tasks", "other"));
    const over = await during(host, tasks, "tasks_keep", world.relayed("sibling"), () => {});
    expect(() => host.vouch("tasks", over, "bot")).toThrow(NOT_GIVEN);
    await during(host, tasks, "tasks_keep", world.relayed("sibling"), async (handed) => {
      expect(() => host.vouch("tasks", { ...handed }, "bot")).toThrow(NOT_GIVEN);
      expect(() => host.vouch("tasks", Object.freeze({ house: HOUSE, agent: "sibling", bot: "sibling", role: "bot", agentIncarnation: "inc-sibling-1", botIncarnation: "inc-sibling-1", signal: handed.signal }), "bot")).toThrow(NOT_GIVEN);
      expect(() => host.vouch("tasks", { house: "home", bot: "cousin" }, "bot")).toThrow(NOT_GIVEN);
      for (const given of [undefined, null, "sibling", 7]) expect(() => host.vouch("tasks", given, "bot")).toThrow(NOT_GIVEN);
      // Its own handle, named by another plugin: not one core gave that plugin.
      expect(() => host.vouch("other", handed, "bot")).toThrow("plugin Other named a caller Household did not give it");
      await during(host, other, "other_keep", world.relayed("sibling"), (theirs) => {
        expect(() => host.vouch("tasks", theirs, "bot")).toThrow(NOT_GIVEN);
        host.vouch("other", theirs, "bot");
      });
    });
  });

  test("a handle kept in module state across a disable and an enable is dead in the next generation; from disable step 1 nothing is vouched for", async () => {
    const fixture = holdingPlugin("tasks");
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    const release = fixture.holdOn();
    const call = toolOf(host, "tasks_keep").call(world.relayed("sibling"), {});
    while (fixture.seen.length === 0) await Bun.sleep(1);
    const stashed = fixture.seen[0]!;
    host.vouch("tasks", stashed, "bot");
    // Turned off while the call is still running: it drains, but no member acts for its caller any more (M4).
    const disabling = host.reconcile(off("tasks"));
    await Bun.sleep(5);
    expect(() => host.vouch("tasks", stashed, "bot")).toThrow("plugin Tasks is turned off");
    release();
    await call.catch(() => undefined);
    await disabling;
    await host.finishing("tasks"); // its finish (the drain) runs outside the reload (p6-design.md §4.7)
    await host.reconcile(on("tasks"));
    expect(view(host, "tasks").state).toBe("active");
    expect(() => host.vouch("tasks", stashed, "bot")).toThrow(NOT_GIVEN);
    // The new generation's own calls are vouched for as before.
    await during(host, fixture, "tasks_keep", world.relayed("sibling"), (handed) => { host.vouch("tasks", handed, "bot"); });
  });

  test("checked again at use: a bot deleted and made again under its name, a sideworker respawned, a caller revoked or no longer placed", async () => {
    const fixture = holdingPlugin("tasks");
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    // The bot deleted and made again while its call runs: neither its agent nor its bot is the one that called.
    await during(host, fixture, "tasks_keep", world.relayed("sibling"), (handed) => {
      world.incarnations.set("work/sibling", "inc-sibling-2");
      expect(() => host.vouch("tasks", handed, "bot")).toThrow("bot sibling is no longer the one that called (deleted, made again, or without access since)");
      expect(() => host.vouch("tasks", handed, "agent")).toThrow("bot sibling is no longer the one that called");
    });
    // A new bot of that name: its own calls work; nothing it inherits from the old one's.
    await during(host, fixture, "tasks_keep", world.relayed("sibling"), (handed) => {
      expect(handed.botIncarnation).toBe("inc-sibling-2");
      host.vouch("tasks", handed, "bot");
    });
    // A sideworker respawned under its name: the old one's handle binds neither.
    await during(host, fixture, "tasks_keep", world.relayed("sw-one"), (handed) => {
      world.incarnations.set("work/sw-one", "inc-sw-2");
      expect(() => host.vouch("tasks", handed, "agent")).toThrow("sideworker sw-one is no longer the one that called");
      expect(() => host.vouch("tasks", handed, "bot")).toThrow("sideworker sw-one is no longer the one that called");
    });
    // Its parent made again: the sideworker's handle no longer binds the bot whose data its call used.
    world.incarnations.set("work/sw-one", "inc-sw-3");
    await during(host, fixture, "tasks_keep", world.relayed("sw-one"), (handed) => {
      world.incarnations.set("work/sibling", "inc-sibling-3");
      host.vouch("tasks", handed, "agent");
      expect(() => host.vouch("tasks", handed, "bot")).toThrow("bot sibling is no longer the one this call was for");
    });
    // Revoked while its call runs, even if lifted again before the use.
    await during(host, fixture, "tasks_keep", world.relayed("sibling"), (handed) => {
      world.revocations.revoke([{ house: HOUSE, pet: "sibling" }]);
      expect(() => host.vouch("tasks", handed, "bot")).toThrow("bot sibling is no longer the one that called");
      world.revocations.lift([{ house: HOUSE, pet: "sibling" }]);
      expect(() => host.vouch("tasks", handed, "bot")).toThrow("bot sibling is no longer the one that called");
    });
    // Placed no more (taken out of the config), or placed again in another role.
    await during(host, fixture, "tasks_keep", world.relayed("sw-one"), (handed) => {
      world.placed = world.placed.map((each) => (each.pet === "sw-one" ? { house: HOUSE, pet: "sw-one" } : each));
      expect(() => host.vouch("tasks", handed, "agent")).toThrow("sideworker sw-one is no longer the one that called");
      world.placed = world.placed.filter((each) => each.pet !== "sw-one");
      expect(() => host.vouch("tasks", handed, "agent")).toThrow("sideworker sw-one is no longer the one that called");
    });
  });

  test("a caller vouched for is checked again later (an owner's press): live, then refused once its bot is made again or its plugin's generation is over", async () => {
    const fixture = holdingPlugin("tasks");
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    let kept: Vouched | undefined;
    await during(host, fixture, "tasks_keep", world.relayed("sibling"), (handed) => { kept = host.vouch("tasks", handed, "agent"); });
    host.recheck(kept!, "agent");
    world.incarnations.set("work/sibling", "inc-sibling-2");
    expect(() => host.recheck(kept!, "agent")).toThrow("bot sibling is no longer the one that called");
    world.incarnations.set("work/sibling", "inc-sibling-1");
    host.recheck(kept!, "agent");
    await host.reconcile(off("tasks"));
    await host.reconcile(on("tasks"));
    expect(() => host.recheck(kept!, "agent")).toThrow("plugin Tasks is turned off");
  });
});

describe("route bot handles (§3.2)", () => {
  test("a bot route is handed its bot, frozen, with its live incarnation, valid for that request only; other routes are handed none", async () => {
    const fixture = holdingPlugin("tasks", { routes: true });
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module, { grants: ["bot-tools", "owner-api"] })] });
    await start(host, on("tasks"));
    const api = pluginOwnerApi({ host, config: { load: async () => ({ houses: world.configured() }) as never }, helperOf: (house, pet) => world.placed.find((each) => each.house === house && each.pet === pet)?.sideworker?.parent });
    const release = fixture.holdOn();
    const request = api(new Request(`http://admin/api/houses/${HOUSE}/pets/sibling/plugins/tasks/jobs`));
    while (fixture.bots.length === 0) await Bun.sleep(1);
    const handed = fixture.bots[0]!;
    expect(Object.isFrozen(handed)).toBe(true);
    expect(handed).toEqual({ house: HOUSE, bot: "sibling", botIncarnation: "inc-sibling-1" });
    expect(host.vouch("tasks", handed, "bot")).toMatchObject({ kind: "owner", bot: handed });
    expect(() => host.vouch("tasks", handed, "agent")).toThrow("an owner's request names a bot, not an agent");
    expect(() => host.vouch("tasks", { ...handed }, "bot")).toThrow(NOT_GIVEN);
    // The bot made again while the request runs: the request's bot is gone.
    world.incarnations.set("work/sibling", "inc-sibling-2");
    expect(() => host.vouch("tasks", handed, "bot")).toThrow("bot sibling of workspace work is no longer the one this request was for (deleted or made again since)");
    world.incarnations.set("work/sibling", "inc-sibling-1");
    release();
    expect((await request)!.status).toBe(200);
    expect(() => host.vouch("tasks", handed, "bot")).toThrow(NOT_GIVEN);
    // A sideworker's path is no bot's for a route that does not share its data with helpers (P5.4 review M5): 404.
    expect((await api(new Request(`http://admin/api/houses/${HOUSE}/pets/sw-one/plugins/tasks/jobs`)))!.status).toBe(404);
    // A route under its own path only: no bot.
    expect((await api(new Request("http://admin/api/plugins/tasks/status")))!.status).toBe(200);
    expect(fixture.bots[1]).toBeUndefined();
    expect(fixture.bots).toHaveLength(2);
  });
});

describe("tool roles and switches kept as tool gates (§3.2)", () => {
  /** The callers' tool lists through the agent API, as the daemon serves them: profile, then the provider's switch, then the tool's own condition. */
  function served(host: PluginHost, world: World, switches: Record<string, boolean>) {
    // The workspaces as last applied: their helpers among their pets, as the daemon's are.
    const houses = [{ name: HOUSE, features: switches, pets: world.placed.filter((each) => each.house === HOUSE).map((each) => ({ name: each.pet, ...(each.sideworker ? { sideworker: each.sideworker } : {}), ...(each.scout ? { scout: each.scout } : {}) })) }];
    const registry = new FeatureRegistry(() => host.switches());
    const names = ["sibling", "sw-one", "r-1"];
    const placement = (pet: string) => (pet === "sibling" ? "bot" : pet === "sw-one" ? "sideworker/sibling" : "scout/sibling");
    const directory = agentDirectory(world.placed.filter((each) => each.house === HOUSE), [], names.map((pet) => ({ house: HOUSE, pet, placement: placement(pet), sha256: `digest-${pet}` })));
    const routes = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: (caller) => directory.profileOfCaller(caller), providers: () => host.toolProviders(), featureEnabled: (caller, feature) => registry.enabled(houses, caller, feature) });
    const ask = async (pet: string, method: string, params: Record<string, unknown> = {}) => (await (await routes({ house: HOUSE, pet, placement: placement(pet), generation: `digest-${pet}` } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }))).json()) as { result?: { tools?: { name: string }[]; content?: { text: string }[] }; error?: { code: number } };
    return {
      lists: async () => Object.fromEntries(await Promise.all(names.map(async (pet) => [pet, ((await ask(pet, "tools/list")).result?.tools ?? []).map((tool) => tool.name)] as const))),
      call: (pet: string, name: string) => ask(pet, "tools/call", { name, arguments: {} }),
    };
  }

  test("`for: \"bot\"` narrows a tool to a workspace's bots, within each profile; the default keeps memory's (every agent); a third value is refused", async () => {
    const fixture = holdingPlugin("tasks", { tools: [{ for: "bot" }, {}, { for: "bot-and-helpers" }] });
    const { host, world } = setup({ bundled: [bundled("tasks", fixture.module)] });
    await start(host, on("tasks"));
    const api = served(host, world, {});
    // A scout's profile allows only its own tools: none of these, whatever `for` says (core intersects, never widens).
    expect(await api.lists()).toEqual({ sibling: ["tasks_keep", "tasks_t1", "tasks_t2"], "sw-one": ["tasks_t1", "tasks_t2"], "r-1": [] });
    expect((await api.call("sw-one", "tasks_keep")).error).toBeDefined();
    expect((await api.call("sibling", "tasks_keep")).result?.content?.[0]?.text).toBe("kept");
    // Called past the list: refused for a helper, run for the bot.
    await expect(toolOf(host, "tasks_keep").call(world.relayed("sw-one"), {})).rejects.toThrow("this tool is not offered to you");
    await expect(toolOf(host, "tasks_keep").call(world.relayed("r-1"), {})).rejects.toThrow("this tool is not offered to you");
    expect(await toolOf(host, "tasks_keep").call(world.relayed("sibling"), {})).toBe("kept");
    expect(toolOf(host, "tasks_keep").available!(world.relayed("sibling"))).toBe(true);
    expect([toolOf(host, "tasks_keep").available!(world.relayed("sw-one")), toolOf(host, "tasks_t1").available!(world.relayed("sw-one")), toolOf(host, "tasks_t2").available!(world.relayed("r-1"))]).toEqual([false, true, true]);

    const odd = holdingPlugin("odd", { tools: [{ for: "everyone" as never }] });
    const second = setup({ bundled: [bundled("odd", odd.module)] });
    await start(second.host, on("odd"));
    expect(() => second.host.toolProviders()[0]!.tools()).toThrow('its tool odd_keep is for "bot" or "bot-and-helpers"');
    expect(view(second.host, "odd")).toMatchObject({ state: "degraded" });
  });

  test("a switch the registry keeps for a plugin's tools gates them with Household's own switches' rule (bots only); its own switch otherwise; a local plugin of the id gets no kept switch", async () => {
    const kept = holdingPlugin("feeds");
    const own = holdingPlugin("diary");
    const legacy: Record<string, LegacyGrant> = { feeds: { toolSwitch: "inboxes" }, diary: {} };
    const { host, world } = setup({ legacy, bundled: [bundled("feeds", kept.module), bundled("diary", own.module, { provides: { switch: { label: "Diary", description: "Keeps a diary.", default: true } } })] });
    await start(host, on("feeds", "diary"));
    world.placed = world.placed.filter((each) => each.pet !== "r-1");
    const features: Record<string, string | undefined> = Object.fromEntries(host.toolProviders().map((provider) => [provider.id, provider.feature]));
    expect(features).toEqual({ "plugin:diary": "diary", "plugin:feeds": "inboxes" });
    expect((await served(host, world, { inboxes: true }).lists())).toEqual({ sibling: ["diary_keep", "feeds_keep"], "sw-one": ["diary_keep"], "r-1": [] });
    expect((await served(host, world, { inboxes: false, diary: false }).lists())).toEqual({ sibling: [], "sw-one": [], "r-1": [] });
    // `inboxes` off by default (Household's own default): no feeds_ for anyone.
    expect((await served(host, world, {}).lists()).sibling).toEqual(["diary_keep"]);

    // The same id as a local plugin, not added over a bundled one: no legacy grant, so no kept switch: its tools go ungated.
    const stateDir = tempDir();
    const records = new MemoryRecords();
    addLocal(stateDir, records, "feeds", "export const activate = () => ({ tools: { tools: () => [{ name: 'feeds_keep', description: 'x', inputSchema: { type: 'object' }, call: async () => 'kept' }] } });\n");
    const local = setup({ legacy, stateDir, records });
    await start(local.host, on("feeds"));
    expect(local.host.toolProviders().map((provider) => provider.feature)).toEqual([undefined]);
  });
});

/** A local plugin added as `house plugin add` leaves it: its copy in the state dir and its record. */
function addLocal(stateDir: string, records: MemoryRecords, id: string, daemon: string, household: Record<string, unknown> = {}, override = false): void {
  const folder = join(pluginsDir(stateDir), id);
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify(manifest(id, household)), "daemon.ts": daemon })) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
  records.put({ id, version: "1.0.0", digest: digestPluginFolder(folder), grants: [], override, addedAt: 1 });
}
