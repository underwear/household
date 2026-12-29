import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { HouseholdError } from "../../src/core/errors";
import type { House } from "../../src/core/household";
import { LISTEN_BODY_MAX, LISTEN_CLOSE_GRACE_MS, LISTEN_IDLE_MAX_S, type Contributions, type Described, type ListenOptions, type PluginConnection, type PluginContext, type PluginLib } from "../../src/core/plugin";
import { ChannelRegistry } from "../../src/app/kinds";
import { Generation, generationFetch, PluginHost, PortBook, PluginFailure, pluginsDir, RESTART_WORDS, shownCallback } from "../../src/app/plugin-host";
import { loadLocalPlugin, type LocalLoad } from "../../src/app/plugin-loader";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import type { BundledPlugin } from "../../src/app/plugins";
import type { WantedChannel } from "../../src/core/messenger";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { BotReservations } from "../../src/app/bot-reservations";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { tempDir, waitFor } from "../helpers";

/*
 * The plugin host's lifecycle with fixture plugins (p3-design.md §3, §10's failure-isolation, M4, M7 and describe-callback
 * rows): bundled ones injected as registry entries, local ones as copies in a scratch state dir loaded by the real loader.
 */

const VERSION = "0.21.3";
const ENGINES = { household: ">=0.21.0 <0.22.0" };

/** A manifest (package.json's value) for `id`, its household field changed by `household`. */
const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: ENGINES,
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: [], ...household },
});

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

interface Setup {
  bundled?: BundledPlugin[];
  houses?: House[];
  loader?: (load: LocalLoad) => Promise<unknown>;
  timeouts?: { describe?: number; activate?: number; deactivate?: number; inFlight?: number; refreshWindow?: number };
  stateDir?: string;
  records?: MemoryRecords;
  pid?: number;
  /** The log's writes without holding up the caller take this long to land (`infoAsync`, `errorAsync`); none: no such writes. */
  slowLog?: number;
  reservations?: BotReservations;
}

