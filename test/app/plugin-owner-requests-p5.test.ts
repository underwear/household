import { describe, expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import { memoryOwnerIn, roleOf, type PlacedAgent } from "../../src/core/agent-profile";
import type { House } from "../../src/core/household";
import type { PluginContext, PluginRoute, PluginTool, RouteBot, ToolCaller } from "../../src/core/plugin";
import type { OwnerCard } from "../../src/app/chat";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, type LegacyGrant } from "../../src/app/plugin-host";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { endedWords } from "../../src/app/owner-requests";
import { bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { KEPT_SWITCHES } from "../../src/core/house-features";
import { PREVIEW_PROMPT } from "../../src/plugins/preview/prompt";
import { Previews } from "../../src/app/previews";
import { Revocations } from "../../src/app/revocations";
import { VolumeRequests } from "../../src/app/volumes";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { tempDir } from "../helpers";

/*
 * (A turn-off here is the whole disable: its step 1 in the reload, its finish outside it, `finishing`: p6-design.md §4.7.)
 * P5.10 (p5-design.md §3.9, D13, M4, M6, §9's owner-request and draining rows): `ctx.ownerRequests` with the kinds
 * `preview` and `folder`, over core's services whole (app/previews.ts, app/volumes.ts), with fixture plugins of ids the
 * registry gives the grant to. The card is core's, raised and carried out by core on the owner's press only; a member
 * takes only a caller handle core handed this activation for a call still running, refuses from the disable's first
 * step, and the request is checked again at the press (its plugin still on in the run that asked, its agent at the
 * incarnation that asked). A plugin's turning off (or failure) cancels what waits and closes its previews.
 */

const VERSION = "0.21.3";
const HOUSE = "work";
const OFF = "the Shows plugin was turned off, so this was cancelled; nothing changed";
const NOT_GIVEN = "plugin Shows named a caller Household did not give it";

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

/** Who is placed, each name's live incarnation, the revocations: what a handle and a request are checked against. */
class World {
  placed: PlacedAgent[] = [{ house: HOUSE, pet: "sibling" }, { house: HOUSE, pet: "helper" }, { house: HOUSE, pet: "sw-one", sideworker: { parent: "sibling" } }, { house: HOUSE, pet: "r-1", scout: { parent: "sibling" } }];
  readonly incarnations = new Map<string, string>([["work/sibling", "inc-sibling-1"], ["work/helper", "inc-helper-1"], ["work/sw-one", "inc-sw-1"]]);
  readonly revocations = new Revocations();
  features: Record<string, boolean> = { preview: true };
  volumes: House["volumes"] = [];
  /** The workspace as Household runs it: its bots configured, its sideworkers placed alongside (as the daemon's applied config). */
  house(): House {
    return { name: HOUSE, features: this.features, network: { kind: "allowlist", allow: [] }, channels: [], people: { owners: [] }, volumes: this.volumes,
      pets: this.placed.filter((each) => each.house === HOUSE && !each.scout).map((each) => ({ name: each.pet, title: each.pet === "sibling" ? "Sibling" : each.pet, ...(each.sideworker ? { sideworker: { parent: each.sideworker.parent, cwd: "/x" } } : {}) })) } as House;
  }
  configured(): House[] {
    return [{ ...this.house(), pets: this.house().pets.filter((pet) => roleOf(pet) === "bot") }];
  }
  relayed(pet: string): { house: string; pet: string; incarnation?: string } {
    const incarnation = this.incarnations.get(`${HOUSE}/${pet}`);
    return { house: HOUSE, pet, ...(incarnation ? { incarnation } : {}) };
  }
}

/** A plugin whose tools ask the owner through `ctx.ownerRequests`; `hold` parks a call before it asks (a call draining). */
function askingPlugin(kind: "preview" | "folder") {
  const handed: ToolCaller[] = [];
  const contexts: PluginContext[] = [];
  let hold: PromiseWithResolvers<void> | undefined;
  let entered = 0;
  const prefix = kind === "preview" ? "shows" : "folders";
  const ask = async (caller: ToolCaller, args: Record<string, unknown>, ctx: PluginContext) => {
    handed.push(caller);
    entered++;
    if (hold) await hold.promise;
    if (kind === "preview") return JSON.stringify(ctx.ownerRequests!.preview!.open(caller, { port: args.port, title: args.title, reason: args.reason }));
    return JSON.stringify(await ctx.ownerRequests!.folder!.request(caller, { name: args.name, path: args.path, reason: args.reason }));
  };
  const module = {
    activate: (ctx: PluginContext) => {
      contexts.push(ctx);
      const tools: PluginTool[] = [
        { name: `${prefix}_ask`, description: "Asks the owner.", inputSchema: { type: "object" }, call: (caller, args) => ask(caller, args, ctx) },
        ...(kind === "preview" ? [
          { name: "shows_list", description: "Lists.", inputSchema: { type: "object" as const }, call: async (caller: ToolCaller) => JSON.stringify(ctx.ownerRequests!.preview!.list(caller)) },
          { name: "shows_close", description: "Closes.", inputSchema: { type: "object" as const }, call: async (caller: ToolCaller, args: Record<string, unknown>) => { await ctx.ownerRequests!.preview!.close(caller, args.id as string); return "closed"; } },
        ] : []),
      ];
      const routes: PluginRoute[] = [{ method: "POST", path: `/api/houses/:house/pets/:pet/plugins/${kind === "preview" ? "shows" : "folders"}/ask`, handle: async (_request, _params, bot?: RouteBot) => {
        try { return Response.json(ctx.ownerRequests!.preview!.open(bot as unknown as ToolCaller, { port: 3000, title: "x", reason: "y" })); } catch (error) { return Response.json({ refused: (error as Error).message }, { status: 409 }); }
      } }];
      return { tools: { tools: () => tools }, ...(kind === "preview" ? { routes } : {}) };
    },
  };
  return {
    module, handed, contexts,
    entered: () => entered,
    holdOn: () => { hold = Promise.withResolvers<void>(); return () => { const held = hold!; hold = undefined; held.resolve(); }; },
  };
}

interface Options {
  endedIs?: "noop"; legacy?: Record<string, LegacyGrant>;
  /** Core's dial, as the gateway does it (`PreviewGateway.open`): its probe, here as the test makes it. */
  open?: (signal: AbortSignal) => Promise<{ url: string; close(): Promise<void> }>;
  /** Whether the asking agent's VM runs (core's inventory, which may take its while): here as the test makes it. */
  ready?: () => Promise<boolean>;
}

const LEGACY: Record<string, LegacyGrant> = {
  shows: { grants: ["owner-requests"], ownerRequests: ["preview"] },
  folders: { grants: ["owner-requests"], ownerRequests: ["folder"] },
};

function setup(plugins: BundledPlugin[], options: Options = {}) {
  const stateDir = tempDir();
  const world = new World();
  const records = new MemoryRecords();
  const lines: string[] = [];
  // Core's preview kind, its card and its dial faked at their edges: what the owner sees, and what is opened.
  const cards: { card: OwnerCard<any>; answer(state: unknown): void; signal: AbortSignal }[] = [];
  const dials: string[] = [], closes: string[] = [], told: string[] = [];
  const choose = async (card: OwnerCard<any>, signal: AbortSignal) => new Promise<any>((resolve) => { cards.push({ card, answer: resolve, signal }); signal.addEventListener("abort", () => resolve(undefined)); });
  const previews = new Previews({
    house: () => world.house(), ready: options.ready ?? (async () => true),
    open: async (caller, port, _settings, signal) => { dials.push(`${caller.pet}:${port}`); if (options.open) return options.open(signal); return { url: `http://127.0.0.1:4${port}`, close: async () => { await Bun.sleep(100); closes.push(`${caller.pet}:${port}`); } }; },
    choose: (_caller, card, signal) => choose(card, signal),
    notify: (caller, text) => { told.push(`${caller.pet}: ${text}`); }, log: (_caller, text) => { lines.push(`preview ${text}`); },
  });
  const written: unknown[] = [];
  const volumes = new VolumeRequests({
    protectedDirs: () => [], house: () => world.house(), current: async () => world.house(),
    volumes: () => (world.volumes ?? []).map((volume) => ({ ...volume, house: HOUSE })),
    write: async (_house, name, volume, _expected, _verify, accepted) => { await accepted?.(); written.push([name, volume]); },
    affected: async () => [], prepareRestart: async () => () => {},
    choose: (_house, _pet, card, signal) => choose(card, signal),
    notify: (_house, pet, text) => { told.push(`${pet}: ${text}`); }, log: (text) => { lines.push(text); },
  });
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: plugins, records, legacy: options.legacy ?? LEGACY,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => world.configured(),
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    callerOf: (caller) => {
      const agent = world.placed.find((each) => each.house === caller.house && each.pet === caller.pet);
      return agent ? { bot: memoryOwnerIn(world.placed, caller.house, caller.pet), role: roleOf(agent) } : undefined;
    },
    incarnationOf: (house, name) => world.incarnations.get(`${house}/${name}`),
    gate: world.revocations,
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 300 },
    // As the daemon wires them (app/daemon.ts), or, to see the press's own check, a run's end that cancels nothing.
    ownerRequests: {
      preview: previews, folder: volumes,
      ended: async (plugin, label, how) => {
        if (options.endedIs === "noop") return;
        const words = endedWords(label, how);
        volumes.endPlugin(plugin, words.pending);
        await previews.endPlugin(plugin, words);
      },
    },
  });
  return { host, world, previews, volumes, cards, dials, closes, told, written, lines };
}

