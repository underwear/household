import type { Database } from "bun:sqlite";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { startDaemon, type ApiAnswer, type DaemonDeps } from "../../src/app/daemon";
import type { HostNetworkPlane } from "../../src/app/host-network-plane";
import type { AgentAdapter } from "../../src/core/agent";
import { channelKey } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { callControl } from "../../src/infra/control-socket";
import { EventLog } from "../../src/infra/event-log";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { approvalBlobsFile } from "../../src/infra/approval-blob-store";
import { publicResolve, tempDir, PYTHON } from "../helpers";
import { FakeChannel } from "./fake-channel";
import { FakeRuntime } from "./fake-runtime";
import { testServices } from "./test-services";
import { HouseSkills, houseSkillsRoot } from "../../src/infra/house-skills";
import { daemonConfig } from "../../src/app/agent-records";
import { setWorkers } from "../agent-records-helpers";
import { openChannels } from "../../src/app/channels";
import { freeOnLoopback, gatewayPorts, gatewayPortsFile, savedGatewayPorts, type GatewayPorts } from "../../src/infra/gateway-ports";
import { knownChannelKinds, type ChannelRegistry } from "../../src/app/kinds";
import { withBundledKinds } from "../plugins/http-channel-kit";
import { telegramDescription, telegramOrigins } from "../plugins/telegram-kit";
import { scheduleNext } from "../../src/infra/schedule";
import { legacyBotRows } from "../../src/app/plugins";

/** The harness of the fixture's bot: a test's own, so a test can take it away (`Fixture.agents`). */
export const FAKE_HARNESS = "fake-harness";

/** A harness that needs nothing real: ready when the VM's screen says READY; a send is taken once its VM is there. */
export function fakeHarness(name = FAKE_HARNESS): AgentAdapter {
  return { envNames: ["MODEL"],
    name,
    label: name,
    imageContext: `/adapters/${name}`,
    home: "/home/agent",
    env: ({ model }) => ({ MODEL: model }),
    models: ["small"],
    defaultModel: "small",
    providers: ["anthropic"],
    // A key that starts as an Anthropic one, as the fixture's does (a kind matching every value would make every plugin's
    // fixed literal look like a key: the Claude Code plugin's scopes, say).
    keys: [{ provider: "anthropic", kind: "API key", match: { prefix: "sk-" }, env: { FAKE_KEY: "fake-key-placeholder" }, wire: [] }],
    keyProblem: "not a key",
    credentialHeaders: [],
    isReady: async (exec) => {
      const { output } = await exec(["screen"]);
      return { ready: output.includes("READY"), output };
    },
    translate: () => [],
    send: async (exec, text) => (await exec(["fake-send", text])).ok ? { status: "sent" } : { status: "refused", reason: "its VM is not there" },
    dialogVisible: async () => false,
  };
}

/** The fixture's names: one workspace, one bot in one Telegram chat, one sideworker of it. */
export const FIXTURE = { house: "work", bot: "sibling", worker: "sw-one", chat: "1", token: "777:token-of-the-fixture-bot" } as const;
/** Where the fixture's database is, under its state folder. */
export const fixtureDatabase = (stateDir: string) => join(stateDir, "household.db");
const telegram = { kind: "telegram-private", chat: FIXTURE.chat } as const;
/** The key of the fixture's Telegram chat, as places and last-place records name it. */
export const FIXTURE_CHANNEL = channelKey(telegram);
/** The fixture's Google connection: its tokens are fakes, and nothing ever calls Google with them (a test that does fakes Google). */
export const FIXTURE_CONNECTION = "google-fixture";

/**
 * A daemon over fakes with one of everything a bot owns, for tests of what survives what: a bot on a harness the
 * test can remove, a channel it is in (with its last place), a connector binding, a message queued for it, a cron
 * job and a sideworker. Scouts are on in its workspace, with one blueprint (`meter`) on the same harness.
 * Nothing is started: `start()` starts the daemon, on a connection of its own to the fixture's database that its
 * `stop()` closes (and may be called again after it). `read()` looks into the database on another connection.
 */
