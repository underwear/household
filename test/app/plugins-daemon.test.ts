import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { startDaemon, type StatusReport } from "../../src/app/daemon";
import { pluginLines } from "../../src/cli/status";
import { knownAgents } from "../../src/app/agents";
import { ChannelRegistry, configCheck, knownChannelKinds } from "../../src/app/kinds";
import { VERSION } from "../../src/app/version";
import { PortBook } from "../../src/app/plugin-host";
import type { BundledPlugin } from "../../src/app/plugins";
import type { House } from "../../src/core/household";
import type { PluginContext, PluginLib, PluginServer } from "../../src/core/plugin";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { EventLog } from "../../src/infra/event-log";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { FakeChannel } from "./fake-channel";
import { FakeRuntime } from "./fake-runtime";
import { testServices } from "./test-services";
import { tempDir, waitFor, PYTHON } from "../helpers";
import { channelKey } from "../../src/core/channels";

/*
 * The plugin host in the daemon (p3-design.md §3.2, M4): plugins start after the core's ports are reserved, listen
 * only once the core's servers are bound and never on a core port, and follow the config at each reload.
 */

const manifest = (id: string, household: Record<string, unknown>) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.0.0" },
  household: { id, label: "Ears", description: "Listens.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, ...household },
});

function setup(bundled: BundledPlugin[]) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, "daemon:\n  agentPort: 0 # any free port\n  webPort: 0\nkeys: {}\n");
  const ports = new PortBook();
  const config = new ConfigStore(paths.configFile, knownChannelKinds, [], (household) => ports.problems(household.daemon, (id) => id));
  const store = new SqliteStore(":memory:");
  const lines: string[] = [];
  const services = testServices(paths, new FakeRuntime());
  const deps = {
    paths, config, agents: knownAgents(), host: { cpus: 8, memoryMiB: 16384 }, network: services.network(), revocations: services.revocations, pets: services.pets,
    events: new EventLog(paths.eventLog, (line) => lines.push(line)), messages: store, records: store,
    history: { search: async () => ({ records: [], more: false }) },
    openChannels: (houses: House[]) => new Map(houses.map((house) => [house.name, new Map(house.channels.map((channel) => [channelKey(channel), { channel: new FakeChannel() }]))])),
    channelChecks: new Map(), sessions: store,
    webAssets: async () => new Map([["/index.html", { body: new TextEncoder().encode("<!doctype html>"), type: "text/html;charset=utf-8" }]]),
    reservedPorts: ports.reserved,
    plugins: { bundled, records: store.plugins, ports, ...PYTHON },
  };
  return { paths, config, lines, deps, ports };
}

