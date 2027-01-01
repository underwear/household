import { knownChannelKinds } from "../../src/app/kinds";
import { expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentRoutes, chatTools, pluginSwitch, type ToolProvider } from "../../src/app/agent-routes";
import { UTILITY_SUBJECT } from "../../src/app/credential-sources";
import { Scouts } from "../../src/app/scouts";
import { Sideworkers } from "../../src/app/sideworkers";
import { agentDirectory, BOT_ONLY_TOOLS, SCOUT_ONLY_TOOLS } from "../../src/core/agent-profile";
import type { RelayedPet } from "../../src/infra/agent-api";
import type { PetIdentity } from "../../src/infra/agent-api";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { listenerCount, waitFor } from "../helpers";
import { petPlaceKey } from "../../src/core/channels";
import { FAKE_HARNESS, FIXTURE, FIXTURE_CHANNEL, householdFixture, type HouseholdFixture } from "./household-fixture";
import { Revocations } from "../../src/app/revocations";

/**
 * What `tools/list` answers each kind of caller of the fixture's daemon (all features on, crons, memory, inboxes,
 * WhatsApp): its bot, its sideworker, a scout run, a pet it has not placed, and a sign-in VM's identity. Whole
 * descriptors, as JSON.stringify(…, null, 1) writes them.
 *
 * The bot's, the sideworker's and the scout's are what they were at df16dc1, before the agent profile, with
 * `disk_status` added since (DS1) for the bot and the sideworker, never the scout, and the `memory_*` tools listed last
 * since memory is a plugin (P3.6: plugins' tools come after Household's own), their descriptors unchanged. The unplaced
 * caller's and the sign-in VM's are empty since the directory of placed agents decides (B2): before, any caller no
 * helper service knew was answered as a bot, and both got the bot's 39 tools that need no binding or feature of
 * their own. A sign-in VM runs Claude Code's `auth login` and `auth status` only, with no MCP server, so it needs none.
 * Google's three tools come after Household's own since Google is a plugin (P4.7: core's frame makes them, in its words
 * with Google's notes), before the other plugins' tools. The `cron_*` tools come with the plugins' since scheduled tasks
 * are a plugin (P5.4: in id order, before memory's), their descriptors unchanged. `PIN_TOOLS=1 bun test <this file>` writes the file again from
 * what the daemon answers now: only for a change that means to change a list.
 */
const BASELINE_FILE = join(import.meta.dir, "fixtures", "tools-list-head.json");
const BASELINE = readFileSync(BASELINE_FILE, "utf8");
type Tools = { name: string }[];

/** The fixture's daemon with its sideworker up and a scout run of `meter` started; `scout` is its run's id. */
async function started(f: HouseholdFixture) {
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${FIXTURE.worker}`), 5000);
  const answer = await f.api("POST", `/api/houses/${FIXTURE.house}/scout-runs`, { task: "Read the meter", network: ["meter.example.com"] });
  expect(answer!.status).toBe(201);
  const scout = (answer!.body as { id: string }).id;
  await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`), 5000);
  return { daemon, scout };
}

/**
 * The fixture's daemon with its sideworker up and a scout run its bot started (its owner pressed Run): the run's
 * calling bot is the bot (an owner's own run has none); `scout` is its run's id.
 */
async function botStarted(f: HouseholdFixture) {
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${FIXTURE.worker}`), 5000);
  const asked = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "scout_spawn", arguments: { task: "Read the meter", network: ["meter.example.com"] } } });
  const scout = (JSON.parse(asked.result.content[0].text) as { id: string }).id;
  const channel = f.channel!;
  await waitFor(() => channel.calls.some((call) => call.includes("wants to run a scout")), 5000);
  await channel.press(`post-${channel.calls.findIndex((call) => call.includes("wants to run a scout")) + 1}`, 0, "Run");
  await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`), 5000);
  return { daemon, scout };
}

const unknownTool = -32602;

test("each kind of caller gets exactly its tools, descriptors and all; an unplaced caller and a sign-in VM none", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  try {
    const callers = { bot: [FIXTURE.bot, FIXTURE.house], sideworker: [FIXTURE.worker, FIXTURE.house], scout: [scout, FIXTURE.house], unplaced: ["ghost", FIXTURE.house], utility: ["u-test", UTILITY_SUBJECT] } as const;
    const live: Record<string, unknown> = {};
    for (const [kind, [pet, house]] of Object.entries(callers)) live[kind] = (await f.mcp(pet, { method: "tools/list" }, house)).result.tools;
    if (process.env.PIN_TOOLS === "1") writeFileSync(BASELINE_FILE, JSON.stringify(live, null, 1));
    expect(JSON.stringify(live, null, 1)).toBe(process.env.PIN_TOOLS === "1" ? JSON.stringify(live, null, 1) : BASELINE);

    // The profile names no tool a bot does not have, nor one only a scout has that it does not.
    const names = (kind: string) => (live[kind] as Tools).map((tool) => tool.name);
    expect(BOT_ONLY_TOOLS.filter((name) => !names("bot").includes(name))).toEqual([]);
    expect(SCOUT_ONLY_TOOLS.filter((name) => !names("scout").includes(name) || names("bot").includes(name))).toEqual([]);
    // A bot and a sideworker read their own storage figures; a scout's disposable run does not.
    expect([names("bot"), names("sideworker"), names("scout")].map((list) => list.includes("disk_status"))).toEqual([true, true, false]);
    // A hidden tool is refused when called by name, too: the sideworker's bot-only ones, the scout's others, and any
    // of an unplaced caller or a sign-in VM.
    for (const name of ["cron_list", "cron_create", "channel_tool", "environment_update", "parent_send"]) {
      expect((await f.mcp(FIXTURE.worker, { method: "tools/call", params: { name, arguments: {} } })).error?.code).toBe(unknownTool);
    }
    for (const name of ["history", "disk_status"]) expect((await f.mcp(scout, { method: "tools/call", params: { name, arguments: {} } })).error?.code).toBe(unknownTool);
    // Right after the start: the bot and the sideworker get figures, or are told when to ask again; never a tool error,
    // which the harness logs as a failure.
    for (const pet of [FIXTURE.bot, FIXTURE.worker]) {
      const answer = (await f.mcp(pet, { method: "tools/call", params: { name: "disk_status", arguments: {} } })).result as { isError?: boolean; content: { text: string }[] };
      expect([pet, answer.isError ?? false]).toEqual([pet, false]);
      expect(answer.content[0]!.text).toMatch(/^(Your |No storage figures for you yet: Household measures every 60 s; try again in about \d+ s\.$)/);
    }
    for (const [pet, house] of [callers.unplaced, callers.utility]) {
      for (const name of ["reply", "history", "memory_get", "cron_list"]) {
        expect((await f.mcp(pet, { method: "tools/call", params: { name, arguments: { text: "hi" } } }, house)).error?.code).toBe(unknownTool);
      }
    }
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a helper's role comes from the agents Household placed, not from the services that started it", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  const baseline = JSON.parse(BASELINE) as Record<string, Tools>;
  // The Scouts and Sideworkers services as stubs that know no runs and no workers.
  const run = spyOn(Scouts.prototype, "run").mockReturnValue(undefined);
  const isScout = spyOn(Scouts.prototype, "isScout").mockReturnValue(false);
  const worker = spyOn(Sideworkers.prototype, "worker").mockReturnValue(undefined);
  try {
    expect((await f.mcp(scout, { method: "tools/list" })).result.tools).toEqual(baseline.scout!);
    expect((await f.mcp(FIXTURE.worker, { method: "tools/list" })).result.tools).toEqual(baseline.sideworker!);
    for (const name of ["cron_list", "channel_tool", "environment_update"]) {
      expect((await f.mcp(FIXTURE.worker, { method: "tools/call", params: { name, arguments: {} } })).error?.code).toBe(unknownTool);
    }
    expect((await f.mcp(scout, { method: "tools/call", params: { name: "scout_spawn", arguments: {} } })).error?.code).toBe(unknownTool);
  } finally {
    run.mockRestore();
    isScout.mockRestore();
    worker.mockRestore();
    await daemon.stop();
  }
}, 20_000);