export async function householdFixture(options: { database?: string; blobs?: string; channels?: ChannelRegistry; gatewayPorts?: true; realTelegram?: true; houseSkills?: true; upstream?: Parameters<typeof testServices>[4] } = {}) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, "daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\nkeys:\n  fake: {provider: anthropic, value: sk-ant-api03-fixture-key}\n");
  /** The running daemon's database: what the config's checks read of the sideworkers and scout runs (as `runDaemon` gives them). */
  let live: SqliteStore | undefined;
  // Given a registry (`channels`), the config is read with the kinds the plugins on describe too, as `runDaemon` reads it:
  // until the daemon attaches its host to it, Telegram's as its plugin describes them (the fixture's chat is one). Without
  // one, with the bundled messengers' kinds as they describe themselves.
  options.channels?.attach({ described: () => [telegramDescription], messengers: () => new Map() });
  const config = daemonConfig(paths.configFile, () => live?.agentRecords, (house) => services.pets.resourceAllocations(house), undefined, options.channels?.kinds ?? withBundledKinds);
  await config.createHouse(FIXTURE.house);
  await config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
  await config.addOwner(FIXTURE.house, "telegram", FIXTURE.chat);
  await config.addChannel(FIXTURE.house, { ...telegram, token: FIXTURE.token, pets: [FIXTURE.bot] });
  await config.setHouseFeatures(FIXTURE.house, { features: { scouts: true, sideworkers: true, inboxes: true, preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.setScoutAgent(FIXTURE.house, { agent: FAKE_HARNESS, key: "fake" });
  await config.addCapability(FIXTURE.house, { name: "meter", description: "The meter's site", install: "", network: { any: false, allow: [{ host: "meter.example.com", port: 443 }] }, keys: [] });
  await config.putScout(FIXTURE.house, { name: "meter", description: "Reads the meter", instructions: "", capabilities: ["meter"] }, undefined);

  const database = join(paths.stateDir, "household.db");
  // A database a Household left before (an older release's), that the fixture's things are added to.
  if (options.database) copyFileSync(options.database, database);
  // And its approvals' files (`approval-blobs.db`), when it kept some.
  if (options.blobs) copyFileSync(options.blobs, approvalBlobsFile(paths.stateDir));
  const seed = new SqliteStore(database);
  // What the bot owns besides its VM, put where the daemon keeps it.
  // (A database given keeps its own: an older release's connections, which the start takes up.)
  if (seed.get("house.connectors.google.v1") === undefined) seed.set("house.connectors.google.v1", JSON.stringify([{ id: FIXTURE_CONNECTION, house: FIXTURE.house, subject: "fixture-subject", email: "owner@example.com", services: ["calendar"], writable: [], pets: [FIXTURE.bot], connectedAt: "2026-01-01T00:00:00.000Z", needsReconnect: false, accessToken: "fake-access-token", refreshToken: "fake-refresh-token", expiresAt: 0 }]));
  seed.set(`chat.last-place.${FIXTURE.house}/${FIXTURE.bot}`, `pet:${FIXTURE.bot}@${FIXTURE_CHANNEL}`);
  const queued = seed.add(FIXTURE.house, FIXTURE.bot, { origin: "cli", text: "queued before the start" });
  // A scheduled task as a Household before scheduled tasks were a plugin wrote it (its columns named, no turn target: the
  // plugin takes it over as it comes on at the start, its own steps run by the daemon).
  const created = new Date().toISOString();
  (seed as unknown as { db: Database }).db.run("INSERT INTO cron_jobs (id,house,pet,name,body,at,cron,localAt,revision,state,created,updated) VALUES (?,?,?,?,?,?,?,NULL,1,'scheduled',?,?)",
    [`fixture-${Date.now()}`, FIXTURE.house, FIXTURE.bot, "Morning notes", "Read your notes.", scheduleNext("0 9 * * *", "UTC", Date.now()), "0 9 * * *", created, created]);
  setWorkers(seed.agentRecords, [{ house: FIXTURE.house, name: FIXTURE.worker, parent: FIXTURE.bot, cwd: "/home/agent/projects/one", createdAt: 1, cpus: 1, memoryMiB: 512 }]);
  // As a spawn records them: the name used, and by which bot (its home is handed back to that bot only).
  seed.set("sideworkers.v1.used-names", JSON.stringify([`${FIXTURE.house}/${FIXTURE.worker}`]));
  seed.set("sideworkers.v1.used-by", JSON.stringify({ [`${FIXTURE.house}/${FIXTURE.worker}`]: FIXTURE.bot }));
  seed.close();

  const runtime = new FakeRuntime();
  /** The harnesses the daemon knows: delete `FAKE_HARNESS` to take the bot's away. */
  const agents = new Map([...knownAgents(), [FAKE_HARNESS, fakeHarness()]]);
  const lines: string[] = [];
  const channels = new Map<string, FakeChannel>();
  // With `houseSkills`, the workspaces' shared skills as the daemon has them: a VM whose harness has a skills directory mounts them.
  const services = testServices(paths, runtime, 50, options.houseSkills ? new HouseSkills(houseSkillsRoot(paths.stateDir)) : undefined, options.upstream);
  /** A fake channel for each of core's messenger kinds but the web chat: nothing reaches Telegram or Slack. */
  const fake = (house: House, channel: House["channels"][number]) => {
    const name = `${house.name}/${channelKey(channel)}`;
    if (!channels.has(name)) channels.set(name, new FakeChannel());
    return [channelKey(channel), { channel: channels.get(name)! }] as const;
  };
  /** The event log of the daemon started last: what core writes its lines to. */
  let lastEvents: EventLog | undefined;
  const deps = (store: SqliteStore) => {
    const events = new EventLog(paths.eventLog, (line) => lines.push(line));
    lastEvents = events;
    /**
     * With a registry: the daemon's own opener for the web chat and the plugins' kinds (their messengers, as
     * `runDaemon` opens them), a fake for core's messenger kinds (`fake`). Else a fake for every channel.
     */
    const registry = options.channels;
    const reservedPorts = new Set<number>();
    const real = registry && openChannels({ events, reservedPorts: () => reservedPorts, messengers: registry.messengers, needs: registry.needs });
    // Core's messenger kinds and Telegram's (a bundled plugin's, its Bot API never asked here) are faked; Telegram's
    // opens through its plugin when `realTelegram` (the step-4 gate's: its Bot API a fake one, `start`'s `outbound`).
    const faked = (kind: string) => kind !== "web" && (knownChannelKinds().has(kind) || (!options.realTelegram && telegramDescription.kinds.some((each) => each.spec.kind === kind)));
    return {
      paths, config, agents, pets: services.pets, revocations: services.revocations, events,
      // A config with no `daemon` section (a test's blank household.yaml) never takes a real Household's ports.
      defaultPorts: { agent: 0, web: 0 },
      messages: store, records: store, sessions: store,
      householdClock: true, turns: { store: store.turns, targets: store.turnTargets, commits: store.commits }, whatsapp: store.whatsapp,
      history: { search: async () => ({ records: [], more: false }) },
      openChannels: (houses: House[]) => {
        if (!real) return new Map(houses.map((house) => [house.name, new Map(house.channels.map((channel) => fake(house, channel)))]));
        const opened = real(houses.map((house) => ({ ...house, channels: house.channels.filter((channel) => !faked(channel.kind)) })));
        for (const house of houses) for (const channel of house.channels) if (faked(channel.kind)) opened.get(house.name)!.set(...fake(house, channel));
        return opened;
      },
      channelChecks: new Map(),
      // The Telegram plugin's Bot API, should anything ask it, is a port where nothing answers: never Telegram's.
      outbound: { origins: telegramOrigins("http://127.0.0.1:1"), resolve: publicResolve },
      ...(registry ? { channels: registry, reservedPorts } : {}),
      webAssets: async () => new Map([["/index.html", { body: new TextEncoder().encode("<!doctype html><title>Household</title>"), type: "text/html;charset=utf-8" }]]),
    };
  };
  let gateway: HostNetworkPlane | undefined;
  const fixture = {
    paths, config, runtime, agents, lines, channels, queued,
    /** The event log of the daemon started last (core's own lines go there). */
    events: () => lastEvents,
    /** The VMs' plane the daemons share (a new daemon process would have its own, with nothing listed yet). */
    pets: services.pets,
    /** The bots' admissions the daemon's gateway and agent API ask (`Revocations`). */
    revocations: services.revocations,
    /** Reloads the running daemon's config, as `house reload` does. */
    reload: () => callControl(paths.socket, "/reload"),
    /** The pets' capabilities (raw tokens), as the daemon's gateway has their digests. */
    get tokens() { return services.tokens; },
    /** Reads the token registry's file again before the next `start()`, as a new daemon process does. */
    reopenTokens: () => services.reopenTokens(),
    /** The gateway of the running daemon: what it was last told (its policy). */
    get gateway() { return gateway!; },
    /** The fixture's Telegram chat, once the daemon has opened it. */
    get channel() { return channels.get(`${FIXTURE.house}/${FIXTURE_CHANNEL}`); },
    /** Starts the daemon; `extra` replaces what the fixture gives it (its connectors' kinds, its plugins' outbound, say). */
    start: async (extra: Pick<DaemonDeps, "connectorKinds" | "plugins" | "purgeGiveUpMs" | "outbound" | "stopLeaseWaitMs" | "stopControl" | "keepers" | "reservations" | "signinSeam" | "signinGraceMs" | "loginService" | "stopSelf"> = {}) => {
      // Telegram through its plugin talks to whatever `outbound` says: never left to the fixture's default or the system's.
      if (options.realTelegram && !extra.outbound) throw new Error("realTelegram needs an outbound (its Bot API a fake's)");
      // The gateway on free ports, or on the instance's own, kept in its state (as `runtimeServices` starts it): then the
      // daemon reserves them before any plugin runs, as it does in production. The saved pair is checked again before
      // each start (`keptGatewayPorts`); another process can still take one of them after that check, before the daemon's
      // gateway listens on it (two test runs on one machine): then the start is made again on a fresh pair, as a lost file
      // makes it in production, at most twice.
      let store: SqliteStore;
      let daemon: Awaited<ReturnType<typeof startDaemon>>;
      for (let attempt = 1; ; attempt++) {
        const ports = options.gatewayPorts ? keptGatewayPorts(paths.stateDir) : undefined;
        gateway = services.network(ports);
        // As `runDaemon` opens it: the records count and delete plugins' legacy bot rows (scheduled tasks').
        store = new SqliteStore(database, undefined, legacyBotRows());
        live = store;
        // Plugins' data in the database as `runDaemon` gives it (memory's among them), unless the test gives its own.
        // A plugin turned off is turned on again at once here: its previous run's window (p4-design.md §2.6 c) is the
        // drain tests' to keep (they give their own `refreshWindow`).
        // python3 for plugins' programs as `runDaemon` resolves it (plugin Mail reads mailboxes with one).
        const plugins = { records: store.plugins, storage: store.pluginStorage(() => "aside"), ...PYTHON, ...extra.plugins, timeouts: { refreshWindow: 0, ...extra.plugins?.timeouts } };
        try {
          daemon = await startDaemon({ ...deps(store), network: gateway, ...extra, plugins });
          break;
        } catch (error) {
          live = undefined;
          store.close();
          if (!ports || attempt >= 3 || !takenGatewayPort(error, ports)) throw error;
          rmSync(gatewayPortsFile(paths.stateDir), { force: true });
        }
      }
      return { stop: async (signalledAt?: number) => { try { await daemon.stop(signalledAt); } finally { live = undefined; store.close(); } }, botScopes: () => daemon.botScopes(), context: (house: string, pet: string) => daemon.context(house, pet), redact: (text: string) => daemon.redact(text),
        /** An error nothing handled, attributed to plugin `id`'s code, as the process's guard hands it to the daemon (app/stray-errors.ts). */
        strayError: (id: string, ref?: string) => daemon.plugins.strayError(id, ref) };
    },
    /** What the database holds now, read on a connection of its own. */
    read: <T>(look: (store: SqliteStore) => T): T => {
      const store = new SqliteStore(database, undefined, legacyBotRows());
      try { return look(store); } finally { store.close(); }
    },
    api: (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) }),
    /**
     * Calls the agent API's MCP server as `pet` of `house`, the way the gateway relay would: with the placement and
     * generation of the token published for it (none for a name without a token), or `placement` when given.
     */
    mcp: async (pet: string, body: object, house: string = FIXTURE.house, placement?: string) => {
      const secret = readFileSync(`${paths.gatewaySecretsDir}/household-agent-api`, "utf8");
      const token = gateway!.policy.tokens.find((entry) => entry.house === house && entry.pet === pet);
      const shown = placement ?? token?.placement;
      const headers = { "x-household-secret": secret, "x-household-house": house, "x-household-pet": pet, ...(shown === undefined ? {} : { "x-household-placement": shown }), ...(token ? { "x-household-generation": token.sha256 } : {}), "content-type": "application/json" };
      const response = await fetch(`${gateway!.policy.agentApi}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) });
      return (await response.json()) as { result: any; error?: { code: number; message: string } };
    },
    /**
     * Calls the MCP server through the gateway's relay, as a VM does: with a pet token (`x-household-token`) and
     * whatever identity headers it likes, which the relay drops for the identity its token is.
     */
    relay: async (token: string, body: object, headers: Record<string, string> = {}) => {
      const response = await fetch(`${gateway!.relayUrl}/mcp`, { method: "POST", headers: { ...headers, "x-household-token": token, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) });
      if (!response.ok) throw new Error(`relay answered ${response.status}: ${await response.text()}`);
      return (await response.json()) as { result: any; error?: { code: number; message: string } };
    },
  };
  return fixture;
}
export type HouseholdFixture = Awaited<ReturnType<typeof householdFixture>>;

/**
 * The instance's gateway ports as `gatewayPorts` keeps them, checked again before each start: on a machine that runs
 * several test processes at once (CI runners sharing one Mac) another process may have taken a saved port since the last
 * start, which nothing reserves between them. A port taken meanwhile: the pair is chosen afresh (what a lost file does in
 * production: the bots' VMs are made again on the new ones).
 */
/** Whether `error` is a listen refused because another process holds one of `ports` (the gateway's proxy or relay). */
function takenGatewayPort(error: unknown, ports: GatewayPorts): boolean {
  if ((error as { code?: unknown } | null)?.code !== "EADDRINUSE") return false;
  const message = error instanceof Error ? error.message : String(error);
  return [ports.proxy, ports.relay].some((port) => new RegExp(`(?:[:\\s])${port}\\b`).test(message));
}

export function keptGatewayPorts(stateDir: string): GatewayPorts {
  const saved = savedGatewayPorts(stateDir);
  if (saved && (!freeOnLoopback(saved.proxy) || !freeOnLoopback(saved.relay))) rmSync(gatewayPortsFile(stateDir), { force: true });
  return gatewayPorts(stateDir);
}
