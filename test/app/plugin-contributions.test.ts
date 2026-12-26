import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StatusReport } from "../../src/app/daemon";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import type { FeatureView, HouseView } from "../../src/app/web-views";
import type { AgentAdapter } from "../../src/core/agent";
import type { BotRef, PluginContext, PluginTool, ToolCaller } from "../../src/core/plugin";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { FAKE_HARNESS, FIXTURE, fakeHarness, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";
import { SqliteStore } from "../../src/infra/sqlite-store";

/** The deletions in force, as the daemon recorded them. */
const intentsOf = (f: HouseholdFixture) => f.read((store) => JSON.parse(store.get("deletions.v1") ?? "[]") as { pet: string }[]);

/*
 * A plugin's bot-facing contributions in a running Household (p3-design.md P3.2): a fixture plugin that brings a
 * workspace switch, a tool switched by it, a context block, a prompt section, a bots' data hook and an owner route.
 * Each appears while the plugin is on (and its switch on), and goes when it is off; a plugin whose context and route
 * throw fails alone; its route answers only behind the owner's sign-in.
 */

const VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;
const WORKER_VM = `household.${FIXTURE.house}.${FIXTURE.worker}`;
const PREVIEW = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };

const manifest = (id: string, label: string, household: Record<string, unknown>) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.0.0" },
  household: { id, label, description: `${label}.`, entry: { daemon: "./daemon.ts" }, defaultEnabled: true, ...household },
});

/** The fixture plugin: notes per bot, kept in its own memory (a plugin keeps its data its own way). */
function notesPlugin(calls: string[]): BundledPlugin {
  const notes = new Map<string, string[]>();
  const key = (bot: BotRef) => `${bot.house}/${bot.name}`;
  return {
    manifest: manifest("notes", "Notes", {
      grants: ["bot-tools", "bot-context", "storage", "owner-api"],
      provides: { switch: { label: "Notes", description: "Bots keep short notes.", default: true }, contextTag: "household-notes", botData: true },
    }),
    load: async () => ({
      activate: (ctx: PluginContext) => {
        const tool: PluginTool = {
          name: "notes_add", description: "Adds a note.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          call: async (caller: ToolCaller, args: Record<string, unknown>) => {
            calls.push(`add ${caller.house}/${caller.bot} by ${caller.agent} (${caller.role})`);
            notes.set(`${caller.house}/${caller.bot}`, [...(notes.get(`${caller.house}/${caller.bot}`) ?? []), String(args.text)]);
            return "noted";
          },
        };
        return {
          tools: { tools: () => [tool] },
          context: { read: (bot: BotRef) => ({ revision: (notes.get(key(bot)) ?? []).length, value: { notes: notes.get(key(bot)) ?? [], of: bot.name } }) },
          prompt: { title: "Notes", for: "bot-and-helpers" as const, text: "- Keep short notes with notes_add; they come back in a household-notes block." },
          botData: {
            archive: (bot: BotRef) => { calls.push(`archive ${key(bot)}`); return { file: "notes.json", text: JSON.stringify(notes.get(key(bot)) ?? []) }; },
            purge: (bot: BotRef) => { calls.push(`purge ${key(bot)}`); notes.delete(key(bot)); },
            holds: (house: string) => [...notes.keys()].filter((each) => each.startsWith(`${house}/`)).map((each) => each.slice(house.length + 1)),
          },
          routes: [
            { method: "GET" as const, path: "/api/houses/:house/pets/:pet/plugins/notes/notes", handle: async (_request: Request, params: Record<string, string>) => Response.json({ notes: notes.get(`${params.house}/${params.pet}`) ?? [], plugin: ctx.plugin.id }) },
            { method: "GET" as const, path: "/api/houses/:house/pets/:pet/plugins/notes/notes.txt", handle: async (_request: Request, params: Record<string, string>) => new Response((notes.get(`${params.house}/${params.pet}`) ?? []).join("\n"), { headers: { "content-type": "text/markdown;charset=utf-8" } }) },
          ],
        };
      },
    }),
  };
}