test("through the relay, a caller is the pet its token is, whatever it says; a sign-in VM's valid token gets no tools", async () => {
  const f = await householdFixture();
  const { daemon } = await started(f);
  const baseline = JSON.parse(BASELINE) as Record<string, Tools>;
  try {
    const token = (pet: string, house: string = FIXTURE.house) => f.tokens.tokenFor({ house, pet });
    expect((await f.relay(token(FIXTURE.bot), { method: "tools/list" })).result.tools).toEqual(baseline.bot!);
    // The sideworker names its parent in the identity headers: the relay replaces them with its token's.
    const posing = { "x-household-house": FIXTURE.house, "x-household-pet": FIXTURE.bot, "x-household-placement": "bot" };
    expect((await f.relay(token(FIXTURE.worker), { method: "tools/list" }, posing)).result.tools).toEqual(baseline.sideworker!);
    expect((await f.relay(token(FIXTURE.worker), { method: "tools/call", params: { name: "cron_list", arguments: {} } }, posing)).error?.code).toBe(unknownTool);

    // A Claude sign-in: its VM boots with a token of its own (the gateway lets it reach Claude's sign-in hosts).
    f.runtime.output = (container) => container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : "READY";
    const signin = await f.api("POST", "/api/keys/claude/signin", { name: "claude-fixture" });
    expect(signin!.status).toBe(201);
    const utility = f.gateway.policy.tokens.find((entry) => entry.house === UTILITY_SUBJECT);
    expect(utility).toBeDefined();
    const vm = token(utility!.pet, UTILITY_SUBJECT);
    expect((await f.relay(vm, { method: "tools/list" })).result.tools).toEqual([]);
    for (const name of ["reply", "history", "network_request"]) {
      expect((await f.relay(vm, { method: "tools/call", params: { name, arguments: {} } }, posing)).error?.code).toBe(unknownTool);
    }
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("the profile is asked first: a tool's own condition is never asked for a caller the profile denies, and adds nothing", async () => {
  const asked: string[] = [];
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" as const, properties: {}, additionalProperties: false }, available: (caller: PetIdentity) => { asked.push(`${caller.pet} ${name}`); return true; }, call: async (caller: PetIdentity) => JSON.stringify(caller) });
  // Each caller with the token published for it, issued for its own placement: a mismatch is the directory's (agent-profile.test.ts).
  const placements: Record<string, string> = { sibling: "bot", "sw-one": "sideworker/sibling", "u-1": "utility", ghost: "bot" };
  const directory = agentDirectory([{ house: "work", pet: "sibling" }, { house: "work", pet: "sw-one", sideworker: { parent: "sibling" } }], [{ house: UTILITY_SUBJECT, pet: "u-1" }],
    [["work", "sibling"], ["work", "sw-one"], [UTILITY_SUBJECT, "u-1"]].map(([house, pet]) => ({ house: house!, pet: pet!, placement: placements[pet!], sha256: `digest-${pet}` })));
  const events: string[] = [];
  const routes = agentRoutes({ delivery: { onPayload: async (_house, pet) => { events.push(pet); return { taken: true }; } },
    profileOfCaller: (caller) => directory.profileOfCaller(caller), providers: [{ id: "chat", tools: () => chatTools({ reply: async () => ({ id: "m1", channel: "c1" }), react: async () => ({ id: "m1", reaction: null }) }, { find: async () => ({ messages: [], more: false }) }) }, { id: "test", tools: () => [tool("environment_update"), tool("memory_get")] }] });
  const rpc = async (house: string, pet: string, body: object) => (await (await routes({ house, pet, placement: placements[pet], generation: `digest-${pet}` } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) }))).json()) as { result?: { tools: Tools }; error?: { code: number } };
  const listed = async (house: string, pet: string) => (await rpc(house, pet, { method: "tools/list" })).result!.tools.map((each) => each.name);
  expect(await listed("work", "sibling")).toEqual(["reply", "react", "history", "environment_update", "memory_get"]);
  expect(await listed("work", "sw-one")).toEqual(["reply", "react", "history", "memory_get"]);
  for (const [house, pet] of [["work", "ghost"], [UTILITY_SUBJECT, "u-1"], ["home", "sibling"]] as const) {
    expect(await listed(house, pet)).toEqual([]);
    expect((await rpc(house, pet, { method: "tools/call", params: { name: "memory_get", arguments: {} } })).error?.code).toBe(unknownTool);
  }
  expect((await rpc("work", "sw-one", { method: "tools/call", params: { name: "environment_update", arguments: {} } })).error?.code).toBe(unknownTool);
  // A tool gets the caller's identity alone, not the placement it was authorized by.
  expect((await rpc("work", "sibling", { method: "tools/call", params: { name: "memory_get", arguments: {} } })) as unknown).toMatchObject({ result: { content: [{ text: '{"house":"work","pet":"sibling"}' }] } });
  // Hook events: taken from a caller with a profile, answered {} without acting for one without.
  const post = async (house: string, pet: string) => (await routes({ house, pet, placement: placements[pet], generation: `digest-${pet}` }, new Request("http://house/events", { method: "POST", body: "{}" }))).json();
  expect(await post("work", "sibling")).toEqual({ taken: true });
  expect(await post("work", "ghost")).toEqual({});
  expect(await post("home", "sibling")).toEqual({});
  expect(events).toEqual(["sibling"]);
  // Asked for the bot's two and the sideworker's one, never for a tool its profile denies or a caller with none.
  expect([...new Set(asked)].sort()).toEqual(["sibling environment_update", "sibling memory_get", "sw-one memory_get"]);
});