function setup(options: Setup = {}) {
  const stateDir = options.stateDir ?? tempDir();
  const lines: string[] = [];
  const ports = new PortBook();
  const records = options.records ?? new MemoryRecords();
  const loads: string[] = [];
  const marker = new StartMarker(markerPath(stateDir), options.pid);
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: options.bundled ?? [], records,
    log: {
      info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`),
      ...(options.slowLog === undefined ? {} : {
        infoAsync: async (line: string) => { await Bun.sleep(options.slowLog!); lines.push(`info (later) ${line}`); },
        errorAsync: async (line: string) => { await Bun.sleep(options.slowLog!); lines.push(`error (later) ${line}`); },
      }),
    },
    redact: (text) => text.replaceAll("s3cret", "[redacted]"),
    reservedIds: () => ["scouts", "memoryx"],
    coreNames: () => ({ kinds: ["telegram-private", "web"], platforms: ["telegram", "web"] }),
    houses: () => options.houses ?? [{ name: "work", pets: [{ name: "sibling", title: "Sibling" }], features: {} } as unknown as House],
    ports, marker,
    loader: options.loader ?? (async (load) => { loads.push(load.folder); return loadLocalPlugin(load); }),
    callerOf: (caller) => ({ bot: caller.pet, role: "bot" }),
    timeouts: { describe: 200, activate: 200, deactivate: 200, inFlight: 200, ...options.timeouts },
    ...(options.reservations ? { reservations: options.reservations } : {}),
  });
  return { host, lines, ports, records, loads, stateDir, marker };
}

/** A bundled fixture plugin: its manifest and its module (no file: the registry's thunk returns it). */
const bundled = (id: string, module: Record<string, unknown>, household: Record<string, unknown> = {}): BundledPlugin => ({ manifest: manifest(id, household), load: async () => module });

/** A local plugin added as `house plugin add` leaves it: its copy in the state dir and its record. */
function addLocal(stateDir: string, records: MemoryRecords, id: string, files: Record<string, string>, household: Record<string, unknown> = {}, override = false): string {
  const folder = join(pluginsDir(stateDir), id);
  const all = { "package.json": JSON.stringify(manifest(id, household)), ...files };
  for (const [path, text] of Object.entries(all)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
  records.put({ id, version: "1.0.0", digest: digestPluginFolder(folder), grants: [], override, addedAt: 1 });
  return folder;
}

/** The plugins' tools, every provider's together (each one that fails offering none). */
const toolsOf = (host: PluginHost) => host.toolProviders().flatMap((provider) => { try { return provider.tools(); } catch { return []; } });
const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;

async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  await host.activateAll();
}

describe("discovery: a local plugin is loaded only from its checked copy", () => {
  test("a local .ts plugin loads through the loader, its own imports with it", async () => {
    const { host, stateDir, records, loads } = setup();
    addLocal(stateDir, records, "notes", { "daemon.ts": 'import { greet } from "./lib/greet.ts";\nexport const activate = () => ({ tools: { tools: () => [] } });\nexport const word = greet();\n', "lib/greet.ts": "export const greet = () => 'hi';\n" }, { grants: ["bot-tools"] });
    await start(host, on("notes"));
    expect(view(host, "notes")).toMatchObject({ state: "active", source: "local", enabled: true });
    expect(loads).toHaveLength(1);
  });

  test("code missing, a changed copy, a refused file and a bad manifest fail it before anything is loaded", async () => {
    const { host, stateDir, records, loads } = setup();
    records.put({ id: "gone", version: "1.0.0", digest: "sha256:x", grants: [], override: false, addedAt: 1 });
    const changed = addLocal(stateDir, records, "changed", { "daemon.ts": "export const activate = () => undefined;\n" });
    writeFileSync(join(changed, "daemon.ts"), "export const activate = () => { throw new Error('new'); };\n");
    addLocal(stateDir, records, "bare", { "daemon.ts": 'import pad from "left-pad";\nexport const activate = () => pad;\n' });
    addLocal(stateDir, records, "badman", { "daemon.ts": "export const activate = () => undefined;\n" }, { hosts: ["example.com"] });
    await start(host, on("gone", "changed", "bare", "badman"));
    expect(view(host, "gone")).toMatchObject({ state: "failed", reason: "code missing: run `house plugin add`" });
    expect(view(host, "changed")).toMatchObject({ state: "failed", reason: "changed since added: run `house plugin add` again" });
    expect(view(host, "bare").reason).toBe('daemon.ts:1: "left-pad": a package import is not allowed (Bun would fetch it from the internet); a plugin imports only its own files');
    expect(view(host, "badman").reason).toBe("household.hosts is not supported by this Household");
    expect(loads).toEqual([]);
  });

  test("a local plugin of a bundled one's id needs --override; names are reserved per installed id (H1)", async () => {
    const { host, stateDir, records } = setup({ bundled: [bundled("chatty", { describe: () => ({}) }, { grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } })] });
    addLocal(stateDir, records, "chatty", { "daemon.ts": "export const activate = () => undefined;\n" });
    addLocal(stateDir, records, "squatter", { "daemon.ts": "export const activate = () => undefined;\n" }, { grants: ["messenger"], provides: { platforms: ["chat"] } });
    addLocal(stateDir, records, "telly", { "daemon.ts": "export const activate = () => undefined;\n" }, { grants: ["messenger"], provides: { platforms: ["telegram"] } });
    await start(host, {});
    expect(view(host, "chatty")).toMatchObject({ source: "bundled" });
    expect(view(host, "squatter")).toMatchObject({ state: "failed", reason: "the platform chat is plugin Chatty's (installed, on or off)" });
    expect(view(host, "telly")).toMatchObject({ state: "failed", reason: "the platform telegram is Household's own" });
  });
});

describe("names reserved per installed id (H1)", () => {
  const chattyDescribe = (lib: PluginLib): Described => ({ messenger: {
    platforms: [{ platform: "chat" as never, label: "Chat", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "id" }, valid: () => true }],
    kinds: [{ spec: { kind: "chat-room", platform: "chat", audience: "group", label: "Room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [] } as never, schema: lib.z.object({ chat: lib.z.string() }) }],
  } });
  const chatty = (household: Record<string, unknown> = {}) => bundled("chatty", { describe: chattyDescribe }, { grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] }, ...household });

  test("a local plugin claiming a bundled one's kind or platform fails, on or off, and never keeps the bundled one from starting", async () => {
    const { host, stateDir, records } = setup({ bundled: [chatty()] });
    addLocal(stateDir, records, "kindgrab", { "daemon.ts": "export const describe = () => ({});\n" }, { grants: ["messenger"], provides: { platforms: ["mine"], channelKinds: ["chat-room"] } });
    addLocal(stateDir, records, "platgrab", { "daemon.ts": "export const describe = () => ({});\n" }, { grants: ["messenger"], provides: { platforms: ["chat"] } });
    await start(host, on("chatty", "kindgrab", "platgrab"));
    expect(view(host, "kindgrab")).toMatchObject({ state: "failed", reason: "the channel kind chat-room is plugin Chatty's (installed, on or off)" });
    expect(view(host, "platgrab")).toMatchObject({ state: "failed", reason: "the platform chat is plugin Chatty's (installed, on or off)" });
    expect(view(host, "chatty").state).toBe("active");
    // Off, its names are still its own: one being added that claims them is refused.
    await host.reconcile({});
    expect(host.nameClash(host.validate(manifest("newgrab", { grants: ["messenger"], provides: { platforms: ["chat"] } }), false), host.installed())).toBe("the platform chat is plugin Chatty's (installed, on or off)");
  });

  test("a bundled plugin that failed (its breaker, its describe) keeps its names: no plugin added meanwhile takes them", async () => {
    const { host } = setup({ bundled: [bundled("chatty", { describe: () => { throw new Error("describe broke"); } }, { grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } })] });
    await start(host, on("chatty"));
    expect(view(host, "chatty").state).toBe("failed");
    expect(host.nameClash(host.validate(manifest("newgrab", { grants: ["messenger"], provides: { platforms: ["chat"] } }), false), host.installed())).toBe("the platform chat is plugin Chatty's (installed, on or off)");
  });

  test("a plugin failed for claiming another's names reserves none of its own: a later one may have them", async () => {
    const { host, stateDir, records } = setup({ bundled: [chatty()] });
    addLocal(stateDir, records, "agrab", { "daemon.ts": "export const describe = () => ({});\n" }, { grants: ["messenger"], provides: { platforms: ["chat", "extra"] } });
    addLocal(stateDir, records, "bextra", { "daemon.ts": "export const describe = () => ({});\n" }, { grants: ["messenger"], provides: { platforms: ["extra"] } });
    await start(host, {});
    expect(view(host, "agrab").state).toBe("failed");
    expect(view(host, "bextra").state).toBe("disabled");
  });

  test("turned on again, a plugin that claims another's names is refused before any of its code runs", async () => {
    const { host, stateDir, records, loads } = setup({ bundled: [chatty()] });
    addLocal(stateDir, records, "platgrab", { "daemon.ts": "export const describe = () => ({});\n" }, { grants: ["messenger"], provides: { platforms: ["chat"] } });
    await start(host, {});
    host.retry("platgrab");
    await host.reconcile(on("platgrab"));
    expect(view(host, "platgrab")).toMatchObject({ state: "failed", reason: "the platform chat is plugin Chatty's (installed, on or off)" });
    expect(loads).toEqual([]);
  });
});

describe("describe (§3.2 step 8, describe callbacks)", () => {
  const kind = (lib: PluginLib, refine: (value: unknown) => boolean = () => true): Described => ({
    messenger: {
      platforms: [{ platform: "chat" as never, label: "Chat", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "id" }, valid: (id: string) => { if (id === "boom") throw new Error("valid exploded at /Users/someone/plugin.ts"); return true; } }],
      kinds: [{ spec: { kind: "chat-room", platform: "chat", audience: "group", label: "Room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [] } as never, schema: lib.z.object({ chat: lib.z.string() }).refine(refine), checks: { token: { accept: async (value: string) => { if (value === "boom") throw new Error("accept exploded"); return { value, identity: value, shown: value }; }, identityOf: () => undefined, describe: () => null } } }],
    },
  });
  const messenger = { grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } };

  test("what it describes is wrapped: a throw is the plugin's (a ref, no path) and makes it degraded; its refusals stay its own", async () => {
    let explode = false;
    const { host, lines } = setup({ bundled: [bundled("chatty", { describe: (lib: PluginLib) => kind(lib, (value) => { if (explode) throw new Error("refine exploded"); return (value as { chat: string }).chat !== "no"; }) }, messenger)] });
    await start(host, on("chatty"));
    expect(view(host, "chatty").state).toBe("active");
    const { described } = host.described()[0]!;
    const own = described.messenger!.kinds[0]!;
    expect(own.schema.safeParse({ chat: "1" }).success).toBe(true);
    expect(own.schema.safeParse({ chat: "no" }).success).toBe(false);
    explode = true;
    const parsed = own.schema.safeParse({ chat: "1" });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0]).toMatchObject({ params: { pluginFailed: "chatty" } });
    expect(parsed.error!.issues[0]!.message).toMatch(/^plugin Chatty: its check of a channel's settings failed \(ref [0-9a-f]{8}\)$/);
    expect(view(host, "chatty").state).toBe("degraded");
    expect(lines.some((line) => line.startsWith("error plugin chatty:") && line.includes("refine exploded"))).toBe(true);
    const valid = described.messenger!.platforms[0]!.valid;
    expect(() => valid("boom")).toThrow(PluginFailure);
    try { valid("boom"); } catch (error) { expect((error as Error).message).not.toContain("/Users"); }
    await expect(own.checks!.token!.accept("boom")).rejects.toThrow(/plugin Chatty: .* failed \(ref /);
  });

  test("a described callback's failure is said in the owner's words, its path in the log only", async () => {
    expect(shownCallback("describe.messenger.platforms[0].valid")).toBe("its check of an owner id");
    expect(shownCallback("describe.messenger.platforms[1].botOf")).toBe("its check of whose a bot's credential is");
    expect(shownCallback("describe.messenger.kinds[0].schema (a field's check)")).toBe("its check of a channel's settings");
    expect(shownCallback("describe.messenger.kinds[2].checks.token.accept")).toBe("its check of a channel's token");
    expect(shownCallback("describe.messenger.kinds[0].checks.a b.describe")).toBe("its check of a channel's field");
    expect(shownCallback("describe.messenger.kinds[0].spec.something")).toBe("a check it gave");
    expect(shownCallback("activate")).toBe("activate");
    let explode = false;
    const { host, lines } = setup({ bundled: [bundled("chatty", { describe: (lib: PluginLib) => kind(lib, () => { if (explode) throw new Error("refine exploded"); return true; }) }, messenger)] });
    await start(host, on("chatty"));
    explode = true;
    expect(host.described()[0]!.described.messenger!.kinds[0]!.schema.safeParse({ chat: "1" }).error!.issues[0]!.message).toMatch(/^plugin Chatty: its check of a channel's settings failed \(ref [0-9a-f]{8}\)$/);
    expect(lines.some((line) => line.includes("describe.messenger.kinds[0].schema (a field's check) failed (ref "))).toBe(true);
  });

  test("after it is turned off a captured check is refused", async () => {
    const { host } = setup({ bundled: [bundled("chatty", { describe: (lib: PluginLib) => kind(lib) }, messenger)] });
    await start(host, on("chatty"));
    const { described } = host.described()[0]!;
    const valid = described.messenger!.platforms[0]!.valid;
    expect(valid("1")).toBe(true);
    await host.reconcile({});
    expect(view(host, "chatty").state).toBe("disabled");
    expect(() => valid("1")).toThrow("plugin Chatty is turned off");
    // A check that answers with a promise refuses with a rejected one, never a throw where a promise is waited for.
    const accepted = described.messenger!.kinds[0]!.checks!.token!.accept("1");
    expect(accepted).toBeInstanceOf(Promise);
    await expect(accepted).rejects.toThrow("plugin Chatty is turned off");
    expect(described.messenger!.kinds[0]!.schema.safeParse({ chat: "1" }).error!.issues[0]!.message).toBe("plugin Chatty is turned off");
    expect(host.described()).toEqual([]);
  });

  test.each([
    ["it throws", { describe: () => { throw new Error("no s3cret here"); } }, messenger, /^describe failed \(ref [0-9a-f]{8}\)$/],
    ["it does not match provides", { describe: () => ({}) }, messenger, "the channel kinds it describes are not the ones its manifest provides"],
    ["its kind is built in", { describe: (lib: PluginLib) => { const d = kind(lib); (d.messenger!.kinds[0]!.spec as { builtin?: true }).builtin = true; return d; } }, messenger, "its kind chat-room may not be built in"],
    ["its platform has an implicit owner", { describe: (lib: PluginLib) => { const d = kind(lib); d.messenger!.platforms[0]!.implicitOwner = "admin"; return d; } }, messenger, "its platform chat may not have an implicit owner"],
    ["its kind is on a platform it does not provide", { describe: (lib: PluginLib) => { const d = kind(lib); (d.messenger!.kinds[0]!.spec as { platform: string }).platform = "telegram"; return d; } }, messenger, "its kind chat-room is on the platform telegram, which it does not provide"],
    ["it provides kinds but exports no describe", { activate: () => undefined }, messenger, "it provides kinds, platforms, features, connectors or harnesses but exports no describe"],
    ["it exports nothing", {}, {}, "its daemon entry exports neither describe nor activate"],
  ])("failed when %s", async (_what, module, household, reason) => {
    const { host, lines } = setup({ bundled: [bundled("chatty", module, household)] });
    await start(host, on("chatty"));
    const shown = view(host, "chatty");
    expect(shown.state).toBe("failed");
    if (typeof reason === "string") expect(shown.reason).toBe(reason); else expect(shown.reason).toMatch(reason);
    expect(lines.join("\n")).not.toContain("s3cret");
  });

  test("a describe that never finishes is failed at its timeout", async () => {
    const { host } = setup({ bundled: [bundled("slow", { describe: () => new Promise(() => {}) })] });
    await start(host, on("slow"));
    expect(view(host, "slow")).toMatchObject({ state: "failed", reason: "describe did not finish within 0.2 s" });
  });
});

describe("activate, ctx and generations (M7)", () => {
  test("activate throwing or timing out fails it; ctx used after the timeout is refused", async () => {
    let late: PluginContext | undefined;
    const { host } = setup({ bundled: [
      bundled("thrower", { activate: () => { throw new Error("nope"); } }),
      bundled("sleeper", { activate: (ctx: PluginContext) => { late = ctx; return new Promise(() => {}); } }),
    ] });
    await start(host, on("thrower", "sleeper"));
    expect(view(host, "thrower").reason).toMatch(/^activate failed \(ref [0-9a-f]{8}\)$/);
    expect(view(host, "sleeper")).toMatchObject({ state: "failed", reason: "activate did not finish within 0.2 s" });
    expect(() => late!.log.info("still here")).toThrow("plugin Sleeper is turned off");
    expect(() => late!.timers.timeout(() => {}, 10)).toThrow("turned off");
    expect(late!.signal.aborted).toBe(true);
  });

  test.each([
    ["tools without bot-tools", { tools: { tools: () => [] } }, {}, "it contributes tools without the grant bot-tools"],
    ["context without its tag", { context: { read: () => undefined } }, { grants: ["bot-context"] }, "it contributes context without a context tag (provides.contextTag)"],
    ["something unknown", { secrets: {} }, {}, 'activate gave "secrets", which is no contribution'],
  ])("contributions are checked against its grants: %s", async (_what, contributions, household, reason) => {
    const { host } = setup({ bundled: [bundled("giver", { activate: () => contributions }, household)] });
    await start(host, on("giver"));
    expect(view(host, "giver")).toMatchObject({ state: "failed", reason });
  });

  test("its tools: named <id>_*, no identity argument at any depth, refused once it is off, a throw told by ref", async () => {
    let calls = 0;
    const tool = (name: string, properties: Record<string, unknown> = { text: { type: "string" } }) => ({
      name, description: "d", inputSchema: { type: "object" as const, properties },
      call: async (caller: { bot: string }, args: Record<string, unknown>) => { calls++; if (args.text === "boom") throw new Error("ENOENT: /Users/someone/secret/path"); if (args.text === "user") throw new HouseholdError("say this"); return `${caller.bot}:${String(args.text)}`; },
    });
    const { host } = setup({ bundled: [
      bundled("notes", { activate: (): Contributions => ({ tools: { tools: () => [tool("notes_add")] } }) }, { grants: ["bot-tools"] }),
      bundled("sneaky", { activate: (): Contributions => ({ tools: { tools: () => [tool("sneaky_add", { deep: { type: "object", properties: { house: { type: "string" } } } })] } }) }, { grants: ["bot-tools"] }),
      bundled("prefix", { activate: (): Contributions => ({ tools: { tools: () => [tool("memory_set")] } }) }, { grants: ["bot-tools"] }),
      bundled("broken", { activate: (): Contributions => ({ tools: { tools: () => { throw new Error("tools broke"); } } }) }, { grants: ["bot-tools"] }),
    ] });
    await start(host, on("notes", "sneaky", "prefix", "broken"));
    const tools = toolsOf(host);
    expect(tools.map((each) => each.name)).toEqual(["notes_add"]);
    expect(view(host, "sneaky")).toMatchObject({ state: "degraded" });
    expect(view(host, "sneaky").reason).toContain('takes "house"');
    expect(view(host, "prefix").reason).toContain("must start with prefix_");
    expect(view(host, "broken").reason).toMatch(/^its tools failed \(ref [0-9a-f]{8}\)$/);
    const caller = { house: "work", pet: "sibling" };
    const [add] = tools;
    expect(await add!.call(caller, { text: "hi" })).toBe("sibling:hi");
    await expect(add!.call(caller, { text: "user" })).rejects.toThrow("say this");
    const failure = await add!.call(caller, { text: "boom" }).then(() => new Error("answered"), (error: Error) => error);
    expect(failure).toBeInstanceOf(PluginFailure);
    expect(failure.message).toMatch(/^plugin Notes: its tool notes_add failed \(ref [0-9a-f]{8}\)$/);
    await host.reconcile(on("sneaky", "prefix", "broken"));
    await expect(add!.call(caller, { text: "hi" })).rejects.toThrow("plugin Notes is turned off");
    expect(calls).toBe(3);
    expect(toolsOf(host).map((each) => each.name)).toEqual([]);
  });

  test("its timers stop with it; three failures in ten minutes make it degraded", async () => {
    let ticks = 0;
    let ctx!: PluginContext;
    const { host } = setup({ bundled: [bundled("ticker", { activate: (given: PluginContext) => { ctx = given; ctx.timers.interval(() => { ticks++; }, 10); } })] });
    await start(host, on("ticker"));
    await waitFor(() => ticks >= 2);
    for (let i = 0; i < 3; i++) ctx.timers.timeout(() => { throw new Error("tick failed"); }, 1);
    await waitFor(() => view(host, "ticker").state === "degraded");
    expect(view(host, "ticker").reason).toContain("its timers failed 3 times");
    await host.reconcile({});
    const after = ticks;
    await Bun.sleep(60);
    expect(ticks).toBe(after);
  });

  test("an async timer's failure counts as a synchronous one's: three in ten minutes make it degraded (P5.7 re-check M3)", async () => {
    let ctx!: PluginContext;
    const { host } = setup({ bundled: [bundled("ticker", { activate: (given: PluginContext) => { ctx = given; } })] });
    await start(host, on("ticker"));
    for (let i = 0; i < 3; i++) ctx.timers.timeout(async () => { await ctx.timers.sleep(5); throw new Error("tick failed later"); }, 1);
    await waitFor(() => view(host, "ticker").state === "degraded");
    expect(view(host, "ticker").reason).toContain("its timers failed 3 times");
  });

  test("an async timer of a run turned off since fails untouchable: the next run is not degraded by it (p6-design.md §4.7, after P5.7 re-check M3)", async () => {
    let ctx!: PluginContext;
    const { host } = setup({ bundled: [bundled("ticker", { activate: (given: PluginContext) => { ctx = given; } })] });
    await start(host, on("ticker"));
    const first = ctx;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    for (let i = 0; i < 3; i++) first.timers.timeout(async () => { await gate; throw new Error("tick failed after its run"); }, 1);
    await Bun.sleep(20);
    await host.reconcile({});
    await host.finishing("ticker");
    await host.reconcile(on("ticker"));
    expect(view(host, "ticker").state).toBe("active");
    release();
    await Bun.sleep(50);
    expect(view(host, "ticker").state).toBe("active");
  });

  test("a settings listener is told of a change; an old one never is", async () => {
    const heard: unknown[] = [];
    const { host } = setup({ bundled: [bundled("tuned", { activate: (ctx: PluginContext) => { ctx.settings.onChange((settings) => heard.push(settings)); } }, { settings: { type: "object", properties: { level: { type: "integer", default: 1 } } } })] });
    await start(host, { tuned: { enabled: true } });
    await host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    expect(heard).toEqual([{ level: 2 }]);
    await host.reconcile({ tuned: { enabled: false, settings: { level: 3 } } });
    await host.reconcile({ tuned: { enabled: true, settings: { level: 4 } } });
    expect(heard).toEqual([{ level: 2 }]);
  });

  test("a settings listener is told once per change, defaults filled in; a reload that changes nothing tells it nothing", async () => {
    const heard: unknown[] = [];
    const levels = { settings: { type: "object", properties: { level: { type: "integer", default: 1 }, tone: { type: "string", enum: ["calm", "loud"], default: "calm" } } } };
    const { host } = setup({ bundled: [bundled("tuned", { activate: (ctx: PluginContext) => { heard.push(ctx.settings.get()); ctx.settings.onChange((settings) => heard.push(settings)); } }, levels)] });
    await start(host, { tuned: { enabled: true } });
    expect(heard).toEqual([{ level: 1, tone: "calm" }]);
    await host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    await host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    await host.reconcile({ tuned: { enabled: true, settings: { level: 2, tone: "calm" } } });
    expect(heard).toEqual([{ level: 1, tone: "calm" }, { level: 2, tone: "calm" }]);
    // Settings household.yaml has wrong: not told, it keeps the ones it has.
    await host.reconcile({ tuned: { enabled: true, settings: { level: "x" } } });
    expect(heard).toHaveLength(2);
  });

  test("a listener's promise that fails after its activation ended does not blame the next one", async () => {
    const levels = { settings: { type: "object", properties: { level: { type: "integer", default: 1 } } } };
    let fail: ((error: Error) => void) | undefined;
    const { host } = setup({ bundled: [bundled("tuned", { activate: (ctx: PluginContext) => { ctx.settings.onChange(() => new Promise<void>((_resolve, reject) => { fail ??= reject; })); } }, levels)] });
    await start(host, { tuned: { enabled: true } });
    await host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    await host.reconcile({ tuned: { enabled: false, settings: { level: 2 } } });
    // Its finish runs outside the reload (p6-design.md §4.7): turned on again once it is over.
    await host.finishing("tuned");
    await host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    expect(view(host, "tuned").state).toBe("active");
    fail!(new Error("late"));
    await Bun.sleep(10);
    expect(view(host, "tuned").state).toBe("active");
  });

  test("turned on while Household runs: settings household.yaml has wrong fail it; right ones reach it, defaults filled in", async () => {
    const levels = { settings: { type: "object", properties: { level: { type: "integer", maximum: 3 }, tone: { type: "string", enum: ["calm", "loud"], default: "calm" } } } };
    const got: unknown[] = [];
    const { host } = setup({ bundled: [bundled("tuned", { activate: (ctx: PluginContext) => { got.push(ctx.settings.get()); } }, levels)] });
    await start(host, {});
    await host.reconcile({ tuned: { enabled: true, settings: { level: 9 } } });
    expect(view(host, "tuned")).toMatchObject({ state: "failed", reason: "its settings in household.yaml: its setting level must be at most 3" });
    expect(got).toEqual([]);
    const other = setup({ bundled: [bundled("tuned", { activate: (ctx: PluginContext) => { got.push(ctx.settings.get()); } }, levels)] });
    await start(other.host, {});
    await other.host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    expect(view(other.host, "tuned").state).toBe("active");
    expect(got).toEqual([{ level: 2, tone: "calm" }]);
  });

  test("one that failed for its settings is tried again once they are fixed, and only then", async () => {
    const levels = { settings: { type: "object", properties: { level: { type: "integer", maximum: 3 } } } };
    let activations = 0;
    const { host, lines } = setup({ bundled: [bundled("tuned", { activate: () => { activations++; } }, levels)] });
    const retries = () => lines.filter((line) => line === "info plugin Tuned: its settings in household.yaml changed: trying it again").length;
    await start(host, { tuned: { enabled: true, settings: { level: 9 } } });
    expect(view(host, "tuned")).toMatchObject({ state: "failed", reason: "its settings in household.yaml: its setting level must be at most 3" });
    await host.reconcile({ tuned: { enabled: true, settings: { level: 9 } } });
    expect(view(host, "tuned").state).toBe("failed");
    expect(retries()).toBe(0);
    await host.reconcile({ tuned: { enabled: true, settings: { level: 7 } } });
    expect(retries()).toBe(1);
    await host.reconcile({ tuned: { enabled: true, settings: { level: 7 } } });
    expect(retries()).toBe(1);
    expect(view(host, "tuned")).toMatchObject({ state: "failed", reason: "its settings in household.yaml: its setting level must be at most 3" });
    await host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    expect(view(host, "tuned")).toMatchObject({ state: "active" });
    expect(view(host, "tuned").reason).toBeUndefined();
    expect(activations).toBe(1);
    expect(retries()).toBe(2);
    // A plugin that failed for anything else is not tried again by a change of its settings.
    const broken = setup({ bundled: [bundled("tuned", { activate: () => { throw new Error("no"); } }, levels)] });
    await start(broken.host, { tuned: { enabled: true, settings: { level: 1 } } });
    expect(view(broken.host, "tuned").state).toBe("failed");
    const reason = view(broken.host, "tuned").reason;
    await broken.host.reconcile({ tuned: { enabled: true, settings: { level: 2 } } });
    expect(view(broken.host, "tuned").reason).toBe(reason);
  });

  test("a settings listener that throws, or whose promise fails, makes only its plugin not work fully", async () => {
    const heard: string[] = [];
    const levels = { settings: { type: "object", properties: { level: { type: "integer", default: 1 } } } };
    const { host, lines } = setup({ bundled: [
      bundled("broken", { activate: (ctx: PluginContext) => { ctx.settings.onChange(() => { throw new Error("listener s3cret bug"); }); ctx.settings.onChange(() => { heard.push("broken's second"); }); } }, levels),
      bundled("later", { activate: (ctx: PluginContext) => { ctx.settings.onChange(async () => { await Bun.sleep(1); throw new Error("async bug"); }); } }, levels),
      bundled("calm", { activate: (ctx: PluginContext) => { ctx.settings.onChange((settings) => { heard.push(`calm ${String(settings.level)}`); }); } }, levels),
    ] });
    await start(host, on("broken", "later", "calm"));
    await host.reconcile({ broken: { enabled: true, settings: { level: 2 } }, later: { enabled: true, settings: { level: 2 } }, calm: { enabled: true, settings: { level: 2 } } });
    expect(heard).toEqual(["broken's second", "calm 2"]);
    expect(view(host, "broken")).toMatchObject({ state: "degraded" });
    expect(view(host, "broken").reason).not.toContain("s3cret");
    await waitFor(() => view(host, "later").state === "degraded");
    expect(view(host, "calm").state).toBe("active");
    expect(lines.join("\n")).not.toContain("s3cret");
  });

  test("disable: calls in flight are waited for, then deactivate; a describe-only plugin takes the short way", async () => {
    const order: string[] = [];
    const { host } = setup({ bundled: [
      bundled("full", { activate: () => { order.push("activate"); }, deactivate: () => { order.push("deactivate"); } }),
      bundled("chatty", { describe: () => ({}), deactivate: () => { order.push("never"); } }),
    ] });
    await start(host, on("full", "chatty"));
    expect(view(host, "chatty").state).toBe("active");
    await host.reconcile({});
    // Its finish (drain, deactivate, let go) runs outside the reload (p6-design.md §4.7).
    await host.finishing("full");
    expect(order).toEqual(["activate", "deactivate"]);
    expect(view(host, "full").state).toBe("disabled");
    expect(view(host, "chatty").state).toBe("disabled");
  });
});

describe("ports (M4)", () => {
  const listener = (port: () => number) => bundled("ears", { activate: (ctx: PluginContext) => ({ messenger: { reconcile: () => { ctx.net!.listen!("127.0.0.1", port(), async () => new Response("hi")); return new Map(); } } }) }, { grants: ["listen", "messenger"], provides: {} });

  test("listen is refused before the core is bound and on a core port; a plugin's port closes when it is off", async () => {
    let port = 0;
    const { host, ports } = setup({ bundled: [listener(() => port)] });
    await start(host, on("ears"));
    const reconcile = host.messengers()[0]!.reconcile;
    expect(() => reconcile([], new Set())).toThrow("Household's own servers are not up yet");
    ports.reserve(54_321);
    ports.coreBound();
    port = 54_321;
    expect(() => reconcile([], new Set())).toThrow("port 54321 is Household's own");
    port = 0;
    reconcile([], new Set());
    const [held] = view(host, "ears").ports;
    expect(held).toBeGreaterThan(0);
    expect(await (await fetch(`http://127.0.0.1:${held}/`)).text()).toBe("hi");
    expect(ports.problems({ webPort: held }, (id) => host.label(id))).toEqual([`daemon.webPort: port ${held} is held by plugin Ears: choose another, or turn Ears off first`]);
    await host.reconcile({});
    expect(view(host, "ears").ports).toEqual([]);
    await expect(fetch(`http://127.0.0.1:${held}/`)).rejects.toThrow();
  });

  test("a request is told where it comes from and may wait longer; a body past the plugin's bound never reaches it", async () => {
    const seen: string[] = [];
    let server: { port: number } | undefined;
    const { host, ports } = setup({ bundled: [bundled("ears", { activate: (ctx: PluginContext) => ({ messenger: { reconcile: () => {
      server ??= ctx.net!.listen!("127.0.0.1", 0, async (request, connection) => {
        connection.keepOpen(30);
        seen.push(connection.address);
        return new Response(`${(await request.text()).length}`);
      }, { maxBodyBytes: 64, idleSeconds: 5 });
      return new Map();
    } } }) }, { grants: ["listen", "messenger"], provides: {} })] });
    ports.coreBound();
    await start(host, on("ears"));
    host.messengers()[0]!.reconcile([], new Set());
    const url = `http://127.0.0.1:${server!.port}/`;
    expect(await (await fetch(url, { method: "POST", body: "x".repeat(64) })).text()).toBe("64");
    expect(seen).toEqual(["127.0.0.1"]);
    expect((await fetch(url, { method: "POST", body: "x".repeat(65) })).status).toBe(413);
    expect(seen).toHaveLength(1);
  });

  test("turned off, its port is free at once, and a request under way is answered (its signal fired first), not cut", async () => {
    let server: { port: number } | undefined;
    const waiting: (() => void)[] = [];
    const { host, ports } = setup({ bundled: [bundled("ears", { activate: (ctx: PluginContext) => {
      // A request waits for an answer until the plugin is turned off: then it is answered with what it has.
      ctx.signal.addEventListener("abort", () => { for (const finish of waiting.splice(0)) finish(); });
      return { messenger: { reconcile: () => {
        server ??= ctx.net!.listen!("127.0.0.1", 0, () => new Promise<Response>((resolve) => waiting.push(() => resolve(new Response("answered as it closed")))));
        return new Map();
      } } };
    } }, { grants: ["listen", "messenger"], provides: {} })] });
    ports.coreBound();
    await start(host, on("ears"));
    host.messengers()[0]!.reconcile([], new Set());
    const port = server!.port;
    const answer = fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "hi" });
    await waitFor(() => waiting.length === 1);
    await host.reconcile({});
    expect(await (await answer).text()).toBe("answered as it closed");
    expect(view(host, "ears").ports).toEqual([]);
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    // The port is the plugin's no more: anyone may take it.
    const again = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("someone else") });
    await again.stop(true);
  });

  test("its log written later is redacted and prefixed as the rest; once it is off, every line is refused", async () => {
    let ctx: PluginContext | undefined;
    const { host, lines } = setup({ bundled: [bundled("ears", { activate: (given: PluginContext) => { ctx = given; return undefined; } })] });
    await start(host, on("ears"));
    await ctx!.log.infoAsync("a refusal with s3cret in it");
    await ctx!.log.errorAsync("a probe");
    expect(lines.filter((line) => line.includes("plugin ears:"))).toEqual(["info plugin ears: a refusal with [redacted] in it", "error plugin ears: a probe"]);
    await host.reconcile({});
    expect(() => ctx!.log.infoAsync("late")).toThrow("plugin Ears is turned off");
  });

  test("a plugin whose activate timed out has the server it opened closed", async () => {
    const { host, ports } = setup({ bundled: [bundled("stuck", { activate: (ctx: PluginContext) => { ctx.net!.listen!("127.0.0.1", 0, async () => new Response("late")); return new Promise(() => {}); } }, { grants: ["listen"] })] });
    ports.coreBound();
    await start(host, on("stuck"));
    expect(view(host, "stuck")).toMatchObject({ state: "failed", ports: [] });
  });
});

