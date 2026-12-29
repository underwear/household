import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { openChannels } from "../../src/app/channels";
import { startDaemon, type StatusReport } from "../../src/app/daemon";
import { ChannelRegistry, knownChannelKinds, knownPlatforms } from "../../src/app/kinds";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, pluginsDir } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import type { HouseView } from "../../src/app/web-views";
import type { InboundMessage } from "../../src/core/channel";
import { channelKey } from "../../src/core/channels";
import { HOUSE_FEATURES } from "../../src/core/house-features";
import type { House } from "../../src/core/household";
import { validateManifest } from "../../src/core/plugin-manifest";
import { runEndpoints } from "../../src/cli/endpoints";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { EventLog } from "../../src/infra/event-log";
import { resolvePaths } from "../../src/infra/paths";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor, PYTHON } from "../helpers";
import { parse } from "yaml";
import { FakeRuntime } from "../app/fake-runtime";
import { testServices } from "../app/test-services";
import { FAKE_HARNESS, fakeHarness } from "../app/household-fixture";

/*
 * The HTTP channel as a bundled plugin in its host (p3-design.md §5, P3.7): on by default, its kind, platform and kept
 * switch described; its endpoints listening through ctx.net.listen, never on a core port nor before the core is bound;
 * turned off, a waiting request answered, its port closed, its endpoints and owners kept and said to need it; its names
 * its own while it is installed (H1); and a household.yaml from before it was a plugin working as it did.
 */

const TOKEN = "s3cret-endpoint-token-0123";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** A free port of this computer, for an endpoint (the kernel's choice, let go at once). */
function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = server.port!;
  server.stop(true);
  return port;
}

/** household.yaml with one endpoint of bot sibling (its path homepod, its callers owner http homepod), the beta on. */
const endpointYaml = (port: number, more = "") => [
  "houses:", "  work:",
  "    features: {httpChannels: true}",
  "    pets:", "      sibling: {title: Sibling, agent: claude-code-tmux}",
  "    network: {allow: []}",
  "    people:", "      owners: {http: [homepod]}",
  "    channels:", `      - {kind: http-endpoint, name: HomePod, token: "${TOKEN}", chat: homepod, port: ${port}, replyText: "Got it.", waitSeconds: 10, pets: [sibling]}`,
  more, "",
].join("\n");

class MemoryRecords {
  readonly rows = new Map<string, { id: string; version: string; digest: string; grants: string[]; override: boolean; addedAt: number; removedAt?: number }>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { return this.rows.get(id); }
  put(record: { id: string; version: string; digest: string; grants: string[]; override: boolean; addedAt: number }) { this.rows.set(record.id, { ...record }); }
  markRemoved() {}
}

/** A host over the bundled plugins (the registry's, unless given), core's kinds and platforms, a registry attached to it. */
function hostOf(options: { bundled?: readonly BundledPlugin[]; houses?: () => House[]; records?: MemoryRecords; stateDir?: string; version?: string } = {}) {
  const stateDir = options.stateDir ?? tempDir();
  const ports = new PortBook();
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir, version: options.version ?? VERSION, bundled: options.bundled ?? bundledPlugins(), legacy: LEGACY_GRANTS, records: options.records ?? new MemoryRecords(),
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line), infoAsync: async (line) => void lines.push(line), errorAsync: async (line) => void lines.push(line) },
    redact: (text) => text, reservedIds: () => Object.keys(HOUSE_FEATURES).map((name) => name.toLowerCase()),
    coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys() }),
    houses: () => options.houses?.() ?? [], ports, marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
  });
  const registry = new ChannelRegistry();
  registry.attach({ described: () => host.messengerDescriptions(), messengers: () => host.messengerMap(), refusal: (kind) => host.kindRefusal(kind), needs: (kind) => host.offOwner("kind", kind) });
  stops.push(() => host.stopAll());
  return { host, ports, registry, lines, stateDir };
}

async function start(host: PluginHost, sections: Record<string, unknown> = {}) {
  host.discover();
  await host.prepare(sections);
  host.parsed();
  await host.activateAll();
}

const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;

/** Waits for an asynchronous check (a request's outcome), up to `ms`. */
async function until(check: () => Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(25);
  }
}