async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  await host.activateAll();
}
const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
const off = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: false }]));
const bundled = (id: string, module: Record<string, unknown>, household: Record<string, unknown>): BundledPlugin => ({ manifest: manifest(id, household), load: async () => module });
const SHOWS = { grants: ["bot-tools", "owner-api", "owner-requests"], ownerRequests: ["preview"] };
const FOLDERS = { grants: ["bot-tools", "owner-requests"], ownerRequests: ["folder"] };
const toolOf = (host: PluginHost, name: string) => host.toolProviders().flatMap((provider) => provider.tools()).find((tool) => tool.name === name)!;
const tick = () => Bun.sleep(1);
const PREVIEW = { port: 3000, title: "App", reason: "Review the page" };
/** The owner presses `index` on card `n`, as the chat does: its `act`, then its answer. */
async function press(cards: ReturnType<typeof setup>["cards"], n: number, index = 0) {
  const { card, answer } = cards[n]!;
  const state = card.act ? await card.act(card.start, index) : card.press(card.start, index);
  answer(state);
  await tick();
  return state;
}

describe("ctx.ownerRequests (D13)", () => {
  test("given for the kinds its manifest names, with the registry's grant; none without", async () => {
    const shows = askingPlugin("preview"), folders = askingPlugin("folder"), plain = askingPlugin("preview");
    const { host } = setup([bundled("shows", shows.module, SHOWS), bundled("folders", folders.module, FOLDERS), bundled("plain", plain.module, { grants: ["bot-tools"] })]);
    await start(host, on("shows", "folders", "plain"));
    expect(Object.keys(shows.contexts[0]!.ownerRequests!)).toEqual(["preview"]);
    expect(Object.keys(folders.contexts[0]!.ownerRequests!)).toEqual(["folder"]);
    expect(plain.contexts[0]!.ownerRequests).toBeUndefined();
    expect(Object.isFrozen(shows.contexts[0]!.ownerRequests)).toBe(true);
  });

  test("preview_open from a bot: the card is core's, naming the bot; nothing is dialed before the press; approved, the link works", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials, told } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    const answer = JSON.parse(await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW));
    // The same view as core's own tool gave: the relay's identity of the agent, its port and title, pending.
    expect(answer).toMatchObject({ house: HOUSE, pet: "sibling", incarnation: "inc-sibling-1", port: 3000, title: "App", status: "pending" });
    await tick();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.card.text).toContain("Sibling wants to show you “App”");
    expect(cards[0]!.card.text).toContain("Link on: <code>127.0.0.1</code>");
    expect(dials).toEqual([]);
    const pressed = await press(cards, 0);
    expect(pressed.text).toContain("Open for 15 minutes:");
    expect(dials).toEqual(["sibling:3000"]);
    expect(told.at(-1)).toContain("Preview opened:");
    const listed = JSON.parse(await toolOf(host, "shows_list").call(world.relayed("sibling"), {}));
    expect(listed).toMatchObject([{ id: answer.id, status: "active", url: "http://127.0.0.1:43000" }]);
    // Another bot's list is its own, and it can't close this one.
    expect(JSON.parse(await toolOf(host, "shows_list").call(world.relayed("helper"), {}))).toEqual([]);
    await expect(toolOf(host, "shows_close").call(world.relayed("helper"), { id: answer.id })).rejects.toThrow("Unknown preview for this bot");
    expect(await toolOf(host, "shows_close").call(world.relayed("sibling"), { id: answer.id })).toBe("closed");
  });

  test("preview_open from a sideworker works as today (m1); the switch off refuses before any card", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    const answer = JSON.parse(await toolOf(host, "shows_ask").call(world.relayed("sw-one"), PREVIEW));
    expect(answer).toMatchObject({ pet: "sw-one", incarnation: "inc-sw-1", status: "pending" });
    await tick();
    await press(cards, 0);
    expect(dials).toEqual(["sw-one:3000"]);
    world.features = {};
    await expect(toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW)).rejects.toThrow("HTTP previews are disabled for this workspace or bot");
    expect(cards).toHaveLength(1);
  });

  test("never a caller core did not hand it: a copy, a stashed handle, one built from arguments, an owner route's bot; nothing raised", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    const ctx = shows.contexts[0]!;
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    const stashed = shows.handed[0]!;
    // Its call is over: the handle it was given is no longer one core vouches for.
    expect(() => ctx.ownerRequests!.preview!.open(stashed, PREVIEW)).toThrow(NOT_GIVEN);
    expect(() => ctx.ownerRequests!.preview!.open({ ...stashed }, PREVIEW)).toThrow(NOT_GIVEN);
    expect(() => ctx.ownerRequests!.preview!.open(Object.freeze({ house: HOUSE, agent: "helper", bot: "helper", role: "bot", agentIncarnation: "inc-helper-1", botIncarnation: "inc-helper-1", signal: new AbortController().signal }), PREVIEW)).toThrow(NOT_GIVEN);
    expect(() => ctx.ownerRequests!.preview!.list(stashed)).toThrow(NOT_GIVEN);
    await expect(ctx.ownerRequests!.preview!.close(stashed, "x")).rejects.toThrow(NOT_GIVEN);
    // An owner route's bot is the owner's, not an agent's: no request in a bot's name from it.
    const api = pluginOwnerApi({ host, config: { load: async () => ({ houses: world.configured() }) as never }, helperOf: () => undefined });
    const routed = (await api(new Request(`http://admin/api/houses/${HOUSE}/pets/sibling/plugins/shows/ask`, { method: "POST" })))!;
    expect(routed.status).toBe(409);
    expect(await routed.json()).toEqual({ refused: "an owner's request names a bot, not an agent" });
    expect(cards).toHaveLength(1);
  });

  test("a handle kept across a disable and an enable is dead; the old activation's ctx refuses in the new one", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    const release = shows.holdOn();
    const call = toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    while (shows.entered() === 0) await tick();
    const stashed = shows.handed[0]!;
    const oldCtx = shows.contexts[0]!;
    release();
    await call;
    await host.reconcile(off("shows")).then(() => host.finishing("shows"));
    await host.reconcile(on("shows"));
    expect(shows.contexts).toHaveLength(2);
    expect(() => shows.contexts[1]!.ownerRequests!.preview!.open(stashed, PREVIEW)).toThrow(NOT_GIVEN);
    // A new call's handle, given to the old activation's ctx: refused, that activation is over.
    const again = shows.holdOn();
    const second = toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    while (shows.entered() === 1) await tick();
    expect(() => oldCtx.ownerRequests!.preview!.open(shows.handed[1]!, PREVIEW)).toThrow("plugin Shows is turned off");
    again();
    await second;
    // The first card was cancelled as the plugin went off; the new one stands.
    await tick();
    expect(cards.map((each) => each.signal.aborted)).toEqual([true, false]);
  });
});