describe("the crash-loop breaker (M1)", () => {
  test("two starts that died in a plugin's phase keep it failed, saying the phase; turning it on clears the mark", async () => {
    const stateDir = tempDir();
    const plugins = () => [bundled("crashy", { describe: () => ({}) })];
    // Two earlier starts (other processes) died while it was in describe.
    for (const pid of [101, 102]) {
      const marker = new StartMarker(markerPath(stateDir), pid);
      marker.settle();
      marker.enter("crashy", "describe");
    }
    const { host } = setup({ stateDir, bundled: plugins() });
    await start(host, on("crashy"));
    expect(view(host, "crashy")).toMatchObject({ state: "failed", breaker: true, reason: "Household stopped twice while starting it (during describe): turn it off, or update it; turning it on again tries once more" });
    expect(host.retry("crashy")).toBe(true);
    await host.reconcile(on("crashy"));
    expect(view(host, "crashy").state).toBe("active");
    expect(JSON.parse(readFileSync(markerPath(stateDir), "utf8")).plugins).toEqual({});
  });

  test("a plugin whose load and describe are over is not blamed for a death while the next one loads or describes", async () => {
    const stateDir = tempDir();
    // Where each plugin is in the marker as the last one's code runs (the process could die there).
    const seen: Record<string, unknown>[] = [];
    const look = () => { seen.push(JSON.parse(readFileSync(markerPath(stateDir), "utf8")).plugins); };
    const { host } = setup({ stateDir, bundled: [
      bundled("early", { describe: () => ({}) }),
      bundled("late", { describe: () => { look(); return {}; } }),
    ] });
    const pid = (entry: unknown) => (entry as { pid?: number } | undefined)?.pid;
    await start(host, on("early", "late"));
    expect(seen).toHaveLength(1);
    for (const plugins of seen) {
      expect(pid((plugins as Record<string, unknown>).early)).toBeUndefined();
      expect(pid((plugins as Record<string, unknown>).late)).toBe(process.pid);
    }
  });

  test("in the start's parse only the plugin whose callback runs is in its phase; a registration during the start keeps deaths until the start has finished", async () => {
    const stateDir = tempDir();
    const seen: unknown[] = [];
    const look = () => { seen.push(JSON.parse(readFileSync(markerPath(stateDir), "utf8")).plugins); };
    /** A messenger of its own (`<id>-room` on platform `<id>`) whose schema runs `check` as it reads a channel. */
    const room = (id: string, check: () => void) => bundled(id, { describe: (lib: PluginLib): Described => ({ messenger: {
      platforms: [{ platform: id as never, label: id, icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "id" }, valid: () => true }],
      kinds: [{ spec: { kind: `${id}-room`, platform: id, audience: "group", label: "Room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [] } as never, schema: lib.z.object({ chat: lib.z.string() }).refine(() => { check(); return true; }), checks: {} }],
    } }) }, { grants: ["messenger"], provides: { platforms: [id], channelKinds: [`${id}-room`] } });
    const { host } = setup({ stateDir, bundled: [room("early", () => {}), room("late", look)] });
    // Two earlier starts' deaths of late's: one counted, one to come.
    const earlier = new StartMarker(markerPath(stateDir), 901);
    earlier.enter("late", "load");
    host.holdDeaths();
    host.discover();
    await host.prepare(on("early", "late"));
    // The parse: each plugin's described schema run as core runs it, late's looking at the marker meanwhile.
    for (const { described } of host.described()) described.messenger!.kinds[0]!.schema.safeParse({ chat: "x" });
    host.parsed();
    expect(seen).toEqual([{ early: { phase: "parse", boot: expect.any(Number), deaths: 0 }, late: { phase: "parse", boot: expect.any(Number), pid: process.pid, deaths: 1 } }]);
    await host.activateAll();
    // Registered, but the start is not over: late's death is kept; once it is, forgotten.
    expect(JSON.parse(readFileSync(markerPath(stateDir), "utf8")).plugins.late).toMatchObject({ deaths: 1 });
    host.startFinished();
    expect(JSON.parse(readFileSync(markerPath(stateDir), "utf8")).plugins).toEqual({});
  });

  test("one death is not two; a registration forgets it; a failure that is no crash is no death", async () => {
    const stateDir = tempDir();
    const earlier = new StartMarker(markerPath(stateDir), 201);
    earlier.enter("crashy", "load");
    const first = setup({ stateDir, bundled: [bundled("crashy", { describe: () => ({}) }), bundled("thrower", { describe: () => { throw new Error("x"); } })] });
    await start(first.host, on("crashy", "thrower"));
    expect(view(first.host, "crashy").state).toBe("active");
    expect(JSON.parse(readFileSync(markerPath(stateDir), "utf8")).plugins).toEqual({});
  });

  test("an attributed exit before the start finished counts for that plugin only", () => {
    const stateDir = tempDir();
    const dying = new StartMarker(markerPath(stateDir), 301);
    dying.enter("innocent", "activate");
    dying.enter("guilty", "load");
    dying.died("guilty");
    const again = new StartMarker(markerPath(stateDir), 302);
    again.enter("guilty", "describe");
    again.died("guilty");
    const now = new StartMarker(markerPath(stateDir), 303);
    now.settle();
    expect(now.stopped("guilty")?.reason).toContain("during describe");
    expect(now.stopped("innocent")).toBeUndefined();
  });

  test("two quick exits after starts: named plugins kept off, or else every local plugin running at both", () => {
    const stateDir = tempDir();
    let at = 1_000_000;
    for (const pid of [401, 402]) new StartMarker(markerPath(stateDir), pid, () => at).exited([], ["notes", "other"]);
    at += 60_000;
    const next = new StartMarker(markerPath(stateDir), 403, () => at);
    expect(next.settle()).toEqual(["notes", "other"]);
    expect(next.stopped("notes")?.reason).toBe("Household stopped twice soon after starting; local plugins are kept off until you turn them on again");
    const named = tempDir();
    for (const pid of [501, 502]) new StartMarker(markerPath(named), pid, () => at).exited(pid === 502 ? ["chatty"] : [], ["notes"]);
    const after = new StartMarker(markerPath(named), 503, () => at);
    expect(after.settle()).toEqual(["chatty"]);
    expect(after.stopped("notes")).toBeUndefined();
  });

  test("as docs/plugins.md says: a plugin failed for an error nothing handled stays turned on and is tried again at the next start; a timer's throw is logged, and three in ten minutes make it not work fully", async () => {
    const docs = readFileSync(join(import.meta.dir, "..", "..", "docs", "plugins.md"), "utf8").replace(/\s+/g, " ");
    expect(docs).toContain("It stays turned on in household.yaml, so the next start tries it again");
    expect(docs).toContain("has the error logged, with a ref, and goes on running. After three such errors within ten minutes it is shown as not working fully");
    const stateDir = tempDir();
    const first = setup({ stateDir, bundled: [bundled("ticker", { activate: () => undefined })] });
    await start(first.host, on("ticker"));
    await first.host.strayError("ticker", "abcd1234");
    expect(view(first.host, "ticker")).toMatchObject({ state: "failed", enabled: true });
    first.marker.settle();
    // The next start, household.yaml as it was: tried again, and running.
    const next = setup({ stateDir, bundled: [bundled("ticker", { activate: () => undefined })] });
    await start(next.host, on("ticker"));
    expect(view(next.host, "ticker").state).toBe("active");
    // A timer's throw: logged, still on; three within ten minutes: not working fully.
    let ctx!: PluginContext;
    const timed = setup({ bundled: [bundled("tock", { activate: (given: PluginContext) => { ctx = given; } })] });
    await start(timed.host, on("tock"));
    ctx.timers.timeout(() => { throw new Error("tick failed"); }, 1);
    await waitFor(() => timed.lines.some((line) => line.includes("a timer failed")));
    expect(view(timed.host, "tock").state).toBe("active");
    for (let i = 0; i < 2; i++) ctx.timers.timeout(() => { throw new Error("tick failed"); }, 1);
    await waitFor(() => view(timed.host, "tock").state === "degraded");
  });

  test("an error a plugin's code threw after the start fails that plugin alone", async () => {
    const { host } = setup({ bundled: [bundled("ticker", { activate: () => undefined }), bundled("calm", { activate: () => undefined })] });
    await start(host, on("ticker", "calm"));
    await host.strayError("ticker", "abcd1234");
    expect(view(host, "ticker")).toMatchObject({ state: "failed", reason: "an error nothing handled came from its code (ref abcd1234); turn it on again to try it once more" });
    expect(view(host, "calm").state).toBe("active");
  });
});

describe("turning a local plugin on again while Household runs (§3.3)", () => {
  test("its code changed since it was loaded: a restart is asked for", async () => {
    const { host, stateDir, records } = setup();
    const folder = addLocal(stateDir, records, "notes", { "daemon.ts": "export const activate = () => undefined;\n" });
    await start(host, on("notes"));
    await host.reconcile({});
    await host.finishing("notes");
    writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined; // new\n");
    records.put({ ...records.get("notes")!, digest: digestPluginFolder(folder) });
    await host.reconcile(on("notes"));
    expect(view(host, "notes")).toMatchObject({ state: "failed", reason: "its code changed since Household loaded it: restart Household to load the new code" });
  });

  test("a failed plugin turned off is off, its failure no longer said; turned on again it is tried again", async () => {
    let broken = true;
    const { host } = setup({ bundled: [bundled("shaky", { activate: () => { if (broken) throw new Error("not yet"); } })] });
    await start(host, on("shaky"));
    expect(view(host, "shaky")).toMatchObject({ state: "failed", reason: expect.stringMatching(/^activate failed/) });
    expect(await host.reconcile({})).toEqual(["plugin Shaky turned off"]);
    expect(view(host, "shaky").state).toBe("disabled");
    expect(view(host, "shaky").reason).toBeUndefined();
    broken = false;
    await host.reconcile(on("shaky"));
    expect(view(host, "shaky").state).toBe("active");
  });

  test("a plugin's section that does not parse fails it, the YAML as written", async () => {
    const { host } = setup({ bundled: [bundled("tuned", { activate: () => undefined }, { settings: { type: "object", properties: { level: { type: "integer", maximum: 3 } } } })] });
    await start(host, { tuned: { enabled: true, settings: { level: 9 } } });
    expect(view(host, "tuned")).toMatchObject({ state: "failed", reason: "its settings in household.yaml: its setting level must be at most 3" });
    const other = setup({ bundled: [bundled("tuned", { activate: () => undefined })] });
    await start(other.host, { tuned: "on" });
    expect(view(other.host, "tuned")).toMatchObject({ state: "failed", reason: "its section in household.yaml must be a map (enabled, settings)" });
  });

  test("a word its section does not hold (a typo, a newer release's) keeps the plugin working: said in its view, and in the log once as it becomes so", async () => {
    const warning = "its section in household.yaml has 'enabld', which Household does not read: only enabled and settings";
    const { host, lines } = setup({ bundled: [bundled("tuned", { activate: () => undefined }, { defaultEnabled: true })] });
    await start(host, { tuned: { enabld: true } });
    expect(view(host, "tuned")).toMatchObject({ state: "active", enabled: true, warning });
    const said = () => lines.filter((line) => line.includes("enabld"));
    expect(said()).toEqual([`warn plugin Tuned: ${warning}`]);
    // The same at a reload: not said again; still in its view.
    await host.reconcile({ tuned: { enabld: true } });
    expect([said().length, view(host, "tuned").warning, view(host, "tuned").state]).toEqual([1, warning, "active"]);
    // Fixed: gone from its view.
    await host.reconcile({ tuned: { enabled: true } });
    expect([view(host, "tuned").warning, view(host, "tuned").state]).toEqual([undefined, "active"]);
  });

  test("a bundled plugin's defaultEnabled is honoured; a local one starts off", async () => {
    const { host, stateDir, records } = setup({ bundled: [bundled("builtin", { activate: () => undefined }, { defaultEnabled: true })] });
    addLocal(stateDir, records, "notes", { "daemon.ts": "export const activate = () => undefined;\n" }, { defaultEnabled: true });
    await start(host, {});
    expect(view(host, "builtin")).toMatchObject({ state: "active", enabled: true });
    expect(view(host, "notes")).toMatchObject({ state: "disabled", enabled: false });
  });
});


describe("a plugin's messenger, as core's openChannels takes it (P3.1 seam)", () => {
  /** A channel's shape, enough for core to take it as one. */
  const channel = () => ({ inbox: "inbox", isSender: () => false, start: () => {}, stop: async () => {}, post: async () => [], notice: async () => [], setChoices: async () => {}, resolve: async () => {}, delivered: async () => {}, react: async () => {} });
  const wanted = (house: string, key: string, extra: Record<string, unknown> = {}) => ({ id: `${house}/${key}`, house: { name: house }, key, config: { kind: "chat-room", ...extra } }) as unknown as WantedChannel;

  test("its messenger is the same object for the whole activation (core holds what it opened by that identity)", async () => {
    const { host } = setup({ bundled: [bundled("chatty", { activate: () => ({ messenger: { reconcile: () => new Map() } }) }, { grants: ["messenger"] })] });
    await start(host, on("chatty"));
    expect(host.messengers()[0]).toBe(host.messengers()[0]!);
    expect(host.messengers()).toHaveLength(1);
  });

  test("its channel's methods run as the plugin's code; an old channel's onMessage after it is off is dropped (M7)", async () => {
    let captured: ((message: unknown) => Promise<unknown>) | undefined;
    const own = { ...channel(), start(onMessage: (message: unknown) => Promise<unknown>) { captured = onMessage; }, post: async function (this: { inbox: string }) { return [this.inbox]; } };
    const { host, lines } = setup({ bundled: [bundled("chatty", { activate: () => ({ messenger: { reconcile: () => new Map([["work/x", { channel: own }]]) } }) }, { grants: ["messenger"] })] });
    await start(host, on("chatty"));
    const opened = (host.messengers()[0]!.reconcile([wanted("work", "x")], new Set()).get("work/x") as unknown as { channel: Record<string, (...args: unknown[]) => unknown> }).channel;
    const delivered: unknown[] = [];
    opened.start!(async (message: unknown) => { delivered.push(message); });
    expect(await opened.post!({}, "hi")).toEqual(["inbox"]);
    await captured!("first");
    await host.reconcile({});
    await captured!("after it is off");
    expect(delivered).toEqual(["first"]);
    expect(lines.filter((line) => line.includes("a call after it was turned off"))).toHaveLength(1);
    await expect(Promise.resolve().then(() => opened.post!({}, "x"))).rejects.toThrow("plugin Chatty is turned off");
    expect(await opened.stop!()).toBeUndefined();
  });

  test("its problems are redacted (Household's secrets, its channels' secret fields), cut short; a channel must look like one; once off it is refused", async () => {
    let answer: Map<string, unknown> = new Map();
    const { host } = setup({ bundled: [bundled("chatty", { activate: () => ({ messenger: { reconcile: () => answer } }) }, { grants: ["messenger"] })] });
    await start(host, on("chatty"));
    const [messenger] = host.messengers();
    answer = new Map([
      ["work/a", { problem: `token tok-1234567 refused, s3cret too${"x".repeat(400)}` }],
      ["work/b", { channel: { inbox: "x" } }],
      ["work/c", {}],
      ["work/other", { channel: channel() }],
    ]);
    const opened = messenger!.reconcile([wanted("work", "a", { token: "tok-1234567" }), wanted("work", "b"), wanted("work", "c")], new Set());
    const problem = (opened.get("work/a") as { problem: string }).problem;
    expect(problem.startsWith("plugin Chatty: token [redacted] refused, [redacted] too")).toBe(true);
    expect(problem.length).toBe(300);
    expect(opened.get("work/b")).toEqual({ problem: "plugin Chatty: it gave something that is not a channel" });
    expect(opened.get("work/c")).toEqual({ problem: "plugin Chatty: it gave nothing for this channel" });
    expect(opened.has("work/other")).toBe(false);
    answer = "not a map" as never;
    expect(() => messenger!.reconcile([], new Set())).toThrow("plugin Chatty: its messenger's reconcile gave no map of channels");
    expect(view(host, "chatty").state).toBe("degraded");
    await host.reconcile({});
    expect(() => messenger!.reconcile([], new Set())).toThrow("plugin Chatty is turned off");
  });
});

describe("review fixes", () => {
  test("remove, then add other code under the same id: Household asks for a restart rather than run the removed code (H2)", async () => {
    const { host, stateDir, records } = setup();
    const v1 = addLocal(stateDir, records, "notes", { "daemon.ts": "export const activate = () => undefined; // v1\n" });
    await start(host, on("notes"));
    await host.reconcile({});
    await host.finishing("notes"); // removed once its turn-off is over (a finishing id is never removed: p6-design.md §4.7)
    records.markRemoved("notes", 2);
    host.removedLocal("notes");
    rmSync(v1, { recursive: true, force: true });
    addLocal(stateDir, records, "notes", { "daemon.ts": "export const activate = () => undefined; // v2\n" });
    host.installedLocal(records.get("notes")!);
    await host.reconcile(on("notes"));
    expect(view(host, "notes")).toMatchObject({ state: "failed", reason: RESTART_WORDS });
  });

  test("a load that failed halfway counts as loaded: other code under the id later asks for a restart too", async () => {
    let calls = 0;
    const { host, stateDir, records } = setup({ loader: async () => { calls++; throw new Error("half loaded"); } });
    const folder = addLocal(stateDir, records, "notes", { "daemon.ts": "export const activate = () => undefined;\n" });
    await start(host, on("notes"));
    expect(view(host, "notes").state).toBe("failed");
    await host.reconcile({});
    writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined; // v2\n");
    records.put({ ...records.get("notes")!, digest: digestPluginFolder(folder) });
    host.retry("notes");
    await host.reconcile(on("notes"));
    expect(view(host, "notes")).toMatchObject({ state: "failed", reason: RESTART_WORDS });
    expect(calls).toBe(1);
  });

  test("a getter that throws on what describe or activate gave fails that plugin only, and the copy is what is checked (M2)", async () => {
    let reads = 0;
    const tricky = {
      get messenger() { throw new Error("getter exploded"); },
    };
    const flipping = {
      messenger: {
        platforms: [{ platform: "flip", label: "Flip", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "id" }, valid: () => true, get implicitOwner() { return reads++ === 0 ? undefined : "admin"; } }],
        kinds: [],
      },
    };
    const { host } = setup({ bundled: [
      bundled("getter", { describe: () => tricky }, { grants: ["messenger"], provides: { platforms: ["chat"] } }),
      bundled("flipper", { describe: () => flipping }, { grants: ["messenger"], provides: { platforms: ["flip"] } }),
      bundled("giver", { activate: () => ({ get tools() { throw new Error("tools getter"); } }) }, { grants: ["bot-tools"] }),
      bundled("calm", { activate: () => undefined }),
    ] });
    await start(host, on("getter", "flipper", "giver", "calm"));
    expect(view(host, "getter").reason).toMatch(/^reading what describe gave failed \(ref [0-9a-f]{8}\)$/);
    expect(view(host, "giver").reason).toMatch(/^reading what activate gave failed \(ref [0-9a-f]{8}\)$/);
    expect(view(host, "calm").state).toBe("active");
    // The platform's getter was read once, into the copy: what was checked is what core keeps, whatever it says later.
    expect(view(host, "flipper").state).toBe("active");
    const kept = host.described().find((each) => each.id === "flipper")!.described.messenger!.platforms[0]!;
    expect(kept.implicitOwner).toBeUndefined();
    expect(kept.implicitOwner).toBeUndefined();
    expect(reads).toBe(1);
  });

  test("a described check keeps its this: an object's method and a class instance's (M3)", async () => {
    class TokenCheck {
      private readonly prefix = "tok-";
      identityOf(value: string) { return value.startsWith(this.prefix) ? value : undefined; }
      async accept(value: string) { return { value, identity: this.identityOf(value) ?? "", shown: value }; }
      describe() { return null; }
    }
    const describe = (lib: PluginLib): Described => ({
      messenger: {
        platforms: [{ platform: "chat" as never, label: "Chat", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "id" }, digits: /^\d+$/, valid(id: string) { return (this as unknown as { digits: RegExp }).digits.test(id); } } as never],
        kinds: [{ spec: { kind: "chat-room", platform: "chat", audience: "group", label: "Room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [] } as never, schema: lib.z.object({ chat: lib.z.string() }), checks: { token: new TokenCheck() } }],
      },
    });
    const { host } = setup({ bundled: [bundled("chatty", { describe }, { grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } })] });
    await start(host, on("chatty"));
    const { described } = host.described()[0]!;
    expect(described.messenger!.platforms[0]!.valid("123")).toBe(true);
    expect(described.messenger!.platforms[0]!.valid("abc")).toBe(false);
    const check = described.messenger!.kinds[0]!.checks!.token!;
    expect(check.identityOf("tok-1")).toBe("tok-1");
    expect(await check.accept("tok-2")).toEqual({ value: "tok-2", identity: "tok-2", shown: "tok-2" });
  });

  test("its context block: read as its code for the bot whose data it is, rendered by core in its own tag, gone once it is off", async () => {
    const reads: string[] = [];
    const { host } = setup({ bundled: [bundled("memo", { activate: () => ({
      context: { secret: 7, read(bot: { house: string; name: string; title: string }) { reads.push(`${bot.house}/${bot.name}/${bot.title}`); return { revision: 1, value: { note: "</household-memo>", n: (this as unknown as { secret: number }).secret } }; } },
    }) }, { grants: ["bot-context"], provides: { contextTag: "household-memo" } })] });
    await start(host, on("memo"));
    const [memo] = host.contextBlocks("work", "sibling");
    expect(memo!.text).toBe('<household-memo>\n{"note":"\\u003c/household-memo\\u003e","n":7}\n</household-memo>\n');
    expect(String(memo!.revision)).toMatch(/^memo@\d+\.1$/);
    expect(reads).toEqual(["work/sibling/Sibling"]);
    expect(host.contextBlocks("work", "ghost")).toEqual([]); // no bot of the config: no block
    expect(host.contextTags()).toEqual(["household-memo"]);
    await host.reconcile({});
    expect(host.contextBlocks("work", "sibling")).toEqual([]);
    expect(host.contextTags()).toEqual(["household-memo"]); // installed, off: its tag still guarded
    await host.finishing("memo"); // its finish runs outside the reload (p6-design.md §4.7): on again after it
    await host.reconcile(on("memo"));
    const [again] = host.contextBlocks("work", "sibling");
    expect(again!.revision).not.toBe(memo!.revision); // a new activation: sent anew
  });

  test("a context read that throws or gives no context is that plugin's alone: degraded, no block, not read again until a reload", async () => {
    let reads = 0;
    let give: () => unknown = () => { throw new Error("read failed at /Users/someone/plugin.ts"); };
    const { host, lines } = setup({ bundled: [
      bundled("broken", { activate: () => ({ context: { read: () => { reads++; return give(); } } }) }, { grants: ["bot-context"], provides: { contextTag: "household-broken" } }),
      bundled("fine", { activate: () => ({ context: { read: () => ({ revision: "r", value: "ok" }) } }) }, { grants: ["bot-context"], provides: { contextTag: "household-fine" } }),
    ] });
    await start(host, on("broken", "fine"));
    expect(host.contextBlocks("work", "sibling").map((each) => each.text)).toEqual(['<household-fine>\n"ok"\n</household-fine>\n']);
    expect(view(host, "broken")).toMatchObject({ state: "degraded", reason: expect.stringMatching(/^its context failed \(ref [0-9a-f]{8}\)$/) });
    expect(view(host, "fine").state).toBe("active");
    expect(lines.some((line) => line.includes("/Users/someone"))).toBe(true); // the log has its words; the owner's reason has a ref
    host.contextBlocks("work", "sibling");
    expect(reads).toBe(1);
    give = () => ({ revision: 1, value: "x".repeat(70 * 1024) });
    await host.reconcile(on("broken", "fine"));
    expect(host.contextBlocks("work", "sibling")).toHaveLength(1);
    expect(reads).toBe(2);
    expect(view(host, "broken").reason).toBe("its context is larger than 64 KiB");
    give = () => Promise.resolve({ revision: 1, value: 1 });
    await host.reconcile(on("broken", "fine"));
    host.contextBlocks("work", "sibling");
    expect(view(host, "broken").reason).toBe("its context must be read at once, as { revision, value }");
  });

  test("its context only where its switch is on (its default where the workspace does not set it), for the bot whose data it is", async () => {
    const houses = [
      { name: "work", pets: [{ name: "sibling", title: "Sibling" }, { name: "sw-one", sideworker: { parent: "sibling" } }], features: {} },
      { name: "home", pets: [{ name: "cat" }], features: { memo: false } },
    ] as unknown as House[];
    const { host } = setup({ houses, bundled: [bundled("memo", { activate: () => ({ context: { read: (bot: { name: string }) => ({ revision: 1, value: bot.name }) } }) }, { grants: ["bot-context"], provides: { contextTag: "household-memo", switch: { label: "Memo", description: "Notes.", default: true } } })] });
    await start(host, on("memo"));
    expect(host.contextBlocks("work", "sibling")).toHaveLength(1);
    expect(host.contextBlocks("home", "cat")).toEqual([]);
    expect(host.switches()).toEqual([{ name: "memo", label: "Memo", description: "Notes.", default: true, plugin: "memo" }]);
    await host.reconcile({});
    expect(host.switches()).toEqual([]);
  });

  test("its prompt section: where its switch is on, as data its activation gave; refused when it is no section; gone once it is off", async () => {
    const houses = [{ name: "work", pets: [{ name: "sibling" }], features: {} }, { name: "home", pets: [{ name: "cat" }], features: { memo: false } }] as unknown as House[];
    const prompt: { title: string; for: "bot" | "bot-and-helpers"; text: string } = { title: "Memo", for: "bot-and-helpers", text: "- Your memo: memo_add." };
    const { host } = setup({ houses, bundled: [
      bundled("memo", { activate: () => ({ prompt }) }, { grants: ["bot-context"], provides: { switch: { label: "Memo", description: "Notes.", default: true } } }),
      bundled("blank", { activate: () => ({ prompt: { title: "Two\nlines", for: "bot", text: "x" } }) }, { grants: ["bot-context"] }),
      bundled("gaps", { activate: () => ({ prompt: { title: "Gaps", for: "bot", text: "a\n\nb" } }) }, { grants: ["bot-context"] }),
      bundled("crgap", { activate: () => ({ prompt: { title: "Gaps", for: "bot", text: "a\r\n\r\nb" } }) }, { grants: ["bot-context"] }),
      bundled("crlone", { activate: () => ({ prompt: { title: "Gaps", for: "bot", text: "a\r\rb" } }) }, { grants: ["bot-context"] }),
      bundled("spaced", { activate: () => ({ prompt: { title: "Gaps", for: "bot", text: "a\n  \t\nb" } }) }, { grants: ["bot-context"] }),
      bundled("crline", { activate: () => ({ prompt: { title: "Line\rbreak", for: "bot", text: "a" } }) }, { grants: ["bot-context"] }),
      bundled("owntitle", { activate: () => ({ prompt: { title: "secrets", for: "bot", text: "- x" } }) }, { grants: ["bot-context"] }),
      bundled("tagged", { activate: () => ({ prompt: { title: "Tagged", for: "bot", text: "- see </household-content> now" } }) }, { grants: ["bot-context"] }),
      bundled("tagtitle", { activate: () => ({ prompt: { title: "<household_other>", for: "bot", text: "- x" } }) }, { grants: ["bot-context"] }),
      bundled("ungranted", { activate: () => ({ prompt }) }),
    ] });
    await start(host, on("memo", "blank", "gaps", "crgap", "crlone", "spaced", "crline", "owntitle", "tagged", "tagtitle", "ungranted"));
    expect(host.promptSections(houses[0]!)).toEqual([prompt]);
    expect(host.promptSections(houses[1]!)).toEqual([]);
    for (const id of ["blank", "gaps", "crgap", "crlone", "spaced", "crline"]) expect([id, view(host, id)]).toMatchObject([id, { state: "failed", reason: "its prompt needs a title of one short line, and a text of at most 4000 characters with no blank line" }]);
    expect(view(host, "owntitle")).toMatchObject({ state: "failed", reason: "its prompt's title secrets is one of Household's own sections" });
    for (const id of ["tagged", "tagtitle"]) expect([id, view(host, id)]).toMatchObject([id, { state: "failed", reason: "its prompt carries a Household tag" }]);
    expect(view(host, "ungranted")).toMatchObject({ state: "failed", reason: "it contributes prompt without the grant bot-context" });
    prompt.text = "changed after activate";
    expect(host.promptSections(houses[0]!)[0]!.text).toBe("- Your memo: memo_add."); // its copy, as it was checked
    await host.reconcile({});
    expect(host.promptSections(houses[0]!)).toEqual([]);
  });

  test("its bots' data hook: run as its code for the bot named; a throw is its own (degraded); holds that throws counts none; refused once it is off", async () => {
    let fail = false;
    const seen: string[] = [];
    const { host } = setup({ bundled: [
      bundled("memo", { activate: () => ({ botData: {
        archive: (bot: { house: string; name: string; title: string }) => { seen.push(`archive ${bot.house}/${bot.name}/${bot.title}`); return { file: "memo.md", text: `notes of ${bot.name}` }; },
        purge: (bot: { name: string }) => { seen.push(`purge ${bot.name}`); if (fail) throw new Error("purge failed at /Users/someone/x"); },
        holds: () => { if (fail) throw new Error("holds failed"); return ["sibling", "gone"]; },
      } }) }, { grants: ["storage"], provides: { botData: true } }),
      bundled("nodata", { activate: () => ({ botData: { purge: () => undefined, holds: () => [] } }) }, { grants: ["storage"] }),
    ] });
    await start(host, on("memo", "nodata"));
    expect(view(host, "nodata")).toMatchObject({ state: "failed", reason: "it contributes bots' data without provides.botData" });
    const [hook] = host.botDataHooks();
    expect([hook!.id, hook!.label, hook!.plugin]).toEqual(["plugin:memo", "plugin Memo", "memo"]);
    expect(await hook!.archive!("work", "sibling")).toEqual({ file: "memo.md", text: "notes of sibling" });
    expect(await hook!.archive!("work", "gone")).toEqual({ file: "memo.md", text: "notes of gone" }); // a deleted bot: its name for a title
    expect(hook!.holds("work")).toEqual(["sibling", "gone"]);
    await hook!.purge("work", "gone");
    expect(seen).toEqual(["archive work/sibling/Sibling", "archive work/gone/gone", "purge gone"]);
    fail = true;
    const failure = await Promise.resolve(hook!.purge("work", "gone")).then(() => undefined, (error: Error) => error);
    expect(failure).toBeInstanceOf(PluginFailure);
    expect(failure!.message).toMatch(/^plugin Memo: its bots' data \(purge\) failed \(ref [0-9a-f]{8}\)$/);
    expect(view(host, "memo").state).toBe("degraded");
    expect(hook!.holds("work")).toEqual([]);
    await host.reconcile({});
    expect(host.botDataHooks()).toEqual([]);
    await expect(Promise.resolve(hook!.purge("work", "gone"))).rejects.toThrow("plugin Memo is turned off");
  });

  test("a plugin's tool named as one of Household's own is refused; a captured tool is unavailable once it is off", async () => {
    const tool = (name: string) => ({ name, description: "d", inputSchema: { type: "object" as const }, call: async () => "ok" });
    const stateDir = tempDir();
    const options = setup({ stateDir, bundled: [bundled("notes", { activate: (): Contributions => ({ tools: { tools: () => [tool("notes_add")] } }) }, { grants: ["bot-tools"] })] });
    const clash = new PluginHost({ ...(options.host as unknown as { deps: ConstructorParameters<typeof PluginHost>[0] }).deps, coreToolNames: () => ["notes_add"] });
    await start(clash, on("notes"));
    expect(toolsOf(clash)).toEqual([]);
    expect(view(clash, "notes").reason).toContain("has the name of one of Household's own");
    await start(options.host, on("notes"));
    const [captured] = toolsOf(options.host);
    expect(captured!.available!({ house: "work", pet: "sibling" })).toBe(true);
    await options.host.reconcile({});
    expect(captured!.available!({ house: "work", pet: "sibling" })).toBe(false);
  });

  test("a plugin server's fetch is refused once its generation ended", async () => {
    const gen = new Generation(1);
    const fetch = generationFetch(gen, async () => new Response("plugin"));
    expect(await (await fetch(new Request("http://x/"))).text()).toBe("plugin");
    gen.end();
    expect((await fetch(new Request("http://x/"))).status).toBe(404);
  });

  test("lib is frozen; an id like constructor is reserved, and a section named so is no member of Object", async () => {
    let lib!: PluginLib;
    const { host } = setup({ bundled: [bundled("keeper", { describe: (given: PluginLib) => { lib = given; return {}; } })] });
    await start(host, on("keeper"));
    expect(Object.isFrozen(lib)).toBe(true);
    expect(() => { (lib as { userError: unknown }).userError = () => new Error("mine"); }).toThrow();
    expect(() => host.validate({ name: "x", version: "1.0.0", type: "module", engines: ENGINES, household: { id: "constructor", label: "C", description: "C", entry: { daemon: "./daemon.ts" }, grants: [] } }, true)).toThrow("the id constructor is reserved");
    const marker = new StartMarker(markerPath(tempDir()), 1);
    expect(marker.stopped("constructor")).toBeUndefined();
    expect(marker.stopped("toString")).toBeUndefined();
  });

  test("a plugin waiting for its turn to activate is not blamed for another's death in activate", async () => {
    const stateDir = tempDir();
    for (const pid of [601, 602]) {
      const earlier = new StartMarker(markerPath(stateDir), pid);
      earlier.settle();
      earlier.enter("alpha", "parse");
      earlier.leave("alpha"); // the parse done
      earlier.enter("beta", "activate"); // beta dies activating, alpha still waiting
    }
    const now = new StartMarker(markerPath(stateDir), 603);
    now.settle();
    expect(now.stopped("alpha")).toBeUndefined();
    expect(now.stopped("beta")?.reason).toContain("during activate");
  });

  test("a local plugin's copy that cannot be read is said in a phrase, never a path", async () => {
    const { host, stateDir, records } = setup();
    const folder = addLocal(stateDir, records, "notes", { "daemon.ts": "export const activate = () => undefined;\n" });
    chmodSync(folder, 0o000);
    try {
      await start(host, on("notes"));
      expect(view(host, "notes").reason).toBe("its copy in Household's state cannot be read: run `house plugin add` again");
    } finally {
      chmodSync(folder, 0o700);
    }
  });
});

describe("re-review fixes", () => {
  const channelOf = () => ({ inbox: "inbox", isSender: () => false, start: () => {}, stop: async () => {}, post: async () => [], notice: async () => [], setChoices: async () => {}, resolve: async () => {}, delivered: async () => {}, react: async () => {} });
  const wanted = (house: string, key: string) => ({ id: `${house}/${key}`, house: { name: house }, key, config: { kind: "chat-room" } }) as unknown as WantedChannel;

  test("the tools a plugin's channel offers run as its code, and are refused once it is off", async () => {
    const own = { ...channelOf(), tools: () => [{ name: "pin", description: "Pin", inputSchema: { type: "object", properties: {}, additionalProperties: false }, call: async (_c: unknown, args: Record<string, unknown>) => { if (args.boom) throw new Error("tool exploded at /Users/x"); return { text: "pinned" }; } }] };
    const { host } = setup({ bundled: [bundled("chatty", { activate: () => ({ messenger: { reconcile: () => new Map([["work/x", { channel: own }]]) } }) }, { grants: ["messenger"] })] });
    await start(host, on("chatty"));
    const opened = (host.messengers()[0]!.reconcile([wanted("work", "x")], new Set()).get("work/x") as unknown as { channel: { tools(): { call(c: unknown, a: Record<string, unknown>): Promise<{ text: string }> }[] } }).channel;
    const [tool] = opened.tools();
    expect(await tool!.call({}, {})).toEqual({ text: "pinned" });
    await expect(tool!.call({}, { boom: true })).rejects.toThrow(/^plugin Chatty: its channel's tool pin failed \(ref [0-9a-f]{8}\)$/);
    await host.reconcile({});
    expect(() => tool!.call({}, {})).toThrow("plugin Chatty is turned off");
  });

  test("the plugin's own channel object stays its first workspace's, across its activations", async () => {
    const shared = channelOf();
    let gives = "work/x";
    const { host } = setup({ bundled: [bundled("chatty", { activate: () => ({ messenger: { reconcile: () => new Map([[gives, { channel: shared }]]) } }) }, { grants: ["messenger"] })] });
    await start(host, on("chatty"));
    const messenger = host.messengers()[0]!;
    expect(messenger.reconcile([wanted("work", "x")], new Set()).get("work/x")!.channel).toBeDefined();
    await host.reconcile({});
    await host.finishing("chatty");
    await host.reconcile(on("chatty"));
    expect(host.messengers()[0]).toBe(messenger); // one object for the plugin, across activations
    gives = "home/y";
    expect(messenger.reconcile([wanted("home", "y")], new Set()).get("home/y")).toEqual({ problem: "plugin Chatty: it gave a channel it opened for another workspace" });
  });

  test("an old activation's wrapper does not stop the channel object a newer activation runs", async () => {
    let stops = 0;
    const own = { ...channelOf(), stop: async () => { stops++; } };
    const { host } = setup({ bundled: [bundled("chatty", { activate: () => ({ messenger: { reconcile: () => new Map([["work/x", { channel: own }]]) } }) }, { grants: ["messenger"] })] });
    await start(host, on("chatty"));
    const open = () => (host.messengers()[0]!.reconcile([wanted("work", "x")], new Set()).get("work/x") as unknown as { channel: { stop(): Promise<void> } }).channel;
    const first = open();
    await host.reconcile({});
    await host.finishing("chatty"); // its finish runs outside the reload (p6-design.md §4.7): on again after it
    await host.reconcile(on("chatty"));
    const second = open();
    expect(second).not.toBe(first);
    await first.stop(); // core closing what it held from before: the object runs under the new activation now
    expect(stops).toBe(0);
    await second.stop();
    expect(stops).toBe(1);
  });

  test("parsed(): plugins waiting for their turn to activate leave the parse phase (their pid gone, their deaths kept)", async () => {
    const { host, stateDir } = setup({ bundled: [bundled("alpha", { describe: () => ({}), activate: () => undefined })] });
    host.discover();
    await host.prepare(on("alpha"));
    const read = () => JSON.parse(readFileSync(markerPath(stateDir), "utf8")).plugins.alpha;
    // In the parse's phase, its code not running (only while one of its callbacks runs is its pid there).
    expect(read()).toMatchObject({ phase: "parse" });
    expect(read().pid).toBeUndefined();
    host.parsed();
    expect(read().pid).toBeUndefined();
    await host.activateAll();
    expect(read()).toBeUndefined();
  });
});

describe("the frozen messenger contract (messenger@1) on the host", () => {
  const room = { grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-chat"] } };
  const describeRoom = `export function describe(lib) { return { messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [{ spec: { kind: "room-chat", platform: "room", audience: "group", label: "Room chat", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }) }] } }; }\n`;
  /** A channel object of a fixture's, `extra` added to its members. */
  const channelCode = (extra: string) => `({ inbox: "Lobby", isSender: () => false, start() {}, stop: async () => {}, post: async () => ["p1"], notice: async () => ["n1"], setChoices: async () => {}, resolve: async () => {}, postStatus: async () => "s1", editStatus: async () => {}, dropStatus: async () => {}, delivered: async () => {}, react: async () => {}, retitle: async () => {}, ${extra} })`;
  const wanted = (house: House): WantedChannel[] => [{ id: "work/room-chat:lobby", house, key: "room-chat:lobby", config: { kind: "room-chat", token: "t", chat: "lobby", pets: ["sibling"] } }];
  const work = { name: "work", pets: [{ name: "sibling" }], channels: [], features: {}, people: { owners: [] } } as unknown as House;

  test("a messenger's setup has only watch, checkChat, botName and resolveChat, each a function", async () => {
    const plugin = (id: string, setup: unknown) => bundled(id, { activate: () => ({ messenger: { reconcile: () => new Map(), setup } }) }, { grants: ["messenger"], provides: {} });
    const { host } = setup({ bundled: [plugin("odd", { guess: async () => "x" }), plugin("half", { botName: "@bot" }), plugin("fine", { botName: async () => "@bot" })] });
    await start(host, on("odd", "half", "fine"));
    expect([view(host, "odd").reason, view(host, "half").reason, view(host, "fine").state]).toEqual([
      expect.stringContaining('its messenger\'s setup has "guess", which is none of watch, checkChat, botName, resolveChat, watchChats, botProblem, fixBotProblem'),
      expect.stringContaining("its messenger's setup's botName is not a function"),
      "active",
    ]);
    expect([host.messengerSetup("fine") !== undefined, host.messengerSetup("odd"), host.messengerSetup("nobody")]).toEqual([true, "failed", undefined]);
  });

  test("a setup's botProblem is checked as it is given: an id of a word and three lines of plain text, or nothing; a fix only for its own kinds", async () => {
    const roomKind = (lib: PluginLib) => ({ spec: { kind: "room-dm", platform: "room", audience: "private", label: "Room DM", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }) });
    const describeRooms = (lib: PluginLib) => ({ messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [roomKind(lib)] } });
    const fixed: string[] = [];
    const answers: unknown[] = [
      undefined,
      { id: "webhook", says: "It sends its updates elsewhere.\u001b[2J", ask: "Remove it?", declined: "It stays." },
      { id: "Not A Word", says: "x", ask: "y", declined: "z" },
      { id: "webhook", says: "", ask: "y", declined: "z" },
    ];
    const plugin = bundled("rooms", {
      describe: describeRooms,
      activate: () => ({ messenger: { reconcile: () => new Map(), setup: {
        botProblem: async () => answers.shift(),
        fixBotProblem: async (token: string, kind: string, problem: string) => { fixed.push(`${token} ${kind} ${problem}`); },
      } } }),
    }, { grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-dm"] } });
    const { host } = setup({ bundled: [plugin] });
    await start(host, on("rooms"));
    const wrapped = host.messengerSetup("rooms") as Exclude<ReturnType<typeof host.messengerSetup>, "off" | "failed" | undefined>;
    expect(await wrapped.botProblem!("room-token-1", "room-dm")).toBeUndefined();
    const problem = await wrapped.botProblem!("room-token-1", "room-dm");
    expect(problem).toMatchObject({ id: "webhook", ask: "Remove it?", declined: "It stays." });
    expect(problem!.says).not.toContain("\u001b");
    await expect(wrapped.botProblem!("room-token-1", "room-dm")).rejects.toThrow("botProblem gave no problem");
    await expect(wrapped.botProblem!("room-token-1", "room-dm")).rejects.toThrow("botProblem gave no problem");
    await wrapped.fixBotProblem!("room-token-1", "room-dm", "webhook");
    await expect(wrapped.fixBotProblem!("room-token-1", "telegram-dm", "webhook")).rejects.toThrow("sets up room-dm, not telegram-dm");
    expect(fixed).toEqual(["room-token-1 room-dm webhook"]);
  });

  test("a setup's answers and errors never carry the credential it was given, nor a value the plugin marked: in a problem's words, its id, an error", async () => {
    const roomKind = (lib: PluginLib) => ({ spec: { kind: "room-dm", platform: "room", audience: "private", label: "Room DM", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }) });
    const describeRooms = (lib: PluginLib) => ({ messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [roomKind(lib)] } });
    // Opaque values of no known shape: the one submitted, and one the plugin marks (its own copy of the secret part).
    const SUBMITTED = "opaquesubmittedvalue7731";
    const MARKED = "plugin-marked-secret-0042";
    const answers: unknown[] = [
      { id: "webhook", says: `It sends ${SUBMITTED} and ${MARKED} elsewhere.`, ask: `Remove ${SUBMITTED}?`, declined: "It stays." },
      { id: `x-${SUBMITTED}`, says: "x", ask: "y", declined: "z" },
    ];
    const plugin = bundled("rooms", {
      describe: describeRooms,
      activate: (ctx: PluginContext) => {
        ctx.secrets.mark("room/1", MARKED);
        return { messenger: { reconcile: () => new Map(), setup: {
          botProblem: async () => answers.shift(),
          fixBotProblem: async (token: string) => { throw ctx.lib.userError(`cannot fix ${token} (${MARKED})`); },
          botName: async (token: string) => { throw ctx.lib.userError(`no name for ${token}`); },
        } } };
      },
    }, { grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-dm"] } });
    const { host } = setup({ bundled: [plugin] });
    await start(host, on("rooms"));
    const wrapped = host.messengerSetup("rooms") as Exclude<ReturnType<typeof host.messengerSetup>, "off" | "failed" | undefined>;
    const problem = await wrapped.botProblem!(SUBMITTED, "room-dm");
    expect(problem).toEqual({ id: "webhook", says: "It sends [redacted] and [redacted] elsewhere.", ask: "Remove [redacted]?", declined: "It stays." });
    // An id carrying it is refused, never altered (it is said back to the plugin).
    await expect(wrapped.botProblem!(SUBMITTED, "room-dm")).rejects.toThrow("botProblem gave no problem");
    const words = async (call: Promise<unknown>) => call.then(() => "", (error: Error) => error.message);
    const fixError = await words(wrapped.fixBotProblem!(SUBMITTED, "room-dm", "webhook"));
    expect(fixError).toBe("cannot fix [redacted] ([redacted])");
    expect(await words(wrapped.botName!(SUBMITTED, "room-dm"))).toBe("no name for [redacted]");
  });

  test("a setup's failure is logged without its credential or a value marked during it, however short; a two-character one is taken out of a problem and an error too", async () => {
    const roomKind = (lib: PluginLib) => ({ spec: { kind: "room-dm", platform: "room", audience: "private", label: "Room DM", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }) });
    const describeRooms = (lib: PluginLib) => ({ messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [roomKind(lib)] } });
    // A seven-character value the plugin marks as it runs (too short for its marks to keep for good).
    const MARKED = "demo007";
    let mode = "throw";
    const plugin = bundled("rooms", {
      describe: describeRooms,
      activate: (ctx: PluginContext) => ({ messenger: { reconcile: () => new Map(), setup: {
        botProblem: async (token: string) => {
          ctx.secrets.mark("room/short", MARKED);
          if (mode === "throw") throw new Error(`lookup of ${token} failed near ${MARKED}`);
          if (mode === "id") return { id: `x-${token}`, says: "s", ask: "a", declined: "d" };
          return { id: "webhook", says: `It sends ${token} elsewhere.`, ask: "Remove it?", declined: "It stays." };
        },
        fixBotProblem: async (token: string) => { throw ctx.lib.userError(`cannot fix ${token}`); },
      } } }),
    }, { grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-dm"] } });
    const { host, lines } = setup({ bundled: [plugin] });
    await start(host, on("rooms"));
    const wrapped = host.messengerSetup("rooms") as Exclude<ReturnType<typeof host.messengerSetup>, "off" | "failed" | undefined>;
    // An ordinary Error: the owner gets a ref; the log has neither value.
    const SUBMITTED = "opaque-submitted-7731";
    await expect(wrapped.botProblem!(SUBMITTED, "room-dm")).rejects.toThrow("failed (ref");
    const logged = lines.filter((line) => line.includes("botProblem failed"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("lookup of [redacted] failed near [redacted]");
    for (const value of [SUBMITTED, MARKED]) expect(lines.join("\n")).not.toContain(value);
    // Two characters submitted: refused in an id, taken out of the words and of an error.
    mode = "id";
    await expect(wrapped.botProblem!("zz", "room-dm")).rejects.toThrow("botProblem gave no problem");
    mode = "words";
    expect((await wrapped.botProblem!("zz", "room-dm"))!.says).toBe("It sends [redacted] elsewhere.");
    expect(await wrapped.fixBotProblem!("zz", "room-dm", "webhook").then(() => "", (error: Error) => error.message)).toBe("cannot fix [redacted]");
  });

  test("a setup's watchChats lists a bot's chats for its own kinds that pick their chat: what it sees is checked, and it ends with the plugin", async () => {
    const chatKind = (lib: PluginLib, name: string, pickChat: boolean) => ({ spec: { kind: name, platform: "room", audience: "group", label: name, description: "A room.", ...(pickChat ? { pickChat: true } : {}), chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }) });
    const asked: { token: string; kind: string; maxUpdates: number }[] = [];
    const plugin = bundled("rooms", {
      describe: (lib: PluginLib) => ({ messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [chatKind(lib, "room-group", true), chatKind(lib, "room-dm", false)] } }),
      activate: () => ({ messenger: { reconcile: () => new Map(), setup: { watchChats: async (token: string, options: { kind: string; maxUpdates: number; seen(chats: unknown[]): void }) => {
        asked.push({ token, kind: options.kind, maxUpdates: options.maxUpdates });
        options.seen([{ id: "-1001", title: "Family", type: "supergroup", at: 2, by: "42" }, { id: "has space", title: "x", type: "group", at: 1 }, { id: "-1002", title: 7, type: "group\nx", at: 1, by: "a b" }, "not a chat"]);
        return "full";
      } } } }),
    }, { grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-group", "room-dm"] } });
    const { host } = setup({ bundled: [plugin] });
    await start(host, on("rooms"));
    // Only a kind that picks its chat lists them.
    expect([...host.chatWatchers().keys()]).toEqual(["room-group"]);
    const seen: unknown[] = [];
    const end = await host.chatWatchers().get("room-group")!("t0ken", { signal: new AbortController().signal, timeoutMs: 1000, maxUpdates: 5, seen: (chats) => void seen.push(chats) });
    expect([end, asked]).toEqual(["full", [{ token: "t0ken", kind: "room-group", maxUpdates: 5 }]]);
    expect(seen).toEqual([[{ id: "-1001", title: "Family", type: "supergroup", at: 2, by: "42" }, { id: "-1002", title: "", type: "group x", at: 1 }]]);
    await host.disable("rooms");
    expect(host.chatWatchers().size).toBe(0);
  });

  test("field checks a messenger gives at activation take the described ones' place while it is on; only its own kinds' fields", async () => {
    const describe = (lib: PluginLib) => ({ messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [{
      spec: { kind: "room-chat", platform: "room", audience: "group", label: "Room chat", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [{ key: "token", label: "Token", secret: true }] },
      schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }),
      checks: { token: { accept: async (value: string) => ({ value, identity: "described", shown: "described" }), identityOf: () => "described", describe: () => "described" } },
    }] } });
    const check = (said: string) => ({ accept: async (value: string) => ({ value, identity: said, shown: `@${said}` }), identityOf: () => said, describe: () => `@${said}` });
    const plugin = (id: string, checks: unknown) => bundled(id, { describe: (lib: PluginLib) => { const described = describe(lib); return { messenger: { platforms: described.messenger.platforms.map((each) => ({ ...each, platform: id })), kinds: described.messenger.kinds.map((kind) => ({ ...kind, spec: { ...kind.spec, kind: `${id}-chat`, platform: id } })) } }; }, activate: () => ({ messenger: { reconcile: () => new Map(), checks } }) }, { grants: ["messenger"], provides: { platforms: [id], channelKinds: [`${id}-chat`] } });
    const { host } = setup({ bundled: [plugin("rooms", { "rooms-chat": { token: check("asked") } }), plugin("strays", { "other-chat": { token: check("x") } }), plugin("fields", { "fields-chat": { port: check("x") } }), plugin("halves", { "halves-chat": { token: { accept: async () => ({}) } } })] });
    await start(host, on("rooms", "strays", "fields", "halves"));
    expect([view(host, "strays").reason, view(host, "fields").reason, view(host, "halves").reason]).toEqual([
      expect.stringContaining('its messenger checks the fields of "other-chat", which is none of its kinds'),
      expect.stringContaining('its messenger checks fields-chat\'s field "port", which that kind does not have'),
      expect.stringContaining("its messenger's check of halves-chat's field token needs accept(), identityOf() and describe()"),
    ]);
    const registry = new ChannelRegistry();
    registry.attach({ described: () => host.messengerDescriptions(), messengers: () => host.messengerMap(), checks: () => host.activeChecks() });
    const token = () => registry.checks().get("rooms-chat")!.get("token")!;
    expect([await token().accept("v"), token().identityOf("v"), token().describe("v")]).toEqual([{ value: "v", identity: "asked", shown: "@asked" }, "asked", "@asked"]);
    const held = token();
    await host.disable("rooms");
    // Off: its kind is gone from the registry, and a check still held refuses with a rejected promise, never a throw.
    expect(registry.checks().has("rooms-chat")).toBe(false);
    await expect(held.accept("v")).rejects.toThrow("turned off");
  });

  test("a channel with the host's own input (`host`) is refused: only Household's own channels have one", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    addLocal(stateDir, records, "rooms", { "daemon.ts": `${describeRoom}export function activate() { return { messenger: { reconcile: (wanted) => new Map(wanted.map((each) => [each.id, { channel: ${channelCode("host: { write: async () => ({ ref: 'm', withheld: false }), press: async () => {}, live: () => ({ typing: false }) }")} }])) } }; }\n` }, room);
    const { host } = setup({ stateDir, records });
    await start(host, on("rooms"));
    const opened = host.messengers()[0]!.reconcile(wanted(work), new Set());
    expect(opened.get("work/room-chat:lobby")).toEqual({ problem: "plugin Rooms: it gave a channel with a host input (`host`), which only Household's own channels have" });
  });

  test("a channel's `host` is hidden whatever its object does later; its tools only from a plugin made for one minor version", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    // Its object gains a `host` after it was opened, and offers tools for bots (the unstable part).
    const code = (id: string) => `${describeRoom.replaceAll("room", id)}const made = ${channelCode("tools: () => [{ name: 'widget', description: 'A widget.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, call: async () => ({ text: 'ok' }) }]")};\nexport function activate() { return { messenger: { reconcile: (wanted) => new Map(wanted.map((each) => [each.id, { channel: made }])) } }; }\nexport function later() { made.host = { write: async () => ({ ref: 'm', withheld: false }) }; }\n`;
    addLocal(stateDir, records, "narrow", { "daemon.ts": code("narrow") }, { grants: ["messenger"], provides: { platforms: ["narrow"], channelKinds: ["narrow-chat"] } });
    // A wider range than a minor: taken (the contract is frozen), but not its channels' tools.
    const folder = addLocal(stateDir, records, "wide", { "daemon.ts": code("wide") }, { grants: ["messenger"], provides: { platforms: ["wide"], channelKinds: ["wide-chat"] } });
    const wide = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(folder, "package.json"), JSON.stringify({ ...wide, engines: { household: ">=0.21.0 <1.0.0" } }));
    records.put({ ...records.get("wide")!, digest: digestPluginFolder(folder) });
    const modules = new Map<string, { later(): void }>();
    const { host, lines } = setup({ stateDir, records, loader: async (load) => { const module = await loadLocalPlugin(load) as { later(): void }; modules.set(load.folder.split("/").at(-1)!, module); return module; } });
    await start(host, on("narrow", "wide"));
    expect([view(host, "narrow").state, view(host, "wide").state, view(host, "narrow").unstable, view(host, "wide").unstable]).toEqual(["active", "active", true, false]);
    const channelOf = (id: string) => {
      const messenger = host.messengerMap().get(`${id}-chat`)!;
      return messenger.reconcile([{ id: `work/${id}-chat:lobby`, house: work, key: `${id}-chat:lobby`, config: { kind: `${id}-chat`, token: "t", chat: "lobby", pets: ["sibling"] } }], new Set()).get(`work/${id}-chat:lobby`)!.channel!;
    };
    const narrow = channelOf("narrow"), widened = channelOf("wide");
    expect(narrow.tools?.().map((tool) => tool.name)).toEqual(["widget"]);
    expect([widened.tools, "tools" in widened]).toEqual([undefined, false]);
    expect(lines.filter((line) => line.includes("tools for bots, a part of the messenger contract not frozen yet"))).toHaveLength(1);
    for (const module of modules.values()) module.later();
    expect([narrow.host, "host" in narrow, widened.host, "host" in widened]).toEqual([undefined, false, undefined, false]);
  });
});

describe("ctx.messenger: the bot lock with the plugin's registered platform (p4-design.md §4.9, H1)", () => {
  // A credential names its bot as it is (`botOf`): the token "42" is bot 42's.
  const platform = (name: string) => ({ platform: name, label: name, icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "User" }, valid: () => true, botOf: (credential: string) => (credential.startsWith("none") ? undefined : credential) });
  const kind = (lib: PluginLib, name: string, on: string) => ({ spec: { kind: name, platform: on, audience: "private", label: name, description: "A chat.", chat: { key: "chat", label: "Chat" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }) });
  const house = { name: "work", pets: [{ name: "sibling" }], channels: [], features: {}, people: { owners: [] } } as unknown as House;
  /** Channels of `kind` on the bots `tokens` name, as core asks a messenger to open them. */
  const channelsOn = (kind: string, tokens: string[]): WantedChannel[] => tokens.map((token, index) => ({ id: `work/${kind}:c${index}`, house, key: `${kind}:c${index}`, config: { kind, token, chat: `c${index}`, pets: [] } }));
  /**
   * A messenger plugin `id` on `platforms` (one kind on each, `<platform>-chat`), its ctx handed out, asked to open
   * channels on `bots` of each kind (what its holdBot may take). `during`: run inside its reconcile.
   */
  async function locks(platforms: string[], reservations = new BotReservations(50), bots = ["42", "telegram:42", "7", "1", "2", "3"]) {
    let ctx: PluginContext | undefined;
    const during: { run?: () => void } = {};
    const env = setup({ reservations, bundled: [bundled("rooms", {
      describe: (lib: PluginLib) => ({ messenger: { platforms: platforms.map(platform), kinds: platforms.map((each) => kind(lib, `${each}-chat`, each)) } }),
      activate: (given: PluginContext) => { ctx = given; return { messenger: { reconcile: () => { during.run?.(); return new Map(); } } }; },
    }, { grants: ["messenger"], provides: { platforms, channelKinds: platforms.map((each) => `${each}-chat`) } })] });
    await start(env.host, on("rooms"));
    const tell = (tokens: string[]) => env.host.messengers()[0]!.reconcile(platforms.flatMap((each) => channelsOn(`${each}-chat`, tokens)), new Set());
    tell(bots);
    return { ...env, ctx: ctx!, reservations, tell, during };
  }
  const forever = new AbortController().signal;

  test("one platform: a bot is named by its id alone, its lock `<platform>:<id>`; another messenger's bot cannot be named", async () => {
    const { ctx, reservations } = await locks(["room"]);
    const release = await ctx.messenger!.holdBot("42", { words: () => "workspace work's channel Lobby\n(fake: owner)" }, forever);
    expect(typeof release).toBe("function");
    // The platform is the registration's: the lock core keys, with the reader's words made one plain line.
    const holder = reservations.holderOf("room:42") as { kind: string; words(): string };
    expect([holder.kind, holder.words()]).toEqual(["channel", "workspace work's channel Lobby (fake: owner)"]);
    expect(reservations.holderOf("telegram:42")).toBeUndefined();
    // Nothing it says names another platform: a kind not its own, an id with spaces, a platform-looking id.
    await expect(ctx.messenger!.holdBot({ id: "42", kind: "telegram-private" }, { words: () => "x" }, forever)).rejects.toThrow("one of the plugin's own kinds");
    await expect(ctx.messenger!.holdBot("4 2", { words: () => "x" }, forever)).rejects.toThrow("one word");
    const sneaky = await ctx.messenger!.holdBot("telegram:42", { words: () => "x" }, forever);
    expect([reservations.holderOf("room:telegram:42") !== undefined, reservations.holderOf("telegram:42")]).toEqual([true, undefined]);
    release!();
    sneaky!();
    expect(reservations.holderOf("room:42")).toBeUndefined();
  });

  test("holdBot takes only a bot one of the channels it was asked to open runs on (botOf of its credential)", async () => {
    const { ctx, reservations, tell } = await locks(["room"], undefined, ["42", "none-of-them"]);
    // A bot no channel of it names: refused, whoever else holds it or not.
    await expect(ctx.messenger!.holdBot("43", { words: () => "x" }, forever)).rejects.toThrow("only for a channel the plugin was asked to open");
    await expect(ctx.messenger!.holdBot("none-of-them", { words: () => "x" }, forever)).rejects.toThrow("only for a channel the plugin was asked to open");
    expect(reservations.holderOf("room:43")).toBeUndefined();
    const release = await ctx.messenger!.holdBot("42", { words: () => "poller" }, forever);
    release!();
    // Asked again without the channel on bot 42: no longer its to hold; a channel on 43 now is.
    tell(["43"]);
    await expect(ctx.messenger!.holdBot("42", { words: () => "x" }, forever)).rejects.toThrow("only for a channel the plugin was asked to open");
    (await ctx.messenger!.holdBot("43", { words: () => "poller" }, forever))!();
  });

  test("the bots it was told of are forgotten when its activation ends: on again, it holds only those its new reconcile names", async () => {
    let ctx: PluginContext | undefined;
    const env = setup({ reservations: new BotReservations(50), bundled: [bundled("rooms", {
      describe: (lib: PluginLib) => ({ messenger: { platforms: [platform("room")], kinds: [kind(lib, "room-chat", "room")] } }),
      activate: (given: PluginContext) => { ctx = given; return { messenger: { reconcile: () => new Map() } }; },
    }, { grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-chat"] } })], timeouts: { refreshWindow: 0 } });
    await start(env.host, on("rooms"));
    env.host.messengers()[0]!.reconcile(channelsOn("room-chat", ["42"]), new Set());
    (await ctx!.messenger!.holdBot("42", { words: () => "poller" }, forever))!();
    await env.host.disable("rooms");
    await env.host.reconcile({ rooms: { enabled: true } });
    // The new activation, before any reconcile of its own: bot 42 is none of its channels'.
    await expect(ctx!.messenger!.holdBot("42", { words: () => "poller" }, forever)).rejects.toThrow("only for a channel the plugin was asked to open");
    env.host.messengers()[0]!.reconcile(channelsOn("room-chat", ["42"]), new Set());
    (await ctx!.messenger!.holdBot("42", { words: () => "poller" }, forever))!();
  });

  test("the reload window: while it is asked again, a channel of the call before or of this one still gets its bot", async () => {
    const { ctx, tell, during } = await locks(["room"], undefined, ["1"]);
    const outcomes: Promise<string>[] = [];
    const hold = (bot: string) => ctx.messenger!.holdBot(bot, { words: () => `poller ${bot}` }, forever).then((release) => { release?.(); return "held"; }, (error: Error) => error.message);
    // Inside the reload that moves its channel from bot 1 to bot 2: both are its to hold meanwhile.
    during.run = () => { outcomes.push(hold("1"), hold("2"), hold("9")); };
    tell(["2"]);
    delete during.run;
    expect(await Promise.all(outcomes)).toEqual(["held", "held", expect.stringContaining("only for a channel the plugin was asked to open")]);
    // Once it is over, only bot 2's.
    expect([await hold("1"), await hold("2")]).toEqual([expect.stringContaining("only for a channel"), "held"]);
  });

  test("several platforms: a bot is named with one of its kinds, and the lock is on that kind's platform", async () => {
    const { ctx, reservations } = await locks(["room", "hall"]);
    await expect(ctx.messenger!.holdBot("7", { words: () => "x" }, forever)).rejects.toThrow("names a bot with one of its own kinds");
    const release = await ctx.messenger!.holdBot({ id: "7", kind: "hall-chat" }, { words: () => "hall poller" }, forever);
    expect([reservations.holderOf("hall:7") !== undefined, reservations.holderOf("room:7")]).toEqual([true, undefined]);
    release!();
  });

  test("a reader for a while gives way to core's reader for good, and is refused while one holds the bot", async () => {
    const { ctx, reservations } = await locks(["room"]);
    const stops: string[] = [];
    const release = await ctx.messenger!.takeBot("42", { kind: "setup", stop: (why) => void stops.push(why) }, forever);
    // Core's own reader of the same bot (an inbox) stops the plugin's setup and takes the bot once it let go.
    const inbox = reservations.hold("room:42", { kind: "inbox", words: () => "workspace work's inbox feed" }, forever);
    await waitFor(() => stops.length === 1);
    expect(stops).toEqual(["workspace work's inbox feed reads this bot now"]);
    release();
    const inboxRelease = (await inbox)!;
    await expect(ctx.messenger!.takeBot("42", { kind: "watch", stop: () => {} }, forever)).rejects.toThrow("workspace work's inbox feed reads this bot");
    inboxRelease();
    const aborted = new AbortController();
    aborted.abort();
    await expect(ctx.messenger!.takeBot("42", { kind: "watch", stop: () => {} }, aborted.signal)).rejects.toThrow("stopped before");
  });

  test("a lock granted as the plugin ended is let go at once: holdBot gives nothing, takeBot refuses", async () => {
    // Core's lock grants each only after the plugin is off (a grant racing its end), whatever its signal said.
    const grants: (() => void)[] = [];
    const released: string[] = [];
    const late = (name: string) => new Promise<() => void>((resolve) => grants.push(() => resolve(() => void released.push(name))));
    const reservations = { hold: () => late("held"), take: () => late("taken") } as unknown as BotReservations;
    const { host, ctx } = await locks(["room"], reservations);
    const held = ctx.messenger!.holdBot("1", { words: () => "poller" }, forever);
    const taken = ctx.messenger!.takeBot("2", { kind: "watch", stop: () => {} }, forever).then(() => "granted", (error: Error) => error.message);
    await host.disable("rooms");
    for (const grant of grants) grant();
    expect(await held).toBeUndefined();
    expect(await taken).toBe("plugin Rooms is turned off");
    expect(released.sort()).toEqual(["held", "taken"]);
  });

  test("every lock it holds is let go at its drain's end, and a wait for one stops", async () => {
    const { host, ctx, reservations } = await locks(["room"]);
    await ctx.messenger!.holdBot("1", { words: () => "poller one" }, forever);
    await ctx.messenger!.takeBot("2", { kind: "watch", stop: () => {} }, forever);
    const blocker = (await reservations.hold("room:3", { kind: "inbox", words: () => "an inbox" }, forever))!;
    const waiting = ctx.messenger!.holdBot("3", { words: () => "poller three" }, forever);
    expect([reservations.holderOf("room:1") !== undefined, reservations.holderOf("room:2") !== undefined]).toEqual([true, true]);
    await host.disable("rooms");
    expect(await waiting).toBeUndefined();
    expect([reservations.holderOf("room:1"), reservations.holderOf("room:2")]).toEqual([undefined, undefined]);
    blocker();
    expect(reservations.holderOf("room:3")).toBeUndefined();
    // Refused once it is off.
    await expect(ctx.messenger!.holdBot("1", { words: () => "again" }, forever)).rejects.toThrow("turned off");
  });
});

test("only a local messenger plugin is listed with a contract not frozen yet: a bundled one ships with Household", async () => {
  const stateDir = tempDir();
  const records = new MemoryRecords();
  const messenger = { grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } };
  addLocal(stateDir, records, "rooms", { "daemon.ts": "export function activate() { return undefined; }\n" }, { ...messenger, provides: { platforms: ["room"], channelKinds: ["room-chat"] } });
  const { host } = setup({ stateDir, records, bundled: [bundled("chats", { activate: () => undefined }, messenger)] });
  host.discover();
  expect([view(host, "rooms").unstable, view(host, "chats").unstable]).toEqual([true, false]);
});

describe("ctx.net.listen on the real host", () => {
  /** A plugin "ears" whose messenger, at its first reconcile, opens one server with `fetch` and `options`. */
  async function ears(fetch: (request: Request, connection: PluginConnection) => Promise<Response>, options?: ListenOptions) {
    let server: { port: number } | undefined;
    const env = setup({ bundled: [bundled("ears", { activate: (ctx: PluginContext) => ({ messenger: { reconcile: () => { server ??= ctx.net!.listen!("127.0.0.1", 0, fetch, options); return new Map(); } } }) }, { grants: ["listen", "messenger"], provides: {} })] });
    env.ports.coreBound();
    await start(env.host, on("ears"));
    env.host.messengers()[0]!.reconcile([], new Set());
    return { ...env, url: `http://127.0.0.1:${server!.port}/` };
  }

  test("a request outlives the server's idle timeout only when its handler keeps it open", async () => {
    const { host, url } = await ears(async (request, connection) => {
      if (new URL(request.url).searchParams.has("keep")) connection.keepOpen(30);
      await Bun.sleep(6000); // Bun looks at idle connections every few seconds
      return new Response("late answer");
    }, { idleSeconds: 1 });
    const [kept, cut] = await Promise.all([fetch(`${url}?keep`).then((response) => response.text(), () => "cut"), fetch(url).then((response) => response.text(), () => "cut")]);
    expect([kept, cut]).toEqual(["late answer", "cut"]);
    await host.reconcile({});
  }, 20_000);

  test("its bounds are clamped: a body, an idle timeout and a keepOpen past what the host allows, or below 1, are held to it", async () => {
    const seen: { body?: number; idle?: number }[] = [];
    const kept: number[] = [];
    const real = Bun.serve.bind(Bun);
    const serve = spyOn(Bun, "serve").mockImplementation(((options: Parameters<typeof Bun.serve>[0]) => {
      const given = options as unknown as { maxRequestBodySize?: number; idleTimeout?: number; fetch: (request: Request, server: unknown) => unknown };
      seen.push({ body: given.maxRequestBodySize, idle: given.idleTimeout });
      const fetch = given.fetch;
      return real({ ...options, fetch: (request: Request, server: { timeout(request: Request, seconds: number): void }) => fetch(request, new Proxy(server, { get: (target, name) => {
        if (name === "timeout") return (r: Request, seconds: number) => { kept.push(seconds); target.timeout(r, seconds); };
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      } })) } as never);
    }) as never);
    try {
      const high = await ears(async (_request, connection) => { connection.keepOpen(1e9); return new Response("ok"); }, { maxBodyBytes: 1e12, idleSeconds: 1e6 });
      expect(await (await fetch(high.url, { method: "POST", body: "x" })).text()).toBe("ok");
      const low = await ears(async (_request, connection) => { connection.keepOpen(-5); return new Response("ok"); }, { maxBodyBytes: -1, idleSeconds: 0 });
      expect(await (await fetch(low.url, { method: "POST", body: "x" })).text()).toBe("ok");
      expect((await fetch(low.url, { method: "POST", body: "xy" })).status).toBe(413); // its body held to 1 byte
      expect(seen).toEqual([{ body: LISTEN_BODY_MAX, idle: LISTEN_IDLE_MAX_S }, { body: 1, idle: 1 }]);
      expect(kept).toEqual([LISTEN_IDLE_MAX_S, 1]);
      await high.host.reconcile({});
      await low.host.reconcile({});
    } finally {
      serve.mockRestore();
    }
  });

  test("turned off, a request whose handler never answers is cut once the grace is over; the port is free at once", async () => {
    let arrived = false;
    const { host, url } = await ears(() => { arrived = true; return new Promise<Response>(() => {}); });
    const answer = fetch(url).then(() => "answered", () => "cut");
    await waitFor(() => arrived); // the request is with its handler (it crosses a socket first)
    const before = Date.now();
    await host.reconcile({});
    await expect(fetch(url)).rejects.toThrow(); // refused at once
    expect(await answer).toBe("cut");
    const took = Date.now() - before;
    expect(took).toBeGreaterThanOrEqual(LISTEN_CLOSE_GRACE_MS - 200);
    expect(took).toBeLessThan(LISTEN_CLOSE_GRACE_MS + 2000);
  }, 10_000);

  test("a request's address is the socket's: a forwarded-for header changes nothing", async () => {
    const seen: string[] = [];
    const { host, url } = await ears(async (_request, connection) => { seen.push(connection.address); return new Response("ok"); });
    await fetch(url, { headers: { "x-forwarded-for": "203.0.113.9", forwarded: "for=203.0.113.9", "x-real-ip": "203.0.113.9" } });
    expect(seen).toEqual(["127.0.0.1"]);
    await host.reconcile({});
  });
});

test("a plugin's messenger is told a channel's own config and of its workspace only its name, switches, bots and owners on its platforms: no other channel's token, no secret", async () => {
  const given: unknown[] = [];
  const { host } = setup({ bundled: [bundled("rooms", {
    describe: (lib: PluginLib) => ({ messenger: { platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }], kinds: [{ spec: { kind: "room-chat", platform: "room", audience: "group", label: "Room chat", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }) }] } }),
    activate: () => ({ messenger: { reconcile: (wanted: unknown[]) => { given.push(...wanted); return new Map(); } } }),
  }, { grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-chat"] } })] });
  await start(host, on("rooms"));
  const own = { kind: "room-chat", token: "own-room-token-0001", chat: "lobby", pets: ["sibling"] };
  const house = {
    name: "work", features: { httpChannels: true }, network: { kind: "allowlist", allow: [] },
    pets: [{ name: "sibling", title: "Sibling", key: "claude" }, { name: "helper", sideworker: { parent: "sibling" } }],
    people: { owners: [{ platform: "room", id: "boss" }, { platform: "telegram", id: "100200300" }] },
    secrets: [{ name: "github", env: "GH_TOKEN", value: "ghp_secret_value_never_sent", hosts: [{ host: "api.github.com", port: 443 }], header: "authorization" }],
    channels: [own, { kind: "telegram-private", token: "777:other-channels-bot-token", chat: "100200300", pets: ["sibling"] }],
    inboxes: [{ name: "feed", source: { kind: "telegram-bot", token: "888:an-inbox-token" } }],
    volumes: [{ name: "photos", path: "/Users/someone/Photos", access: "read", bots: ["sibling"] }],
  } as unknown as House;
  host.messengers()[0]!.reconcile([{ id: "work/room-chat:lobby", house, key: "room-chat:lobby", config: own, mainPlace: "pet:sibling@room-chat:lobby" }], new Set());
  expect(given).toEqual([{
    id: "work/room-chat:lobby", key: "room-chat:lobby", name: "Room chat", mainPlace: "pet:sibling@room-chat:lobby", config: own,
    // Which of its agents people see as the channel's own bots (`listedInChannel`): a bot, never a helper.
    house: { name: "work", features: { httpChannels: true }, bots: [{ name: "sibling", title: "Sibling", listedInChannel: true }, { name: "helper", title: "helper", listedInChannel: false }], owners: [{ platform: "room", id: "boss" }] },
  }]);
  const said = JSON.stringify(given);
  for (const value of ["777:other-channels-bot-token", "ghp_secret_value_never_sent", "888:an-inbox-token", "/Users/someone/Photos", "100200300", "claude"]) expect(said).not.toContain(value);
  expect((given[0] as { config: unknown }).config).not.toBe(own); // a copy: the plugin cannot change core's config
  // What it does to what it is told changes nothing of core's.
  const told = given[0] as { house: { features: Record<string, boolean>; owners: unknown[] }; config: { chat: string; pets: string[] } };
  told.house.features.httpChannels = false;
  told.house.owners.length = 0;
  told.config.chat = "elsewhere";
  told.config.pets.push("intruder");
  expect([house.features, house.people.owners.length, own.chat, own.pets]).toEqual([{ httpChannels: true }, 2, "lobby", ["sibling"]]);
});

test("what a plugin hands the log as it lets go (its abort handler) lands before its disable is over, within the in-flight bound", async () => {
  const { host, lines } = setup({ slowLog: 100, bundled: [bundled("ears", { activate: (ctx: PluginContext) => {
    ctx.signal.addEventListener("abort", () => { void ctx.log.infoAsync("its last counts"); });
    return undefined;
  } })] });
  await start(host, on("ears"));
  await host.reconcile({});
  // Before its disable is over: that finish runs outside the reload (p6-design.md §4.7).
  await host.finishing("ears");
  expect(lines).toContain("info (later) plugin ears: its last counts");
});

test("a channel kind's refusal names the plugin it is reserved for, never one that claimed it and failed for it (H1)", async () => {
  const stateDir = tempDir();
  const records = new MemoryRecords();
  const provides = { platforms: ["room"], channelKinds: ["room-chat"] };
  // A local plugin sorting first claims the bundled one's names: it fails for it, and reserves none.
  addLocal(stateDir, records, "aaa-rooms", { "daemon.ts": "export function describe() { return {}; }\n" }, { grants: ["messenger"], provides });
  const { host } = setup({ stateDir, records, bundled: [bundled("rooms", { describe: () => ({}) }, { grants: ["messenger"], provides })] });
  await start(host, { "aaa-rooms": { enabled: true }, rooms: { enabled: false } });
  expect(view(host, "aaa-rooms")).toMatchObject({ state: "failed" });
  expect(host.kindRefusal("room-chat")).toBe("channel kind room-chat is plugin Rooms's, which is off: turn it on first (Settings → Plugins, or `house plugin enable rooms`)");
});