/** A plugin whose context and route throw: its failures are its own. */
const brokenPlugin = (): BundledPlugin => ({
  manifest: manifest("broken", "Broken", { grants: ["bot-context", "owner-api"], provides: { contextTag: "household-broken" } }),
  load: async () => ({
    activate: () => ({
      context: { read: () => { throw new Error("context broke at /Users/someone/plugin.ts"); } },
      routes: [{ method: "GET" as const, path: "/api/plugins/broken/boom", handle: async () => { throw new Error("route broke"); } }],
    }),
  }),
});

/**
 * The fixture's harness, its environment carrying its instructions (what Household tells it, as `HOUSEHOLD_INSTRUCTIONS`:
 * a change of them alone waits for the bot to be idle), idle on READY, its events given as they are.
 */
function harness(): AgentAdapter {
  return {
    ...fakeHarness(), env: ({ model, instructions }) => ({ MODEL: model, HOUSEHOLD_INSTRUCTIONS: instructions }),
    isIdle: async (exec) => (await exec(["screen"])).output.includes("READY"), translate: (payload) => (Array.isArray(payload) ? payload : []),
  };
}

/** Each turn typed to the bot and its sideworker so far, taken and finished as its hooks would say: they are idle. */
async function finishTurns(f: HouseholdFixture): Promise<void> {
  const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
  for (const [pet, vm] of [[FIXTURE.bot, VM], [FIXTURE.worker, WORKER_VM]] as const) {
    const token = f.gateway.policy.tokens.find((entry) => entry.house === FIXTURE.house && entry.pet === pet);
    if (!token) continue;
    const headers = { "x-household-secret": secret, "x-household-house": FIXTURE.house, "x-household-pet": pet, "x-household-placement": token.placement ?? "", "x-household-generation": token.sha256, "content-type": "application/json" };
    for (const exec of sentTo(f, vm)) {
      const text = exec.slice(`${vm}: fake-send `.length);
      await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify([{ kind: "prompt-accepted", text }, { kind: "turn-finished", text: "" }]) });
    }
  }
}

/** Waits until both agents run with instructions that have (or lack) the plugin's section, their turns finished meanwhile. */
async function relaunchedWith(f: HouseholdFixture, section: boolean): Promise<void> {
  const has = (vm: string) => instructions(f, vm).includes("\n\nNotes\n- Keep short notes");
  const deadline = Date.now() + 10_000;
  while (has(VM) !== section || has(WORKER_VM) !== section) {
    if (Date.now() > deadline) throw new Error(`the agents' instructions did not ${section ? "gain" : "lose"} the plugin's section`);
    await finishTurns(f);
    await Bun.sleep(100);
  }
}

const tools = async (f: HouseholdFixture, pet: string) => ((await f.mcp(pet, { method: "tools/list" })).result.tools as { name: string }[]).map((each) => each.name);
const instructions = (f: HouseholdFixture, vm: string) => f.runtime.containers.get(vm)?.env?.HOUSEHOLD_INSTRUCTIONS ?? "";
const sentTo = (f: HouseholdFixture, vm: string) => f.runtime.execs.filter((exec) => exec.startsWith(`${vm}: fake-send `));
const view = async (f: HouseholdFixture, id: string) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins.find((each) => each.id === id)!;