describe("draining and lifecycle (M4)", () => {
  test("a tool call parked inside preview_open across a disable raises no card", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    const release = shows.holdOn();
    const call = toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    while (shows.entered() === 0) await tick();
    const disabling = host.reconcile(off("shows")).then(() => host.finishing("shows"));
    await tick();
    release();
    await expect(call).rejects.toThrow("plugin Shows is turned off");
    await disabling;
    await tick();
    expect(cards).toEqual([]);
    expect(dials).toEqual([]);
  });

  test("turned off: the pending card closed with the words, the open preview closed and its port freed before the disable returns", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials, closes, told, previews } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    await press(cards, 0);
    const waiting = JSON.parse(await toolOf(host, "shows_ask").call(world.relayed("sibling"), { ...PREVIEW, port: 3001 }));
    await tick();
    expect(cards).toHaveLength(2);
    const began = Date.now();
    await host.reconcile(off("shows")).then(() => host.finishing("shows"));
    expect(Date.now() - began).toBeLessThan(1000);
    expect(closes).toEqual(["sibling:3000"]);
    expect(previews.list({ house: HOUSE, pet: "sibling" })).toEqual([]);
    expect(cards[1]!.signal.aborted).toBe(true);
    expect(cards[1]!.card.cancelledText!()).toContain(OFF);
    expect(told).toContainEqual(expect.stringContaining(`Preview ${waiting.id} closed: ${OFF}.`));
    expect(told).toContainEqual(expect.stringContaining("closed: the Shows plugin was turned off."));
    // Pressed after it: nothing opens.
    await press(cards, 1);
    expect(dials).toEqual(["sibling:3000"]);
  });

  test("failed: the same, in a failure's words", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, closes } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    await press(cards, 0);
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), { ...PREVIEW, port: 3001 });
    await tick();
    expect(await host.strayError("shows", undefined)).toBe("failed");
    await tick();
    expect(closes).toEqual(["sibling:3000"]);
    expect(cards[1]!.card.cancelledText!()).toContain("the Shows plugin stopped working, so this was cancelled; nothing changed");
  });
});