test("a provider's workspace feature is asked after the profile and before the tool's own condition; providers list in their order", async () => {
  const asked: string[] = [];
  const tool = (name: string, available?: (caller: PetIdentity) => boolean) => ({ name, description: name, inputSchema: { type: "object" as const, properties: {}, additionalProperties: false }, ...(available ? { available } : {}), call: async () => name });
  const own = (name: string) => (caller: PetIdentity) => { asked.push(`${caller.pet} ${name}`); return caller.pet !== "picky"; };
  const placements: Record<string, string> = { sibling: "bot", picky: "bot", "sw-one": "sideworker/sibling", ghost: "bot" };
  const directory = agentDirectory([{ house: "work", pet: "sibling" }, { house: "work", pet: "picky" }, { house: "work", pet: "sw-one", sideworker: { parent: "sibling" } }], [],
    ["sibling", "picky", "sw-one"].map((pet) => ({ house: "work", pet, placement: placements[pet], sha256: `digest-${pet}` })));
  const on = new Set(["work/sibling scouts", "work/picky scouts", "work/sw-one sideworkers"]);
  const providers = [
    { id: "first", tools: () => [tool("memory_get")] },
    { id: "scouts", feature: "scouts" as const, tools: () => [tool("scout_spawn", own("scout_spawn")), tool("scouts")] },
    { id: "sideworkers", feature: "sideworkers" as const, tools: () => [tool("sideworker_spawn", own("sideworker_spawn"))] },
    { id: "last", tools: () => [tool("house_send")] },
  ];
  const routesOf = (featureEnabled?: (caller: PetIdentity, feature: string) => boolean) => agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: (caller) => directory.profileOfCaller(caller), providers,
    ...(featureEnabled ? { featureEnabled: (caller: PetIdentity, feature: string) => { asked.push(`${caller.pet} feature ${feature}`); return featureEnabled(caller, feature); } } : {}) });
  const listed = async (routes: ReturnType<typeof agentRoutes>, pet: string) => ((await (await routes({ house: "work", pet, placement: placements[pet], generation: `digest-${pet}` } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }))).json()) as { result: { tools: Tools } }).result.tools.map((each) => each.name);
  const routes = routesOf((caller, feature) => on.has(`${caller.house}/${caller.pet} ${feature}`));
  expect(await listed(routes, "sibling")).toEqual(["memory_get", "scout_spawn", "scouts", "house_send"]);
  // Its own condition narrows what the feature allows.
  expect(await listed(routes, "picky")).toEqual(["memory_get", "scouts", "house_send"]);
  // A sideworker's profile denies the bot's scout and sideworker tools: their feature is never asked for it, whatever it says.
  expect(await listed(routes, "sw-one")).toEqual(["memory_get", "house_send"]);
  expect(await listed(routes, "ghost")).toEqual([]);
  expect(asked).toEqual([
    "sibling feature scouts", "sibling scout_spawn", "sibling feature scouts", "sibling feature sideworkers",
    "picky feature scouts", "picky scout_spawn", "picky feature scouts", "picky feature sideworkers",
  ]);
  // With no way to tell, a feature's tools are offered to no one.
  expect(await listed(routesOf(), "sibling")).toEqual(["memory_get", "house_send"]);
  // Refused when called by name too, not only left out of the list: a caller its profile denies, one the feature is
  // off for, and every caller when there is no way to tell. Allowed ones run.
  const called = async (routes: ReturnType<typeof agentRoutes>, pet: string, name: string) => (await (await routes({ house: "work", pet, placement: placements[pet], generation: `digest-${pet}` } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) }))).json()) as { result?: { content: { text: string }[] }; error?: { code: number } };
  for (const name of ["scout_spawn", "scouts", "sideworker_spawn"]) {
    expect([name, (await called(routes, "sw-one", name)).error?.code]).toEqual([name, unknownTool]);
    expect([name, (await called(routesOf(), "sibling", name)).error?.code]).toEqual([name, unknownTool]);
  }
  expect((await called(routes, "sibling", "sideworker_spawn")).error?.code).toBe(unknownTool);
  expect((await called(routes, "sibling", "scouts")).result?.content[0]!.text).toBe("scouts");
});