test("a plugin's switch, tool, context, prompt section, route and bots' data: each there while it is on, gone when it is off", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, harness());
  f.runtime.output = () => "READY";
  const calls: string[] = [];
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), notesPlugin(calls), brokenPlugin()] } });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot) && f.runtime.containers.has(WORKER_VM), 5000);
    // Its switch is a workspace feature, on by default.
    const features = (await f.api("GET", "/api/features"))!.body as FeatureView[];
    expect(features.find((feature) => feature.name === "notes")).toEqual({ name: "notes", label: "Notes", description: "Bots keep short notes.", default: true, plugin: "notes" });
    expect(((await f.api("GET", `/api/houses/${FIXTURE.house}`))!.body as HouseView).features).toMatchObject({ notes: true });
    // Its tool, for the bot and its sideworker alike (M3); a scout's allowlist has none of it.
    expect(await tools(f, FIXTURE.bot)).toContain("notes_add");
    expect(await tools(f, FIXTURE.worker)).toContain("notes_add");
    const added = await f.mcp(FIXTURE.worker, { method: "tools/call", params: { name: "notes_add", arguments: { text: "the meter is in the hall" } } });
    expect(added.result?.content?.[0]?.text).toBe("noted");
    expect(calls).toEqual([`add ${FIXTURE.house}/${FIXTURE.bot} by ${FIXTURE.worker} (sideworker)`]); // its parent's data
    // Its prompt section, for the bot and its sideworker, after memory's (plugins' sections in id order).
    await relaunchedWith(f, true);
    expect(instructions(f, VM)).toContain("\n\nMemory\n");
    expect(instructions(f, VM).indexOf("\n\nMemory\n")).toBeLessThan(instructions(f, VM).indexOf("\n\nNotes\n"));
    // Its context block, with the bot's messages; the broken plugin's read failed alone (no block, degraded).
    await waitFor(() => sentTo(f, VM).length > 0, 5000);
    expect(sentTo(f, VM)[0]).toContain('<household-notes>\n{"notes":[],"of":"sibling"}\n</household-notes>');
    expect(sentTo(f, VM)[0]).not.toContain("household-broken");
    expect(sentTo(f, VM)[0]).toEndWith("\nqueued before the start");
    expect(await view(f, "broken")).toMatchObject({ state: "degraded", reason: expect.stringMatching(/^its context failed \(ref [0-9a-f]{8}\)$/) });
    expect(await view(f, "notes")).toMatchObject({ state: "active" });
    // Its owner route, through the API (the CLI's way here), behind the sign-in on the web; the broken one's fails alone.
    const route = `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/plugins/notes/notes`;
    expect((await f.api("GET", route))!).toEqual({ status: 200, body: { notes: ["the meter is in the hall"], plugin: "notes" } });
    expect((await f.api("GET", `/api/houses/${FIXTURE.house}/pets/ghost/plugins/notes/notes`))!.status).toBe(404);
    // A route that answers no JSON reaches the CLI as its text, said by its content type.
    expect(await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/plugins/notes/notes.txt`)).toEqual({ status: 200, body: "the meter is in the hall", contentType: "text/markdown;charset=utf-8" });
    const boom = (await f.api("GET", "/api/plugins/broken/boom"))!;
    expect([boom.status, (boom.body as { error: string }).error]).toEqual([500, expect.stringMatching(/^plugin Broken: its route GET \/api\/plugins\/broken\/boom failed \(ref [0-9a-f]{8}\)$/)]);
    const web = ((await callControl<StatusReport>(f.paths.socket, "/status"))!.web as { url: string }).url;
    const signedOut = await fetch(new URL(route, web));
    expect(signedOut.status).toBe(401);
    expect(await signedOut.text()).not.toContain("the meter");
    // Its switch off in the workspace: no tool, no prompt section for either; its route still the owner's.
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { notes: false }, preview: PREVIEW }))!.status).toBe(200);
    expect(await tools(f, FIXTURE.bot)).not.toContain("notes_add");
    expect(await tools(f, FIXTURE.worker)).not.toContain("notes_add");
    await relaunchedWith(f, false);
    expect((await f.api("GET", route))!.status).toBe(200);
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { notes: true }, preview: PREVIEW }))!.status).toBe(200);
    expect(await tools(f, FIXTURE.bot)).toContain("notes_add");
    await relaunchedWith(f, true);
    // The plugin off: its switch, tool, prompt section and route go; its data is not asked for.
    expect((await f.api("POST", "/api/plugins/notes/disable", {}))!.status).toBe(200);
    expect(((await f.api("GET", "/api/features"))!.body as FeatureView[]).map((each) => each.name)).not.toContain("notes");
    expect(await tools(f, FIXTURE.bot)).not.toContain("notes_add");
    expect(await tools(f, FIXTURE.worker)).not.toContain("notes_add");
    await relaunchedWith(f, false);
    expect((await f.api("GET", route))!.status).toBe(409);
    // Its switch, written in the workspace, is said to be its switch while it is off; never a feature Household lacks.
    expect(f.lines.some((line) => line.includes("feature 'notes' is plugin Notes's switch; the plugin is off"))).toBe(true);
    expect(f.lines.some((line) => line.includes("feature 'notes' is none this Household has"))).toBe(false);
    // On again: all of it back, the tool listed at once.
    expect((await f.api("POST", "/api/plugins/notes/enable", {}))!.status).toBe(200);
    expect(await tools(f, FIXTURE.bot)).toContain("notes_add");
    expect((await f.api("GET", route))!.status).toBe(200);
    await relaunchedWith(f, true);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a deleted bot's data a plugin keeps: archived beside memory.md, then cleared", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, harness());
  f.runtime.output = () => "READY";
  const calls: string[] = [];
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), notesPlugin(calls)] } });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "notes_add", arguments: { text: "keep this" } } });
    const route = `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/plugins/notes/notes`;
    expect((await f.api("GET", route))!.body).toMatchObject({ notes: ["keep this"] });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!.status).toBe(200);
    await waitFor(() => calls.includes(`purge ${FIXTURE.house}/${FIXTURE.bot}`), 10_000);
    expect(calls.filter((call) => !call.startsWith("add "))).toEqual([`archive ${FIXTURE.house}/${FIXTURE.bot}`, `purge ${FIXTURE.house}/${FIXTURE.bot}`]);
    const root = join(f.paths.stateDir, "homes", "archived", FIXTURE.house);
    await waitFor(() => existsSync(root), 5000);
    const archive = join(root, readdirSync(root).find((name) => name.startsWith(`${FIXTURE.bot}-`))!);
    expect(readFileSync(join(archive, "notes.json"), "utf8")).toBe('["keep this"]');
    expect(readFileSync(join(archive, "memory.md"), "utf8")).toContain(`# Memory of bot ${FIXTURE.bot}`);
    expect(f.lines.filter((line) => line.includes("keep this"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a purge that gives up while the plugin stays on: the row holds the name, drains at each reload, and frees it once drained", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, harness());
  f.runtime.output = () => "READY";
  let broken = true;
  const stuck: BundledPlugin = {
    manifest: manifest("stuck", "Stuck", { grants: ["storage"], provides: { botData: true } }),
    load: async () => ({ activate: () => ({ botData: { purge: () => { if (broken) throw new Error("purge failed"); }, holds: () => [] } }) }),
  };
  const records = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  // Given up at once (a day in production): the deletion is done, its data left pending for the plugin, which stays on.
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), stuck], records: records.plugins }, purgeGiveUpMs: 0 });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    const deleting = () => intentsOf(f).some((intent) => intent.pet === FIXTURE.bot);
    for (let reload = 0; reload < 3 && deleting(); reload++) await f.reload();
    expect(deleting()).toBe(false);
    expect(records.plugins.pendingOf("stuck")).toMatchObject([{ house: FIXTURE.house, pet: FIXTURE.bot }]);
    expect(f.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${FIXTURE.bot}: its data in plugin Stuck is cleared at the next reload`))).toBe(true);
    // A new bot of the name would find the old one's data: refused, saying why and the way out.
    const refused = (await addBot(f, FIXTURE.bot))!;
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect((refused.body as { error: string }).error).toBe(`'${FIXTURE.bot}': a deleted bot of this name still has data in plugin Stuck that could not be cleared yet; pick another name, or finish it first: \`house plugin pending stuck\` (Settings → Plugins) shows it, and finishing it without its archive clears it`);
    // Drained at each reload while it is on: failing, it keeps the row and does not work fully, said with the way out.
    await f.reload();
    expect(await view(f, "stuck")).toMatchObject({ state: "degraded", reason: expect.stringContaining("could not finish a deleted bot's data") });
    expect(records.plugins.pendingOf("stuck")).toHaveLength(1);
    broken = false;
    await f.reload();
    expect(records.plugins.pendingOf("stuck")).toEqual([]);
    expect((await addBot(f, FIXTURE.bot))!.status).toBe(201);
  } finally {
    await daemon.stop();
    records.close();
  }
}, 60_000);