describe("the bundled HTTP channel", () => {
  test("is on by default; it describes its kind, platform and the switch it keeps, which stays a bot's only (D-71)", async () => {
    const { host, registry } = hostOf();
    await start(host);
    // Its messenger contract is not frozen, but it ships with Household: no "unstable contract" note for it.
    expect(view(host, "http-channel")).toMatchObject({ state: "active", enabled: true, source: "bundled", unstable: false, ports: [] });
    expect(registry.kinds().get("http-endpoint")).toMatchObject({ platform: "http", callerOwner: "chat", maxBots: 1, feature: "httpChannels", beta: true });
    expect(registry.platforms().get("http")).toMatchObject({ label: "HTTP" });
    // Its switch keeps its name and default, and the bot-only rule Household's own switches have (D-71), not a
    // plugin switch's every-agent rule (M3).
    expect(host.switches()).toEqual([expect.objectContaining({ name: "httpChannels", default: false, plugin: "http-channel", botsOnly: true })]);
  });

  test("turned off in household.yaml, nothing of it runs: its kind is unknown, said to need it, and its names stay reserved", async () => {
    const { host, registry } = hostOf();
    await start(host, { "http-channel": { enabled: false } });
    expect(view(host, "http-channel")).toMatchObject({ state: "disabled", enabled: false });
    expect(registry.kinds().has("http-endpoint")).toBe(false);
    expect(registry.needs("http-endpoint")).toEqual({ id: "http-channel", label: "HTTP channel" });
    expect(host.offOwner("platform", "http")).toEqual({ id: "http-channel", label: "HTTP channel" });
    expect(host.switchOf("httpChannels")).toEqual({ id: "http-channel", label: "HTTP channel" });
    expect(registry.refusal("http-endpoint")).toBe("channel kind http-endpoint is plugin HTTP channel's, which is off: turn it on first (Settings → Plugins, or `house plugin enable http-channel`)");
    // It keeps no bots' data: a bot deleted while it is off leaves nothing pending for it.
    expect(host.botDataKeepersOff()).not.toContain("http-channel");
    expect(host.switches()).toEqual([]);
  });
});

test("a bundled plugin is this Household's own code: it loads whatever Household's version, while a local messenger plugin's range is still checked (any range: frozen)", async () => {
  const [major, minor] = VERSION.split(".").map(Number) as [number, number];
  const narrow = `>=${major}.${minor}.0 <${major}.${minor + 1}.0`;
  const local = (engines: unknown) => ({ name: "household-plugin-rooms", version: "1.0.0", type: "module", ...(engines === undefined ? {} : { engines }), household: { id: "rooms", label: "Rooms", description: "Chat rooms.", entry: { daemon: "./daemon.ts" }, grants: ["messenger"], provides: { platforms: ["chat"], channelKinds: ["chat-room"] } } });
  for (const version of ["0.21.0", "1.0.0", VERSION]) {
    // The bundled HTTP channel names no range: valid and on, as it ships, at any version.
    const { host } = hostOf({ version });
    await start(host);
    expect([version, view(host, "http-channel").state]).toEqual([version, "active"]);
    expect(host.manifestOf("http-channel")).toMatchObject({ id: "http-channel", label: "HTTP channel", defaultEnabled: true, grants: ["messenger", "listen"], unstable: true, provides: { platforms: ["http"], channelKinds: ["http-endpoint"], features: ["httpChannels"] } });
    expect(host.manifestOf("http-channel")!.engines).toBeUndefined();
    const context = { version, reservedIds: new Set<string>(), bundled: true };
    // A bundled manifest that still names a range (even one this version is outside of) is not checked against it.
    expect(validateManifest(local({ household: narrow }), context).engines).toBeUndefined();
    // A local messenger plugin: its range must name this version, within one minor, and it must have one.
    const ownMinor = (v: string) => { const [a, b] = v.split(".").map(Number) as [number, number]; return `>=${a}.${b}.0 <${a}.${b + 1}.0`; };
    expect(validateManifest(local({ household: ownMinor(version) }), { ...context, bundled: false })).toMatchObject({ unstable: true, engines: { household: ownMinor(version) } });
    expect(() => validateManifest(local({ household: ">=0.0.1 <0.0.2" }), { ...context, bundled: false })).toThrow(`it is made for Household >=0.0.1 <0.0.2, and this is ${version}`);
    // Frozen (`messenger@1`): a wider range is taken; only its channels' tools (unstable) need one minor version.
    expect(validateManifest(local({ household: ">=0.0.0" }), { ...context, bundled: false })).toMatchObject({ unstable: false, engines: { household: ">=0.0.0" } });
    expect(() => validateManifest(local(undefined), { ...context, bundled: false })).toThrow("engines.household");
  }
});