test("a provider whose tools cannot be made offers none, the others are listed and callable; a retry that finds them clears it", async () => {
  const tool = (name: string, available?: () => boolean) => ({ name, description: name, inputSchema: { type: "object" as const, properties: {}, additionalProperties: false }, ...(available ? { available } : {}), call: async () => name });
  const directory = agentDirectory([{ house: "work", pet: "sibling" }], [], [{ house: "work", pet: "sibling", placement: "bot", sha256: "digest-sibling" }]);
  let broken = true;
  let picky = false;
  const marks: string[] = [];
  const providers = [
    { id: "first", tools: () => [tool("memory_get")] },
    { id: "broken", tools: () => { if (broken) throw new Error("its store could not be read"); return [tool("cron_list", () => { if (picky) throw new Error("its condition failed"); return true; })]; } },
    { id: "last", tools: () => [tool("house_send")] },
  ];
  const routes = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: (caller) => directory.profileOfCaller(caller), providers,
    health: { failed: (provider, error) => marks.push(`failed ${provider.id}: ${(error as Error).message}`), recovered: (provider) => marks.push(`recovered ${provider.id}`) } });
  const rpc = async (body: object) => (await (await routes({ house: "work", pet: "sibling", placement: "bot", generation: "digest-sibling" } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) }))).json()) as { result?: { tools?: Tools; content?: { text: string }[] }; error?: { code: number } };
  const listed = async () => (await rpc({ method: "tools/list" })).result!.tools!.map((each) => each.name);
  const called = async (name: string) => rpc({ method: "tools/call", params: { name, arguments: {} } });
  expect(marks).toEqual(["failed broken: its store could not be read"]);
  expect(await listed()).toEqual(["memory_get", "house_send"]);
  expect((await called("house_send")).result?.content?.[0]!.text).toBe("house_send");
  expect((await called("cron_list")).error?.code).toBe(unknownTool);
  // Asked again while it still fails: still none, nothing cleared.
  routes.retry();
  expect(marks).toEqual(["failed broken: its store could not be read", "failed broken: its store could not be read"]);
  broken = false;
  routes.retry();
  expect(marks.at(-1)).toBe("recovered broken");
  expect(await listed()).toEqual(["memory_get", "cron_list", "house_send"]);
  expect((await called("cron_list")).result?.content?.[0]!.text).toBe("cron_list");
  // A tool's own condition that throws: no, the list still answers, and its provider offers nothing until a retry.
  picky = true;
  expect(await listed()).toEqual(["memory_get", "house_send"]);
  expect(marks.at(-1)).toBe("failed broken: its condition failed");
  picky = false;
  expect(await listed()).toEqual(["memory_get", "house_send"]);
  routes.retry();
  expect(await listed()).toEqual(["memory_get", "cron_list", "house_send"]);
});

test("live providers: one that appears is asked once and listed at once, one that goes is gone (its failure cleared); the static ones stay", async () => {
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" as const, properties: {}, additionalProperties: false }, call: async () => name });
  const directory = agentDirectory([{ house: "work", pet: "sibling" }], [], [{ house: "work", pet: "sibling", placement: "bot", sha256: "digest-sibling" }]);
  const asked: string[] = [];
  const marks: string[] = [];
  const own = { id: "own", tools: () => { asked.push("own"); return [tool("memory_get")]; } };
  const notes = { id: "plugin:notes", tools: () => { asked.push("notes"); return [tool("notes_add")]; } };
  const broken = { id: "plugin:broken", tools: () => { asked.push("broken"); throw new Error("tools broke"); } };
  let live: { id: string; tools: () => ReturnType<typeof tool>[] }[] = [];
  const routes = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: (caller) => directory.profileOfCaller(caller), providers: () => [own, ...live],
    health: { failed: (provider) => marks.push(`failed ${provider.id}`), recovered: (provider) => marks.push(`recovered ${provider.id}`) } });
  const listed = async () => ((await (await routes({ house: "work", pet: "sibling", placement: "bot", generation: "digest-sibling" } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }))).json()) as { result: { tools: Tools } }).result.tools.map((each) => each.name);
  expect(await listed()).toEqual(["memory_get"]);
  live = [notes, broken];
  expect(await listed()).toEqual(["memory_get", "notes_add"]);
  expect(await listed()).toEqual(["memory_get", "notes_add"]);
  expect(asked).toEqual(["own", "notes", "broken"]); // each once, as it first appeared
  expect(marks).toEqual(["failed plugin:broken"]);
  live = [];
  expect(await listed()).toEqual(["memory_get"]);
  expect(marks).toEqual(["failed plugin:broken", "recovered plugin:broken"]); // gone: no longer said to fail
  live = [notes];
  routes.retry();
  expect(await listed()).toEqual(["memory_get", "notes_add"]);
  expect(asked).toEqual(["own", "notes", "broken", "notes"]); // back: asked anew
});

test("every tool call's work is fenced by its bot's admission as the call is taken: a revocation stops it, a recovery never revives it", async () => {
  const revocations = new Revocations();
  const directory = agentDirectory([{ house: "work", pet: "sibling" }], [], [{ house: "work", pet: "sibling", placement: "bot", sha256: "digest-sibling" }]);
  let seen: AbortSignal | undefined;
  const { promise: never } = Promise.withResolvers<void>();
  const waits = { name: "memory_get", description: "waits", inputSchema: { type: "object" as const, properties: {}, additionalProperties: false }, call: async (_caller: PetIdentity, _args: unknown, signal?: AbortSignal) => { seen = signal; await never; return ""; } };
  const routes = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: (caller) => (revocations.revoked(caller) ? undefined : directory.profileOfCaller(caller)),
    providers: [{ id: "chat", tools: () => chatTools({ reply: async () => ({ id: "m1", channel: "c1" }), react: async () => ({ id: "m1", reaction: null }) }, { find: async () => ({ messages: [], more: false }) }) }, { id: "test", tools: () => [waits] }], fence: (caller, signal) => revocations.fence(caller, signal) });
  void routes({ house: "work", pet: "sibling", placement: "bot", generation: "digest-sibling" } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_get", arguments: {} } }) })).catch(() => {});
  await waitFor(() => seen !== undefined);
  expect(seen!.aborted).toBe(false);
  revocations.revoke([{ house: "work", pet: "sibling" }]);
  revocations.lift([{ house: "work", pet: "sibling" }]);
  expect(seen!.aborted).toBe(true);
});