test("a plugin off for a whole deletion: its row is written with the archive, and as it comes on it archives, then clears", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, harness());
  f.runtime.output = () => "READY";
  const calls: string[] = [];
  const records = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), notesPlugin(calls)], records: records.plugins } });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "notes_add", arguments: { text: "keep this" } } });
    expect((await f.api("POST", "/api/plugins/notes/disable", {}))!.status).toBe(200);
    const removed = (await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!;
    expect(removed.status).toBe(200);
    // The reply names the plugins whose data of it is cleared later (§6.5).
    expect((removed.body as { later?: string[] }).later).toEqual(["Notes"]);
    const deleting = () => intentsOf(f).some((intent) => intent.pet === FIXTURE.bot);
    await waitFor(() => !deleting(), 10_000);
    expect(calls.filter((call) => !call.startsWith("add "))).toEqual([]);
    const rows = records.plugins.pendingOf("notes");
    const kept = rows[0]?.archive ?? "";
    expect(rows.map(({ house, pet }) => `${house}/${pet}`)).toEqual([`${FIXTURE.house}/${FIXTURE.bot}`]);
    expect(kept).toStartWith(`${FIXTURE.house}/${FIXTURE.bot}-`);
    expect(f.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${FIXTURE.bot}: its data in plugin Notes is archived and cleared when that plugin is next on`))).toBe(true);
    // A plugin off holds no name: as it comes on, it drains first.
    expect((await f.api("POST", "/api/plugins/notes/enable", {}))!.status).toBe(200);
    expect(calls.filter((call) => !call.startsWith("add "))).toEqual([`archive ${FIXTURE.house}/${FIXTURE.bot}`, `purge ${FIXTURE.house}/${FIXTURE.bot}`]);
    const archive = join(f.paths.stateDir, "homes", "archived", kept);
    expect(readFileSync(join(archive, "notes.json"), "utf8")).toBe('["keep this"]');
    expect(readFileSync(join(archive, "memory.md"), "utf8")).toContain(`# Memory of bot ${FIXTURE.bot}`);
    expect(records.plugins.pendingOf("notes")).toEqual([]);
  } finally {
    await daemon.stop();
    records.close();
  }
}, 60_000);