describe("its endpoints in the host", () => {
  /** The host on, a config with one endpoint parsed with what it describes, and core's `openChannels` over its messenger. */
  async function opened(port: number, sections: Record<string, unknown> = {}) {
    const dir = tempDir();
    const path = join(dir, "household.yaml");
    writeFileSync(path, endpointYaml(port));
    let houses: House[] = [];
    const env = hostOf({ houses: () => houses });
    await start(env.host, sections);
    const config = new ConfigStore(path, env.registry.kinds, []);
    houses = (await config.load()).houses;
    const events = new EventLog(join(dir, "events.jsonl"), () => {});
    const store = new SqliteStore(":memory:");
    stops.push(() => store.close());
    const open = openChannels({ events, messengers: env.registry.messengers, needs: env.registry.needs, reservedPorts: () => env.ports.reserved });
    const received: InboundMessage[] = [];
    const openNow = async () => {
      houses = (await config.load()).houses;
      const result = open(houses).get("work")!.get(channelKey(houses[0]!.channels[0]!))!;
      result.channel?.start(async (message) => void received.push(message));
      return result;
    };
    return { ...env, config, open: openNow, received };
  }

  test("an endpoint listens through ctx.net.listen and answers its token; turned off, a waiting request is answered, its port closes, and it is said to need the plugin", async () => {
    const port = freePort();
    const { host, ports, open, received } = await opened(port);
    ports.coreBound();
    const first = await open();
    expect(first.problem).toBeUndefined();
    expect(view(host, "http-channel").ports).toEqual([port]);
    const url = `http://127.0.0.1:${port}/homepod`;
    expect((await fetch(url, { method: "POST", body: "hi", headers: { authorization: "Bearer a-wrong-token-of-the-endpoint" } })).status).toBe(401);
    // A request waits for its bot's turn (up to 10 s); the plugin is turned off meanwhile.
    const answer = fetch(url, { method: "POST", body: "turn on the lights", headers: { authorization: `Bearer ${TOKEN}` } });
    await waitFor(() => received.length === 1);
    expect(received[0]).toMatchObject({ text: "turn on the lights", place: "pet:sibling@http-endpoint:homepod", from: { ref: "http.homepod" } });
    const before = Date.now();
    await host.reconcile({ "http-channel": { enabled: false } });
    const response = await answer;
    expect([response.status, await response.text()]).toEqual([200, "Got it."]); // answered at once, with the reply text
    expect(Date.now() - before).toBeLessThan(3000);
    expect(view(host, "http-channel").ports).toEqual([]);
    await expect(fetch(url, { method: "POST", body: "hi" })).rejects.toThrow();
    // Read again, the endpoint is of a kind no one knows now: kept, closed, its words naming the plugin.
    const off = await open();
    expect(off.problem).toBe("unavailable: it needs plugin HTTP channel, which is off (Settings → Plugins, or `house plugin enable http-channel`); it stays in the config as it is, its history kept, and opens once the plugin is on");
    // Turned on again: a new activation, the same token answers.
    await host.reconcile({});
    expect((await open()).channel).toBeDefined();
    const again = await fetch(url, { method: "POST", body: "again", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" } });
    await waitFor(() => received.length === 2);
    expect(received[1]).toMatchObject({ text: "again" });
    await host.reconcile({ "http-channel": { enabled: false } }); // answers it, as above
    expect(await again.text()).toBe("Got it.");
  }, 20_000);

  test("a core port is refused (web, agent, the gateway's), and nothing listens before the core's servers are bound", async () => {
    const port = freePort();
    const { ports, open, host } = await opened(port);
    // Before the core is bound: its listen is refused, said as why it cannot listen.
    expect((await open()).problem).toBe(`plugin HTTP channel: it cannot listen on 127.0.0.1 port ${port} (Household's own servers are not up yet: listen once the plugin is running (its messenger's reconcile))`);
    ports.coreBound();
    ports.reserve(port); // as the web UI's, the agent API's or the gateway's proxy and relay are
    expect((await open()).problem).toBe(`plugin HTTP channel: port ${port} is Household's own (its web UI, its agent API or its gateway): choose another`);
    expect(view(host, "http-channel").ports).toEqual([]);
  });

  test("an endpoint of a workspace whose beta is off does not open, and says how to turn it on", async () => {
    const port = freePort();
    const { ports, open, config } = await opened(port);
    ports.coreBound();
    await config.setHouseFeatures("work", { features: { httpChannels: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, ["httpChannels"]);
    expect((await open()).problem).toBe("plugin HTTP channel: HTTP channels are off: turn on the beta under Features");
    await expect(fetch(`http://127.0.0.1:${port}/homepod`, { method: "POST", body: "hi" })).rejects.toThrow();
  });
});

describe("its names are its own while it is installed (H1)", () => {
  const rival = (provides: Record<string, unknown>): BundledPlugin => {
    const [major, minor] = VERSION.split(".").map(Number) as [number, number];
    return {
      manifest: { name: "household-plugin-rival", version: "1.0.0", type: "module", engines: { household: `>=${major}.${minor}.0 <${major}.${minor + 1}.0` }, household: { id: "rival", label: "Rival", description: "Claims another's names.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["messenger"], provides } },
      load: async () => { throw new Error("its code never runs"); },
    };
  };

  for (const [what, provides, words] of [
    ["platform http", { platforms: ["http"] }, "the platform http is plugin HTTP channel's (installed, on or off)"],
    ["kind http-endpoint", { platforms: ["rival"], channelKinds: ["http-endpoint"] }, "the channel kind http-endpoint is plugin HTTP channel's (installed, on or off)"],
  ] as const) {
    test(`another bundled plugin claiming ${what} fails, the HTTP channel on or off; its code never runs`, async () => {
      for (const sections of [{}, { "http-channel": { enabled: false } }]) {
        const { host } = hostOf({ bundled: [...bundledPlugins(), rival(provides)] });
        await start(host, sections);
        expect(view(host, "rival")).toMatchObject({ state: "failed", reason: words });
        expect(host.offOwner("platform", "http")?.id ?? "http-channel").toBe("http-channel");
      }
    });
  }

  test("a local plugin claiming the platform http fails, even with the HTTP channel off: old http owners stay nobody's", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    const folder = join(pluginsDir(stateDir), "rival");
    const [major, minor] = VERSION.split(".").map(Number) as [number, number];
    const files = {
      "package.json": JSON.stringify({ name: "household-plugin-rival", version: "1.0.0", type: "module", engines: { household: `>=${major}.${minor}.0 <${major}.${minor + 1}.0` }, household: { id: "rival", label: "Rival", description: "Claims http.", entry: { daemon: "./daemon.ts" }, grants: ["messenger"], provides: { platforms: ["http"] } } }),
      "daemon.ts": "export function describe() { throw new Error('never run'); }\n",
    };
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
    records.put({ id: "rival", version: "1.0.0", digest: digestPluginFolder(folder), grants: ["messenger"], override: false, addedAt: 1 });
    const { host, registry } = hostOf({ stateDir, records });
    await start(host, { "http-channel": { enabled: false }, rival: { enabled: true } });
    expect(view(host, "rival")).toMatchObject({ state: "failed", reason: "the platform http is plugin HTTP channel's (installed, on or off)" });
    expect(registry.platforms().has("http")).toBe(false);
  });
});

/**
 * A daemon over household.yaml as an older Household wrote it: no plugins section (the plugin is on by default), the
 * kind, fields, switch and owner under the names they always had; its bot on a fake harness, its channels opened by
 * core's real openChannels over the plugins' messengers (as runDaemon opens them).
 */
async function endpointDaemon() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const port = freePort();
  const yaml = `daemon:\n  agentPort: 0 # any free port\n  webPort: 0\nkeys:\n  fake: {provider: anthropic, value: sk-ant-api03-fixture-key}\n${endpointYaml(port).replace("sibling: {title: Sibling, agent: claude-code-tmux}", `sibling: {title: Sibling, agent: ${FAKE_HARNESS}, key: fake}`).replace("waitSeconds: 10", "waitSeconds: 2")}`;
  writeFileSync(paths.configFile, yaml);
  const registry = new ChannelRegistry();
  const config = new ConfigStore(paths.configFile, registry.kinds, []);
  const store = new SqliteStore(":memory:");
  stops.push(() => store.close());
  const lines: string[] = [];
  const events = new EventLog(paths.eventLog, (line) => lines.push(line));
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  const services = testServices(paths, runtime);
  const ports = new PortBook();
  const daemon = await startDaemon({
    paths, config, agents: new Map([...knownAgents(), [FAKE_HARNESS, fakeHarness()]]), host: { cpus: 8, memoryMiB: 16384 }, network: services.network(), revocations: services.revocations, pets: services.pets,
    events, messages: store, records: store, sessions: store, history: { search: async () => ({ records: [], more: false }) },
    // Scheduled turns' core side, as runDaemon gives it (the bundled scheduled tasks plugin stands on it).
    turns: { store: store.turns, targets: store.turnTargets, commits: store.commits },
    // Core's real openChannels, over the plugins' messengers: the endpoint opens as runDaemon opens it.
    openChannels: openChannels({ events, messengers: registry.messengers, needs: registry.needs, reservedPorts: () => ports.reserved }),
    channels: registry, channelChecks: new Map(),
    webAssets: async () => new Map([["/index.html", { body: new TextEncoder().encode("<!doctype html>"), type: "text/html;charset=utf-8" }]]),
    reservedPorts: ports.reserved, plugins: { records: store.plugins, storage: store.pluginStorage(() => "aside"), ports, ...PYTHON },
  });
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await daemon.stop(); } };
  stops.push(stop);
  return { paths, port, yaml, lines, runtime, stop };
}

test("upgrade: a household.yaml from before the HTTP channel was a plugin (an endpoint, its owner, the beta on) works as it did: the same token, the same answers; off, it is kept and said to need the plugin", async () => {
  const { paths, port, yaml, lines, runtime } = await endpointDaemon();
  const url = `http://127.0.0.1:${port}/homepod`;
  const ask = (token: string) => fetch(url, { method: "POST", body: "turn on the lights", headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" } });
  await waitFor(() => lines.some((line) => line.includes("plugin HTTP channel (http-channel 1.0.0) is on")), 5000);
  await waitFor(() => lines.some((line) => line.includes("bot work/sibling started")), 10_000);
  // The same token: its message reaches the bot, and the request is answered as before (the bot's words, else the
  // reply text once the wait is over); a wrong one refused.
  const answered = ask(TOKEN);
  await waitFor(() => runtime.execs.some((exec) => exec.includes("fake-send") && exec.includes("turn on the lights")), 10_000);
  const response = await answered;
  expect([response.status, await response.text()]).toEqual([200, "Got it."]);
  expect((await ask("a-wrong-token-of-the-endpoint")).status).toBe(401);
  // Its caller is still the owner its path names; the endpoint, its owner and the switch are as written (no migration:
  // what the start writes of its own, its version, budget and the helper switches as they read before (migration 15),
  // touches none of them), and no plugins section is added.
  const written = parse(readFileSync(paths.configFile, "utf8"));
  const before = parse(yaml);
  for (const key of ["channels", "people"]) expect(written.houses.work[key]).toEqual(before.houses.work[key]);
  expect(written.houses.work.features).toEqual({ ...before.houses.work.features, scouts: false, sideworkers: true });
  expect(written.plugins).toBeUndefined();
  const house = async () => ((await callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method: "GET", path: "/api/houses/work" }))!.body as HouseView);
  expect((await house()).owners).toContainEqual(expect.objectContaining({ platform: "http", id: "homepod", problem: null }));
  const status = await callControl<StatusReport>(paths.socket, "/status");
  expect(status!.plugins).toEqual([{ id: "http-channel", label: "HTTP channel", state: "active", ports: [port] }]);
  // Its messenger has no setup: the daemon's setup routes (core's, before a plugin's own routes) say so.
  expect(await callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method: "POST", path: "/api/plugins/http-channel/setup/bot-name", body: { house: "work", kind: "http-endpoint", token: TOKEN } })).toEqual({ status: 404, body: { error: "no messenger plugin http-channel with a setup" } });
  // Turned off: the port closes, the endpoint and its owner are kept, each said to need the plugin.
  expect((await callControl<{ status: number }>(paths.socket, "/api", { method: "POST", path: "/api/plugins/http-channel/disable" }))!.status).toBe(200);
  await until(async () => (await ask(TOKEN).then(() => "open", () => "closed")) === "closed");
  const kept = (await house()).channels[0]!;
  expect(kept).toMatchObject({ kind: "http-endpoint", unavailable: "kind", problem: expect.stringContaining("it needs plugin HTTP channel, which is off") });
  expect(lines.some((line) => line.includes("owner 1 is on platform 'http' of plugin HTTP channel, which is off"))).toBe(true);
  expect(readFileSync(paths.configFile, "utf8")).toContain(`token: "${TOKEN}"`);
  // `house endpoint` says the plugin is off, and how to bring it back, whatever it was asked.
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  try {
    for (const args of [["ls", "work"], ["token", "work", "homepod"]]) {
      await expect(runEndpoints(paths, "endpoint", args, {})).rejects.toThrow("HTTP endpoints need plugin HTTP channel, which is off: its endpoints are kept, their ports closed; turn it on with `house plugin enable http-channel` (or Settings → Plugins in the admin) to change or remove one (here, or with `house channel rm`)");
    }
    expect(said).toEqual([]);
  } finally { log.mockRestore(); }
  expect(readFileSync(paths.configFile, "utf8")).toContain(`token: "${TOKEN}"`); // no new token was made
  // Nor is it removed while the plugin is off: its callers' owner (http homepod) would be left behind.
  const removal = await callControl<{ status: number; body: { error: string } }>(paths.socket, "/api", { method: "DELETE", path: `/api/houses/work/channels/${encodeURIComponent(kept.id)}` });
  expect(removal).toMatchObject({ status: 400, body: { error: "channel kind http-endpoint is plugin HTTP channel's, which is off: turn it on first (Settings → Plugins, or `house plugin enable http-channel`), then remove the channel: what it brings with it (an endpoint's callers' owner) is known only while it is on" } });
  expect(parse(readFileSync(paths.configFile, "utf8")).houses.work.people).toEqual({ owners: { http: ["homepod"] } });
  // On again: the same token answers, and `house endpoint` works again.
  expect((await callControl<{ status: number }>(paths.socket, "/api", { method: "POST", path: "/api/plugins/http-channel/enable" }))!.status).toBe(200);
  await until(async () => (await ask(TOKEN).then((response) => response.status, () => 0)) === 200);
  const listed: string[] = [];
  const again = spyOn(console, "log").mockImplementation((text: string) => void listed.push(text));
  try { await runEndpoints(paths, "endpoint", ["ls", "work"], {}); } finally { again.mockRestore(); }
  expect(listed).toEqual([`homepod  POST http://127.0.0.1:${port}/homepod  bot: sibling  header Authorization  token set  waits 2 s  callers: owner`]);
  // On, it is removed, and its callers' owner with it.
  const id = (await house()).channels[0]!.id;
  expect((await callControl<{ status: number }>(paths.socket, "/api", { method: "DELETE", path: `/api/houses/work/channels/${encodeURIComponent(id)}` }))!.status).toBe(200);
  expect((await house()).owners.some((owner) => owner.platform === "http")).toBe(false);
}, 40_000);