test("tool calls that are over leave nothing on their bot's admission signal", async () => {
  const revocations = new Revocations();
  const directory = agentDirectory([{ house: "work", pet: "sibling" }], [], [{ house: "work", pet: "sibling", placement: "bot", sha256: "digest-sibling" }]);
  const quick = { name: "memory_get", description: "quick", inputSchema: { type: "object" as const, properties: {}, additionalProperties: false }, call: async () => "" };
  const routes = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: (caller) => directory.profileOfCaller(caller),
    providers: [{ id: "chat", tools: () => chatTools({ reply: async () => ({ id: "m1", channel: "c1" }), react: async () => ({ id: "m1", reaction: null }) }, { find: async () => ({ messages: [], more: false }) }) }, { id: "test", tools: () => [quick] }], fence: (caller, signal) => revocations.fence(caller, signal) });
  const held = listenerCount(revocations.admit({ house: "work", pet: "sibling" }).signal);
  for (let i = 0; i < 200; i++) {
    const answer = await routes({ house: "work", pet: "sibling", placement: "bot", generation: "digest-sibling" } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "memory_get", arguments: {} } }) }));
    await answer.text();
  }
  expect(held()).toBe(0);
});

/** What the relay answers a VM's token: its HTTP status, and the tool names when it lets the request through. */
async function relayList(f: HouseholdFixture, token: string) {
  const response = await fetch(`${f.gateway.relayUrl}/mcp`, { method: "POST", headers: { "x-household-token": token, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  return response.ok ? { status: response.status, tools: ((await response.json()) as { result: { tools: Tools } }).result.tools.map((tool) => tool.name) } : { status: response.status };
}
const WORKER_VM = `household.${FIXTURE.house}.${FIXTURE.worker}`;
const workerIdentity = { house: FIXTURE.house, pet: FIXTURE.worker };
/** Adds a bot under the sideworker's name the way a hand edit of household.yaml does: no daemon check sees it. */
const byHand = (f: HouseholdFixture) => new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.worker, { title: "Taken", agent: FAKE_HARNESS, key: "fake" });

test("a bot configured by hand under a live sideworker's name is held back, with no token, tools or memory, until the sideworker is closed; then it works", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const baseline = JSON.parse(BASELINE) as Record<string, Tools>;
  const call = (pet: string, name: string, args: object, placement?: string) => f.mcp(pet, { method: "tools/call", params: { name, arguments: args } }, FIXTURE.house, placement);
  const tokenOf = (pet: string) => f.gateway.policy.tokens.find((entry) => entry.pet === pet);
  try {
    await waitFor(() => f.runtime.containers.has(WORKER_VM), 5000);
    const old = f.tokens.tokenFor(workerIdentity);
    // The parent's memory, which its sideworker shares.
    expect((await call(FIXTURE.bot, "memory_set", { key: "notes.private", value: "the parent's note", revision: 0 })).result.isError).toBeUndefined();
    // Through Household, a running helper's name is refused to a new bot.
    await expect(f.config.addPet(FIXTURE.house, FIXTURE.worker, { agent: FAKE_HARNESS, key: "fake" })).rejects.toThrow(`'${FIXTURE.worker}' is the name of a sideworker or scout running in workspace '${FIXTURE.house}'`);

    // By hand it is not refused: the reload holds the bot back and says why; the name stays the sideworker's.
    await byHand(f);
    const reloaded = await callControl<{ warnings: string[] }>(f.paths.socket, "/reload");
    expect(reloaded!.warnings).toContain(`workspace ${FIXTURE.house}: bot ${FIXTURE.worker} clashes with running sideworker ${FIXTURE.worker} of ${FIXTURE.bot}; close it first (the bot is not started until then)`);
    expect(tokenOf(FIXTURE.worker)?.placement).toBe(`sideworker/${FIXTURE.bot}`);
    expect(f.tokens.tokenFor(workerIdentity)).toBe(old);
    expect(await relayList(f, old)).toEqual({ status: 200, tools: baseline.sideworker!.map((tool) => tool.name) });
    // Calling as the bot (a bot's placement under the name) gets nothing: no tools, no memory.
    expect((await f.mcp(FIXTURE.worker, { method: "tools/list" }, FIXTURE.house, "bot")).result.tools).toEqual([]);
    for (const name of ["memory_get", "cron_list"]) expect((await call(FIXTURE.worker, name, { key: "notes.private" }, "bot")).error?.code).toBe(unknownTool);

    // The owner closes the sideworker and its VM cannot be removed: its record stays, closing, and so the bot stays
    // held back: the name has no token at all. Its VM is stopped meanwhile, its deletion still asked.
    const remove = f.runtime.removeContainer.bind(f.runtime);
    f.runtime.removeContainer = async (name) => { if (name === WORKER_VM) throw new Error("the VM is busy"); return remove(name); };
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`).catch(() => undefined))?.status).not.toBe(200);
    expect(f.runtime.containers.get(WORKER_VM)?.state).toBe("stopped");
    expect(tokenOf(FIXTURE.worker)).toBeUndefined();
    expect(await relayList(f, old)).toEqual({ status: 403 });
    expect((await f.mcp(FIXTURE.worker, { method: "tools/list" }, FIXTURE.house, "bot")).result.tools).toEqual([]);

    // Closed for good: the bot is placed (a reload once the record is gone), with a token of its own, a bot's tools,
    // and its own memory, not its parent's.
    f.runtime.removeContainer = remove;
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    await waitFor(() => tokenOf(FIXTURE.worker)?.placement === "bot", 5000);
    const fresh = f.tokens.tokenFor(workerIdentity);
    expect(fresh).not.toBe(old);
    expect((await relayList(f, fresh)).tools).toContain("cron_list");
    expect(JSON.parse((await f.relay(fresh, { method: "tools/call", params: { name: "memory_get", arguments: { key: "notes.private" } } })).result.content[0].text)).toMatchObject({ value: null });
    expect(JSON.parse((await call(FIXTURE.bot, "memory_get", { key: "notes.private" })).result.content[0].text)).toMatchObject({ value: "the parent's note" });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("once a sideworker has closed or a scout run has ended, their tokens reach nothing through the relay", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  try {
    const worker = f.tokens.tokenFor(workerIdentity), run = f.tokens.tokenFor({ house: FIXTURE.house, pet: scout });
    expect((await relayList(f, worker)).status).toBe(200);
    expect((await relayList(f, run)).tools).toContain("scout_finish");
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    expect(await relayList(f, worker)).toEqual({ status: 403 });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`))!.status).toBe(200);
    await waitFor(() => !f.gateway.policy.tokens.some((entry) => entry.pet === scout), 5000);
    expect(await relayList(f, run)).toEqual({ status: 403 });
    // The bot is untouched.
    expect((await relayList(f, f.tokens.tokenFor({ house: FIXTURE.house, pet: FIXTURE.bot }))).tools).toContain("cron_list");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a failed gateway update keeps the old tokens and the old directory together: a closing sideworker (its deletion in force) gets no tool, and never a bot's", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const baseline = JSON.parse(BASELINE) as Record<string, Tools>;
  try {
    await waitFor(() => f.runtime.containers.has(WORKER_VM), 5000);
    const worker = f.tokens.tokenFor(workerIdentity), bot = f.tokens.tokenFor({ house: FIXTURE.house, pet: FIXTURE.bot });
    const before = f.gateway.policy.tokens;
    // A bot is configured by hand under its name (held back while its record lives), and the reload that closes it
    // fails at the gateway, which cannot take the new tokens.
    await byHand(f);
    const reconcile = spyOn(f.gateway, "reconcile").mockImplementationOnce(async () => { throw new Error("the gateway is down"); });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).not.toBe(200);
    expect(reconcile).toHaveBeenCalled();
    reconcile.mockRestore();
    expect(f.gateway.policy.tokens).toEqual(before);
    expect(f.tokens.tokenFor(workerIdentity)).toBe(worker);
    // Its token still answers, but its VM's deletion is in force: it is not active, so no tool reaches it (a bot's even
    // less), whatever the gateway kept.
    const kept = await relayList(f, worker);
    expect(kept.status).toBe(200);
    expect(kept.tools).toEqual([]);
    for (const name of ["cron_list", "channel_tool", "environment_update"]) {
      expect((await f.relay(worker, { method: "tools/call", params: { name, arguments: {} } })).error?.code).toBe(unknownTool);
    }
    expect(await relayList(f, bot)).toEqual({ status: 200, tools: baseline.bot!.map((tool) => tool.name) });
  } finally {
    await daemon.stop();
  }
}, 20_000);