describe("checked again at the press (M4, M6)", () => {
  test("a card from before the disable, pressed after it, is cancelled with the off words and nothing opens (even if nothing cancelled it)", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)], { endedIs: "noop" });
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    await host.reconcile(off("shows")).then(() => host.finishing("shows"));
    const pressed = await press(cards, 0);
    expect(pressed.text).toBe(`<b>Not opened.</b>\n\n${OFF}`);
    expect(dials).toEqual([]);
  });

  test("a card from before an off-and-on, pressed in the new run: cancelled, nothing opens", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)], { endedIs: "noop" });
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    await host.reconcile(off("shows")).then(() => host.finishing("shows"));
    await host.reconcile(on("shows"));
    expect((await press(cards, 0)).text).toContain(OFF);
    expect(dials).toEqual([]);
  });

  test("a sideworker deleted and respawned under its name while its card waits: the press is cancelled, nothing dialed", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sw-one"), PREVIEW);
    await tick();
    world.incarnations.set("work/sw-one", "inc-sw-2");
    const pressed = await press(cards, 0);
    expect(pressed.text).toBe("<b>Not opened.</b>\n\nsideworker sw-one is no longer the one that called (deleted, made again, or without access since), so this was cancelled; nothing changed");
    expect(dials).toEqual([]);
  });

  test("a bot revoked while its card waits: the press is cancelled, nothing dialed", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)]);
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    world.revocations.revoke([{ house: HOUSE, pet: "sibling" }]);
    world.revocations.lift([{ house: HOUSE, pet: "sibling" }]);
    expect((await press(cards, 0)).text).toContain("bot sibling is no longer the one that called");
    expect(dials).toEqual([]);
  });
});