test("a plugin listens only once the core is bound, never on a core port; turned off in the config, its port closes", async () => {
  const seen: { early?: string; core?: string; server?: PluginServer } = {};
  const ears: BundledPlugin = {
    manifest: manifest("ears", { grants: ["listen"] }),
    load: async () => ({
      activate: (ctx: PluginContext) => {
        try { ctx.net!.listen!("127.0.0.1", 0, async () => new Response("early")); } catch (error) { seen.early = (error as Error).message; }
        const cancel = ctx.timers.interval(() => {
          try { seen.server = ctx.net!.listen!("127.0.0.1", 0, async () => new Response("ears")); cancel(); } catch { /* not yet */ }
        }, 10);
      },
    }),
  };
  const { paths, lines, deps, ports } = setup([ears]);
  const daemon = await startDaemon(deps);
  try {
    expect(seen.early).toBe("Household's own servers are not up yet: listen once the plugin is running (its messenger's reconcile)");
    await waitFor(() => seen.server !== undefined, 3000);
    const port = seen.server!.port;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ears");
    // The core's own ports were reserved before it ran: the web UI's and the agent API's.
    const status = await callControl<StatusReport>(paths.socket, "/status");
    const web = (status!.web as { url: string }).url;
    expect(ports.reserved.has(Number(new URL(web).port))).toBe(true);
    expect(status!.plugins).toEqual([{ id: "ears", label: "Ears", state: "active", ports: [port] }]);
    // The python3 Household resolved at its start for plugins' programs (what `house doctor` shows).
    expect(status!.python).toBe(PYTHON.python ?? null);
    // The admin's and `house plugin ls`'s view of the plugins says the same.
    expect(((await callControl<{ status: number; body: { python?: string | null } }>(paths.socket, "/api", { method: "GET", path: "/api/plugins" }))!.body).python).toBe(PYTHON.python ?? null);
    // A hand edit moving the web port onto it is said at the reload, the port in use kept.
    writeFileSync(paths.configFile, `daemon:\n  agentPort: 0\n  webPort: ${port}\nkeys: {}\n`);
    await callControl(paths.socket, "/reload");
    expect(lines.some((line) => line.includes(`daemon.webPort: port ${port} is held by plugin Ears: choose another, or turn Ears off first; the port in use stays until Household restarts`))).toBe(true);
    writeFileSync(paths.configFile, "daemon:\n  agentPort: 0\n  webPort: 0\nkeys: {}\nplugins:\n  ears:\n    enabled: false # turned off\n");
    await callControl(paths.socket, "/reload");
    expect((await callControl<StatusReport>(paths.socket, "/status"))!.plugins).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a plugin that fails its activation leaves the daemon running, and says why in status", async () => {
  const broken: BundledPlugin = { manifest: manifest("broken", { label: "Broken", grants: [] }), load: async () => ({ activate: () => { throw new Error("no"); } }) };
  const { paths, deps } = setup([broken]);
  const daemon = await startDaemon(deps);
  try {
    const status = await callControl<StatusReport>(paths.socket, "/status");
    expect(status!.state).toBe("running");
    expect(status!.plugins).toEqual([{ id: "broken", label: "Broken", state: "failed", reason: expect.stringMatching(/^activate failed \(ref [0-9a-f]{8}\)$/) }]);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a word a plugin's section does not hold keeps it working: status names the word and the plugin, the log says it once", async () => {
  const quiet: BundledPlugin = { manifest: manifest("quiet", { label: "Quiet", grants: [] }), load: async () => ({ activate: () => undefined }) };
  const { paths, deps, lines } = setup([quiet]);
  writeFileSync(paths.configFile, "daemon:\n  agentPort: 0\n  webPort: 0\nkeys: {}\nplugins:\n  quiet:\n    enabld: true\n");
  const daemon = await startDaemon(deps);
  const warning = "its section in household.yaml has 'enabld', which Household does not read: only enabled and settings";
  try {
    const status = await callControl<StatusReport>(paths.socket, "/status");
    expect(status!.plugins).toEqual([{ id: "quiet", label: "Quiet", state: "active", warning }]);
    expect(pluginLines(status!)).toEqual([`plugin Quiet: ${warning}`]);
    await callControl(paths.socket, "/reload");
    expect(lines.filter((line) => line.includes("enabld"))).toHaveLength(1);
    expect(lines.find((line) => line.includes("enabld"))).toContain(`plugin Quiet: ${warning}`);
  } finally {
    await daemon.stop();
  }
}, 20_000);

/** A messenger plugin (kind chat-room on platform chat) whose token check runs as its code. */
function rooms(): BundledPlugin {
  const [major, minor] = VERSION.split(".").map(Number) as [number, number];
  return {
    manifest: { name: "household-plugin-rooms", version: "1.0.0", type: "module", engines: { household: `>=${major}.${minor}.0 <${major}.${minor + 1}.0` }, household: { id: "rooms", label: "Rooms", description: "Chat rooms.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } } },
    load: async () => ({
      describe: (lib: PluginLib) => ({
        messenger: {
          platforms: [{ platform: "chat", label: "Chat", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Chat user id" }, valid: (id: string) => /^[a-z]+$/.test(id) }],
          kinds: [{
            spec: { kind: "chat-room", platform: "chat", audience: "group", label: "Chat room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [{ key: "token", label: "Room token", secret: true }, { key: "label", label: "Label" }] },
            schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string(), label: lib.z.string().optional() }),
            checks: { label: {
              accept: async (value: string) => ({ value, identity: value, shown: value }),
              identityOf: () => undefined,
              describe: (value: string) => { if (value === "boom") throw new Error("describe exploded"); return `label ${value}`; },
            }, token: {
              accept: async (value: string) => {
                if (value === "boom") throw new Error("the check exploded at /Users/someone/rooms/check.ts");
                if (!value.startsWith("room-")) throw lib.userError("a room token starts with room-");
                return { value, identity: value, shown: "a room token" };
              },
              identityOf: (value: string) => (value.startsWith("room-") ? value : undefined),
              describe: (value: string) => `the token is ${value}`, // what a careless plugin might show
            } },
          }],
        },
      }),
      activate: () => ({ messenger: { reconcile: (wanted: { id: string }[]) => new Map(wanted.map(({ id }) => [id, { channel: new FakeChannel() }])) } }),
    }),
  };
}

test("a plugin kind's field checks run as its code when a channel is saved; its platform's owners are no problem while it is on; off, both are refused in words", async () => {
  const { paths, deps } = setup([rooms()]);
  const registry = new ChannelRegistry(new Map());
  const config = new ConfigStore(paths.configFile, registry.kinds, [], configCheck(knownAgents(), { cpus: 8, memoryMiB: 16384 }, registry.platforms));
  await config.createHouse("work");
  const daemon = await startDaemon({ ...deps, config, channels: registry });
  const post = (body: Record<string, unknown>) => callControl<{ status: number; body: { error?: string } }>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/channels", body: { label: "plain", ...body } });
  try {
    expect((await post({ kind: "chat-room", chat: "lobby", token: "nope", pets: [] }))!).toEqual({ status: 400, body: { error: "a room token starts with room-" } });
    const exploded = (await post({ kind: "chat-room", chat: "lobby", token: "boom", pets: [] }))!;
    expect(exploded.status).toBe(400);
    expect(exploded.body.error).toMatch(/^plugin Rooms: its check of a channel's token failed \(ref [0-9a-f]{8}\)$/);
    expect((await post({ kind: "chat-room", chat: "lobby", token: "room-1", pets: [] }))!.status).toBe(201);
    expect((await config.load()).houses[0]!.channels.find((channel) => channel.kind === "chat-room")).toMatchObject({ chat: "lobby", token: "room-1" });
    // The admin's view of the workspace: its secret field shows nothing of the plugin's words; a check that throws
    // shows null, and the view still answers.
    expect((await post({ kind: "chat-room", chat: "den", token: "room-3", label: "boom", pets: [] }))!.status).toBe(201);
    const houses = (await callControl<{ status: number; body: { channels: { chat: string; shown: Record<string, string | null> }[] }[] }>(paths.socket, "/api", { method: "GET", path: "/api/houses" }))!;
    expect(houses.status).toBe(200);
    const shown = Object.fromEntries(houses.body[0]!.channels.filter((channel) => channel.chat === "lobby" || channel.chat === "den").map((channel) => [channel.chat, channel.shown]));
    expect(shown).toEqual({ lobby: { label: "label plain", token: null }, den: { label: null, token: null } });
    // An owner on its platform, while it is on: taken as any owner is.
    await config.addOwner("work", "chat", "boss");

    await config.setPlugin("rooms", { enabled: false });
    await callControl(paths.socket, "/reload");
    expect((await post({ kind: "chat-room", chat: "hall", token: "room-2", pets: [] }))!).toEqual({ status: 400, body: { error: "channel kind chat-room is plugin Rooms's, which is off: turn it on first (Settings → Plugins, or `house plugin enable rooms`)" } });
    // With no plugin on to provide its platform, a new owner there is refused as before.
    await expect(config.addOwner("work", "chat", "other")).rejects.toThrow("unknown platform 'chat'");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("the admin's kinds name the plugin whose kind each is (where its setup is asked); core's own name none; off, its kind is gone", async () => {
  const { paths, deps } = setup([rooms()]);
  const registry = new ChannelRegistry(new Map());
  const config = new ConfigStore(paths.configFile, registry.kinds, [], configCheck(knownAgents(), { cpus: 8, memoryMiB: 16384 }, registry.platforms));
  const daemon = await startDaemon({ ...deps, config, channels: registry });
  const kinds = async () => (await callControl<{ status: number; body: { channelKinds: { kind: string; builtin?: true; plugin?: string }[] } }>(paths.socket, "/api", { method: "GET", path: "/api/me" }))!.body.channelKinds;
  try {
    const known = await kinds();
    expect(known.find((kind) => kind.kind === "chat-room")?.plugin).toBe("rooms");
    const core = known.filter((kind) => kind.kind !== "chat-room");
    expect(core.length).toBeGreaterThan(0); // the web chat's, at least
    expect(core.filter((kind) => kind.plugin !== undefined)).toEqual([]);
    await config.setPlugin("rooms", { enabled: false });
    await callControl(paths.socket, "/reload");
    expect((await kinds()).some((kind) => kind.kind === "chat-room")).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("no python3 found where Household runs: status and the plugins' view say so (null), never a path", async () => {
  const { paths, deps } = setup([]);
  const daemon = await startDaemon({ ...deps, plugins: { ...deps.plugins, python: undefined, findPython: () => undefined } });
  try {
    expect((await callControl<StatusReport>(paths.socket, "/status"))!.python).toBeNull();
    expect(((await callControl<{ status: number; body: { python?: string | null } }>(paths.socket, "/api", { method: "GET", path: "/api/plugins" }))!.body).python).toBeNull();
  } finally {
    await daemon.stop();
  }
});