test("with no plugin records to leave a deleted bot's data pending, the deletion waits, saying so with the plugin's label", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, harness());
  f.runtime.output = () => "READY";
  // No plugin records at all (memory, on, needs none to clear a bot's).
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), notesPlugin([])], records: undefined } });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    expect((await f.api("POST", "/api/plugins/notes/disable", {}))!.status).toBe(200);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    await waitFor(() => f.lines.some((line) => line.includes(`plugin Notes still keeps data of ${FIXTURE.house}/${FIXTURE.bot}, and this Household keeps no plugin records`)), 10_000);
    expect(intentsOf(f).some((intent) => intent.pet === FIXTURE.bot)).toBe(true);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a name whose deleted bot's data a plugin still keeps counts as left behind: removing it again plans its deletion", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, harness());
  f.runtime.output = () => "READY";
  const records = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), notesPlugin([])], records: records.plugins } });
  try {
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/ghost?files=delete`))!.status).toBe(404);
    records.plugins.addPending({ plugin: "notes", house: FIXTURE.house, pet: "ghost", incarnation: "gone" });
    const removed = (await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/ghost?files=delete`))!;
    expect([removed.status, (removed.body as { outcomes: { pet: string; files?: string }[] }).outcomes]).toEqual([200, [expect.objectContaining({ pet: "ghost", files: "deleted" })]]);
    expect(records.plugins.pendingOf("notes")).toEqual([]); // the plugin on cleared it as the deletion ended
  } finally {
    await daemon.stop();
    records.close();
  }
}, 60_000);

test("a workspace taken out of the config by hand: a name only a plugin's pending row still holds goes into its deletion plan", async () => {
  const f = await householdFixture();
  f.agents.set(FAKE_HARNESS, harness());
  f.runtime.output = () => "READY";
  const records = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), notesPlugin([])], records: records.plugins } });
  try {
    expect((await f.api("DELETE", "/api/houses/gone?files=delete"))!.status).toBe(404);
    records.plugins.addPending({ plugin: "notes", house: "gone", pet: "ghost", incarnation: "old" });
    const removed = (await f.api("DELETE", "/api/houses/gone?files=delete"))!;
    expect([removed.status, (removed.body as { outcomes?: { pet: string }[] }).outcomes?.map((each) => each.pet)]).toEqual([200, ["ghost"]]);
  } finally {
    await daemon.stop();
    records.close();
  }
}, 60_000);

/** Adds a bot through the API, as the admin and the CLI do. */
const addBot = (f: HouseholdFixture, name: string) => f.api("POST", `/api/houses/${FIXTURE.house}/pets`, { name, title: name, agent: FAKE_HARNESS, key: "fake" });