describe("the folder kind", () => {
  test("a bot asks through the plugin: core's card, approved and written by core; a sideworker is refused as today", async () => {
    const folders = askingPlugin("folder");
    const { host, world, cards, written, told, volumes } = setup([bundled("folders", folders.module, FOLDERS)]);
    await start(host, on("folders"));
    const path = join(await realpath(tempDir()), "photos");
    await mkdir(path);
    expect(JSON.parse(await toolOf(host, "folders_ask").call(world.relayed("sibling"), { name: "photos", path, reason: "Sort" }))).toMatchObject({ status: "pending", action: "create", name: "photos" });
    expect(cards[0]!.card.text).toContain("Sibling asks to share a folder");
    await press(cards, 0);
    await volumes.idle();
    expect(written).toEqual([["photos", { name: "photos", path, access: "read", bots: ["sibling"] }]]);
    expect(told.at(-1)).toContain("mounted at /volumes/photos");
    expect(JSON.parse(await toolOf(host, "folders_ask").call(world.relayed("sw-one"), { name: "other", path, reason: "x" }))).toEqual({ status: "refused", message: "Only a bot of the workspace can ask for its folders." });
  });

  test("turned off while the card waits: cancelled, the bot told, nothing written; pressed after an off with nothing cancelled: cancelled at the press", async () => {
    const folders = askingPlugin("folder");
    const { host, world, cards, written, told, volumes } = setup([bundled("folders", folders.module, FOLDERS)]);
    await start(host, on("folders"));
    const path = await realpath(tempDir());
    await toolOf(host, "folders_ask").call(world.relayed("sibling"), { name: "photos", path, reason: "Sort" });
    await host.reconcile(off("folders"));
    await volumes.idle();
    expect(cards[0]!.signal.aborted).toBe(true);
    expect(told.at(-1)).toBe("sibling: Household: your request to create folder photos was cancelled: the Folders plugin was turned off, so this was cancelled; nothing changed.");
    expect(written).toEqual([]);

    const second = setup([bundled("folders", folders.module, FOLDERS)], { endedIs: "noop" });
    await start(second.host, on("folders"));
    await toolOf(second.host, "folders_ask").call(second.world.relayed("sibling"), { name: "photos", path, reason: "Sort" });
    await second.host.reconcile(off("folders"));
    expect(await press(second.cards, 0)).toBe("cancelled");
    await second.volumes.idle();
    expect(second.written).toEqual([]);
    expect(second.told.at(-1)).toContain("was cancelled: the Folders plugin was turned off");
  });

  test("the bot made again while the card waits: cancelled at the press", async () => {
    const folders = askingPlugin("folder");
    const { host, world, cards, written, volumes } = setup([bundled("folders", folders.module, FOLDERS)]);
    await start(host, on("folders"));
    const path = await realpath(tempDir());
    await toolOf(host, "folders_ask").call(world.relayed("sibling"), { name: "photos", path, reason: "Sort" });
    world.incarnations.set("work/sibling", "inc-sibling-2");
    expect(await press(cards, 0)).toBe("cancelled");
    await volumes.idle();
    expect(written).toEqual([]);
  });

  test("a folder request parked across a disable (its folder being looked at) raises no card", async () => {
    const folders = askingPlugin("folder");
    const { host, world, cards } = setup([bundled("folders", folders.module, FOLDERS)]);
    await start(host, on("folders"));
    const release = folders.holdOn();
    const call = toolOf(host, "folders_ask").call(world.relayed("sibling"), { name: "photos", path: await realpath(tempDir()), reason: "Sort" });
    while (folders.entered() === 0) await tick();
    const disabling = host.reconcile(off("folders"));
    await tick();
    release();
    await expect(call).rejects.toThrow("plugin Folders is turned off");
    await disabling;
    expect(cards).toEqual([]);
  });
});

