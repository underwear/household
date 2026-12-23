import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { startDaemon, type StatusReport } from "../../src/app/daemon";
import { knownAgents } from "../../src/app/agents";
import { knownChannelKinds } from "../../src/app/kinds";
import { PortBook } from "../../src/app/plugin-host";
import type { BundledPlugin } from "../../src/app/plugins";
import type { House } from "../../src/core/household";
import type { PluginContext, PluginServer } from "../../src/core/plugin";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { EventLog } from "../../src/infra/event-log";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { FakeChannel } from "./fake-channel";
import { FakeRuntime } from "./fake-runtime";
import { testServices } from "./test-services";
import { tempDir, waitFor } from "../helpers";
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
  const config = new ConfigStore(paths.configFile, knownChannelKinds, (household) => ports.problems(household.daemon, (id) => id));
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
    plugins: { bundled, records: store.plugins, ports },
  };
  return { paths, config, lines, deps, ports };
}

test("a plugin listens only once the core is bound, never on a core port; turned off in the config, its port closes", async () => {
  const seen: { early?: string; core?: string; server?: PluginServer } = {};
  const ears: BundledPlugin = {
    manifest: manifest("ears", { grants: ["listen"] }),
    load: async () => ({
      activate: (ctx: PluginContext) => {
        try { ctx.net!.listen("127.0.0.1", 0, async () => new Response("early")); } catch (error) { seen.early = (error as Error).message; }
        const cancel = ctx.timers.interval(() => {
          try { seen.server = ctx.net!.listen("127.0.0.1", 0, async () => new Response("ears")); cancel(); } catch { /* not yet */ }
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