test("the refusals an endpoint has not said yet (its folded counts) are logged when the plugin is turned off, and when Household stops", async () => {
  const { paths, port, lines, stop } = await endpointDaemon();
  const url = `http://127.0.0.1:${port}/homepod`;
  const status = (headers: Record<string, string> = {}) => fetch(url, { method: "POST", body: "hi", headers }).then((response) => response.status, () => 0);
  const control = (path: string) => callControl<{ status: number }>(paths.socket, "/api", { method: "POST", path });
  const wrong = { authorization: "Bearer a-wrong-token-of-the-endpoint" };
  const counted = "plugin http-channel: HTTP endpoint /homepod: 2 more requests from 127.0.0.1 with a wrong token were refused";
  const said = () => lines.filter((line) => line.includes(counted)).length;
  const probe = async () => {
    const before = said();
    const first = lines.filter((line) => line.includes("with a wrong token was refused")).length;
    await until(async () => (await status()) === 401); // open (a request without a token: another reason)
    for (let i = 0; i < 3; i++) expect(await status(wrong)).toBe(401);
    // The first is said as it comes; the two after it are folded into a count said when its window ends.
    await waitFor(() => lines.filter((line) => line.includes("with a wrong token was refused")).length > first, 5000);
    expect(said()).toBe(before);
  };
  await probe();
  expect((await control("/api/plugins/http-channel/disable"))!.status).toBe(200);
  await waitFor(() => said() === 1, 5000);
  // On again, the same; then Household stops: said before it is gone, and written to the log file.
  expect((await control("/api/plugins/http-channel/enable"))!.status).toBe(200);
  const before = said();
  await probe();
  await stop();
  expect(said()).toBe(before + 1);
  await until(async () => (await Bun.file(paths.eventLog).text()).split(counted).length - 1 === before + 1);
}, 40_000);