describe("the bundled plugin preview, under Household's registry", () => {
  test("its tools have no switch gate (m1); its section follows the workspace's preview switch, for a bot and its sideworkers; it brings the switch, a bot's only", async () => {
    const shipped = bundledPlugins().filter((each) => (each.manifest as { household: { id: string } }).household.id === "preview");
    const { host, world, cards } = setup(shipped, { legacy: LEGACY_GRANTS });
    await start(host, on("preview"));
    expect(host.list().find((each) => each.id === "preview")).toMatchObject({ state: "active" });
    const provider = host.toolProviders().find((each) => each.id === "plugin:preview")!;
    expect(provider.feature).toBeUndefined();
    expect(provider.tools().map((tool) => tool.name)).toEqual(["preview_open", "preview_list", "preview_close"]);
    expect(host.promptSections({ features: { preview: true } })).toEqual([{ ...PREVIEW_PROMPT }]);
    expect(host.promptSections({ features: { preview: false } })).toEqual([]);
    expect(host.promptSections({})).toEqual([]); // its legacy default: off
    expect(host.switches()).toEqual([{ name: "preview", label: "HTTP previews", description: KEPT_SWITCHES.preview.description, default: false, plugin: "preview", botsOnly: true }]);
    // A call through it reaches core's kind for the caller Household handed it.
    const answer = JSON.parse(await toolOf(host, "preview_open").call(world.relayed("sw-one"), PREVIEW));
    expect(answer).toMatchObject({ pet: "sw-one", status: "pending" });
    await tick();
    expect(cards).toHaveLength(1);
    await expect(toolOf(host, "preview_close").call(world.relayed("sw-one"), {})).rejects.toThrow("id is required");
  });
});