const BOT_VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;
const botIdentity = { house: FIXTURE.house, pet: FIXTURE.bot };

test("a request the relay accepted under a token revoked before it is dispatched gets nothing, though its name was placed alike again", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.containers.has(BOT_VM), 5000);
    const old = f.tokens.tokenFor(botIdentity);
    // A request whose body is still on its way: the relay has identified it, and waits for the rest.
    const rest = Promise.withResolvers<void>();
    const text = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ async start(controller) {
      controller.enqueue(text.encode('{"jsonrpc":"2.0","id":1,'));
      await rest.promise;
      controller.enqueue(text.encode('"method":"tools/list"}'));
      controller.close();
    } });
    const pending = fetch(`${f.gateway.relayUrl}/mcp`, { method: "POST", headers: { "x-household-token": old, "content-type": "application/json" }, body, duplex: "half" } as RequestInit);
    // Meanwhile the bot is removed (its token revoked) and configured again: the same name and placement, a new token.
    await f.config.removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot)).toBe(false);
    await f.config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    const fresh = f.tokens.tokenFor(botIdentity);
    expect(fresh).not.toBe(old);
    expect(f.gateway.policy.tokens.find((entry) => entry.pet === FIXTURE.bot)?.placement).toBe("bot");
    // The request accepted under the old token is not dispatched at all: its admission ended with the bot's removal.
    rest.resolve();
    expect((await pending).status).toBe(502);
    // The new token is the bot's.
    expect((await relayList(f, fresh)).tools).toContain("cron_list");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("upgrade: a token from before placements is kept when its VM's labels prove the placement, and issued anew, its VM relaunched, when not", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  let daemon = await f.start();
  const tokenOf = (pet: string) => f.gateway.policy.tokens.find((entry) => entry.pet === pet);
  try {
    await waitFor(() => f.runtime.containers.has(BOT_VM) && f.runtime.containers.has(WORKER_VM), 5000);
    expect(f.runtime.containers.get(BOT_VM)!.labels["household.placement"]).toStartWith("bot@");
    expect(f.runtime.containers.get(WORKER_VM)!.labels["household.placement"]).toStartWith(`sideworker/${FIXTURE.bot}@`);
    const bot = f.tokens.tokenFor(botIdentity), worker = f.tokens.tokenFor(workerIdentity);
    await daemon.stop();
    /** The registry as a Household from before placements wrote it, read by the next daemon. */
    const legacy = () => {
      const file = `${f.paths.stateDir}/pet-tokens.json`;
      const data = JSON.parse(readFileSync(file, "utf8")) as { pets: { placement?: string }[] };
      for (const entry of data.pets) delete entry.placement;
      writeFileSync(file, JSON.stringify(data));
      f.reopenTokens();
    };

    // Its VMs' labels record their placements: both tokens kept, now issued for them, and no VM relaunched.
    legacy();
    const launches = f.runtime.calls.length;
    daemon = await f.start();
    expect([f.tokens.tokenFor(botIdentity), f.tokens.tokenFor(workerIdentity)]).toEqual([bot, worker]);
    expect([tokenOf(FIXTURE.bot)?.placement, tokenOf(FIXTURE.worker)?.placement]).toEqual(["bot", `sideworker/${FIXTURE.bot}`]);
    expect(f.runtime.calls.slice(launches).filter((call) => call.startsWith("launch ") || call.startsWith("run "))).toEqual([]);
    expect((await relayList(f, bot)).tools).toContain("cron_list");
    await daemon.stop();

    // The bot's VM from before placement labels: nothing proves its token's placement, so it is issued anew and its VM
    // relaunched with it; the sideworker's, proven, is kept.
    legacy();
    delete f.runtime.containers.get(BOT_VM)!.labels["household.placement"];
    daemon = await f.start();
    const fresh = f.tokens.tokenFor(botIdentity);
    expect(fresh).not.toBe(bot);
    expect(f.tokens.tokenFor(workerIdentity)).toBe(worker);
    expect(await relayList(f, bot)).toEqual({ status: 403 });
    await waitFor(() => f.runtime.containers.get(BOT_VM)?.env?.HOUSEHOLD_PET_TOKEN === fresh, 5000);
    expect(f.runtime.containers.get(BOT_VM)!.labels["household.placement"]).toStartWith("bot@");
    expect((await relayList(f, fresh)).tools).toContain("cron_list");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a bot configured by hand under a running scout's id is held back until the run's record is cleaned up; then it is placed", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  try {
    const run = f.tokens.tokenFor({ house: FIXTURE.house, pet: scout });
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, scout, { title: "Taken", agent: FAKE_HARNESS, key: "fake" });
    const reloaded = await callControl<{ warnings: string[] }>(f.paths.socket, "/reload");
    expect(reloaded!.warnings.some((line) => line.includes(`bot ${scout} clashes with running scout ${scout} of`))).toBe(true);
    expect(f.gateway.policy.tokens.filter((entry) => entry.pet === scout).map((entry) => entry.placement)).toEqual([`scout/${FIXTURE.bot}`]);
    expect((await relayList(f, run)).tools).toContain("scout_finish");
    expect((await relayList(f, run)).tools).not.toContain("cron_list");
    // The run ends and is cleaned up: the bot is placed, with a token of its own.
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`))!.status).toBe(200);
    await waitFor(() => f.gateway.policy.tokens.find((entry) => entry.pet === scout)?.placement === "bot", 5000);
    expect(await relayList(f, run)).toEqual({ status: 403 });
    expect((await relayList(f, f.tokens.tokenFor({ house: FIXTURE.house, pet: scout }))).tools).toContain("cron_list");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a scout's approved thread deletion runs before a bot held back under its id is placed: the bot's thread is never the one deleted", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await botStarted(f);
  try {
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, scout, { title: "Taken", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    const channel = f.channel!;
    // What the name was placed as when its thread was removed.
    const removedWhile: (string | undefined)[] = [];
    const thread = petPlaceKey(scout, FIXTURE_CHANNEL);
    await channel.placeLink({ id: thread, kind: "pet-thread", title: scout }); // the run's thread is there
    const remove = channel.removePlace.bind(channel);
    channel.removePlace = async (place) => { removedWhile.push(f.gateway.policy.tokens.find((entry) => entry.pet === scout)?.placement ?? "none"); return remove(place); };
    const asked = f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "scout_thread_delete", arguments: { id: scout } } });
    await waitFor(() => channel.calls.some((call) => call.includes("wants to delete the thread")), 5000);
    const card = `post-${channel.calls.findIndex((call) => call.includes("wants to delete the thread")) + 1}`;
    await channel.press(card, 0, "Delete thread");
    expect(JSON.parse((await asked).result.content[0].text)).toEqual({ deleted: true });
    // Removed while the run still held its id: the scout gone, the bot not placed yet.
    expect(removedWhile).toEqual(["none"]);
    expect(channel.removed).toEqual([thread]);
    // Then the bot is placed, and nothing of its is removed.
    await waitFor(() => f.gateway.policy.tokens.find((entry) => entry.pet === scout)?.placement === "bot", 5000);
    expect(removedWhile).toHaveLength(1);
    expect((await relayList(f, f.tokens.tokenFor({ house: FIXTURE.house, pet: scout }))).tools).toContain("cron_list");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("an ended scout's thread is not deleted once another agent has been placed under its id: its thread is that agent's", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await botStarted(f);
  try {
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, scout, { title: "Taken", agent: FAKE_HARNESS, key: "fake" });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`))!.status).toBe(200);
    await waitFor(() => f.gateway.policy.tokens.find((entry) => entry.pet === scout)?.placement === "bot", 5000);
    const channel = f.channel!, posted = channel.calls.length;
    const answer = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "scout_thread_delete", arguments: { id: scout } } });
    expect(JSON.parse(answer.result.content[0].text)).toEqual({ deleted: false, reason: expect.stringContaining("Another agent has had its name since") });
    expect(channel.calls.slice(posted).some((call) => call.includes("wants to delete the thread"))).toBe(false); // nobody was asked
    expect(channel.removed).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a thread deletion approved while a reload placing a bot under the scout's id is under way waits for it, then refuses: the bot's thread stays", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await botStarted(f);
  try {
    // The run has ended and is cleaned up: its id is free, its thread still there.
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`))!.status).toBe(200);
    await waitFor(() => !f.gateway.policy.tokens.some((entry) => entry.pet === scout), 5000);
    const channel = f.channel!, thread = petPlaceKey(scout, FIXTURE_CHANNEL);
    await channel.placeLink({ id: thread, kind: "pet-thread", title: scout });
    // A bot is configured under its id, and the reload that places it is under way (it waits at the gateway).
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, scout, { title: "Taken", agent: FAKE_HARNESS, key: "fake" });
    const gate = Promise.withResolvers<void>();
    const publish = f.gateway.reconcile.bind(f.gateway);
    const reconcile = spyOn(f.gateway, "reconcile").mockImplementationOnce(async (...args) => { await gate.promise; return publish(...args); });
    const reloading = callControl(f.paths.socket, "/reload");
    await waitFor(() => reconcile.mock.calls.length === 1, 5000);
    // Meanwhile the parent asks to delete the run's thread, and the owner approves.
    const asked = f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "scout_thread_delete", arguments: { id: scout } } });
    await waitFor(() => channel.calls.some((call) => call.includes("wants to delete the thread")), 5000);
    await channel.press(`post-${channel.calls.findIndex((call) => call.includes("wants to delete the thread")) + 1}`, 0, "Delete thread");
    await Bun.sleep(50);
    expect(channel.removed).toEqual([]); // the removal waits for the reload
    gate.resolve();
    await reloading;
    reconcile.mockRestore();
    expect(f.gateway.policy.tokens.find((entry) => entry.pet === scout)?.placement).toBe("bot");
    // The reload placed the bot first: the removal is refused, and the thread, now the bot's, stays.
    expect(JSON.parse((await asked).result.content[0].text)).toEqual({ deleted: false, reason: expect.stringContaining("Another agent has had its name since") });
    expect(channel.removed).toEqual([]);
    expect(channel.threads.has(thread)).toBe(true);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a provider's feature is one of Household's own or a plugin's switch: a typo in a core provider fails the build", () => {
  const tools = () => [];
  const own: ToolProvider = { id: "scouts", feature: "scouts", tools };
  const plugin: ToolProvider = { id: "plugin:notes", feature: pluginSwitch("notes"), tools };
  // @ts-expect-error a feature Household does not have, and no plugin's switch
  const typo: ToolProvider = { id: "scouts", feature: "scoutz", tools };
  expect([own.feature, plugin.feature, typo.feature] as unknown[]).toEqual(["scouts", "notes", "scoutz"]);
});

test("the daemon's own config store and a bot's secret_request, new or update, refuse a variable a harness keeps, before any owner card", async () => {
  const f = await householdFixture();
  // The fixture's store is the daemon's (`daemonConfig`, through `householdConfig`): it carries the harnesses' names.
  expect(f.config.reservedEnv).toEqual(expect.arrayContaining(["ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_"]));
  await expect(f.config.addSecret(FIXTURE.house, "base", { value: "x", hosts: ["api.example.com"], env: "ANTHROPIC_BASE_URL" })).rejects.toThrow("ANTHROPIC_BASE_URL is set by Household or the agent itself");
  // A secret the bots share, for an update to ask to move to such a variable (once a first start migrated the config).
  await (await f.start()).stop();
  await f.config.addSecret(FIXTURE.house, "weather", { value: "x", hosts: ["api.example.com"], env: "WEATHER_TOKEN" });
  const daemon = await f.start();
  try {
    const before = f.channel?.calls.length ?? 0;
    const asked = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "secret_request", arguments: { name: "base", env: "ANTHROPIC_BASE_URL", domains: ["api.example.com"], reason: "to call the API" } } });
    expect(JSON.stringify(asked)).toContain("env ANTHROPIC_BASE_URL starts with ANTHROPIC_, which harness Claude Code keeps for itself: choose another variable");
    await Bun.sleep(50);
    // An update that moves an existing secret to such a variable, likewise.
    const moved = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "secret_request", arguments: { action: "update", name: "weather", env: "ANTHROPIC_BASE_URL", reason: "to call the API" } } });
    expect(JSON.stringify(moved)).toContain("env ANTHROPIC_BASE_URL starts with ANTHROPIC_, which harness Claude Code keeps for itself: choose another variable");
    await Bun.sleep(50);
    // Refused as they were asked: no card went to the owner, nothing was saved or changed.
    expect((f.channel?.calls ?? []).slice(before).filter((call) => call.includes("secret"))).toEqual([]);
    expect(((await f.config.load()).houses.find((house) => house.name === FIXTURE.house)!.secrets ?? []).map(({ name, env }) => [name, env])).toEqual([["weather", "WEATHER_TOKEN"]]);
  } finally {
    await daemon.stop();
  }
});

test("Scouts may use turned off while a scout's VM is being made (and on again before it is up) withdraws it from that run: the start ends, the record says dropped", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${FIXTURE.worker}`), 5000);
    expect((await f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "sample", value: "synthetic-sample", hosts: ["example.org"], env: "SAMPLE", hidden: true, scouts: true }))!.status).toBe(201);
    // The scout's VM is held as it is made.
    const gate = Promise.withResolvers<void>();
    let held = false;
    const make = f.runtime.runContainer.bind(f.runtime);
    f.runtime.runContainer = async (spec) => { if (spec.name.includes(".scout-")) { held = true; await gate.promise; } return make(spec); };
    const answer = await f.api("POST", `/api/houses/${FIXTURE.house}/scout-runs`, { task: "Read example.org", network: ["example.org"], secrets: ["sample"] });
    expect(answer!.status).toBe(201);
    const scout = (answer!.body as { id: string }).id;
    await waitFor(() => held, 5000);
    const scouts = (on: boolean) => f.api("PUT", `/api/houses/${FIXTURE.house}/secrets/sample/scouts`, { on });
    void scouts(false);
    await waitFor(() => f.read((store) => store.get(`scouts.secret-access.v1.${FIXTURE.house}`)) === undefined, 5000);
    void scouts(true);
    await waitFor(() => f.read((store) => store.get(`scouts.secret-access.v1.${FIXTURE.house}`)) !== undefined, 5000);
    gate.resolve();
    const run = async () => (await f.api("GET", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`))!.body as { status: string; secretHosts?: { name: string; dropped?: true }[] };
    await waitFor(() => f.lines.some((line) => line.includes(`scout ${FIXTURE.house}/${scout}: secret sample is no longer filled in`)), 5000);
    for (let tries = 0; tries < 100 && (await run()).status !== "cancelled"; tries++) await Bun.sleep(50);
    expect(await run()).toMatchObject({ status: "cancelled", secretHosts: [{ name: "sample", dropped: true }] });
    expect(f.lines.some((line) => line.includes(`scout ${FIXTURE.house}/${scout} started`))).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("QA m6 review: a scout's reply is kept with what its channel writes it in (Telegram's HTML), a rich (Markdown) one without: house scout status reads each as it is", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  try {
    const view = async () => (await f.api("GET", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`))!.body as { report?: string; reportFormat?: string };
    const replied = await f.mcp(scout, { method: "tools/call", params: { name: "reply", arguments: { text: '<a href="https://example.org/ticket/42">Book here</a>' } } });
    expect(replied.error).toBeUndefined();
    expect(await view()).toMatchObject({ report: '<a href="https://example.org/ticket/42">Book here</a>', reportFormat: "html" });
    await f.mcp(scout, { method: "tools/call", params: { name: "reply", arguments: { text: "**Done** <b>literal</b>", format: "rich" } } });
    const rich = await view();
    expect(rich.report).toBe("**Done** <b>literal</b>");
    expect(rich.reportFormat).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 30_000);