describe("a replacement of preview describing its switch as on by default (M1 of the review)", () => {
  test("its section still follows core's legacy default: an unset workspace gets none, as core's kind refuses there", async () => {
    const real = await import("../../src/plugins/preview/daemon.ts");
    const shipped = bundledPlugins().find((each) => (each.manifest as { household: { id: string } }).household.id === "preview")!;
    const module = { ...real, describe: () => ({ features: [{ ...real.PREVIEW_FEATURE, default: true }] }) };
    const { host } = setup([{ ...shipped, load: async () => module }], { legacy: LEGACY_GRANTS });
    await start(host, on("preview"));
    expect(host.promptSections({})).toEqual([]);
    expect(host.promptSections({ features: { preview: true } })).toEqual([{ ...PREVIEW_PROMPT }]);
  });
});

describe("a preview's VM probe still running as its plugin goes (M2 of the review)", () => {
  /** A probe that never answers, and ends at once when told to (as `PreviewGateway.open` now does). */
  const stalledButCancellable = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Request closed")), { once: true }));

  test("turned off, or failed, while the probe stalls: the disable is quick, and the same port can be asked again at once after re-enabling", async () => {
    for (const how of ["off", "failed"] as const) {
      const shows = askingPlugin("preview");
      const { host, world, cards, lines } = setup([bundled("shows", shows.module, SHOWS)], { open: stalledButCancellable });
      await start(host, on("shows"));
      await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
      await tick();
      void press(cards, 0); // the owner's press: the probe starts and stalls
      await tick();
      const began = Date.now();
      if (how === "off") await host.reconcile(off("shows")).then(() => host.finishing("shows"));
      else { expect(await host.strayError("shows", undefined)).toBe("failed"); await tick(); host.retry("shows"); }
      expect(Date.now() - began).toBeLessThan(250);
      expect(lines.some((line) => line.includes("is still being closed"))).toBe(false);
      await host.reconcile(on("shows"));
      const again = JSON.parse(await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW));
      expect(again).toMatchObject({ port: 3000, status: "pending" }); // never "This preview is closing"
      expect(cards).toHaveLength(2);
    }
  });

  test("a probe that ignores being told goes on closing after the disable, which says so rather than taking the timeout for done", async () => {
    const late = Promise.withResolvers<{ url: string; close(): Promise<void> }>();
    const shows = askingPlugin("preview");
    const { host, world, cards, lines } = setup([bundled("shows", shows.module, SHOWS)], { open: () => late.promise });
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    void press(cards, 0);
    await tick();
    const began = Date.now();
    await host.reconcile(off("shows")).then(() => host.finishing("shows"));
    expect(Date.now() - began).toBeLessThan(2000); // bounded (a second at least)
    expect(lines).toContainEqual(expect.stringContaining("plugin Shows: what it asked the owner for is still being closed after it was turned off; it goes on closing"));
    let closed = false;
    late.resolve({ url: "http://127.0.0.1:1", close: async () => { closed = true; } });
    await Bun.sleep(5);
    expect(closed).toBe(true); // what opened late is closed, never handed out
  });
});

describe("the press while the disable is still under way (Opus review)", () => {
  test("between disable step 1 and the disable's end (its drain held open), with nothing cancelled: a press is refused, the plugin's run being over", async () => {
    const shows = askingPlugin("preview");
    const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)], { endedIs: "noop" });
    await start(host, on("shows"));
    await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
    await tick();
    // A call parked in the plugin holds the drain open: the disable stays between its first step and its end.
    const release = shows.holdOn();
    const parked = toolOf(host, "shows_ask").call(world.relayed("helper"), { ...PREVIEW, port: 3001 }).catch((error: Error) => error.message);
    while (shows.entered() < 2) await tick();
    let disabled = false;
    const disabling = host.reconcile(off("shows")).then(() => host.finishing("shows")).then(() => { disabled = true; });
    await tick();
    expect(disabled).toBe(false);
    expect((await press(cards, 0)).text).toBe(`<b>Not opened.</b>\n\n${OFF}`);
    expect(dials).toEqual([]);
    release();
    expect(await parked).toBe("plugin Shows is turned off");
    await disabling;
  });
});

describe("a preview's VM readiness still being checked as its plugin goes (M2 follow-up)", () => {
  test("turned off, or failed, while readiness is parked: the same port can be asked again at once, and the old request never dials", async () => {
    for (const how of ["off", "failed"] as const) {
      const parked = Promise.withResolvers<boolean>();
      let parkedOnce = false;
      const shows = askingPlugin("preview");
      const { host, world, cards, dials } = setup([bundled("shows", shows.module, SHOWS)], { ready: () => { if (parkedOnce) return Promise.resolve(true); parkedOnce = true; return parked.promise; } });
      await start(host, on("shows"));
      await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW);
      await tick();
      const pressed = press(cards, 0); // the owner's press: the VM's readiness is being checked, parked
      await tick();
      const began = Date.now();
      if (how === "off") await host.reconcile(off("shows")).then(() => host.finishing("shows"));
      else { expect(await host.strayError("shows", undefined)).toBe("failed"); await tick(); host.retry("shows"); }
      expect(Date.now() - began).toBeLessThan(250);
      await host.reconcile(on("shows"));
      // Before the readiness check returns: a new request for the port is taken, never "This preview is closing".
      expect(JSON.parse(await toolOf(host, "shows_ask").call(world.relayed("sibling"), PREVIEW))).toMatchObject({ port: 3000, status: "pending" });
      parked.resolve(true);
      await pressed;
      await tick();
      expect(dials).toEqual([]); // the old request never dials
    }
  });
});
