import { scoutAccessKey } from "../../src/app/scout-secret-access";
import { parkedLines, planParked, writeParked } from "../../src/app/parked";
import { SWEEP_MS } from "../../src/app/approvals";
import { homesRoot } from "../../src/app/homes";
import { saveThroughDaemon } from "../../src/app/export";
import { runCommand } from "../../src/infra/process";
import { HouseholdError } from "../../src/core/errors";
import { BackupLock } from "../../src/infra/backup-lock";
import { telegramOrigins, telegramPrivate } from "../plugins/telegram-kit";
import { bundledRegistry } from "../plugins/http-channel-kit";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { channelLines, signedOutLines } from "../../src/cli/status";
import { launchWords, notReady, restartsAtOnce, startDaemon, type ApiAnswer, type DaemonDeps, type DashboardLink, type ReloadReport, type StatusReport } from "../../src/app/daemon";
import { knownAgents } from "../../src/app/agents";
import { claudeCodeTmux, withClaudeCode } from "../plugins/claude-code-kit";
import type { AgentAdapter } from "../../src/core/agent";
import type { Clock } from "../../src/core/clock";
import type { KeeperOptions } from "../../src/core/credential-source";
import { MailConnectors } from "../../src/app/mail-connectors";
import { WhatsAppConnectors } from "../../src/app/whatsapp-connectors";
import { Revocations } from "../../src/app/revocations";
import { openChannels } from "../../src/app/channels";
import type { Opened } from "../../src/app/chat";
import { WebChannel } from "../../src/channel-adapters/web";
import { ConfigStore } from "../../src/infra/config-store";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { callControl, serveControl } from "../../src/infra/control-socket";
import { EventLog } from "../../src/infra/event-log";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { CRASH_LOOP_LINE } from "../../src/app/stray-errors";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { OutboundDialer } from "../../src/infra/outbound";
import { MigrationRegistry } from "../../src/infra/migration-registry";
import { coreMigrations } from "../../src/infra/sqlite-schema";
import { pluginHostMigrations } from "../../src/infra/plugin-store";
import { connectorHostMigrations } from "../../src/infra/connector-binding-store";
import { sourceHostMigrations } from "../../src/infra/source-house-store";
import { INBOX_HOST_OWNER } from "../../src/infra/inbox-host-store";
import { MemoryStore } from "../../src/plugins/memory/store";
import { bundledPlugins } from "../../src/app/plugins";
import { fakeClock, publicResolve, tempDir, waitFor, PYTHON } from "../helpers";
import { approvalRunFile } from "../../src/infra/approval-store";
import { holdInstanceLock, instanceLockFile } from "../../src/infra/instance-lock";
import { withBackupLocks } from "../../src/app/backup-guard";
import { runApprovals } from "../../src/cli/approvals";
import { createHash } from "node:crypto";
import type { HouseView } from "../../src/app/web-views";
import { FakeChannel, text } from "./fake-channel";
import { testServices } from "./test-services";
import { HostNetworkPlane } from "../../src/app/host-network-plane";
import { PetTokenRegistry } from "../../src/infra/pet-token-registry";
import { FakeRuntime } from "./fake-runtime";
import { channelKey, petPlaceKey } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { decide, openUntil, subjectHouse } from "../../src/core/egress";
import { identityOf, launchChanges } from "../../src/app/pet-plane";
import { HIDDEN } from "../../src/app/inbox-masking";
import { spyOn } from "bun:test";
import { createServer } from "node:net";
import { removeChannelLine, runMore } from "../../src/cli/commands";
import { editOrRoute } from "../../src/app/config-writes";
import { doctor, outboundFindings } from "../../src/app/doctor";
import { runEndpoints } from "../../src/cli/endpoints";
import { runInboxes } from "../../src/cli/inboxes";
import { runConnectors } from "../../src/cli/connectors";
import { runChat } from "../../src/cli/chat";
import type { InboxView } from "../../src/core/house-inboxes";
import type { ChatAgentsView, ChatPageView } from "../../src/core/chat-view";
import { setWorkers, storedRuns, storedWorkers } from "../agent-records-helpers";

const replyFormatJson = JSON.stringify(telegramPrivate.replyFormat).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

/** The machine the daemon bounds budgets and bot sizes by: the same on every runner, whatever its own size. */
const HOST = { cpus: 8, memoryMiB: 16384 };

/** The test Household's one key: every pet runs on it (the only one that fits). */
const KEY = "sk-ant-oat01-daemon-test-key";
const BOT = "777:token-of-a-bot-for-the-daemon-tests";

/** Each test's gateway, by its state dir: what the agent API helpers read the published policy from. */
const planes = new Map<string, HostNetworkPlane>();
const policyOf = (paths: ReturnType<typeof resolvePaths>) => planes.get(paths.stateDir)!.policy;

function setup() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\n`);
  // The kinds the daemon knows (core's, and the plugins' on, as it attaches its plugin host): what the config is read with.
  // Before it starts, the bundled messengers' as they describe themselves (Telegram's kinds: a config written first).
  const registry = bundledRegistry();
  const config = new ConfigStore(paths.configFile, registry.kinds, []);
  const runtime = new FakeRuntime();
  const agents = knownAgents();
  const store = new SqliteStore(":memory:");
  const lines: string[] = [];
  /** Channels opened, by house (its first), and by house, key and bot (the same while those stay, as the real opener does). */
  const channels = new Map<string, FakeChannel>();
  const known = new Map<string, FakeChannel>();
  const services = testServices(paths, runtime);
  const network = () => {
    const plane = services.network();
    planes.set(paths.stateDir, plane);
    return plane;
  };
  const deps = {
    paths,
    config,
    agents,
    host: HOST,
    network: network(),
    revocations: services.revocations,
    pets: services.pets,
    events: new EventLog(paths.eventLog, (line) => lines.push(line)),
    messages: store,
    records: store,
    // Scheduled turns' core side, which the bundled scheduled tasks plugin stands on (`ctx.turns`).
    turns: { store: store.turns, targets: store.turnTargets, commits: store.commits },
    // The bundled plugins but memory (what these tests send bots carries no memory block), and plugins' data in the
    // database as `runDaemon` gives it. Memory in a running Household: test/app/memory-daemon.test.ts.
    plugins: { bundled: bundledPlugins().filter((plugin) => (plugin.manifest as { household: { id: string } }).household.id !== "memory"), records: store.plugins, storage: store.pluginStorage(() => "aside"), ...PYTHON } as NonNullable<DaemonDeps["plugins"]>,
    history: { search: async () => ({ records: [], more: false }) },
    openChannels: (houses: House[]) =>
      new Map(
        houses.map((house) => {
          const opened = new Map(
            house.channels.map((channel) => {
              const name = `${house.name}/${channelKey(channel)}/${channel.token}`;
              if (!known.has(name)) known.set(name, new FakeChannel());
              return [channelKey(channel), { channel: known.get(name)! }];
            }),
          );
          const [first] = opened.values();
          if (first) channels.set(house.name, first.channel);
          return [house.name, opened];
        }),
      ),
    channelChecks: new Map(), // no field checked here (the web routes' tests check them)
    channels: registry,
    sessions: store,
    webAssets: async () => new Map([["/index.html", { body: new TextEncoder().encode("<!doctype html><title>Household</title>"), type: "text/html;charset=utf-8" }]]),
    // Inboxes' names are classified as owner destinations (p5-design.md §3.6): never by the network here.
    outbound: { resolve: publicResolve },
  };
  return { paths, config, runtime, lines, deps, network, channels, services };
}

const status = (socket: string) => callControl<StatusReport>(socket, "/status");

/** The house's private chat with the bot of `token` (chat 1, its owner), every pet the house has so far placed in it. */
async function connect(config: ConfigStore, house: string, token = BOT, chat = "1"): Promise<void> {
  const pets = (await config.load()).houses.find(({ name }) => name === house)!.pets.map(({ name }) => name);
  await config.addOwner(house, "telegram", chat);
  await config.addChannel(house, { kind: "telegram-private", token, chat, pets, ...(pets.length > 1 ? { default: pets[0] } : {}) });
}

test("status over the socket; config edits apply on reload; stop cleans up", async () => {
  const { paths, config, runtime, deps, network } = setup();
  await config.createHouse("work");
  expect(await status(paths.socket)).toBeUndefined();

  const daemon = await startDaemon(deps);
  try {
    expect(await status(paths.socket)).toMatchObject({ state: "running", subjects: [{ subject: { kind: "house", name: "work" } }] });
    await config.createHouse("home");
    const reloaded = await callControl<StatusReport>(paths.socket, "/reload");
    expect(reloaded!.subjects.map((s) => subjectHouse(s.subject))).toEqual(["work", "home"]);

    const callsBefore = [...runtime.calls];
    const second = { ...deps, network: network() };
    await expect(startDaemon(second)).rejects.toThrow("a daemon is already running");
    expect(runtime.calls).toEqual(callsBefore); // the running daemon's gateway was not touched
  } finally {
    await daemon.stop();
  }
  expect(existsSync(paths.socket)).toBe(false);
  expect(await status(paths.socket)).toBeUndefined();
});

test("while HOUSEHOLD_OUTBOUND_ORIGINS sends plugins' hosts to local test servers, status says so and doctor warns", async () => {
  const { paths, deps } = setup();
  const daemon = await startDaemon({ ...deps, outbound: { origins: new Map([["api.example.org:443", { scheme: "http", address: "127.0.0.1", port: 9911 }], ["files.example.org:8443", { scheme: "http", address: "127.0.0.1", port: 9912 }]]) } });
  try {
    const report = (await status(paths.socket))!;
    expect(report.outboundOverrides).toEqual(["api.example.org", "files.example.org:8443"]);
    expect(outboundFindings(report)).toEqual([{ ok: true, warning: true, text: "outbound overrides are on: api.example.org, files.example.org:8443 go to local test servers (HOUSEHOLD_OUTBOUND_ORIGINS)" }]);
  } finally {
    await daemon.stop();
  }
  const plain = setup();
  const off = await startDaemon(plain.deps);
  try {
    const report = (await status(plain.paths.socket))!;
    expect(report.outboundOverrides).toBeUndefined();
    expect(outboundFindings(report)).toEqual([]);
  } finally {
    await off.stop();
  }
});

test("a second start against a running daemon fails at its control socket having rewritten nothing: no approval, no mail send, no lineage", async () => {
  const { paths, config, deps, network } = setup();
  await config.createHouse("work");
  const daemon = await startDaemon(deps);
  try {
    const lineage = approvalRunFile(paths.stateDir);
    // The running daemon claimed the records as it started: its run is the lineage.
    expect(readFileSync(lineage, "utf8").trim()).toBe(deps.records.approvals.run);
    // What a start would end if it claimed them: an approval of another run, waiting; a mail send waiting.
    const at = Date.now();
    deps.records.approvals.insert({
      id: "a-other-run", provider: "connector:kind", operation: "things.create", operationVersion: 1, house: "work", agent: "alice", incarnation: "inc-1",
      accountId: "", account: "me", policy: "approval", durable: false, keyNamespace: "writes", idempotencyKey: "k-1", requestHash: "h-1", params: {},
      fingerprint: "", state: "pending", cards: [], run: "run-elsewhere", createdAt: at, updatedAt: at, expiresAt: at + 600_000, data: {},
    });
    deps.records.approvals.insert({
      id: "s-1", provider: "connector:mail", operation: "messages.send", operationVersion: 1, house: "work", agent: "alice", incarnation: "inc-1", connection: "c",
      accountId: "", account: "me@example.org", policy: "approval", durable: false, keyNamespace: "smtp", idempotencyKey: "k", requestHash: "h", params: {},
      fingerprint: "", state: "pending", cards: [], run: "run-elsewhere", createdAt: at, updatedAt: at, expiresAt: at + 600_000, data: {},
    });
    const approvals = JSON.stringify(deps.records.approvals.list());
    const lineageBefore = readFileSync(lineage, "utf8");

    await expect(startDaemon({ ...deps, network: network() })).rejects.toThrow("a daemon is already running");
    expect(JSON.stringify(deps.records.approvals.list())).toBe(approvals);
    expect(readFileSync(lineage, "utf8")).toBe(lineageBefore);
  } finally {
    await daemon.stop();
  }
});

test("as Household starts, an approval card an earlier run posted is closed in its chat, saying Household restarted; its record says it is", async () => {
  const { config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  const key = channelKey((await config.load()).houses.find(({ name }) => name === "work")!.channels[0]!);
  const at = Date.now();
  // This install's run before (its lineage): a restart, not a restore from elsewhere.
  const before = "run-00000000-0000-4000-8000-000000000001";
  writeFileSync(approvalRunFile(deps.paths.stateDir), `${before}\n`, { mode: 0o600 });
  const card = { channel: key, place: petPlaceKey("sibling", key), ref: "t.1.5", split: false, format: "html" as const, headline: "Send a WhatsApp message to +34600111222?", run: before, reposts: 0 };
  deps.records.approvals.insert({
    id: "a-before", provider: "connector:whatsapp", operation: "messages.send", operationVersion: 1, house: "work", agent: "sibling", connection: "c1",
    accountId: "", account: "Igor", policy: "approval", durable: false, keyNamespace: "writes", idempotencyKey: "k-before", requestHash: "h",
    params: { to: "+34600111222", text: "On my way" }, fingerprint: "", state: "pending", cards: [card], run: before,
    createdAt: at, updatedAt: at, expiresAt: at + 600_000, data: { label: "WhatsApp" },
  });
  const daemon = await startDaemon(deps);
  try {
    await waitFor(() => channels.get("work")?.replaced.some((edit) => edit.ref === card.ref) === true, 5000);
    const edit = channels.get("work")!.replaced.find((each) => each.ref === card.ref)!;
    expect(edit.text.split("\n").at(-1)).toBe("Not changed: Household restarted");
    await waitFor(() => deps.records.approvals.get("a-before")!.cards[0]!.closed === true);
    expect(deps.records.approvals.get("a-before")!.state).toBe("cancelled");
  } finally {
    await daemon.stop();
  }
});

test("house approvals over the control socket: listed with its workspace and bot, shown in full with its fingerprint, approved only on it; status counts what waits", async () => {
  const { paths, config, deps } = setup();
  await config.createHouse("work");
  const daemon = await startDaemon(deps);
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  try {
    const at = Date.now();
    const basis = JSON.stringify({ v: 1, preview: { kind: "message", what: "an email", to: "Ann <ann@example.org>", address: "ann@example.org", text: "Hello\nAnn\n\x1b]52;c;cm0gLXJm\x07\x9b2A\x1b[2K", shown: ["to", "text"] } });
    const fingerprint = createHash("sha256").update(basis).digest("hex");
    deps.records.approvals.insert({
      id: "a1b2c3d4-0000-4000-8000-000000000001", provider: "connector:mail", operation: "messages.send", operationVersion: 1, house: "work", agent: "sibling",
      accountId: "", account: "me@example.org", policy: "approval", durable: false, keyNamespace: "writes", idempotencyKey: "k-cli", requestHash: "h", params: {},
      basis, fingerprint, state: "pending", cards: [], run: deps.records.approvals.run, createdAt: at, updatedAt: at, expiresAt: at + 600_000, data: {},
    });
    await runApprovals(paths, "approvals", [], {});
    // No card was ever put to the owner for it (none is kept with it, none being posted): said apart from its decision.
    expect(said.at(-1)).toMatch(/^a1b2c3d4  work\/sibling  Email  Send an email to Ann <ann@example.org>\?  expires in 10 min · card not delivered$/);
    said.length = 0;
    await runApprovals(paths, "approvals", ["show", "a1b2c3d4"], {});
    expect(said).toContain("> Hello");
    expect(said).toContain("> Ann");
    // What steers a terminal (an OSC 52 writing the clipboard, a CSI moving the cursor) reaches it as codes only.
    expect(said).toContain("> ⟨U+001B⟩]52;c;cm0gLXJm⟨U+0007⟩⟨U+009B⟩2A⟨U+001B⟩[2K");
    for (const line of said) expect(line).not.toMatch(/[\x1b\x07\x9b]/);
    expect(said).toContain("card: Card not delivered: no card for it that can be answered is up in a chat; its card can't be resent: decide it in Approvals in the admin, or with house approvals");
    expect(said).toContain(`fingerprint: ${fingerprint.slice(0, 16)}`);
    expect(said).toContain(`Send: house approvals approve a1b2c3d4 --fingerprint ${fingerprint.slice(0, 16)}`);
    await expect(runApprovals(paths, "approvals", ["approve", "a1b2c3d4"], {})).rejects.toThrow("approving takes the fingerprint of what you were shown");
    await expect(runApprovals(paths, "approvals", ["approve", "a1b2c3d4"], { fingerprint: "0123456789abcdef" })).rejects.toThrow("it changed since you saw it");
    // The 16 characters shown, or the whole 64 the API returns, exactly: fewer (a prefix of it) or more are not what was shown.
    for (const given of [fingerprint.slice(0, 8), fingerprint.slice(0, 15), fingerprint.slice(0, 17), fingerprint.slice(0, 63), `${fingerprint}0`]) {
      for (const verb of ["approve", "deny"]) await expect(runApprovals(paths, "approvals", [verb, "a1b2c3d4"], { fingerprint: given })).rejects.toThrow("the 16 characters house approvals show a1b2c3d4 printed, or the full 64 the API returns");
    }
    // A whole fingerprint is compared whole: one that differs past the 16 shown is not it.
    for (const verb of ["approve", "deny"]) await expect(runApprovals(paths, "approvals", [verb, "a1b2c3d4"], { fingerprint: `${fingerprint.slice(0, 63)}${fingerprint.endsWith("0") ? "1" : "0"}` })).rejects.toThrow("it changed since you saw it");
    // Nothing of this run carries it out (it was not asked for through a connector here): refused, saying so; the short and the whole one alike.
    for (const given of [fingerprint.slice(0, 16), fingerprint, fingerprint.toUpperCase()]) await expect(runApprovals(paths, "approvals", ["approve", "a1b2c3d4"], { fingerprint: given })).rejects.toThrow("Nothing here can carry it out now");
    expect(deps.records.approvals.get("a1b2c3d4-0000-4000-8000-000000000001")!.state).toBe("pending");
    expect((await status(paths.socket))!.approvals).toEqual({ waiting: 1, unreadable: 0, undelivered: 1 });
    // Nothing in this run could post its card: a resend is refused, saying where it is decided.
    await expect(runApprovals(paths, "approvals", ["resend", "a1b2c3d4"], {})).rejects.toThrow("No card can be posted for it now: decide it in Approvals (or with house approvals)");
  } finally {
    log.mockRestore();
    await daemon.stop();
  }
});

test("the approvals' daily sweep is scheduled once the start has claimed what an earlier run left", async () => {
  const { deps } = setup();
  const scheduled: number[] = [];
  const daemon = await startDaemon({ ...deps, approvalTimers: (ms) => { scheduled.push(ms); return () => {}; } });
  try {
    expect(scheduled).toContain(SWEEP_MS);
  } finally {
    await daemon.stop();
  }
});

test("status reports the data the database's migration left as it was, and none when there is none", async () => {
  const { paths, config, deps } = setup();
  await config.createHouse("work");
  const problem = "the data of notes is version 3, newer than this Household knows (1): it is left as it is; update Household, or restore a backup from before";
  const daemon = await startDaemon({ ...deps, dataProblems: [problem] });
  try {
    expect((await status(paths.socket))!.dataProblems).toEqual([problem]);
  } finally {
    await daemon.stop();
  }
  const clean = await startDaemon(deps);
  try {
    expect((await status(paths.socket))!.dataProblems).toBeUndefined();
  } finally {
    await clean.stop();
  }
});

test("a reload deletes only what it is asked to: a bot gone from the config by hand and a stray of this Household are stopped and kept, another's untouched", async () => {
  const { paths, config, runtime, lines, deps, network } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "chair", { key: "claude" });
  let daemon = await startDaemon(deps);
  try {
    await waitFor(() => runtime.containers.has("household.work.sibling") && runtime.containers.has("household.work.chair"));
    // A VM of this Household no placement knows (a crash in between), and another Household's.
    runtime.containers.set("household.work.stray", { state: "running", labels: { "household.owner": "test", "household.house": "work", "household.pet": "stray" } });
    runtime.disks.add("household.work.stray.docker");
    runtime.containers.set("household.home.theirs", { state: "running", labels: { "household.owner": "you", "household.house": "home", "household.pet": "theirs" } });
    runtime.disks.add("household.home.theirs.docker");
    await config.removePet("work", "chair");
    runtime.calls = [];
    await callControl(paths.socket, "/reload");
    const states = () => Object.fromEntries([...runtime.containers].map(([name, { state }]) => [name, state]));
    expect(states()).toEqual({ "household.work.sibling": "running", "household.work.chair": "stopped", "household.work.stray": "stopped", "household.home.theirs": "running" });
    expect([...runtime.disks].sort()).toEqual(["household.home.theirs.docker", "household.work.chair.test.docker", "household.work.sibling.test.docker", "household.work.stray.docker"]);
    expect(runtime.calls.filter((call) => /^(rm|stop) /.test(call)).sort()).toEqual(["stop household.work.chair", "stop household.work.stray"]);
    expect((await status(paths.socket))!.kept!.map(({ pet, state, deletion }) => ({ pet, state, deletion }))).toEqual([{ pet: "chair", state: "stopped", deletion: undefined }, { pet: "stray", state: "stopped", deletion: undefined }]);
    expect(lines.filter((line) => line.includes("not in the config")).map((line) => line.replace(/^\S+ /, "")).sort()).toEqual([
      "bot work/chair: stopped, not in the config; its VM and Docker disk are kept: delete it with `house bot remove work chair` or add it back",
      "bot work/stray: stopped, not in the config; its VM and Docker disk are kept: delete it with `house bot remove work stray` or add it back",
    ]);
    // A restart deletes none of them either: the first reload has no placements before it, and goes by intents alone.
    await daemon.stop();
    daemon = await startDaemon({ ...deps, network: network() });
    expect(states()).toEqual({ "household.work.sibling": "running", "household.work.chair": "stopped", "household.work.stray": "stopped", "household.home.theirs": "running" });
    expect([...runtime.disks]).toHaveLength(4);
    // Put back, the bot runs on its kept VM again, its disk as it was.
    await config.addPet("work", "chair", { key: "claude" });
    await callControl(paths.socket, "/reload");
    expect(runtime.containers.get("household.work.chair")?.state).toBe("running");
    expect((await status(paths.socket))!.kept!.map(({ pet }) => pet)).toEqual(["stray"]);
  } finally { await daemon.stop(); }
});

test("a reload reads its VMs once, before it changes any: a stray there by then is stopped and kept, never deleted", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "chair", { key: "claude" });
  const daemon = await startDaemon(deps);
  try {
    await waitFor(() => runtime.containers.has("household.work.sibling") && runtime.containers.has("household.work.chair"));
    // Each read of this Household's VMs before the reload changes one finds a stray that has just appeared.
    let watching = false, acted = false;
    const strays: string[] = [];
    const list = runtime.listContainers.bind(runtime);
    runtime.listContainers = async (label) => {
      if (watching && !acted && label === "household.owner=test") {
        const name = `household.work.stray-${strays.length + 1}`;
        strays.push(name);
        runtime.containers.set(name, { state: "running", labels: { "household.owner": "test", "household.house": "work", "household.pet": name.split(".")[2]! } });
        runtime.disks.add(`${name}.docker`);
      }
      return list(label);
    };
    for (const method of ["removeContainer", "runContainer", "stopContainer", "startContainer"] as const) {
      const original = (runtime[method] as (...args: never[]) => Promise<void>).bind(runtime);
      (runtime as unknown as Record<string, unknown>)[method] = async (...args: never[]) => { if (watching) acted = true; return original(...args); };
    }
    await config.removePet("work", "chair");
    watching = true;
    await callControl(paths.socket, "/reload");
    expect(strays).toHaveLength(1); // one read before the first change
    expect([...runtime.containers.keys()].sort()).toEqual(["household.work.chair", "household.work.sibling", ...strays].sort());
    expect([...runtime.containers].filter(([, { state }]) => state === "stopped").map(([name]) => name).sort()).toEqual(["household.work.chair", ...strays].sort());
    expect([...runtime.disks]).toHaveLength(3);
  } finally { await daemon.stop(); }
});

test("`house bot remove` (the API) deletes a bot's VM and disk, and those of one kept since it left the config by hand; its files as chosen", async () => {
  const { paths, config, runtime, lines, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "chair", { key: "claude" });
  await config.addPet("work", "desk", { key: "claude" });
  const daemon = await startDaemon(deps);
  const api = (method: "DELETE" | "GET", path: string) => callControl<ApiAnswer>(paths.socket, "/api", { method, path });
  try {
    await waitFor(() => ["sibling", "chair", "desk"].every((pet) => runtime.containers.has(`household.work.${pet}`)));
    // In the config: it leaves it, and its VM and disk go.
    expect((await api("DELETE", "/api/houses/work/pets/chair?files=keep"))!.status).toBe(200);
    expect((await config.load()).houses[0]!.pets.map(({ name }) => name)).toEqual(["sibling", "desk"]);
    expect(runtime.containers.has("household.work.chair")).toBe(false);
    expect(runtime.disks.has("household.work.chair.test.docker")).toBe(false);
    // Its memory is nothing core names: these tests run without the memory plugin, and the line claims none.
    expect(lines.some((line) => line.includes("removed household.work.chair and its Docker disk, as asked; its home archived in ") && line.endsWith(", with what the plugins that are on keep of it; its scheduled tasks, its queue and those plugins' data of it cleared"))).toBe(true);
    // Kept since it left the config by hand: the same.
    await config.removePet("work", "desk");
    await callControl(paths.socket, "/reload");
    const desk = identityOf(runtime.containers.get("household.work.desk")!);
    expect((await api("GET", "/api/kept-vms"))!.body).toEqual([{ house: "work", pet: "desk", state: "stopped", vm: desk }]);
    expect((await api("DELETE", "/api/houses/work/pets/desk?files=keep"))!.status).toBe(200);
    expect(runtime.containers.has("household.work.desk")).toBe(false);
    expect(runtime.disks.has("household.work.desk.test.docker")).toBe(false);
    expect((await api("GET", "/api/kept-vms"))!.body).toEqual([]);
    expect((await status(paths.socket))!.kept).toBeUndefined();
    expect(JSON.parse(deps.records.get("deletions.v1")!)).toEqual([]);
    // Neither: refused, and nothing changes.
    expect(await api("DELETE", "/api/houses/work/pets/nobody?files=keep")).toMatchObject({ status: 404, body: { error: "workspace 'work' has no bot 'nobody'" } });
    expect([...runtime.containers.keys()]).toEqual(["household.work.sibling"]);
  } finally { await daemon.stop(); }
});

test("a deletion survives failures and restarts, phase by phase: its VM, then the disk it proved its own; the bot stays listed and retryable meanwhile", async () => {
  const { paths, config, runtime, lines, deps, network } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "chair", { key: "claude" });
  let daemon = await startDaemon(deps);
  const intents = () => JSON.parse(deps.records.get("deletions.v1") ?? "[]") as { pet: string; phase: string; failure?: string }[];
  const api = (method: "DELETE" | "GET", path: string) => callControl<ApiAnswer>(paths.socket, "/api", { method, path });
  const remove = runtime.removeContainer.bind(runtime);
  const removeDisk = runtime.removeDisk.bind(runtime);
  try {
    await waitFor(() => runtime.containers.has("household.work.sibling") && runtime.containers.has("household.work.chair"));
    const chair = identityOf(runtime.containers.get("household.work.chair")!);
    // The VM cannot be removed now: the bot is out of the config, its VM stopped meanwhile, the deletion stays asked.
    runtime.removeContainer = async (name) => { if (name === "household.work.chair") throw new Error("runtime busy"); return remove(name); };
    expect(await api("DELETE", "/api/houses/work/pets/chair?files=keep")).toMatchObject({ status: 200, body: { deleting: ["chair"] } });
    expect(runtime.containers.get("household.work.chair")?.state).toBe("stopped");
    expect(intents()).toMatchObject([{ house: "work", pet: "chair", reason: "bot", vm: chair, phase: "removing", failure: "runtime busy" }]);
    expect((await status(paths.socket))!.kept).toEqual([{ house: "work", pet: "chair", state: "stopped", vm: chair, deletion: { state: "failed", note: "runtime busy", files: "keep" } }]);
    expect(lines.some((line) => line.includes("bot work/chair: its VM and Docker disk could not be deleted yet (each reload tries again): runtime busy"))).toBe(true);
    // Removed again: no "unknown bot", it is tried again (and fails again).
    expect(await api("DELETE", "/api/houses/work/pets/chair?files=keep")).toMatchObject({ status: 200, body: { deleting: ["chair"] } });
    expect(intents()).toHaveLength(1);
    await daemon.stop();
    // After a restart: its VM goes; its disk cannot yet, and the intent knows its VM is gone.
    runtime.removeContainer = remove;
    runtime.removeDisk = async (name) => { if (name === "household.work.chair.test.docker") throw new Error("disk busy"); return removeDisk(name); };
    daemon = await startDaemon({ ...deps, network: network() });
    expect(runtime.containers.has("household.work.chair")).toBe(false);
    expect(runtime.disks.has("household.work.chair.test.docker")).toBe(true);
    expect(intents()).toMatchObject([{ pet: "chair", phase: "vm-gone", failure: "disk busy" }]);
    expect((await status(paths.socket))!.kept).toEqual([{ house: "work", pet: "chair", state: "gone", vm: chair, deletion: { state: "failed", note: "disk busy", files: "keep" } }]);
    await daemon.stop();
    // After another: its disk goes, and nothing is left to delete.
    runtime.removeDisk = removeDisk;
    daemon = await startDaemon({ ...deps, network: network() });
    expect(runtime.disks.has("household.work.chair.test.docker")).toBe(false);
    expect(intents()).toEqual([]);
    expect([...runtime.containers.keys()]).toEqual(["household.work.sibling"]);
  } finally { await daemon.stop(); }
});

test("web UI: `house dashboard`'s link signs a browser in; its writes reload like the CLI's; its session survives a restart", async () => {
  const { paths, config, deps, network, channels } = setup();
  // A fixed port, so the restarted daemon is on the same one: the cookie's name says which.
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = free.port!;
  await free.stop(true);
  writeFileSync(paths.configFile, readFileSync(paths.configFile, "utf8").replace("webPort: 0", `webPort: ${port}`));
  await config.createHouse("work");
  const database = join(paths.stateDir, "household.db");
  const daemon = await startDaemon({ ...deps, sessions: new SqliteStore(database) });
  const link = async () => ((await callControl<DashboardLink>(paths.socket, "/dashboard")) as { url: string }).url;
  let cookie = "";
  try {
    const url = await link();
    expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/login\\?token=[\\w-]{43}$`));
    expect((await status(paths.socket))!.web).toEqual({ url: `http://127.0.0.1:${port}` });
    const login = await fetch(url, { redirect: "manual" });
    expect(login.status).toBe(303);
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect(cookie).toStartWith(`household_session_${port}=`);
    const origin = new URL(url).origin;
    expect(await (await fetch(`${origin}/`)).text()).toContain("<title>Household</title>");

    const created = await fetch(`${origin}/api/houses`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ name: "lab" }) });
    expect(created.status).toBe(201);
    expect((await status(paths.socket))!.subjects.map((s) => subjectHouse(s.subject))).toEqual(["work", "lab"]);

    await connect(config, "lab", "telegram-lab", "5"); // with the CLI, say: the next write's reload sees it
    const allowed = await fetch(`${origin}/api/houses/lab/allow`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ host: "example.com" }) });
    expect(allowed.status).toBe(200);
    expect(channels.get("lab")).toBeDefined(); // opened by that reload, no restart
  } finally {
    await daemon.stop();
  }

  const restarted = await startDaemon({ ...deps, network: network(), sessions: new SqliteStore(database) });
  try {
    const origin = new URL(await link()).origin;
    expect((await fetch(`${origin}/api/me`, { headers: { cookie } })).status).toBe(200);
  } finally {
    await restarted.stop();
  }
});

test("web UI off when its port is taken or its files do not build: logged, shown, and everything else runs", async () => {
  const { paths, config, runtime, lines, deps, network } = setup();
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("someone else") });
  writeFileSync(paths.configFile, readFileSync(paths.configFile, "utf8").replace("webPort: 0", `webPort: ${taken.port}`));
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  try {
    const daemon = await startDaemon(deps);
    try {
      const off = { off: `port ${taken.port} is taken: set daemon.webPort in the config, then restart` };
      expect(await callControl(paths.socket, "/dashboard")).toEqual(off);
      expect((await status(paths.socket))!).toMatchObject({ state: "running", web: off, pets: [{ pet: "sibling", state: "running" }] });
      expect(runtime.calls).toContain("run household.work.sibling");
      expect(lines.some((line) => line.includes(`ERROR web UI off: port ${taken.port} is taken`))).toBe(true);
    } finally {
      await daemon.stop();
    }
  } finally {
    await taken.stop(true);
  }

  writeFileSync(paths.configFile, readFileSync(paths.configFile, "utf8").replace(`webPort: ${taken.port}`, "webPort: 0"));
  const unbuilt = await startDaemon({ ...deps, network: network(), webAssets: async () => Promise.reject(new Error("the web UI did not build")) });
  try {
    expect(await callControl(paths.socket, "/dashboard")).toEqual({ off: "the web UI did not build" });
  } finally {
    await unbuilt.stop();
  }
});

test("a broken config fails the reload and keeps the previous subjects", async () => {
  const { paths, config, lines, deps } = setup();
  await config.createHouse("work");
  const daemon = await startDaemon(deps);
  try {
    await Bun.write(paths.configFile, "houses:\n  work: {}\n");
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("daemon: invalid config");
    expect((await status(paths.socket))!.subjects.map((s) => subjectHouse(s.subject))).toEqual(["work"]);
    expect(lines.some((line) => line.includes("ERROR reload failed"))).toBe(true);
  } finally {
    await daemon.stop();
  }
});

test("a reload that fails is logged once with the config's secrets and credential shapes out", async () => {
  const { config, lines, deps, runtime, paths } = setup();
  await config.createHouse("work");
  const daemon = await startDaemon(deps);
  try {
    // The key's value in base64 (no shape to know it by) and a URL with credentials, in the runtime's own words.
    runtime.listContainers = async () => { throw new Error(`docker said ${btoa(KEY)} at https://u:pw@registry.example/v2?token=abc123`); };
    // The CLI is told a ref, never the raw text: not the key, not the URL's token.
    const told = await callControl(paths.socket, "/reload").then(() => "", (error: Error) => error.message);
    expect(told).toMatch(/^daemon: internal error \(ref [0-9a-f]{8}\): see Household's log$/);
    expect(told).not.toContain(btoa(KEY));
    expect(told).not.toContain("abc123");
    const failed = lines.filter((line) => line.includes("ERROR reload failed"));
    expect(failed).toHaveLength(1);
    // The CLI's ref is in the log too, with the error masked the same way.
    const ref = /ref ([0-9a-f]{8})/.exec(told)![1]!;
    expect(lines.find((line) => line.includes(`control /reload failed (ref ${ref})`))).toContain("[redacted]");
    expect(failed[0]).toContain("docker said [redacted] at https://[redacted]@registry.example/v2?[redacted]");
    expect(lines.join("\n")).not.toContain(btoa(KEY));
    expect(lines.join("\n")).not.toContain("abc123");
  } finally {
    await daemon.stop();
  }
});

test("a reload failure goes on as it was even when its log line cannot be written", async () => {
  const { config, deps, runtime, paths } = setup();
  await config.createHouse("work");
  // The event log fails exactly when the failure is told to it.
  const events = new EventLog(paths.eventLog, (line) => { if (line.includes("reload failed")) throw new Error("terminal gone"); });
  const daemon = await startDaemon({ ...deps, events });
  try {
    runtime.listContainers = async () => { throw new Error("the runtime's own failure"); };
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow(/internal error \(ref [0-9a-f]{8}\)/);
  } finally {
    await daemon.stop();
  }
});

test("a reload applies the network policy and the channels: a gone one stops, a new one opens, no restart", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  await config.createHouse("work");
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  try {
    const channel = channels.get("work")!;
    await config.removeChannel("work", "1");
    await connect(config, "work", "telegram-other", "2");
    await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("allow: []", "allow: [example.com]"));
    runtime.calls = [];
    const reloaded = await callControl<ReloadReport>(paths.socket, "/reload");
    expect(reloaded!.warnings).toEqual([]);
    expect(channel.stopped).toBe(true);
    expect(channels.get("work")).not.toBe(channel);
    expect(channels.get("work")!.stopped).toBe(false);
    expect(reloaded!.subjects[0]!.policy.allow).toContainEqual({ host: "example.com", port: 443 });
    expect(policyOf(paths).rules[0]!.policy.allow).toContainEqual({ host: "example.com", port: 443 }); // in force at the gateway
  } finally {
    await daemon.stop();
  }
});

test("a bot's home that names nothing it is in is said at reload, and the reload goes on", async () => {
  const { paths, config, deps } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("title: Sibling", "title: Sibling\n        home: \"-5560911573\""));
  const daemon = await startDaemon(deps);
  try {
    const reloaded = await callControl<ReloadReport>(paths.socket, "/reload");
    expect(reloaded!.warnings).toEqual(["houses.work.pets.sibling.home: '-5560911573' is not the chat of a two-way channel this bot is in, nor web: its notices go where they would with none set"]);
  } finally {
    await daemon.stop();
  }
});

test("while starting, status answers and reloads wait for the startup to finish", async () => {
  const { paths, config, runtime, deps } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  let finishBuild = () => {};
  runtime.gate = new Promise((resolve) => (finishBuild = resolve)); // the pet's image build
  const starting = startDaemon(deps);
  await waitFor(() => runtime.calls.some((call) => call.startsWith("build ")));
  expect(await status(paths.socket)).toMatchObject({ state: "starting", operations: [{ house: "work", pet: "sibling", phase: "preparing image and mounts", elapsedMs: expect.any(Number) }] });
  await config.createHouse("home");
  const reload = callControl<StatusReport>(paths.socket, "/reload");
  finishBuild();
  expect((await reload)!.subjects.map((s) => subjectHouse(s.subject))).toEqual(["work", "home"]);
  const daemon = await starting;
  expect((await status(paths.socket))!.operations).toBeUndefined();
  await daemon.stop();
});

test("status exposes the pending startup phase when the runtime inventory is stuck and coalesces probes", async () => {
  const { paths, config, runtime, deps } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const list = runtime.listContainers.bind(runtime);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let reads = 0;
  let blocked = false;
  runtime.listContainers = async label => {
    blocked ||= deps.pets.progress.pending.some(operation => operation.phase === "reading VM inventory");
    if (blocked) { reads++; await gate; }
    return list(label);
  };
  const starting = startDaemon(deps);
  try {
    await waitFor(() => reads === 1);
    const reports = await Promise.all([status(paths.socket), status(paths.socket)]);
    for (const report of reports) expect(report).toMatchObject({
      state: "starting", petStatusUnavailable: true,
      operations: [{ phase: "reading VM inventory", elapsedMs: expect.any(Number) }],
      pets: [{ house: "work", pet: "sibling", state: "unknown" }],
    });
    expect(reads).toBe(2); // One lifecycle read and one shared status read.
  } finally { finish(); await (await starting).stop(); }
});

test("a status probe completing after its response deadline is cached and labelled on later slow reads", async () => {
  const { paths, config, runtime, deps } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const daemon = await startDaemon(deps);
  const list = runtime.listContainers.bind(runtime);
  const readers: (() => void)[] = [];
  let completed = 0;
  runtime.listContainers = async label => {
    await new Promise<void>(resolve => { readers.push(resolve); });
    const result = await list(label);
    completed++;
    return result;
  };
  try {
    expect((await status(paths.socket))!.petStatusUnavailable).toBe(true);
    runtime.containers.get("household.work.sibling")!.state = "paused";
    readers.shift()!();
    await waitFor(() => completed === 1);
    const report = (await status(paths.socket))!;
    expect(report.petStatusUnavailable).toBeUndefined();
    expect(report.petStatusAgeMs).toEqual(expect.any(Number));
    expect(report.pets[0]!.state).toBe("paused");
  } finally {
    for (const finish of readers) finish();
    await daemon.stop();
  }
});

test("an unavailable status probe does not claim a disabled bot has stopped while shutdown is pending", async () => {
  const { paths, config, runtime, deps } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const daemon = await startDaemon(deps);
  const stop = runtime.stopContainer.bind(runtime);
  const list = runtime.listContainers.bind(runtime);
  let stopping = false;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  runtime.stopContainer = async name => { stopping = true; await gate; await stop(name); };
  runtime.listContainers = async label => { if (stopping) await gate; return list(label); };
  let reload: Promise<unknown> | undefined;
  try {
    await config.updatePet("work", "sibling", { enabled: false });
    reload = callControl(paths.socket, "/reload");
    await waitFor(() => stopping);
    const report = (await status(paths.socket))!;
    expect(runtime.containers.get("household.work.sibling")!.state).toBe("running");
    expect(report.petStatusUnavailable).toBe(true);
    expect(report.pets[0]!.state).toBe("unknown");
  } finally {
    stopping = false;
    finish();
    await reload;
    await daemon.stop();
  }
});

test("stop waits for an in-flight reload before it stops the gateway", async () => {
  const { paths, config, runtime, deps } = setup();
  const daemon = await startDaemon(deps);
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  let finishBuild = () => {};
  runtime.gate = new Promise((resolve) => (finishBuild = resolve));
  const reload = callControl(paths.socket, "/reload");
  await waitFor(() => runtime.calls.some((call) => call.startsWith("build ")));
  const stopped = daemon.stop();
  await Bun.sleep(20);
  finishBuild();
  await stopped;
  expect(await reload).toMatchObject({ subjects: [{ subject: { name: "work" } }] });
});

test("a socket left by a dead daemon does not block start", async () => {
  const { paths, deps } = setup();
  mkdirSync(paths.stateDir, { recursive: true });
  // A process that binds the socket and dies without cleaning up.
  const script = `Bun.listen({ unix: ${JSON.stringify(paths.socket)}, socket: { data() {} } }); process.kill(process.pid, "SIGKILL");`;
  Bun.spawnSync(["bun", "-e", script]);
  expect(existsSync(paths.socket)).toBe(true);
  const daemon = await startDaemon(deps);
  expect(await status(paths.socket)).toMatchObject({ state: "running", subjects: [], pets: [] });
  await daemon.stop();
});

test("the gateway's connections land in the event log as they happen", async () => {
  const { paths, lines, deps } = setup();
  const daemon = await startDaemon(deps);
  try {
    // A caller with no pet's token, as a stray process on the host would be (credentials it made up: with none at all
    // it is only asked for them, which is no refusal).
    const socket = await Bun.connect({ hostname: "127.0.0.1", port: deps.network.proxyPort, socket: { data() {} } });
    socket.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic ${btoa("household:made-up")}\r\n\r\n`);
    await waitFor(() => lines.some((line) => line.includes("DENY")));
    socket.end();
    // An unidentified caller's request shows no text of its own (P6.4a H4/AQ2): who it came from, the verdict, a fixed reason.
    expect(lines.find((line) => line.includes("DENY"))).toMatch(/^\d\d:\d\d:\d\d DENY  unknown 127\.0\.0\.1(:\d+)? CONNECT \[a request from an unidentified caller\] \(unidentified caller\)$/);
    const events = (await Bun.file(paths.eventLog).text()).trim().split("\n").map((line) => JSON.parse(line));
    expect(events.find((event) => event.type === "proxy")).toMatchObject({ type: "proxy", kind: "connect", verdict: "DENY", target: "[a request from an unidentified caller]" });
    expect(existsSync(join(paths.stateDir, "gateway"))).toBe(false); // no gateway log file of its own
  } finally {
    await daemon.stop();
  }
});

test("pets come up; the house gets the hosts its pets' keys go to; each pet's key reaches the gateway, by pet", async () => {
  const { paths, config, runtime, lines, deps } = setup();
  runtime.output = () => "❯\u00a0\n  ⏵⏵ bypass permissions on (shift+tab to cycle)";
  await config.createHouse("work");
  await config.addKey("api", { provider: "anthropic", value: "sk-ant-api03-daemon-test-key" });
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "chair", { key: "api" });
  const daemon = await startDaemon(deps);
  try {
    const report = (await status(paths.socket))!;
    const anthropic = { host: "api.anthropic.com", port: 443 };
    expect(report.subjects[0]!.intercept).toEqual([anthropic]);
    // `allow:` is empty in the config; the hosts the keys go to are what makes api.anthropic.com reachable.
    expect(report.subjects[0]!.policy.allow).toEqual([anthropic]);
    expect(report.pets.map((pet) => `${pet.pet} ${pet.state}`)).toEqual(["sibling running", "chair running"]);
    expect(lines.some((line) => line.includes("bot work/sibling started"))).toBe(true);
    // Each key's value in the gateway's dir; the policy names which pet gets which, by pet, never by value.
    expect(readdirSync(paths.gatewaySecretsDir).sort()).toEqual(["household-agent-api", "key.api", "key.claude"]);
    expect(readFileSync(`${paths.gatewaySecretsDir}/key.claude`, "utf8")).toBe(KEY);
    const policy = JSON.stringify(policyOf(paths));
    expect(JSON.parse(policy).keys).toEqual([
      { house: "work", pet: "sibling", credentials: [{ target: anthropic, header: "authorization", prefix: "Bearer ", secret: "key.claude", strip: ["authorization", "x-api-key"] }], placement: "bot" },
      { house: "work", pet: "chair", credentials: [{ target: anthropic, header: "x-api-key", prefix: "", secret: "key.api", strip: ["x-api-key", "authorization"] }], placement: "bot" },
    ]);
    expect(policy).not.toContain(KEY);
    // The pet holds the placeholder of its key's kind, never a value.
    const env = (pet: string) => runtime.specs.find((spec) => spec.name === `household.work.${pet}`)!.env!;
    expect(Object.keys(env("sibling"))).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(Object.keys(env("chair"))).toContain("ANTHROPIC_API_KEY");
    expect(JSON.stringify(runtime.specs)).not.toContain("daemon-test-key");
    expect(lines.join("\n")).not.toContain("daemon-test-key");
  } finally {
    await daemon.stop();
  }
  expect(runtime.containers.has("household.work.sibling")).toBe(true); // pets outlive the daemon
});

/**
 * A harness like Claude Code's under another name, its session in a file of its own (one a reset would clear), its skills
 * in folders of its own (Claude Code's plugin, on beside it, may share no harness's skills folder).
 */
const tester = (withoutToken: "empty" | "refuse" = "empty", own: Partial<AgentAdapter> = {}): AgentAdapter => ({ ...claudeCodeTmux, name: "tester", sessionFile: ".tester-session", skillsDirectory: ".tester/skills", workspaceSkillsDirectory: ".tester/skills", accepts: [{ ...claudeCodeTmux.accepts![0]!, withoutToken }], ...own });

/** What the daemon's status says each bot that cannot run as configured needs, and which run on their last working settings. */
const placement = async (paths: ReturnType<typeof resolvePaths>) => {
  const report = (await status(paths.socket))!;
  return { unavailable: (report.unavailable ?? []).map(({ pet, needs }) => `${pet}: ${needs}`), onLast: (report.onLast ?? []).map(({ pet, needs }) => `${pet}: ${needs}`), states: report.pets.map(({ pet, state }) => `${pet} ${state}`) };
};

test("one bot's wrong model or key holds up no other: it keeps its last working model, or is stopped and kept; once fixed it runs again", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "chair", { key: "claude" });
  const daemon = await startDaemon(deps);
  try {
    runtime.calls = [];
    // Its features as createHouse wrote them, kept in each rewrite: a switch changed would restart its bots too.
    const keys = `keys:\n  claude: {provider: anthropic, value: ${KEY}}\n  gpt: {provider: openai, value: sk-x}\n`;
    await Bun.write(paths.configFile, `${keys}houses:\n  work:\n    network: {allow: []}\n    features: {scouts: false, sideworkers: false}\n    pets:\n      sibling: {key: claude, model: opus-typo}\n      chair: {key: gpt}\n      cousin: {key: claude}\n`);
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    expect(warnings).toContain("workspace work: bot sibling runs on its last working model: unknown model 'opus-typo' for harness claude-code-tmux (its models: opus, sonnet, haiku, fable)");
    expect(warnings).toContain("workspace work: bot chair is unavailable: needs its key: key 'gpt' is an openai key, and claude-code-tmux takes anthropic keys");
    // The new bot starts; the one with a typo runs on as it was; the one that cannot run is stopped, its VM kept.
    expect(runtime.calls).toContain("run household.work.cousin");
    expect(runtime.calls.filter((call) => call.endsWith("household.work.sibling"))).toEqual([]);
    expect(runtime.calls).toContain("stop household.work.chair");
    expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
    expect(runtime.containers.get("household.work.chair")!.state).toBe("stopped");
    expect(await placement(paths)).toEqual({ unavailable: ["chair: key"], onLast: ["sibling: model"], states: ["sibling running", "cousin running", "chair unavailable"] });
    expect(policyOf(paths).keys!.map(({ pet }) => pet)).toEqual(["sibling", "cousin"]);

    // Fixed: the next reload starts it again, and the typo's bot moves to the model it names now.
    runtime.calls = [];
    await Bun.write(paths.configFile, `${keys}houses:\n  work:\n    network: {allow: []}\n    features: {scouts: false, sideworkers: false}\n    pets:\n      sibling: {key: claude, model: sonnet}\n      chair: {key: claude}\n      cousin: {key: claude}\n`);
    expect((await callControl<ReloadReport>(paths.socket, "/reload"))!.warnings.filter((warning) => warning.includes("unavailable") || warning.includes("last working"))).toEqual([]);
    expect(runtime.calls).toContain("start household.work.chair");
    expect(await placement(paths)).toEqual({ unavailable: [], onLast: [], states: ["sibling running", "chair running", "cousin running"] });
  } finally {
    await daemon.stop();
  }
});

test("a bot whose harness is gone is stopped, never removed nor its session reset; its grants and queue stay, and it runs again with its harness", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  Object.assign(runtime, { resetSession: async (_volume: unknown, file: string) => { runtime.calls.push(`reset ${file}`); } });
  const agents = new Map(knownAgents()).set("tester", tester());
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude", agent: "tester" });
  await config.addPet("work", "chair", { title: "Chair", key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon({ ...deps, agents, networkResolve: async () => ["140.82.112.6"] });
  try {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    expect(JSON.parse((await pending).result.content[0].text).status).toBe("temporary");
    const grants = async () => (await status(paths.socket))!.subjects[0]!.grants!.map(({ pet, entry }) => `${pet} ${entry.host}`);

    agents.delete("tester");
    runtime.calls = [];
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    expect(warnings).toContain("workspace work: bot sibling is unavailable: needs its harness: unknown harness 'tester' (known harnesses: claude-code-tmux, codex-app-server)");
    expect(runtime.calls).toEqual(["stop household.work.sibling"]); // stopped: not removed, its session not reset
    expect(runtime.containers.get("household.work.sibling")!.state).toBe("stopped");
    expect(await placement(paths)).toEqual({ unavailable: ["sibling: harness"], onLast: [], states: ["chair running", "sibling unavailable"] });
    // The admin shows it so, with what it needs.
    const view = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "GET", path: "/api/houses/work" }))!.body as HouseView;
    expect(view.pets.map(({ name, state, availability }) => [name, state, availability?.needs ?? null])).toEqual([["sibling", "unavailable", "harness"], ["chair", "running", null]]);
    expect(await grants()).toEqual(["sibling api.github.com"]);
    expect(policyOf(paths).tokens.map(({ pet }) => pet)).toEqual(["chair"]);
    // What reaches it meanwhile is kept in its queue, and its sender is told it waits.
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "when you are back" })).toMatchObject({ queued: 1, waiting: true });
    expect(deps.messages.unfinished("work", "sibling").map(({ text, status }) => `${status} ${text}`)).toEqual(["received when you are back"]);

    agents.set("tester", tester());
    runtime.calls = [];
    expect((await callControl<ReloadReport>(paths.socket, "/reload"))!.warnings.filter((warning) => warning.includes("unavailable"))).toEqual([]);
    expect(runtime.calls.filter((call) => call.endsWith("household.work.sibling") && !call.startsWith("launch"))).toEqual(["start household.work.sibling"]); // its own VM, started again
    await waitFor(() => runtime.execs.includes("household.work.sibling: tmux load-buffer -b household - < when you are back"));
    expect(await placement(paths)).toEqual({ unavailable: [], onLast: [], states: ["sibling running", "chair running"] });
    expect(await grants()).toEqual(["sibling api.github.com"]);
    expect(runtime.calls.filter((call) => call.startsWith("reset") || call.startsWith("rm"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("the daemon starts with a bot that cannot run: the others run, and its messages are kept until it can", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {agent: tester, key: claude}\n      chair: {key: claude}\n`);
  const daemon = await startDaemon(deps);
  try {
    expect(await placement(paths)).toEqual({ unavailable: ["sibling: harness"], onLast: [], states: ["chair running", "sibling unavailable"] });
    expect(runtime.containers.has("household.work.sibling")).toBe(false);
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "hello" })).toEqual({ activity: "idle", waiting: true });
    expect(deps.messages.unfinished("work", "sibling").map(({ text }) => text)).toEqual(["hello"]);
  } finally {
    await daemon.stop();
  }
});

/** household.yaml with the test key and these workspaces (each a block of YAML lines under `houses:`). */
const houses = (...blocks: string[]) => `version: ${CONFIG_VERSION}\ndaemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n${blocks.join("")}`;
/** A workspace's block: its allowlist, its owners on Telegram, its bots (`name: {…}` each), and any more lines. */
const workspace = (name: string, { allow = [] as string[], owners = ["1"], pets = [] as string[], more = "" } = {}) =>
  `  ${name}:\n    network: {allow: [${allow.join(", ")}]}\n    people: {owners: {telegram: [${owners.map((id) => `'${id}'`).join(", ")}]}}\n${more}${pets.length ? `    pets:\n${pets.map((pet) => `      ${pet}\n`).join("")}` : ""}`;
/** What the gateway lets the workspace's bots reach of `hosts`, and which bots it has tokens and keys for. */
const access = (paths: ReturnType<typeof resolvePaths>, house: string, hosts: string[]) => {
  const policy = policyOf(paths);
  const rule = policy.rules.find((each) => subjectHouse(each.subject) === house);
  return {
    hosts: hosts.filter((host) => rule?.policy.allow.some((entry) => entry.host === host) || rule?.intercept.some((entry) => entry.host === host)),
    tokens: policy.tokens.filter((each) => each.house === house).map(({ pet }) => pet).sort(),
    keys: (policy.keys ?? []).filter((each) => each.house === house).map(({ pet }) => pet).sort(),
  };
};
const pausedOf = async (paths: ReturnType<typeof resolvePaths>) => ((await status(paths.socket))!.workspacesHeld ?? []).map(({ house }) => house);
const OLEG = "owner 1 (on Telegram) is not a valid Telegram user id (A number; @userinfobot tells yours)";
/** Waits until status lists the workspace paused (a reload queued meanwhile has run). */
const untilPaused = async (paths: ReturnType<typeof resolvePaths>, house: string) => {
  for (let i = 0; i < 100 && !(await pausedOf(paths)).includes(house); i++) await Bun.sleep(50);
  expect(await pausedOf(paths)).toContain(house);
};
const PAUSED = (reason: string) => `workspace work is paused: ${reason}. Its bots wait; fix it and it starts.`;

test("one workspace's wrong owner holds up no other: it is paused, running or not before, its bots stopped and kept with no access; once fixed it applies", async () => {
  const { paths, runtime, deps, lines } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, houses(
    workspace("work", { allow: ["a.example.com"], pets: ["sibling: {key: claude}", "chair: {key: claude}"] }),
    workspace("home", { pets: ["cat: {key: claude}"] }),
  ));
  const daemon = await startDaemon(deps);
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    expect(access(paths, "work", ["a.example.com"])).toEqual({ hosts: ["a.example.com"], tokens: ["chair", "sibling"], keys: ["chair", "sibling"] });
    // By hand: an owner id typed wrong, and in the same edit a host and a bot added. The other workspace gets a bot too.
    runtime.calls = [];
    await Bun.write(paths.configFile, houses(
      workspace("work", { allow: ["a.example.com", "b.example.com"], owners: ["@oleg"], pets: ["sibling: {key: claude}", "chair: {key: claude}", "newbie: {key: claude}"] }),
      workspace("home", { pets: ["cat: {key: claude}", "dog: {key: claude}"] }),
    ));
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    expect(warnings).toContain(PAUSED(OLEG));
    // What the config holds is never said back: the owner typed wrong is named by its place.
    expect([...warnings, ...lines, JSON.stringify(await status(paths.socket))].filter((line) => line.includes("@oleg"))).toEqual([]);
    // Its bots, though they ran, are stopped and kept (never removed), and lose their access at once; the other applies.
    expect(runtime.calls).toContain("run household.home.dog");
    expect(runtime.calls.filter((call) => call.includes("household.work."))).toEqual(["stop household.work.chair", "stop household.work.sibling"].sort((a, b) => runtime.calls.indexOf(a) - runtime.calls.indexOf(b)));
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(await placement(paths)).toEqual({ unavailable: ["sibling: workspace", "chair: workspace", "newbie: workspace"], onLast: [], states: ["cat running", "dog running", "sibling unavailable", "chair unavailable", "newbie unavailable"] });
    expect(access(paths, "work", ["a.example.com", "b.example.com"])).toEqual({ hosts: [], tokens: [], keys: [] });
    expect(access(paths, "home", [])).toMatchObject({ tokens: ["cat", "dog"] });
    expect(deps.revocations.revoked({ house: "work", pet: "sibling" })).toBe(true);
    // The admin shows it on the workspace (its pages and its bots'); the other workspace, nothing.
    expect(((await api("GET", "/api/houses/work"))!.body as HouseView).paused).toBe(OLEG);
    expect(((await api("GET", "/api/houses/home"))!.body as HouseView).paused).toBeUndefined();

    // A secret saved through Household meanwhile reaches no VM of it; in the other workspace it applies at once.
    expect((await api("POST", "/api/houses/work/secrets", { name: "qa", value: "qa-paused-one", hosts: ["s.example.com"], env: "SECRET_QA" }))!.status).toBe(201);
    expect((await api("POST", "/api/houses/home/secrets", { name: "qa", value: "qa-home-one", hosts: ["h.example.com"], env: "SECRET_QA" }))!.status).toBe(201);
    expect(access(paths, "work", ["s.example.com"])).toEqual({ hosts: [], tokens: [], keys: [] });
    expect(access(paths, "home", ["h.example.com"]).hosts).toEqual(["h.example.com"]);
    // Another reload, still wrong: still paused, its bots still revoked, nothing started.
    runtime.calls = [];
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(runtime.calls.filter((call) => call.includes("household.work."))).toEqual([]);
    expect(deps.revocations.revoked({ house: "work", pet: "sibling" })).toBe(true);

    // Fixed: the next reload applies all of it.
    runtime.calls = [];
    await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("'@oleg'", "'1'"));
    expect((await callControl<ReloadReport>(paths.socket, "/reload"))!.warnings.filter((warning) => warning.includes("paused"))).toEqual([]);
    expect(await pausedOf(paths)).toEqual([]);
    expect(runtime.calls).toEqual(expect.arrayContaining(["run household.work.newbie", "start household.work.chair", "start household.work.sibling"]));
    expect(access(paths, "work", ["a.example.com", "b.example.com", "s.example.com"])).toEqual({ hosts: ["a.example.com", "b.example.com", "s.example.com"], tokens: ["chair", "newbie", "sibling"], keys: ["chair", "newbie", "sibling"] });
    expect(deps.revocations.revoked({ house: "work", pet: "sibling" })).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a channel of a kind this Household doesn't have: the daemon starts, the rest of its workspace runs, the channel is unavailable, said once, and kept", async () => {
  const { paths, runtime, deps, lines } = setup();
  runtime.output = () => READY;
  const opened: string[] = [];
  const openChannels = (list: House[]) => { for (const house of list) for (const channel of house.channels) opened.push(`${house.name}/${channelKey(channel)}`); return deps.openChannels(list); };
  const unknown = "    channels:\n      - {kind: matrix-room, token: syt-not-a-real-token, chat: room-1, pets: [chair], homeserver: https://m.example.org} # a plugin's\n      - {kind: telegram-private, token: '" + BOT + "', chat: 1, pets: [sibling]}\n";
  await Bun.write(paths.configFile, houses(
    workspace("work", { pets: ["sibling: {key: claude}", "chair: {key: claude}"], more: unknown }),
    workspace("home", { pets: ["cat: {key: claude}"] }),
  ));
  const daemon = await startDaemon({ ...deps, openChannels });
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    // Nothing paused: every bot runs, its only channel's bot too (the web chat is every bot's).
    expect(await pausedOf(paths)).toEqual([]);
    expect(await placement(paths)).toEqual({ unavailable: [], onLast: [], states: ["sibling running", "chair running", "cat running"] });
    // The channel is never opened; the workspace's other channel is.
    expect(opened).toContain("work/telegram-private:1");
    expect(opened.filter((each) => each.includes("matrix-room"))).toEqual([]);
    const said = "workspace work, channel matrix-room: this Household has no messenger for its kind 'matrix-room' (one removed, or the config is from a newer Household): it is unavailable and stays in the config as it is, its history kept";
    expect(lines.filter((line) => line.includes(said))).toHaveLength(1);
    // Kept as written, stopping nothing: a warning, not an error.
    expect(lines.find((line) => line.includes(said))).toContain(`WARN  ${said}`);
    // A reload says it again in its warnings, and logs it no more.
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    expect(warnings).toContain(said);
    expect(lines.filter((line) => line.includes(said))).toHaveLength(1);
    // `house status` names it: its place, its kind (a plain name) and why.
    expect(channelLines((await status(paths.socket))!)).toEqual([`channel 1 of workspace work (matrix-room): not open: ${said.slice("workspace work, channel matrix-room: ".length)}`]);
    // The admin and the CLI's view show it, unavailable, as the config has it; never its token.
    const view = (await api("GET", "/api/houses/work"))!.body as HouseView;
    expect(view.paused).toBeUndefined();
    expect(view.channels[0]).toEqual({ id: expect.stringMatching(/^0\.[0-9a-f]{16}$/), kind: "matrix-room", platform: "", label: "matrix-room", name: "matrix-room", ownName: null, note: null, fields: {}, secrets: {}, shown: {}, chat: "", pets: ["chair"], default: "chair", forwardGeneral: false, unavailable: "kind", problem: said.slice("workspace work, channel matrix-room: ".length) });
    expect(view.channels[1]).toMatchObject({ kind: "telegram-private", chat: "1", problem: null });
    expect(view.channels[1]!.unavailable).toBeUndefined();
    // Nothing of what its fields hold, its chat and token included, reaches the admin or the logs.
    expect([...lines, ...warnings, JSON.stringify(view)].filter((line) => line.includes("syt-not-a-real-token") || line.includes("room-1") || line.includes("m.example.org"))).toEqual([]);
    // Its block stays in the file as written.
    expect(await Bun.file(paths.configFile).text()).toContain("homeserver: https://m.example.org} # a plugin's");
    // Removed by the id the admin and `house workspace show` print, from the CLI: through the daemon's route (an offline
    // store of the CLI's own has another key, and is not asked), said by its kind and place: the other channel stays.
    const offline = async () => { throw new Error("the CLI's own store was asked"); };
    // The daemon's lock held, as a running Household holds it: the CLI takes it first, finds it the daemon's, and goes to it.
    const held = await holdInstanceLock(paths.stateDir);
    try {
      expect(await removeChannelLine((plan) => editOrRoute({ paths, store: () => deps.config }, plan), offline, "work", view.channels[0]!.id)).toEqual({ via: "daemon", value: `workspace 'work': its channel ${view.channels[0]!.id} removed` });
    } finally {
      held.release();
    }
    expect(await Bun.file(paths.configFile).text()).not.toContain("matrix-room");
    expect(lines.some((line) => line.includes("workspace work no longer has channel 1 (matrix-room)"))).toBe(true);
    expect(((await api("GET", "/api/houses/work"))!.body as HouseView).channels.map(({ kind }) => kind)).toEqual(["telegram-private"]);
    expect([...lines].filter((line) => line.includes("room-1"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a paused workspace with a channel of a kind Household doesn't have: that one says why it is unavailable, the others that they wait for the workspace; only the web chat opens", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  const opened: string[] = [];
  const openChannels = (list: House[]) => { for (const house of list) for (const channel of house.channels) opened.push(`${house.name}/${channel.kind}`); return deps.openChannels(list); };
  const more = `    channels:\n      - {kind: matrix-room, chat: room-1, pets: [sibling]}\n      - {kind: telegram-private, token: '${BOT}', chat: 1, pets: [sibling]}\n      - {kind: telegram-dm, token: '${BOT}', chat: -5, pets: [sibling]}\n`;
  await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}"], more })));
  const daemon = await startDaemon({ ...deps, openChannels });
  const api = (method: string, path: string) => callControl<ApiAnswer>(paths.socket, "/api", { method, path });
  try {
    expect(await pausedOf(paths)).toEqual(["work"]);
    const view = (await api("GET", "/api/houses/work"))!.body as HouseView;
    expect(view.channels.map(({ kind, unavailable, problem }) => [kind, unavailable ?? null, problem])).toEqual([
      ["matrix-room", "kind", "this Household has no messenger for its kind 'matrix-room' (one removed, or the config is from a newer Household): it is unavailable and stays in the config as it is, its history kept"],
      ["telegram-private", null, "not open while its workspace is paused"],
      ["telegram-dm", "fields", "its settings are not ones its kind takes (chat: must be a Telegram chat id (a private chat's: your user id, digits)); its workspace is paused until they are fixed"],
    ]);
    expect(opened.filter((each) => !each.endsWith("/web"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a key provider, owner platform and feature this Household doesn't have, and plugins' sections: the daemon starts, nothing is paused, the rest runs; each is kept, said once, and grants nothing", async () => {
  const { paths, runtime, deps, lines } = setup();
  runtime.output = () => READY;
  const GEM = "g-not-a-real-key-of-a-harness-this-build-lacks";
  const keys = `keys:\n  claude: {provider: anthropic, value: ${KEY}}\n  gem: {provider: gemini, value: ${GEM}} # a newer Household's\n`;
  const plugins = "plugins:\n  weather: {city: Lisbon} # a plugin's\n";
  const work = "  work:\n    network: {allow: []}\n    features: {teleport: true, sideworkers: false}\n    people: {owners: {telegram: ['1'], whatsapp: ['+34600000000']}}\n    plugins: {weather: {alerts: true}}\n    pets:\n      sibling: {key: claude}\n      chair: {key: gem}\n";
  await Bun.write(paths.configFile, `version: ${CONFIG_VERSION}\ndaemon:\n  agentPort: 0\n  webPort: 0\n${keys}${plugins}houses:\n${work}${workspace("home", { pets: ["cat: {key: claude}"] })}`);
  const daemon = await startDaemon(deps);
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    // Nothing paused: the bot on the key no harness takes is unavailable, needing a key; every other bot runs.
    expect(await pausedOf(paths)).toEqual([]);
    expect(await placement(paths)).toEqual({ unavailable: ["chair: key"], onLast: [], states: ["sibling running", "cat running", "chair unavailable"] });
    const said = [
      "key gem: no harness of this Household takes its provider 'gemini' (one removed, or the config is from a newer Household): it is kept as written, and no bot runs on it",
      "workspace work: owner 2 is on a platform this Household doesn't have, 'whatsapp' (one removed, or the config is from a newer Household): it is kept as written, and makes nobody an owner",
      "workspace work: feature 'teleport' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored",
      "Household-wide plugins sections kept as written, Household reads nothing in them: weather",
      "workspace work: plugins sections kept as written, Household reads nothing in them: weather",
    ];
    for (const line of said) expect(lines.filter((each) => each.includes(line))).toHaveLength(1);
    // Kept, stopping nothing: a warning, never an error.
    for (const line of said) expect(lines.find((each) => each.includes(line))).toContain(`WARN  ${line}`);
    // A reload says them again in its warnings, and logs them no more.
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    for (const line of said) expect(warnings).toContain(line);
    expect(warnings).toContain("workspace work: bot chair is unavailable: needs its key: key 'gem' is of a provider no harness of this Household takes");
    for (const line of said) expect(lines.filter((each) => each.includes(line))).toHaveLength(1);
    // The key's value reaches no gateway, no log, no view: only the bots on the other key have one.
    expect(access(paths, "work", []).keys).toEqual(["sibling"]);
    const view = (await api("GET", "/api/houses/work"))!.body as HouseView;
    const keyViews = (await api("GET", "/api/keys"))!.body as { name: string; problem?: string; credential: { last4: string | null } }[];
    expect(keyViews.find(({ name }) => name === "gem")).toMatchObject({ problem: expect.stringContaining("no bot runs on it"), credential: { last4: null } });
    const stateFiles = readdirSync(paths.stateDir, { recursive: true, withFileTypes: true }).filter((each) => each.isFile()).map((each) => readFileSync(join(each.parentPath, each.name), "latin1"));
    expect([...lines, ...warnings, JSON.stringify(policyOf(paths)), JSON.stringify(view), JSON.stringify(keyViews), ...stateFiles].filter((text) => text.includes(GEM))).toEqual([]);
    // The owner on a platform this build lacks is shown, kept, of no use; the features this build has keep their meaning.
    expect(view.paused).toBeUndefined();
    const ref = expect.stringMatching(/^\d+\.[0-9a-f]{16}$/);
    expect(view.owners).toEqual([{ platform: "telegram", id: "1", note: null, problem: null, ref }, { platform: "whatsapp", id: "+34600000000", note: null, problem: expect.stringContaining("makes nobody an owner"), unknownPlatform: true, ref }]);
    expect(view.features?.sideworkers).toBe(false);
    // Each part stays in the file as written.
    for (const part of [`gem: {provider: gemini, value: ${GEM}} # a newer Household's`, plugins, "features: {teleport: true, sideworkers: false}", "whatsapp: ['+34600000000']", "plugins: {weather: {alerts: true}}"]) expect(await Bun.file(paths.configFile).text()).toContain(part);
    // The admin removes it by its id; one from before a write is refused, never another owner taken for it.
    const stale = view.owners[1]!.ref;
    expect((await api("DELETE", `/api/houses/work/owners/${view.owners[0]!.ref}`))!.status).toBe(200);
    expect((await api("DELETE", `/api/houses/work/owners/${stale}`))!.status).toBe(404);
    const now = (await api("GET", "/api/houses/work"))!.body as HouseView;
    expect((await api("DELETE", `/api/houses/work/owners/${now.owners[0]!.ref}`))!.status).toBe(200);
    expect(((await api("GET", "/api/houses/work"))!.body as HouseView).owners).toEqual([]);
    // Said by its place: an owner's id is a person's, and what a removal says is logged.
    expect(lines.filter((line) => line.includes("no longer has owner"))).not.toEqual([]);
    expect(lines.filter((line) => line.includes("+34600000000") || line.includes("owner 1 (") )).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("each check of a workspace's config that once made the whole config unreadable pauses only its workspace now; once fixed it applies", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  const good = houses(workspace("home", { pets: ["cat: {key: claude}"], more: `    channels:\n      - {kind: telegram-private, token: '${BOT}', chat: 1, pets: [cat]}\n` }), workspace("work", { pets: ["sibling: {key: claude}"] }));
  await Bun.write(paths.configFile, good);
  const daemon = await startDaemon(deps);
  try {
    expect(await placement(paths)).toEqual({ unavailable: [], onLast: [], states: ["cat running", "sibling running"] });
    const OTHER = "778:another-bot-for-the-daemon-tests";
    const cases: [string, string][] = [
      ["    channels:\n      - {kind: telegram-private, token: '" + OTHER + "', chat: -5, pets: [sibling]}\n", "channel 1's settings: chat: must be a Telegram chat id (a private chat's: your user id, digits)"],
      ["    channels:\n      - {kind: telegram-private, token: '" + OTHER + "', chat: 2, pets: [ghost]}\n", "channel 1 lists a bot this workspace doesn't have"],
      ["    channels:\n      - {kind: telegram-private, token: '" + BOT + "', chat: 2, pets: [sibling]}\n", "channel 1 runs on another workspace's bot"],
      ["    features: {inboxes: true}\n    channels:\n      - {kind: telegram-private, token: '" + OTHER + "', chat: 2, pets: [sibling]}\n    inboxes:\n      - {name: feed, title: Feed, enabled: true, intervalSeconds: 3600, channel: '2', pets: [sibling], quiet: [], delivery: announce, initial: new, source: {kind: telegram-bot, token: '" + BOT.replace("token-of", "tokenof") + "'}}\n", "inbox 1 reads a bot a channel or another inbox already reads"],
      ["    volumes:\n      a: {path: /data/shared, access: read, bots: [ghost]}\n", "volume 1 is for a bot this workspace doesn't have"],
      ["    volumes:\n      a: {path: /data/shared, access: write, bots: [sibling]}\n      b: {path: /data/shared/inner, access: read, bots: [sibling]}\n", "volume 1 is read-write, and its folder holds another volume's"],
      ["    secrets:\n      one: {value: v, hosts: [a.example.com], env: TOKEN}\n      two: {value: v, hosts: [b.example.com], env: TOKEN}\n", "secrets 1 and 2 use the same environment variable"],
    ];
    for (const [more, reason] of cases) {
      await Bun.write(paths.configFile, houses(workspace("home", { pets: ["cat: {key: claude}"], more: `    channels:\n      - {kind: telegram-private, token: '${BOT}', chat: 1, pets: [cat]}\n` }), workspace("work", { pets: ["sibling: {key: claude}"], more })));
      const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
      expect([reason, await pausedOf(paths)]).toEqual([reason, ["work"]]);
      expect([reason, warnings.filter((warning) => warning.startsWith("workspace work is paused: ") && warning.includes(reason) && warning.endsWith(". Its bots wait; fix it and it starts."))]).toEqual([reason, [expect.any(String)]]);
      expect(await placement(paths)).toEqual({ unavailable: ["sibling: workspace"], onLast: [], states: ["cat running", "sibling unavailable"] });
      expect(access(paths, "home", []).tokens).toEqual(["cat"]);
      // No value of the config in what pausing says.
      expect([reason, warnings.filter((warning) => /ghost|nobody|TOKEN|heroku|\/data|\bs1\b|\bs2\b|missing|feed|778|-5/.test(warning) && warning.includes("paused"))]).toEqual([reason, []]);
      await Bun.write(paths.configFile, good);
      await callControl<ReloadReport>(paths.socket, "/reload");
      expect([reason, await pausedOf(paths)]).toEqual([reason, []]);
    }
    expect(await placement(paths)).toEqual({ unavailable: [], onLast: [], states: ["cat running", "sibling running"] });
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a bot given to a second workspace by hand pauses the one not running it, whichever comes first in the file; with neither running it, the later one", async () => {
  const { paths, runtime, deps, network } = setup();
  runtime.output = () => READY;
  const dm = (pets: string) => `    channels:\n      - {kind: telegram-private, token: '${BOT}', chat: 1, pets: [${pets}]}\n`;
  await Bun.write(paths.configFile, houses(workspace("home", { pets: ["cat: {key: claude}"] }), workspace("work", { pets: ["sibling: {key: claude}"], more: dm("sibling") })));
  let daemon = await startDaemon(deps);
  try {
    expect(await pausedOf(paths)).toEqual([]);
    // Typed in by hand: the first workspace in the file gets work's running bot too. Work keeps it; home is paused.
    await Bun.write(paths.configFile, houses(workspace("home", { pets: ["cat: {key: claude}"], more: dm("cat") }), workspace("work", { pets: ["sibling: {key: claude}"], more: dm("sibling") })));
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    expect(await pausedOf(paths)).toEqual(["home"]);
    expect(warnings).toContain("workspace home is paused: channel 1 runs on a bot another workspace's channel gives too. Its bots wait; fix it and it starts.");
    expect(await placement(paths)).toEqual({ unavailable: ["cat: workspace"], onLast: [], states: ["sibling running", "cat unavailable"] });
    // Again: still home, the one paused (work still runs it).
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual(["home"]);
    // `house doctor` says what the daemon did: home is paused for the bot; work, later in the file, is not blamed.
    const fine = async () => ({ ok: true, stdout: "", stderr: "" });
    const findings = await doctor({ paths, config: deps.config, agents: deps.agents, run: fine, msb: fine });
    expect(findings.filter(({ text }) => text.startsWith("workspace "))).toEqual([{ ok: false, text: "workspace home is paused: channel 1 runs on a bot another workspace's channel gives too. Its bots wait; fix it and it starts." }]);
    await daemon.stop();
    // A start with neither running it: the later one in the file.
    daemon = await startDaemon({ ...deps, network: network() });
    expect(await pausedOf(paths)).toEqual(["work"]);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("one workspace's bots past its budget hold up no other: it is paused, and an approval decided meanwhile grants its bot nothing; once within it, it applies", async () => {
  const { paths, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  const budget = `    resources: {cpus: 4, memoryMiB: 4096}\n    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  await Bun.write(paths.configFile, houses(workspace("work", { more: budget, pets: ["sibling: {key: claude, cpus: 2}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  try {
    // Its bot asks for a host; the card waits for its owner.
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    const card = `post-${channel.calls.length}`;
    // By hand, meanwhile: its bot past the budget.
    runtime.calls = [];
    await Bun.write(paths.configFile, houses(
      workspace("work", { more: budget, allow: ["b.example.com"], pets: ["sibling: {key: claude, cpus: 6}"] }),
      workspace("home", { allow: ["h.example.com"], pets: ["cat: {key: claude}", "dog: {key: claude}"] }),
    ));
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    expect(warnings).toContain(PAUSED("its enabled bots take 6 vCPU, more than its budget of 4 vCPU: make a bot smaller, turn one off or remove it, or raise the workspace's budget"));
    expect(runtime.calls).toEqual(expect.arrayContaining(["run household.home.dog", "stop household.work.sibling"]));
    expect(access(paths, "work", ["b.example.com"])).toEqual({ hosts: [], tokens: [], keys: [] });
    expect(access(paths, "home", ["h.example.com"])).toEqual({ hosts: ["h.example.com"], tokens: ["cat", "dog"], keys: ["cat", "dog"] });
    // The approval comes too late: its bot gets nothing, temporary or for good.
    await channel.press(card, 0, "Allow 15 min").catch(() => {});
    expect(JSON.parse((await pending).result.content[0].text).status).not.toMatch(/temporary|permanent/);
    expect(policyOf(paths).rules.find((rule) => subjectHouse(rule.subject) === "work")!.grants ?? []).toEqual([]);

    // Within its budget again (raised): it applies.
    await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("resources: {cpus: 4, memoryMiB: 4096}", "resources: {cpus: 6, memoryMiB: 4096}"));
    expect((await callControl<ReloadReport>(paths.socket, "/reload"))!.warnings.filter((warning) => warning.includes("paused"))).toEqual([]);
    expect(access(paths, "work", ["b.example.com"])).toEqual({ hosts: ["b.example.com"], tokens: ["sibling"], keys: ["sibling"] });
    expect(await pausedOf(paths)).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a pause takes effect as it is decided: a publication that fails keeps the workspace paused, its bots without the old access", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
  const daemon = await startDaemon(deps);
  const plane = planes.get(paths.stateDir)!;
  try {
    expect(access(paths, "work", []).tokens).toEqual(["sibling"]);
    await Bun.write(paths.configFile, houses(workspace("work", { owners: ["@oleg"], pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
    const failing = spyOn(plane, "reconcile").mockImplementation(async () => { throw new Error("the certificates could not be made"); });
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    failing.mockRestore();
    // The old publication is in force for the rest, but not for the paused workspace's bot: no token, key or caller.
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect([plane.policy.tokens!.map(({ pet }) => pet), plane.policy.keys!.map(({ pet }) => pet)]).toEqual([["cat"], ["cat"]]);
    expect(deps.revocations.revoked({ house: "work", pet: "sibling" })).toBe(true);
    expect((await placement(paths)).unavailable).toEqual(["sibling: workspace"]);
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "are you there?" })).toMatchObject({ waiting: true });
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("an approval decided after a hand edit that would pause the workspace grants nothing; the reload it queues pauses it", async () => {
  const { paths, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  const chat = `    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  await Bun.write(paths.configFile, houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  try {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    // By hand while the card waits, not reloaded: its bot past its budget.
    await Bun.write(paths.configFile, houses(workspace("work", { more: `    resources: {cpus: 1, memoryMiB: 1024}\n${chat}`, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    const answer = JSON.parse((await pending).result.content[0].text);
    expect(answer).toMatchObject({ status: "unavailable" });
    expect(answer.message).toContain("paused");
    expect(policyOf(paths).rules.flatMap((rule) => rule.grants ?? [])).toEqual([]);
    // Only the reload pauses: the one the approval queued does, its bot's access gone and its VM stopped and kept.
    await untilPaused(paths, "work");
    await waitFor(() => runtime.containers.get("household.work.sibling")?.state === "stopped", 5_000);
    expect(access(paths, "work", ["api.github.com"])).toEqual({ hosts: [], tokens: [], keys: [] });
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("an approval read while a reload publishes, on a config that would pause its workspace, is refused; the reload's result stands, and the reload queued after pauses it", async () => {
  const { paths, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  const chat = `    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  const good = houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] }));
  await Bun.write(paths.configFile, good);
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  const plane = planes.get(paths.stateDir)!;
  try {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    // A reload of the good config, held in its publication.
    const original = plane.reconcile.bind(plane);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const held = spyOn(plane, "reconcile").mockImplementation(async (...args: Parameters<typeof plane.reconcile>) => { entered(); await gate; held.mockRestore(); return original(...args); });
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await inside;
    // Meanwhile, by hand: its bot past its budget; then the owner approves.
    await Bun.write(paths.configFile, houses(workspace("work", { more: `    resources: {cpus: 1, memoryMiB: 1024}\n${chat}`, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    expect(JSON.parse((await pending).result.content[0].text)).toMatchObject({ status: "unavailable" });
    // Nothing was paused outside the reload: the one under way finishes as it decided.
    expect(await pausedOf(paths)).toEqual([]);
    release();
    await reloading;
    // Then the reload the approval queued pauses it, and nothing was granted.
    await untilPaused(paths, "work");
    expect(policyOf(paths).rules.flatMap((rule) => rule.grants ?? [])).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a configured bot past its budget pauses its workspace; fixed, the next reload runs it again: nothing of the runtime counts", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  const list = runtime.listContainers.bind(runtime);
  runtime.listContainers = async (label) => (await list(label)).map((vm) => ({ ...vm, ...(vm.state === "running" ? { resources: { cpus: 6, memoryMiB: 1024 } } : {}) }));
  await Bun.write(paths.configFile, houses(workspace("work", { more: "    resources: {cpus: 8, memoryMiB: 8192}\n", pets: ["sibling: {key: claude, cpus: 6}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
  const daemon = await startDaemon(deps);
  try {
    await callControl<ReloadReport>(paths.socket, "/reload"); // the VMs listed with what they run on
    expect(await pausedOf(paths)).toEqual([]);
    await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("resources: {cpus: 8, memoryMiB: 8192}", "resources: {cpus: 4, memoryMiB: 8192}"));
    const { warnings } = (await callControl<ReloadReport>(paths.socket, "/reload"))!;
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(warnings).toContain(PAUSED("its enabled bots take 6 vCPU, more than its budget of 4 vCPU: make a bot smaller, turn one off or remove it, or raise the workspace's budget"));
    // Fixed (its bot smaller): one reload, and it runs.
    await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("sibling: {key: claude, cpus: 6}", "sibling: {key: claude, cpus: 4}"));
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    expect(access(paths, "work", []).tokens).toEqual(["sibling"]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a bot replaced by another of the same size near the budget pauses nothing: the VM of the one gone does not count", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  const list = runtime.listContainers.bind(runtime);
  runtime.listContainers = async (label) => (await list(label)).map((vm) => ({ ...vm, ...(vm.state === "running" ? { resources: { cpus: 4, memoryMiB: 1024 } } : {}) }));
  const budget = "    resources: {cpus: 4, memoryMiB: 4096}\n";
  await Bun.write(paths.configFile, houses(workspace("work", { more: budget, pets: ["bee: {key: claude, cpus: 4}"] })));
  const daemon = await startDaemon(deps);
  try {
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(runtime.containers.get("household.work.bee")?.state).toBe("running");
    await Bun.write(paths.configFile, houses(workspace("work", { more: budget, pets: ["cee: {key: claude, cpus: 4}"] })));
    await callControl<ReloadReport>(paths.socket, "/reload");
    // In the very reload that replaces it: the old bot's VM, still running as it is read, is no bot of the config.
    expect(await pausedOf(paths)).toEqual([]);
    expect(access(paths, "work", []).tokens).toEqual(["cee"]);
    expect(runtime.containers.get("household.work.cee")?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a bot's sideworker taking more than half of what is free never pauses its workspace, the runtime reporting its VM's size", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  const sizes: Record<string, number> = { sibling: 2, "sw-one": 5 };
  const list = runtime.listContainers.bind(runtime);
  runtime.listContainers = async (label) => (await list(label)).map((vm) => ({ ...vm, ...(vm.state === "running" ? { resources: { cpus: sizes[vm.labels["household.pet"] ?? ""] ?? 1, memoryMiB: 1024 } } : {}) }));
  await Bun.write(paths.configFile, houses(workspace("work", { more: "    resources: {cpus: 8, memoryMiB: 8192}\n", pets: ["sibling: {key: claude, cpus: 2}"] })));
  setWorkers(deps.records.agentRecords, ([{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent", createdAt: 1, cpus: 5, memoryMiB: 1024 }]));
  const daemon = await startDaemon(deps);
  try {
    // Reload after reload, with the VMs listed at their sizes: never paused, the sideworker running throughout.
    for (let i = 0; i < 3; i++) {
      await callControl<ReloadReport>(paths.socket, "/reload");
      expect(await pausedOf(paths)).toEqual([]);
      expect(runtime.containers.get("household.work.sw-one")?.state).toBe("running");
    }
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("at a cold start, a paused workspace whose edit left out a sideworker's bot keeps that sideworker", async () => {
  const { paths, runtime, deps, network } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}", "chair: {key: claude}"] })));
  setWorkers(deps.records.agentRecords, ([{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent", createdAt: 1, cpus: 1, memoryMiB: 512 }]));
  let daemon = await startDaemon(deps);
  const workers = () => storedWorkers(deps.records.agentRecords).map(({ name }) => name);
  try {
    expect(workers()).toEqual(["sw-one"]);
    await daemon.stop();
    await Bun.write(paths.configFile, houses(workspace("work", { owners: ["@oleg"], pets: ["chair: {key: claude}"] })));
    daemon = await startDaemon({ ...deps, network: network() });
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(workers()).toEqual(["sw-one"]);
    expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a workspace fixed after a pause publishes its unexpired temporary grants in the same reload that runs it again", async () => {
  const { paths, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  const chat = `    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  const good = houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] }));
  await Bun.write(paths.configFile, good);
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  const grants = () => (policyOf(paths).rules.find((rule) => subjectHouse(rule.subject) === "work")!.grants ?? []).map(({ pet, entry }) => `${pet} ${entry.host}`);
  try {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    expect(JSON.parse((await pending).result.content[0].text).status).toBe("temporary");
    expect(grants()).toEqual(["sibling api.github.com"]);
    await Bun.write(paths.configFile, houses(workspace("work", { owners: ["@oleg"], more: chat, pets: ["sibling: {key: claude}"] })));
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(grants()).toEqual([]);
    await Bun.write(paths.configFile, good);
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    expect(grants()).toEqual(["sibling api.github.com"]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a paused workspace's config drives no cleanup: a bot the same edit removed keeps its sideworker until the config is fixed", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}", "chair: {key: claude}"] })));
  setWorkers(deps.records.agentRecords, ([{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent", createdAt: 1, cpus: 1, memoryMiB: 512 }]));
  const daemon = await startDaemon(deps);
  const workers = () => storedWorkers(deps.records.agentRecords).map(({ name }) => name);
  try {
    expect(workers()).toEqual(["sw-one"]);
    // One hand edit: a wrong owner, and the sideworker's bot taken out.
    await Bun.write(paths.configFile, houses(workspace("work", { owners: ["@oleg"], pets: ["chair: {key: claude}"] })));
    await callControl<ReloadReport>(paths.socket, "/reload");
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(workers()).toEqual(["sw-one"]);
    expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
    // Fixed, its bot still out: now it goes with its bot.
    await Bun.write(paths.configFile, houses(workspace("work", { pets: ["chair: {key: claude}"] })));
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(workers()).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a send in flight as the pausing edit leaves its bot out settles once: acknowledged, never typed again once the bot is back", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}", "chair: {key: claude}"] })));
  const daemon = await startDaemon(deps);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let typing!: () => void;
  const typed = new Promise<void>((resolve) => { typing = resolve; });
  const exec = runtime.exec.bind(runtime);
  runtime.exec = async (container, command, stdin) => {
    if (stdin?.includes("held in flight")) { typing(); await gate; }
    return exec(container, command, stdin);
  };
  const typedOf = () => runtime.execs.filter((line) => line.includes("< held in flight")).length;
  try {
    await callControl(paths.socket, "/send", { house: "work", pet: "chair", text: "held in flight" });
    await typed;
    // By hand, while it is being typed: a wrong owner, and chair left out.
    await Bun.write(paths.configFile, houses(workspace("work", { owners: ["@oleg"], pets: ["sibling: {key: claude}"] })));
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    // The reload has decided the pause (and waits for the send to settle) before the send is let finish.
    await untilPaused(paths, "work");
    release();
    await reloading;
    expect(await pausedOf(paths)).toEqual(["work"]);
    await waitFor(() => deps.messages.unfinished("work", "chair").every(({ status }) => status !== "received"), 5_000);
    // Fixed, chair back: it runs again, and what it was given is not typed again.
    await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}", "chair: {key: claude}"] })));
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    // A message sent now is typed after anything still queued for chair: once it is, a replay would have come first.
    await callControl(paths.socket, "/send", { house: "work", pet: "chair", text: "after the fix" });
    await waitFor(() => runtime.execs.some((line) => line.includes("< after the fix")), 5_000);
    expect(typedOf()).toBe(1);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a grant whose publication reads a config that would pause its workspace is withheld, though the approval's own check passed", async () => {
  const { paths, runtime, deps, channels, config } = setup();
  runtime.output = () => READY;
  const chat = `    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  await Bun.write(paths.configFile, houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  const plane = planes.get(paths.stateDir)!;
  try {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    // A reload holds the queue in its publication: the grant's own publication waits behind it.
    const original = plane.reconcile.bind(plane);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const held = spyOn(plane, "reconcile").mockImplementation(async (...args: Parameters<typeof plane.reconcile>) => { entered(); await gate; held.mockRestore(); return original(...args); });
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await inside;
    // The owner approves while the config is still valid: the approval's check passes, the grant is staged ...
    const load = config.load.bind(config);
    let checked!: () => void;
    const read = new Promise<void>((resolve) => { checked = resolve; });
    const loads = spyOn(config, "load").mockImplementation(async () => { const result = await load(); checked(); return result; });
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    await read; // the approval's own check has read the valid config
    loads.mockRestore();
    // ... then, before it is published, the config turns invalid by hand.
    await Bun.write(paths.configFile, houses(workspace("work", { more: `    resources: {cpus: 1, memoryMiB: 1024}\n${chat}`, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
    release();
    await reloading;
    expect(JSON.parse((await pending).result.content[0].text)).toMatchObject({ status: "unavailable" });
    expect(policyOf(paths).rules.flatMap((rule) => rule.grants ?? [])).toEqual([]);
    await untilPaused(paths, "work");
    expect(policyOf(paths).rules.flatMap((rule) => rule.grants ?? [])).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a reload asked for after an automatic one already read the config is never lost: the newer config gets its own reload", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, `version: ${CONFIG_VERSION}\n${await Bun.file(paths.configFile).text()}`);
  for (const [house, pet] of [["work", "sibling"], ["home", "cat"]] as const) {
    await config.createHouse(house);
    await config.addPet(house, pet, { key: "claude" });
    await config.setHouseFeatures(house, { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  }
  const daemon = await startDaemon(deps);
  const plane = planes.get(paths.stateDir)!;
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    // By hand: workspace home's owner wrong. A reader finds it, and asks for a reload, which is held in its publication.
    const yaml = await import("yaml");
    const edit = async (house: string) => { const doc = yaml.parse(await Bun.file(paths.configFile).text()); doc.houses[house].people = { owners: { telegram: ["@oleg"] } }; await Bun.write(paths.configFile, yaml.stringify(doc)); };
    await edit("home");
    const original = plane.reconcile.bind(plane);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const held = spyOn(plane, "reconcile").mockImplementation(async (...args: Parameters<typeof plane.reconcile>) => { entered(); await gate; held.mockRestore(); return original(...args); });
    expect(JSON.stringify((await api("POST", "/api/houses/home/scout-runs", { task: "look", network: "open" }))!.body)).toContain("This workspace is paused");
    await inside;
    // That reload has read the config. Now workspace work's owner goes wrong too, and a reader there asks again.
    await edit("work");
    expect(JSON.stringify((await api("POST", "/api/houses/work/scout-runs", { task: "look", network: "open" }))!.body)).toContain("This workspace is paused");
    release();
    // The reload under way read the older config; the one asked after it still runs, and pauses work too.
    await untilPaused(paths, "home");
    await untilPaused(paths, "work");
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("while a workspace's config would pause it, a secret removed or rotated still goes at once; a new one waits", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}"] })));
  const daemon = await startDaemon(deps);
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    expect((await api("POST", "/api/houses/work/secrets", { name: "one", value: "one-value-1", hosts: ["one.example.com"], env: "ONE" }))!.status).toBe(201);
    expect((await api("POST", "/api/houses/work/secrets", { name: "two", value: "two-value-1", hosts: ["two.example.com"], env: "TWO" }))!.status).toBe(201);
    expect(access(paths, "work", ["one.example.com", "two.example.com"]).hosts).toEqual(["one.example.com", "two.example.com"]);
    expect((await api("POST", "/api/houses/work/secrets", { name: "four", value: "four-value-1", hosts: ["four.example.com"], env: "FOUR" }))!.status).toBe(201);
    // By hand, not reloaded: a wrong owner; and the reloads asked meanwhile stop short (microsandbox's storage moved), so
    // it stays running, unpaused, all along. Then, through Household: one removed, one rotated (a new value), one added.
    const moved = spyOn(deps.pets, "storageMoved").mockReturnValue("microsandbox's storage moved");
    const yaml = await import("yaml");
    const edited = yaml.parse(await Bun.file(paths.configFile).text());
    edited.houses.work.people.owners.telegram = ["@oleg"];
    await Bun.write(paths.configFile, yaml.stringify(edited));
    expect((await api("DELETE", "/api/houses/work/secrets/one"))!.status).toBe(200);
    expect((await api("PATCH", "/api/houses/work/secrets/two", { value: "two-value-2" }))!.status).toBe(200);
    expect((await api("POST", "/api/houses/work/secrets", { name: "three", value: "three-value-1", hosts: ["three.example.com"], env: "THREE" }))!.status).toBe(201);
    expect(await pausedOf(paths)).toEqual([]);
    // What it had unchanged stays; nothing new comes.
    expect(access(paths, "work", ["one.example.com", "two.example.com", "three.example.com", "four.example.com"]).hosts).toEqual(["four.example.com"]);
    moved.mockRestore();
    // The rotated secret's old value is substituted no more.
    const two = `${paths.gatewaySecretsDir}/secret.work.two`;
    expect(existsSync(two) ? readFileSync(two, "utf8") : undefined).not.toBe("two-value-1");
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("readers that keep finding a config that would pause a workspace ask no more reloads while the last one for that config stopped short", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, `version: ${CONFIG_VERSION}\n${await Bun.file(paths.configFile).text()}`);
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.setHouseFeatures("work", { features: { scouts: true, sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  const daemon = await startDaemon(deps);
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    // By hand, not reloaded: a wrong owner. And every reload now stops short (microsandbox's storage moved).
    await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("houses:\n  work:\n", "houses:\n  work:\n    people: {owners: {telegram: ['@oleg']}}\n"));
    const moved = spyOn(deps.pets, "storageMoved").mockReturnValue("microsandbox's storage moved");
    const reloads = () => moved.mock.calls.length;
    const start = reloads();
    for (let i = 0; i < 4; i++) {
      const run = await api("POST", "/api/houses/work/scout-runs", { task: "look", network: "open" });
      expect(JSON.stringify(run!.body)).toContain("This workspace is paused");
      await Bun.sleep(100);
    }
    // The first refusal asked one reload, which stopped short; the others, for the same config, asked none that ran.
    expect(reloads() - start).toBeLessThanOrEqual(2);
    moved.mockRestore();
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a staged grant is published only by the publication that validates it: a secret update queued before it never carries it", async () => {
  const { paths, runtime, deps, channels, config } = setup();
  runtime.output = () => READY;
  const chat = `    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  await Bun.write(paths.configFile, houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  const plane = planes.get(paths.stateDir)!;
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    // Every publication from now is recorded; the first (a reload's) is held, so the queue waits behind it.
    const original = plane.reconcile.bind(plane);
    const published: string[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    let first = true;
    const spy = spyOn(plane, "reconcile").mockImplementation(async (...args: Parameters<typeof plane.reconcile>) => {
      published.push(args[0].flatMap((spec) => (spec.grants ?? []).map(({ pet, entry }) => `${pet} ${entry.host}`)));
      if (first) { first = false; entered(); await gate; }
      return original(...args);
    });
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await inside;
    // A secret update queued behind it (for the other workspace) ...
    const saving = api("POST", "/api/houses/home/secrets", { name: "qa", value: "qa-home-one", hosts: ["h.example.com"], env: "SECRET_QA" });
    await waitFor(() => readFileSync(paths.configFile, "utf8").includes("SECRET_QA"), 5_000);
    // ... then the owner approves, the config still valid; then, before anything is published, work's goes invalid.
    const load = config.load.bind(config);
    let checked!: () => void;
    const read = new Promise<void>((resolve) => { checked = resolve; });
    const loads = spyOn(config, "load").mockImplementation(async () => { const result = await load(); checked(); return result; });
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    await read; // the approval's own check has read the valid config
    loads.mockRestore();
    const yaml = await import("yaml");
    const edited = yaml.parse(await Bun.file(paths.configFile).text());
    edited.houses.work.people.owners.telegram = ["@oleg"];
    await Bun.write(paths.configFile, yaml.stringify(edited));
    release();
    await reloading;
    expect((await saving)!.status).toBe(201);
    expect(JSON.parse((await pending).result.content[0].text)).toMatchObject({ status: "unavailable" });
    // No publication ever carried it: not the secret update's, not its own.
    expect(published.flat().filter((grant) => grant.includes("api.github.com"))).toEqual([]);
    spy.mockRestore();
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a reload records the digest of the very config it read: a newer edit written while it read is still reloaded", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, `version: ${CONFIG_VERSION}\n${await Bun.file(paths.configFile).text()}`);
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.setHouseFeatures("work", { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  const daemon = await startDaemon(deps);
  const plane = planes.get(paths.stateDir)!;
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    const valid = await Bun.file(paths.configFile).text();
    const invalid = valid.replace("houses:\n  work:\n", "houses:\n  work:\n    people: {owners: {telegram: ['@oleg']}}\n");
    // The next reload fails in its publication; and right as it has read the (valid) config, the invalid edit lands.
    const original = plane.reconcile.bind(plane);
    const failing = spyOn(plane, "reconcile").mockImplementation(async () => { failing.mockRestore(); throw new Error("the certificates could not be made"); });
    const digest = config.digest.bind(config);
    const loadWithDigest = config.loadWithDigest.bind(config);
    let armed = true;
    const landing = async () => { if (armed) { armed = false; await Bun.write(paths.configFile, invalid); } };
    const digests = spyOn(config, "digest").mockImplementation(async () => { await landing(); return digest(); });
    const reads = spyOn(config, "loadWithDigest").mockImplementation(async () => { const read = await loadWithDigest(); await landing(); return read; });
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    digests.mockRestore(); reads.mockRestore();
    expect(await Bun.file(paths.configFile).text()).toBe(invalid);
    void original;
    // A reader finds the invalid config and asks for a reload: never skipped as the config that failed.
    expect(JSON.stringify((await api("POST", "/api/houses/work/scout-runs", { task: "look", network: "open" }))!.body)).toContain("This workspace is paused");
    await untilPaused(paths, "work");
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("pausing keeps a store-only mailbox of a bot its edit left out: what is sent to it is stored, never refused as an unknown bot", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  // odd runs on a harness this Household doesn't have: unavailable from the start, with no mailbox (store-only).
  await Bun.write(paths.configFile, houses(workspace("work", { pets: ["sibling: {key: claude}", "odd: {key: claude, agent: tester}"] })));
  const daemon = await startDaemon(deps);
  try {
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "odd", text: "first" })).toMatchObject({ waiting: true });
    await Bun.write(paths.configFile, houses(workspace("work", { owners: ["@oleg"], pets: ["sibling: {key: claude}"] })));
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "odd", text: "second" })).toMatchObject({ waiting: true });
    expect(deps.messages.unfinished("work", "odd").map(({ text }) => text)).toEqual(["first", "second"]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

/** A workspace with its bot in a Telegram chat, a pending request of that bot for api.github.com, and the gateway's publications recorded. */
async function stagedGrantSetup() {
  const env = setup();
  const { paths, runtime, deps, channels } = env;
  runtime.output = () => READY;
  const chat = `    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  await Bun.write(paths.configFile, houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] })));
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  const plane = planes.get(paths.stateDir)!;
  const channel = channels.get("work")!;
  const before = channel.calls.length;
  const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
  await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
  const published: string[] = [];
  const original = plane.reconcile.bind(plane);
  let hold: Promise<void> | undefined;
  let fail: Error | undefined;
  let entered: (() => void) | undefined;
  spyOn(plane, "reconcile").mockImplementation(async (...args: Parameters<typeof plane.reconcile>) => {
    for (const spec of args[0]) for (const { pet, entry } of spec.grants ?? []) published.push(`${pet} ${entry.host}`);
    entered?.();
    if (hold) await hold;
    if (fail) { const error = fail; fail = undefined; throw error; }
    return original(...args);
  });
  const stored = () => JSON.stringify(JSON.parse(deps.records.get("network.temporary-grants.v1") ?? "[]"));
  return {
    ...env, daemon, plane, channel, pending, published, stored,
    press: () => channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min"),
    answer: async () => JSON.parse((await pending).result.content[0].text),
    /** The next publication waits until released; resolves once one has entered. */
    holdNext: () => { let release!: () => void; hold = new Promise<void>((resolve) => { release = resolve; }); const inside = new Promise<void>((resolve) => { entered = resolve; }); return { inside, release: () => { hold = undefined; entered = undefined; release(); } }; },
    failNext: (error: Error) => { fail = error; },
  };
}

test("a bot deleted while its grant is staged gets nothing: the grant is never saved nor published, and a bot made again under its name has none", async () => {
  const f = await stagedGrantSetup();
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(f.paths.socket, "/api", { method, path, body });
  try {
    // The approval's own check of the config is held, after the request's other checks passed ...
    const load = f.config.load.bind(f.config);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const checking = new Promise<void>((resolve) => { reached = resolve; });
    let armed = true;
    const loads = spyOn(f.config, "load").mockImplementation(async () => {
      if (armed) { armed = false; reached(); await gate; }
      return load();
    });
    await f.press();
    await checking;
    // ... and meanwhile the bot is deleted.
    const forgetBot = f.deps.records.forgetBot.bind(f.deps.records);
    let forgotten!: () => void;
    const gone = new Promise<void>((resolve) => { forgotten = resolve; });
    spyOn(f.deps.records, "forgetBot").mockImplementation((...args: Parameters<typeof forgetBot>) => { const result = forgetBot(...args); forgotten(); return result; });
    const removing = api("DELETE", "/api/houses/work/pets/sibling?files=keep");
    // Its grants and pending requests are forgotten (its request aborted) while the approval's check is still held.
    await gone;
    release();
    expect((await removing)!.status).toBeLessThan(300);
    expect((await f.answer()).status).not.toBe("temporary");
    loads.mockRestore();
    expect(f.published.filter((grant) => grant.includes("api.github.com"))).toEqual([]);
    expect(f.stored()).not.toContain("api.github.com");
    // Made again under its name: it inherits nothing.
    expect((await api("POST", "/api/houses/work/pets", { name: "sibling", key: "claude" }))!.status).toBe(201);
    await callControl<ReloadReport>(f.paths.socket, "/reload");
    expect(f.published.filter((grant) => grant.includes("api.github.com"))).toEqual([]);
    expect(f.stored()).not.toContain("api.github.com");
  } finally {
    await f.daemon.stop();
  }
}, 15_000);

test("a grant that cannot be saved is published nowhere, and its request fails", async () => {
  const f = await stagedGrantSetup();
  try {
    const set = f.deps.records.set.bind(f.deps.records);
    const saving = spyOn(f.deps.records, "set").mockImplementation((key: string, value: string) => { if (key === "network.temporary-grants.v1") throw new Error("disk full"); return set(key, value); });
    await f.press();
    expect((await f.answer()).status).toBe("failed");
    saving.mockRestore();
    expect(f.published.filter((grant) => grant.includes("api.github.com"))).toEqual([]);
    expect(f.plane.policy.rules.flatMap((rule) => rule.grants ?? [])).toEqual([]);
    expect(f.stored()).not.toContain("api.github.com");
  } finally {
    await f.daemon.stop();
  }
}, 15_000);

test("a grant whose publication fails after it was saved is taken back: neither saved nor in force, and its request fails", async () => {
  const f = await stagedGrantSetup();
  try {
    f.failNext(new Error("the certificates could not be made"));
    await f.press();
    expect((await f.answer()).status).toBe("failed");
    expect(f.stored()).not.toContain("api.github.com");
    expect(f.plane.policy.rules.flatMap((rule) => rule.grants ?? [])).toEqual([]);
    // The next publication carries none of it either.
    await callControl<ReloadReport>(f.paths.socket, "/reload");
    expect(f.plane.policy.rules.flatMap((rule) => rule.grants ?? [])).toEqual([]);
  } finally {
    await f.daemon.stop();
  }
}, 15_000);

test("a grant applied between reloads takes no host from a workspace whose config, as it reads now, would be paused", async () => {
  const { paths, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  const chat = `    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`;
  await Bun.write(paths.configFile, houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] }), workspace("home", { pets: ["cat: {key: claude}"] })));
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  try {
    // By hand, not reloaded yet: a wrong owner and a host in workspace home.
    await Bun.write(paths.configFile, houses(workspace("work", { more: chat, pets: ["sibling: {key: claude}"] }), workspace("home", { owners: ["@oleg"], allow: ["b.example.com"], pets: ["cat: {key: claude}"] })));
    // The other workspace's owner grants its bot a host: the network applied with it reads every workspace's.
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    expect(JSON.parse((await pending).result.content[0].text).status).toBe("temporary");
    expect(access(paths, "home", ["b.example.com"]).hosts).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a paused workspace admits no scout or sideworker, by its bot or its owner, and no secret of it reaches a VM", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, `version: ${CONFIG_VERSION}\n${await Bun.file(paths.configFile).text()}`);
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.setHouseFeatures("work", { features: { scouts: true, sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.addSecret("work", "vmkey", { value: "vm-secret-value-1", hosts: ["api.example.com"], env: "VM_KEY", hidden: true });
  const daemon = await startDaemon(deps);
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    await Bun.write(paths.configFile, (await Bun.file(paths.configFile).text()).replace("houses:\n  work:\n", "houses:\n  work:\n    people: {owners: {telegram: ['@oleg']}}\n"));
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual(["work"]);
    // Its bot has no access: no tool answers it, a spawn of a sideworker or a scout included.
    for (const [name, args] of [["sideworker_spawn", { cwd: "/home/agent", task: "x" }], ["scout_spawn", { task: "x", network: "open" }]] as const) {
      const answer = await callMcp(paths, "sibling", { method: "tools/call", params: { name, arguments: args } }).catch((error: Error) => ({ error }));
      expect(JSON.stringify(answer)).not.toContain("\"result\":{\"content\"");
    }
    // Its owner's own scout run is refused, saying why; nothing is prepared or launched.
    const before = [...runtime.calls];
    const run = await api("POST", "/api/houses/work/scout-runs", { task: "look", network: "open" });
    expect(run!.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(run!.body)).toContain("This workspace is paused");
    expect(runtime.calls.filter((call) => !before.includes(call) && call.includes("household.work."))).toEqual([]);
    // No VM's storage holds its secret.
    const files = readdirSync(paths.stateDir, { recursive: true }).map(String).filter((file) => existsSync(join(paths.stateDir, file)) && !file.endsWith(".db") && !file.includes("household.db"));
    const holding = files.filter((file) => { try { return readFileSync(join(paths.stateDir, file), "utf8").includes("vm-secret-value-1"); } catch { return false; } });
    expect(holding).toEqual([]);
    // "Scouts may use" follows its binding there too: rebound and changed back while paused, it is void for good.
    expect((await api("PUT", "/api/houses/work/secrets/vmkey/scouts", { on: true }))!.status).toBe(200);
    const scouts = async () => ((await api("GET", "/api/houses/work/secrets"))!.body as { name: string; scouts: string }[]).find((each) => each.name === "vmkey")!.scouts;
    expect(await scouts()).toBe("on");
    expect((await api("PATCH", "/api/houses/work/secrets/vmkey", { header: "x-other" }))!.status).toBe(200);
    expect((await api("PATCH", "/api/houses/work/secrets/vmkey", { header: "authorization" }))!.status).toBe(200);
    expect(await scouts()).toBe("off");
    // A workspace deleted takes its record with that write: one made again under its name, with the same secret, before
    // any reload, starts with none.
    await config.createHouse("lab");
    await config.addSecret("lab", "token", { value: "synthetic-lab-token", hosts: ["api.example.com"], env: "LAB_TOKEN" });
    expect((await api("PUT", "/api/houses/lab/secrets/token/scouts", { on: true }))!.status).toBe(200);
    await config.deleteHouse("lab");
    await config.createHouse("lab");
    await config.addSecret("lab", "token", { value: "synthetic-lab-token", hosts: ["api.example.com"], env: "LAB_TOKEN" });
    expect(((await api("GET", "/api/houses/lab/secrets"))!.body as { scouts: string }[])[0]!.scouts).toBe("off");
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a reload holding an older config never undoes an opt-in made since: a new workspace's secret, a secret rebound and allowed again", async () => {
  const { paths, config, deps } = setup();
  await Bun.write(paths.configFile, `version: ${CONFIG_VERSION}\n${await Bun.file(paths.configFile).text()}`);
  await config.createHouse("work");
  await config.setHouseFeatures("work", { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.addSecret("work", "sample", { value: "synthetic-sample", hosts: ["example.org"], env: "SAMPLE", hidden: true });
  const daemon = await startDaemon(deps);
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  const scouts = async (house: string, name: string) => ((await api("GET", `/api/houses/${house}/secrets`))!.body as { name: string; scouts: string }[]).find((each) => each.name === name)?.scouts;
  // The next reload is held right after it read the config.
  const paused = async (during: () => Promise<void>) => {
    const read = config.loadWithDigest.bind(config);
    const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    let once = true;
    config.loadWithDigest = async () => { const got = await read(); if (once) { once = false; reached.resolve(); await gate.promise; } return got; };
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await reached.promise;
    await during();
    gate.resolve();
    await reloading;
    config.loadWithDigest = read;
  };
  try {
    await paused(async () => {
      await config.createHouse("lab");
      const added = api("POST", "/api/houses/lab/secrets", { name: "sample", value: "synthetic-sample", hosts: ["example.org"], env: "SAMPLE", hidden: true, scouts: true });
      await waitFor(() => deps.records.get(scoutAccessKey("lab")) !== undefined, 5000);
      void added;
    });
    expect(await scouts("lab", "sample")).toBe("on");
    await paused(async () => {
      void api("PATCH", "/api/houses/work/secrets/sample", { header: "x-other" });
      await waitFor(() => readFileSync(paths.configFile, "utf8").includes("x-other"), 5000);
      void api("PUT", "/api/houses/work/secrets/sample/scouts", { on: true });
      await waitFor(() => deps.records.get(scoutAccessKey("work")) !== undefined, 5000);
    });
    expect(await scouts("work", "sample")).toBe("on");
    // The same for a secrets apply that read the config before a workspace and its opt-in were made.
    const load = config.load.bind(config);
    const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    let armed = true;
    config.load = async (...args: Parameters<typeof load>) => { const got = await load(...args); if (armed) { armed = false; reached.resolve(); await gate.promise; } return got; };
    void api("PATCH", "/api/houses/work/secrets/sample", { note: "applies the secrets" });
    await reached.promise;
    config.load = load;
    await config.createHouse("dev");
    void api("POST", "/api/houses/dev/secrets", { name: "sample", value: "synthetic-sample", hosts: ["example.org"], env: "SAMPLE", hidden: true, scouts: true });
    await waitFor(() => deps.records.get(scoutAccessKey("dev")) !== undefined, 5000);
    gate.resolve();
    await waitFor(() => readFileSync(paths.configFile, "utf8").includes("applies the secrets"), 5000);
    await Bun.sleep(200);
    expect(await scouts("dev", "sample")).toBe("on");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a workspace whose config cannot apply at the start is paused: its bots unavailable, stopped and kept, nothing of it opens, its queue and inbox events kept; once fixed it starts and gets them", async () => {
  const { paths, config, runtime, deps, network } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  await config.createHouse("home");
  await config.addPet("home", "cat", { key: "claude" });
  let daemon = await startDaemon(deps);
  try {
    expect(runtime.containers.get("household.work.sibling")?.state).toBe("running");
    await daemon.stop();
    // Typed in by hand while Household was down: a wrong owner, a host, and its inbox paused.
    const good = await Bun.file(paths.configFile).text();
    const yaml = (await import("yaml")).parse(good);
    yaml.houses.work.people.owners.telegram = ["@oleg"];
    yaml.houses.work.network.allow = ["b.example.com"];
    yaml.houses.work.inboxes[0].enabled = false;
    await Bun.write(paths.configFile, (await import("yaml")).stringify(yaml));
    // An inbox event queued for its bot from before (of its inbox's incarnation, as this Household queues one).
    deps.records.add("work", "sibling", { text: "External inbox event.\n{\"title\":\"queued before\"}", origin: "inbox", ref: "house-inbox:feed:e1:sibling" as never, inboxGeneration: deps.records.inboxGeneration("work", "feed")! });
    // Each workspace Chat opened, with the kinds of the channels it opened of it.
    const opened: string[][] = [];
    runtime.calls = [];
    daemon = await startDaemon({ ...deps, network: network(), openChannels: (list: House[]) => { opened.push(list.map(({ name, channels }) => `${name}: ${channels.map(({ kind }) => kind).join(", ")}`)); return deps.openChannels(list); } });
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(await placement(paths)).toEqual({ unavailable: ["sibling: workspace"], onLast: [], states: ["cat running", "sibling unavailable"] });
    expect((await status(paths.socket))!.unavailable![0]!.reason).toBe(OLEG);
    // Its VM stopped and kept; no token, key or host for it; its channel not opened.
    expect(runtime.calls).toContain("stop household.work.sibling");
    expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
    expect(runtime.containers.get("household.work.sibling")?.state).toBe("stopped");
    expect(access(paths, "work", ["b.example.com"])).toEqual({ hosts: [], tokens: [], keys: [] });
    expect(access(paths, "home", [])).toMatchObject({ tokens: ["cat"] });
    // Its web chat alone (built in, on this host): its owner reads and writes there, for its bots to get once it runs.
    expect(opened.every((list) => list.filter((each) => each.startsWith("work:")).every((each) => each === "work: web"))).toBe(true);
    // What reaches its bot meanwhile is kept, and its sender told it waits; the inbox event waits too, judged by none
    // of the config that cannot apply.
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "when you are back" })).toMatchObject({ queued: 2, waiting: true });
    expect(deps.messages.unfinished("work", "sibling").map(({ status }) => status)).toEqual(["received", "received"]);

    // Fixed (as it was): it starts, its channel opens, and what waited is delivered.
    runtime.calls = [];
    await Bun.write(paths.configFile, good);
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    expect(runtime.calls).toContain("start household.work.sibling");
    expect(opened.at(-1)).toContain("work: telegram-private, web");
    expect(access(paths, "work", []).tokens).toEqual(["sibling"]);
    await waitFor(() => runtime.execs.some((exec) => exec.includes("load-buffer") && exec.includes("queued before")), 5_000);
    await waitFor(() => runtime.execs.includes("household.work.sibling: tmux load-buffer -b household - < when you are back"), 5_000);
  } finally {
    await daemon.stop();
  }
}, 20_000);

/** What `house …` (run in this process, as the CLI runs it) printed, out and err, and what it threw. */
async function said(run: () => Promise<unknown>): Promise<{ out: string[]; err: string[]; error?: string }> {
  const out: string[] = [], err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void out.push(text));
  const warn = spyOn(console, "warn").mockImplementation((text: string) => void err.push(text));
  try { await run(); return { out, err }; }
  catch (error) { return { out, err, error: (error as Error).message }; }
  finally { log.mockRestore(); warn.mockRestore(); }
}

/** Workspace work's CPU budget typed into household.yaml by hand (8 GiB of RAM). */
async function budgetByHand(paths: ReturnType<typeof resolvePaths>, cpus: number): Promise<void> {
  const YAML = await import("yaml");
  const yaml = YAML.parse(await Bun.file(paths.configFile).text());
  yaml.houses.work.resources = { cpus, memoryMiB: 8192 };
  await Bun.write(paths.configFile, YAML.stringify(yaml));
}

/** The web chat as Household opens it (built in, `openChannels`); the other channels, the tests' fakes. */
const withWebChat = (deps: ReturnType<typeof setup>["deps"]) => {
  const real = openChannels({ events: deps.events });
  return (houses: House[]) => {
    const web = real(houses.map((house) => ({ ...house, channels: house.channels.filter((channel) => channel.kind === "web") })));
    const rest = deps.openChannels(houses.map((house) => ({ ...house, channels: house.channels.filter((channel) => channel.kind !== "web") })));
    return new Map(houses.map((house) => [house.name, new Map<string, Opened>([...(rest.get(house.name) ?? []), ...(web.get(house.name) ?? [])])]));
  };
};

const BUDGET = "its enabled bots take 2 vCPU, more than its budget of 1 vCPU: make a bot smaller, turn one off or remove it, or raise the workspace's budget";

test("a paused workspace's inboxes and web chat stay its owner's to see, in the admin's routes and the CLI: marked paused, never checked; what is written there waits for its bot", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  let polls = 0;
  const inboxPoller = Object.assign(async () => { polls++; return { items: [] }; }, {});
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  await config.createHouse("home");
  await config.addPet("home", "cat", { key: "claude" });
  // Its channels, opened as Household does; one reload's opening fails when a test says.
  const opener = withWebChat(deps);
  let openFails = false;
  const daemon = await startDaemon({ ...deps, inboxPoller, householdClock: true, openChannels: (houses: House[]) => {
    if (openFails) { openFails = false; throw new Error("a channel could not be opened"); }
    return opener(houses);
  } });
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    const chatOf = async () => ((await api("GET", "/api/houses/work/chat"))!.body as ChatAgentsView);
    expect((await chatOf()).agents.map(({ name }) => name)).toEqual(["sibling"]);
    // Where its bot was last written to: its Telegram chat (what its replies' topic falls back on).
    const LAST = "chat.last-place.work/sibling";
    const telegram = petPlaceKey("sibling", channelKey((await config.load()).houses.find(({ name }) => name === "work")!.channels[0]!));
    deps.records.set(LAST, telegram);
    // By hand: its budget below its bot.
    await budgetByHand(paths, 1);
    expect((await callControl<ReloadReport>(paths.socket, "/reload"))!.warnings).toContain(PAUSED(BUDGET));
    expect(await pausedOf(paths)).toEqual(["work"]);
    polls = 0;
    // Its Telegram chat closed meanwhile, never gone: the last place in it is kept.
    expect(deps.records.get(LAST)).toBe(telegram);

    // Its inbox: listed as written, marked paused with why; never checked meanwhile, by hand or by the timer.
    const inboxes = (await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[];
    expect(inboxes.map(({ inbox, status }) => [inbox.name, inbox.title, status.paused])).toEqual([["feed", "Feed", BUDGET]]);
    const poll = (await api("POST", "/api/houses/work/inboxes/feed/poll"))!;
    expect([poll.status, (poll.body as { error: string }).error]).toEqual([400, `This workspace ${PAUSED(BUDGET).slice("workspace work ".length)}`]);
    // An owner's edit of it is taken, and says the workspace stays paused.
    const edited = (await api("PUT", "/api/houses/work/inboxes/feed", { ...inboxes[0]!.inbox, title: "Feed 2" }))!;
    expect([edited.status, (edited.body as { paused?: string }).paused]).toEqual([200, BUDGET]);
    expect(((await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[]).map(({ inbox, status }) => [inbox.title, status.paused])).toEqual([["Feed 2", BUDGET]]);
    // The CLI, through the same routes.
    expect((await said(() => runInboxes(paths, "inbox", ["ls", "work"]))).out.join("\n")).toContain("feed  \"Feed 2\"  rss");
    expect((await said(() => runInboxes(paths, "inbox", ["ls", "work"]))).out.join("\n")).toContain(`not checked while its workspace is paused: ${BUDGET}`);
    expect(JSON.parse((await said(() => runInboxes(paths, "inbox", ["show", "work", "feed"]))).out.join("\n"))).toMatchObject({ name: "feed", title: "Feed 2" });
    expect((await said(() => runInboxes(paths, "inbox", ["run", "work", "feed"]))).error).toContain("This workspace is paused");
    // Nor is it read by a connection test (the admin's form saves it untested meanwhile).
    const tested = (await api("POST", "/api/houses/work/inboxes/test", { ...inboxes[0]!.inbox }))!;
    expect([tested.status, (tested.body as { error: string }).error]).toEqual([400, `This workspace is paused: ${BUDGET}. Its bots wait; fix it and it starts. Its inboxes are not read meanwhile, a test's either: save it untested, and it is checked once the workspace runs.`]);

    // Its web chat: its bots, marked paused; what the owner writes is kept for the bot, which waits.
    expect(await chatOf()).toEqual({ agents: [expect.objectContaining({ name: "sibling" })], paused: BUDGET });
    const sent = (await api("POST", "/api/houses/work/pets/sibling/chat/messages", { text: "kept for later", incarnation: ((await api("GET", "/api/houses/work/pets/sibling/chat"))!.body as { incarnation: string | null }).incarnation }))!;
    expect(sent.body).toMatchObject({ id: expect.any(String), paused: BUDGET });
    expect(deps.messages.unfinished("work", "sibling").map(({ text, status }) => `${status} ${text}`)).toEqual(["received kept for later"]);
    const page = (await api("GET", "/api/houses/work/pets/sibling/chat/messages"))!.body as ChatPageView;
    expect(page.entries.some((entry) => entry.body.markup === "plain" && entry.body.text === "kept for later")).toBe(true);
    const shown = await said(() => runChat(paths, "chat", ["work", "sibling"], {}));
    expect(shown.out.join("\n")).toContain(`workspace 'work' is paused: ${BUDGET}.`);
    expect(shown.out.join("\n")).toContain("kept for later");
    const typed = await said(() => runChat(paths, "chat", ["send", "work", "sibling", "and this"], {}));
    // Said once, by `house chat send` itself (the generic write's line is for a write's answer, with its workspace).
    expect([typed.out, typed.err]).toEqual([[expect.stringMatching(/^sent as m\d+$/), expect.stringContaining(`workspace 'work' is paused: ${BUDGET}.`)], []]);

    // The rest of its owner's views read as ever: its bots and channels, connectors, the bot's scheduled tasks.
    const view = (await api("GET", "/api/houses/work"))!.body as HouseView;
    expect([view.paused, view.pets.map(({ name }) => name), view.channels.map(({ kind, problem }) => `${kind}: ${problem}`)]).toEqual([BUDGET, ["sibling"], ["telegram-private: not open while its workspace is paused"]]);
    expect((await api("GET", "/api/houses/work/connectors"))!.status).toBe(200);
    expect((await api("GET", "/api/houses/work/pets/sibling/crons"))!.status).toBe(200);
    expect(polls).toBe(0);
    expect(access(paths, "work", []).tokens).toEqual([]);

    // Fixed, its inbox paused in the same edit, but its publication fails: still paused, its inbox not read.
    await budgetByHand(paths, 4);
    const inboxEnabled = async (enabled: boolean) => {
      const YAML = await import("yaml");
      const yaml = YAML.parse(await Bun.file(paths.configFile).text());
      yaml.houses.work.inboxes[0].enabled = enabled;
      await Bun.write(paths.configFile, YAML.stringify(yaml));
    };
    await inboxEnabled(false);
    const plane = planes.get(paths.stateDir)!;
    const failing = spyOn(plane, "reconcile").mockImplementation(async () => { throw new Error("the certificates could not be made"); });
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    failing.mockRestore();
    expect(await pausedOf(paths)).toEqual(["work"]);
    await Bun.sleep(1_500); // past a check's tick
    expect(polls).toBe(0);
    expect(((await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[]).map(({ status }) => status.paused)).toEqual([BUDGET]);
    // Published, but its channels fail to open: what its inbox list says (paused) is what a connection test goes by.
    await inboxEnabled(true);
    openFails = true;
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    expect(((await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[]).map(({ status }) => status.paused)).toEqual([BUDGET]);
    expect((await api("POST", "/api/houses/work/inboxes/test", { ...inboxes[0]!.inbox }))!.status).toBe(400);
    expect(polls).toBe(0);
    // Retried, and that reload's publication fails: its inboxes stay paused until a recovery completes.
    const failingAgain = spyOn(plane, "reconcile").mockImplementation(async () => { throw new Error("the certificates could not be made"); });
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    failingAgain.mockRestore();
    expect(((await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[]).map(({ status }) => status.paused)).toEqual([BUDGET]);
    expect((await api("POST", "/api/houses/work/inboxes/test", { ...inboxes[0]!.inbox }))!.status).toBe(400);
    await Bun.sleep(1_500); // past a check's tick
    expect(polls).toBe(0);
    // Fixed, and published: it runs, its inbox is read, and what waited reaches its bot.
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    expect(((await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[]).map(({ status }) => status.paused)).toEqual([undefined]);
    expect((await chatOf()).paused).toBeUndefined();
    expect(deps.records.get(LAST)).toBe(telegram);
    await waitFor(() => runtime.execs.some((exec) => exec.startsWith("household.work.sibling: tmux load-buffer") && exec.includes("kept for later")), 5_000);
    // Its inbox is read again (checked now, by hand).
    expect((await api("POST", "/api/houses/work/inboxes/feed/poll"))!.status).toBe(200);
    expect(polls).toBe(1);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a recovery whose publication fails keeps what was queued for the paused workspace's bots: its config withdraws nothing until it runs", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  await budgetByHand(paths, 1);
  // An inbox event queued for its bot from before; it starts paused, its mailbox taking it up.
  const EVENT = "house-inbox:feed:e1:sibling";
  deps.records.add("work", "sibling", { text: "External inbox event.\n{\"title\":\"queued before\"}", origin: "inbox", ref: EVENT as never });
  const queued = () => deps.messages.unfinished("work", "sibling").filter(({ ref }) => ref === EVENT).map(({ status }) => status);
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => ({ items: [] }) });
  try {
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(queued()).toEqual(["received"]);
    // By hand: its budget fixed and its inbox paused in one edit; the publication fails.
    await budgetByHand(paths, 4);
    const YAML = await import("yaml");
    const yaml = YAML.parse(await Bun.file(paths.configFile).text());
    yaml.houses.work.inboxes[0].enabled = false;
    await Bun.write(paths.configFile, YAML.stringify(yaml));
    const failing = spyOn(planes.get(paths.stateDir)!, "reconcile").mockImplementation(async () => { throw new Error("the certificates could not be made"); });
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    failing.mockRestore();
    // Still paused: the event its config would withdraw is kept.
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(queued()).toEqual(["received"]);
    // Published: it runs, and its config applies (the event, for an inbox paused now, is withdrawn before anything
    // reaches its bot: never delivered).
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    expect(queued()).toEqual([]);
    await Bun.sleep(200);
    expect(runtime.execs.some((exec) => exec.includes("External inbox event."))).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a recovery that fails after its publication (its channels not opened) keeps its bots' queued inbox events unjudged: re-enabled and completed, the event is delivered", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  await budgetByHand(paths, 1);
  const EVENT = "house-inbox:feed:e1:sibling";
  deps.records.add("work", "sibling", { text: "External inbox event.\n{\"title\":\"queued before\"}", origin: "inbox", ref: EVENT as never });
  const queued = () => deps.messages.unfinished("work", "sibling").filter(({ ref }) => ref === EVENT).map(({ status }) => status);
  let openFails = false;
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => ({ items: [] }), openChannels: (houses: House[]) => {
    if (openFails) { openFails = false; throw new Error("a channel could not be opened"); }
    return deps.openChannels(houses);
  } });
  const inboxEnabled = async (enabled: boolean) => {
    const YAML = await import("yaml");
    const yaml = YAML.parse(await Bun.file(paths.configFile).text());
    yaml.houses.work.inboxes[0].enabled = enabled;
    await Bun.write(paths.configFile, YAML.stringify(yaml));
  };
  try {
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect(queued()).toEqual(["received"]);
    // By hand: its budget fixed and its inbox paused in one edit; published, but its channels fail to open.
    await budgetByHand(paths, 4);
    await inboxEnabled(false);
    openFails = true;
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    const inboxes = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "GET", path: "/api/houses/work/inboxes" }))!.body as InboxView[];
    expect(inboxes.map(({ status }) => status.paused)).toEqual([expect.any(String)]);
    // Not completed: the event its config would withdraw is kept, unjudged.
    expect(queued()).toEqual(["received"]);
    // Its inbox on again, and a reload that completes: the event reaches its bot.
    await inboxEnabled(true);
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    await waitFor(() => runtime.execs.some((exec) => exec.startsWith("household.work.sibling: tmux load-buffer") && exec.includes("External inbox event.")), 5_000);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("an inbox added by hand, its reload failing once to open a channel and retried: after that one reload it is checked by its timer and by hand (GPT round 9)", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  let polls = 0;
  let openFails = false;
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => { polls++; return { items: [] }; }, openChannels: (houses: House[]) => {
    if (openFails) { openFails = false; throw new Error("a channel could not be opened"); }
    return deps.openChannels(houses);
  } });
  try {
    // Added by hand (not through Household): its reload fails to open a channel once, and is retried.
    await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
    openFails = true;
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    await callControl<ReloadReport>(paths.socket, "/reload");
    // Checked by its timer (due at once), and by hand.
    await waitFor(() => polls >= 1, 5_000);
    const manual = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/feed/poll" }))!;
    expect(manual.status).toBe(200);
    expect(polls).toBeGreaterThanOrEqual(2);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a feed is read by plugin Inboxes through Household's owner destinations: its address as classified at its save, pinned, no network; its news reaches the bot, and Check now keeps its path (P5.6)", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  // Every request answered here (the plugin's reads, through fetchOwned and the pinned dial; the Telegram plugin's too):
  // never the network.
  const dialed: { address: string; serverName: string | undefined; path: string }[] = [];
  let entries = 1;
  const dialer: OutboundDialer = {
    fetch: async (target, request) => {
      dialed.push({ address: target.address, serverName: target.serverName, path: request.path });
      const items = Array.from({ length: entries }, (_, n) => `<item><guid>news-${n + 1}</guid><title>News ${n + 1}</title><description>Something happened</description></item>`).join("");
      return new Response(`<rss version="2.0"><channel><title>Feed</title>${items}</channel></rss>`, { headers: { "content-type": "application/rss+xml" } });
    },
    socket: () => { throw new Error("no sockets here"); },
  };
  const daemon = await startDaemon({ ...deps, outbound: { ...deps.outbound, dialer } });
  const typed = (words: string) => runtime.execs.some((exec) => exec.includes("load-buffer") && exec.includes(words));
  try {
    const created = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes", body: { name: "feed", title: "Feed", channel: "1", pets: ["sibling"], intervalSeconds: 86400, initial: "latest", source: { kind: "rss", url: "https://feeds.example.com/news.xml" } } }))!;
    expect(created.status).toBe(201);
    expect((created.body as { destination?: { class?: string } }).destination?.class).toBe("public");
    await waitFor(() => typed("News 1"), 10_000);
    const feed = dialed.filter((each) => each.serverName === "feeds.example.com");
    expect(feed.length).toBeGreaterThanOrEqual(1);
    expect(feed[0]).toEqual({ address: "93.184.215.14", serverName: "feeds.example.com", path: "/news.xml" });
    // Its post in the channel, in core's frame.
    expect(JSON.stringify(channels.get("work")!.calls)).toContain("News 1");
    // The owner's Check now: core's path and answer, the plugin's check; the new entry only.
    entries = 2;
    const manual = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/feed/poll" }))!;
    expect(manual.status).toBe(200);
    expect((manual.body as { status: { pendingCount: number; error?: string } }).status).toMatchObject({ pendingCount: 0 });
    await waitFor(() => typed("News 2"), 10_000);
    // Its status in the plugin's own route.
    const status = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "GET", path: "/api/plugins/inbox/houses/work/status" }))!;
    expect(status.status).toBe(200);
    expect((status.body as { inboxes: { name: string; failures: number }[] }).inboxes).toEqual([expect.objectContaining({ name: "feed", failures: 0, initialized: true })]);
  } finally {
    await daemon.stop();
  }
}, 30_000);

/**
 * An inbox event queued for an idle bot and held because Inboxes is off (P5.6 review H1): written by a first run with the
 * bot suspended, then the plugin turned off and the bot back, so a second run starts with the event held and the bot
 * idle. Returns that second run, the event's id and how to read its status and whether it was typed.
 */
async function heldInboxEvent(pluginOnAtStart = false) {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "latest", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  const YAML = await import("yaml");
  const edit = async (change: (yaml: Record<string, any>) => void) => { const yaml = YAML.parse(await Bun.file(paths.configFile).text()); change(yaml); await Bun.write(paths.configFile, YAML.stringify(yaml)); };
  await edit((yaml) => { yaml.houses.work.pets.sibling.enabled = false; });
  const inboxPoller = async () => ({ items: [{ id: "x1", title: "Held news", text: "kept for the bot" }], cursor: "1" });
  const first = await startDaemon({ ...deps, inboxPoller });
  let id: number;
  try {
    await waitFor(() => deps.records.unfinished("work", "sibling").some((message) => message.origin === "inbox"), 10_000);
    id = deps.records.unfinished("work", "sibling").find((message) => message.origin === "inbox")!.id;
  } finally { await first.stop(); }
  await edit((yaml) => { delete yaml.houses.work.pets.sibling.enabled; yaml.plugins = { ...yaml.plugins, inbox: { enabled: pluginOnAtStart } }; });
  const db = (deps.records as unknown as { db: import("bun:sqlite").Database }).db;
  const status = () => db.query<{ status: string }, [number]>("SELECT status FROM messages WHERE id = ?").get(id)!.status;
  const typed = () => runtime.execs.some((exec) => exec.includes("load-buffer") && exec.includes("Held news"));
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => ({ items: [], cursor: "1" }) });
  return { paths, runtime, deps, edit, daemon, id, status, typed };
}

test("Inboxes turned on in the very edit that pauses, unsubscribes, quiets or removes the inbox: its held event is withdrawn by that config, never typed (P5.6 review H1)", async () => {
  const changes: Record<string, (yaml: Record<string, any>) => void> = {
    pause: (yaml) => { yaml.houses.work.inboxes[0].enabled = false; },
    unsubscribe: (yaml) => { yaml.houses.work.inboxes[0].pets = []; yaml.houses.work.inboxes[0].delivery = "announce"; },
    quiet: (yaml) => { yaml.houses.work.inboxes[0].quiet = ["sibling"]; },
    remove: (yaml) => { yaml.houses.work.inboxes = []; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const s = await heldInboxEvent();
    try {
      // Held while Inboxes is off: the bot idle, the event waits, untyped.
      await waitFor(() => s.runtime.execs.some((exec) => exec.includes("sibling")), 10_000);
      await Bun.sleep(1000);
      expect([name, s.status(), s.typed()]).toEqual([name, "received", false]);
      // One edit: the plugin on, and the inbox changed so the event is no longer for the bot.
      await s.edit((yaml) => { yaml.plugins.inbox.enabled = true; change(yaml); });
      const reloaded = (await callControl<ReloadReport>(s.paths.socket, "/reload"))!;
      expect([name, reloaded.warnings]).toEqual([name, []]);
      await Bun.sleep(500);
      expect([name, s.status(), s.typed()]).toEqual([name, "rejected", false]);
    } finally { await s.daemon.stop(); }
  }
}, 120_000);

test("Inboxes on at the start: its held event goes to the bot as the start releases it (P5.6 review H1)", async () => {
  const s = await heldInboxEvent(true);
  try {
    await waitFor(() => s.typed(), 10_000);
    expect(s.status()).not.toBe("rejected");
  } finally { await s.daemon.stop(); }
}, 60_000);

test("an inbox event already being typed when an edit pauses its inbox finishes; the edit withdraws only what waits (P5.6 review H1)", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "latest", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  // Its typing held up while the edit lands.
  const { promise: typing, resolve: letType } = Promise.withResolvers<void>();
  let started = false;
  const exec = runtime.exec.bind(runtime);
  spyOn(runtime, "exec").mockImplementation(async (...args) => {
    if (args[1].includes("load-buffer") && String(args[2] ?? "").includes("Typed news")) { started = true; await typing; }
    return exec(...args);
  });
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => ({ items: [{ id: "t1", title: "Typed news", text: "x" }], cursor: "1" }) });
  try {
    await waitFor(() => started, 10_000);
    const id = deps.records.unfinished("work", "sibling").find((message) => message.origin === "inbox")!.id;
    const YAML = await import("yaml");
    const yaml = YAML.parse(await Bun.file(paths.configFile).text());
    yaml.houses.work.inboxes[0].enabled = false;
    await Bun.write(paths.configFile, YAML.stringify(yaml));
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await Bun.sleep(300);
    letType();
    expect((await reloading)!.warnings).toEqual([]);
    await Bun.sleep(300);
    const db = (deps.records as unknown as { db: import("bun:sqlite").Database }).db;
    expect(db.query<{ status: string }, [number]>("SELECT status FROM messages WHERE id = ?").get(id)!.status).not.toBe("rejected");
    expect(runtime.execs.some((each) => each.includes("load-buffer") && each.includes("Typed news"))).toBe(true);
  } finally {
    letType();
    await daemon.stop();
  }
}, 60_000);

/**
 * A due inbox (announce, its news the latest entry) in a workspace whose Inboxes plugin is off, then one edit that turns
 * the plugin on and changes the inbox, its reload held up before its early pass (the config read again after the plugins
 * came on takes `delayMs`): what the plugin's timer, and the owner's Check now, may do meanwhile (P5.6 re-check H1).
 */
async function inboxTurnedOnWith(start: { quiet: string[] }, change: (inbox: Record<string, any>) => void, delayMs: number, fail = false) {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 60, channel: "1", pets: ["sibling"], quiet: start.quiet, delivery: "announce", initial: "latest", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  const YAML = await import("yaml");
  const edit = async (each: (yaml: Record<string, any>) => void) => { const yaml = YAML.parse(await Bun.file(paths.configFile).text()); each(yaml); await Bun.write(paths.configFile, YAML.stringify(yaml)); };
  await edit((yaml) => { yaml.plugins = { ...yaml.plugins, inbox: { enabled: false } }; });
  let polls = 0;
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => { polls++; return { items: [{ id: "f1", title: "Fresh news", text: "something happened" }], cursor: "1" }; } });
  const posted = () => JSON.stringify(channels.get("work")?.calls ?? []).includes("Fresh news");
  const typed = () => runtime.execs.some((exec) => exec.includes("load-buffer") && exec.includes("Fresh news"));
  await waitFor(() => runtime.execs.some((exec) => exec.includes("sibling")), 10_000);
  await Bun.sleep(1200);
  expect([polls, posted()]).toEqual([0, false]);
  // The reload held up before its early pass: the plugin is on, its timer ticks, the owner presses Check now.
  const load = config.loadWithDigest.bind(config);
  let reads = 0;
  const slow = spyOn(config, "loadWithDigest").mockImplementation(async () => {
    if (++reads === 2) { await Bun.sleep(delayMs); if (fail) throw new HouseholdError("the config could not be read"); }
    return load();
  });
  await edit((yaml) => { yaml.plugins.inbox.enabled = true; change(yaml.houses.work.inboxes[0]); });
  const reloading = callControl<ReloadReport>(paths.socket, "/reload");
  await Bun.sleep(delayMs / 2);
  const manual = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/feed/poll" }))!;
  const during = { polls, posted: posted(), manual: manual.status };
  const reloaded = (await reloading.catch((error: Error) => ({ warnings: [error.message] })))!;
  slow.mockRestore();
  return { daemon, during, reloaded, polls: () => polls, posted, typed, socket: paths.socket };
}

test("Inboxes turned on in the edit that pauses its inbox, the reload slow before its early pass: nothing is checked or posted by the settings before (P5.6 re-check H1)", async () => {
  const s = await inboxTurnedOnWith({ quiet: [] }, (inbox) => { inbox.enabled = false; }, 2500);
  try {
    expect(s.reloaded.warnings).toEqual([]);
    expect(s.during.polls).toBe(0);
    expect(s.during.posted).toBe(false);
    expect(s.during.manual).not.toBe(200);
    await Bun.sleep(2500);
    expect([s.polls(), s.posted(), s.typed()]).toEqual([0, false, false]);
  } finally { await s.daemon.stop(); }
}, 60_000);

test("Inboxes turned on by a reload that fails before its early pass: checks stay refused until a reload applies the config (P5.6 re-check H1)", async () => {
  const s = await inboxTurnedOnWith({ quiet: ["sibling"] }, (inbox) => { inbox.quiet = []; }, 1000, true);
  try {
    expect(s.reloaded.warnings).not.toEqual([]);
    await Bun.sleep(2500);
    expect([s.during.polls, s.polls(), s.posted()]).toEqual([0, 0, false]);
    expect((await callControl<ApiAnswer>(s.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/feed/poll" }))!.status).not.toBe(200);
    // The next reload applies it: checked by the settings now, the bot woken.
    expect((await callControl<ReloadReport>(s.socket, "/reload"))!.warnings).toEqual([]);
    await waitFor(() => s.typed(), 15_000);
  } finally { await s.daemon.stop(); }
}, 60_000);

test("Inboxes turned on in the edit that takes a bot off quiet, the reload slow before its early pass: the bot is woken by its news (P5.6 re-check H1)", async () => {
  const s = await inboxTurnedOnWith({ quiet: ["sibling"] }, (inbox) => { inbox.quiet = []; }, 2500);
  try {
    expect(s.reloaded.warnings).toEqual([]);
    expect([s.during.polls, s.during.posted]).toEqual([0, false]);
    // Applied: checked by the settings now, its news posted and the bot woken by it.
    await waitFor(() => s.typed(), 15_000);
    expect(s.posted()).toBe(true);
  } finally { await s.daemon.stop(); }
}, 60_000);

/**
 * A due Telegram bot inbox while the Telegram plugin is off (Inboxes on), then one edit that turns Telegram on and pauses
 * the inbox, its reload held up before its early pass (the config read again after the plugins came on takes
 * `delayMs`, or fails): what the plugin's timer, and the owner's Check now, may read meanwhile (P5.7 review H1).
 */
async function telegramTurnedOnWith(delayMs: number, fail = false) {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "updates", title: "Updates", enabled: true, intervalSeconds: 60, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "latest", source: { kind: "telegram-bot", token: `5150:${"U".repeat(30)}` } }, true);
  const YAML = await import("yaml");
  const edit = async (each: (yaml: Record<string, any>) => void) => { const yaml = YAML.parse(await Bun.file(paths.configFile).text()); each(yaml); await Bun.write(paths.configFile, YAML.stringify(yaml)); };
  await edit((yaml) => { yaml.plugins = { ...yaml.plugins, telegram: { enabled: false } }; });
  let reads = 0;
  const daemon = await startDaemon({ ...deps, inboxPoller: async (source) => { if (source.kind === "telegram-bot") reads++; return { items: [{ id: "u1", title: "Update", text: "from the bot" }], cursor: "2" }; } });
  const db = (deps.records as unknown as { db: import("bun:sqlite").Database }).db;
  const kept = () => (deps.records as unknown as { get(key: string): string | undefined }).get("house.inboxes.v1.work/updates");
  const journal = () => db.query<{ n: number }, []>("SELECT count(*) AS n FROM inbox_events").get()!.n;
  await waitFor(() => runtime.execs.some((exec) => exec.includes("sibling")), 10_000);
  await Bun.sleep(1200);
  const before = { reads, kept: kept(), journal: journal() };
  expect(before.reads).toBe(0);
  const load = config.loadWithDigest.bind(config);
  let loads = 0;
  const slow = spyOn(config, "loadWithDigest").mockImplementation(async () => {
    if (++loads === 2) { await Bun.sleep(delayMs); if (fail) throw new HouseholdError("the config could not be read"); }
    return load();
  });
  await edit((yaml) => { yaml.plugins.telegram.enabled = true; yaml.houses.work.inboxes[0].enabled = false; });
  const reloading = callControl<ReloadReport>(paths.socket, "/reload");
  await Bun.sleep(delayMs / 2);
  const manual = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/updates/poll" }))!;
  const during = { reads, kept: kept(), journal: journal(), manual: manual.status, words: JSON.stringify(manual.body) };
  const reloaded = (await reloading.catch((error: Error) => ({ warnings: [error.message] })))!;
  slow.mockRestore();
  return { daemon, before, during, reloaded, reads: () => reads, kept, journal, socket: paths.socket, edit };
}

test("Telegram turned on in the edit that pauses its bot's inbox, the reload slow before its early pass: nothing is read, journaled or advanced by the settings before (P5.7 review H1)", async () => {
  const s = await telegramTurnedOnWith(2500);
  try {
    expect(s.reloaded.warnings).toEqual([]);
    expect([s.during.reads, s.during.kept, s.during.journal]).toEqual([0, s.before.kept, s.before.journal]);
    expect(s.during.manual).not.toBe(200);
    expect(s.during.words).toContain("just came on or went");
    await Bun.sleep(2500);
    expect([s.reads(), s.kept(), s.journal()]).toEqual([0, s.before.kept, s.before.journal]);
  } finally { await s.daemon.stop(); }
}, 60_000);

test("Telegram turned on by a reload that fails before its early pass: its inbox's checks stay refused until a reload applies the config (P5.7 review H1)", async () => {
  const s = await telegramTurnedOnWith(1000, true);
  try {
    expect(s.reloaded.warnings).not.toEqual([]);
    await Bun.sleep(2500);
    expect([s.during.reads, s.reads(), s.kept(), s.journal()]).toEqual([0, 0, s.before.kept, s.before.journal]);
    const refused = (await callControl<ApiAnswer>(s.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/updates/poll" }))!;
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(refused.body)).toContain("just came on or went");
    // The next reload applies it (the inbox paused, as the edit said): still nothing read; resumed, it is read.
    expect((await callControl<ReloadReport>(s.socket, "/reload"))!.warnings).toEqual([]);
    await Bun.sleep(1500);
    expect(s.reads()).toBe(0);
    await s.edit((yaml) => { yaml.houses.work.inboxes[0].enabled = true; });
    expect((await callControl<ReloadReport>(s.socket, "/reload"))!.warnings).toEqual([]);
    await waitFor(() => s.reads() > 0, 15_000);
  } finally { await s.daemon.stop(); }
}, 60_000);

test("Inboxes turned on in the edit that adds a bot and subscribes it, its placement held: its first event waits for it and reaches it at the retry, beside the first bot's (P5.6 re-check 2, H1)", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "latest", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  const YAML = await import("yaml");
  const edit = async (each: (yaml: Record<string, any>) => void) => { const yaml = YAML.parse(await Bun.file(paths.configFile).text()); each(yaml); await Bun.write(paths.configFile, YAML.stringify(yaml)); };
  await edit((yaml) => { yaml.plugins = { ...yaml.plugins, inbox: { enabled: false } }; });
  let polls = 0;
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => { polls++; return { items: [{ id: "f1", title: "First news", text: "x" }], cursor: "1" }; } });
  const plane = planes.get(paths.stateDir)!;
  const reconcile = plane.reconcile.bind(plane);
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>();
  let hold = false;
  let holding = false;
  spyOn(plane, "reconcile").mockImplementation(async (...args) => { if (hold) { holding = true; await held; } return reconcile(...args); });
  const db = (deps.records as unknown as { db: import("bun:sqlite").Database }).db;
  const rows = () => db.query<{ pet: string; ref: string }, []>("SELECT pet, ref FROM messages WHERE origin = 'inbox' ORDER BY id").all();
  try {
    await waitFor(() => runtime.execs.some((exec) => exec.includes("sibling")), 10_000);
    // One edit: Inboxes on, a bot added to the workspace and the channel, and subscribed beside the first.
    await edit((yaml) => {
      yaml.plugins.inbox.enabled = true;
      yaml.houses.work.pets.owl = { cpus: 2, key: "claude" };
      yaml.houses.work.channels[0].pets = ["sibling", "owl"];
      yaml.houses.work.channels[0].default = "sibling";
      yaml.houses.work.inboxes[0].pets = ["sibling", "owl"];
    });
    hold = true;
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await waitFor(() => holding, 10_000);
    // Checked by the plugin's timer while the new bot is still being placed: the first bot has it; the new one's waits.
    await waitFor(() => rows().some((row) => row.pet === "sibling"), 10_000);
    expect(polls).toBeGreaterThanOrEqual(1);
    expect(rows().filter((row) => row.pet === "owl")).toEqual([]);
    hold = false;
    letGo();
    expect((await reloading)!.warnings).toEqual([]);
    // The retry (Check now): the waiting delivery goes to the new bot, the first item, once.
    const manual = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/feed/poll" }))!;
    expect(manual.status).toBe(200);
    await waitFor(() => rows().some((row) => row.pet === "owl"), 10_000);
    const first = (pet: string) => rows().filter((row) => row.pet === pet && row.ref.startsWith("house-inbox:feed:") && row.ref.endsWith(`:${pet}`));
    expect([first("sibling").length, first("owl").length]).toEqual([1, 1]);
    expect(first("owl")[0]!.ref.replace(/:owl$/, "")).toBe(first("sibling")[0]!.ref.replace(/:sibling$/, ""));
  } finally {
    letGo();
    await daemon.stop();
  }
}, 60_000);

test("an inbox resumed, and a bot taken off quiet, in a reload: what their inboxes deliver before that reload places the bots reaches the bot, judged by the config being applied (round 12)", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  const inbox = (name: string, more: object) => ({ name, title: name, enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce" as const, initial: "latest" as const, source: { kind: "rss" as const, url: `https://example.com/${name}/rss`, headers: {} }, ...more });
  await config.putInbox("work", inbox("resumed", { enabled: false }), true);
  await config.putInbox("work", inbox("heard", { quiet: ["sibling"] }), true);
  let polls = 0;
  const daemon = await startDaemon({ ...deps, inboxPoller: async (source: { url?: string }) => { polls++; return { items: [{ id: `${polls}`, title: `news of ${new URL(source.url!).pathname.split("/")[1]} ${polls}`, text: "x" }], cursor: `${polls}` }; } });
  const plane = planes.get(paths.stateDir)!;
  const reconcile = plane.reconcile.bind(plane);
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>();
  let hold = false;
  let holding = false;
  spyOn(plane, "reconcile").mockImplementation(async (...args) => { if (hold) { holding = true; await held; } return reconcile(...args); });
  const typed = (words: string) => runtime.execs.some((exec) => exec.includes("load-buffer") && exec.includes(words));
  try {
    await waitFor(() => polls >= 1, 5_000);
    // Resumed, and off quiet, by hand; its reload held in its placement, after its early pass.
    const YAML = await import("yaml");
    const yaml = YAML.parse(await Bun.file(paths.configFile).text());
    yaml.houses.work.inboxes[0].enabled = true;
    yaml.houses.work.inboxes[1].quiet = [];
    await Bun.write(paths.configFile, YAML.stringify(yaml));
    hold = true;
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await waitFor(() => holding, 5_000);
    // Meanwhile: the resumed inbox's timer check, and a check of the other by hand; each delivery attempted to the end.
    const manual = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/inboxes/heard/poll" }))!;
    expect(manual.status).toBe(200);
    await waitFor(() => typed("news of resumed") && typed("news of heard"), 8_000);
    hold = false;
    letGo();
    await reloading;
  } finally {
    letGo();
    await daemon.stop();
  }
}, 30_000);

test("inboxes whose records could not be upgraded judge nothing queued: turned off and on, paused and resumed, the held event stays waiting (round 12)", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  const failing = new SqliteStore(":memory:", new MigrationRegistry([coreMigrations(), pluginHostMigrations(), connectorHostMigrations(), sourceHostMigrations(), { owner: INBOX_HOST_OWNER, migrations: [() => { throw new Error("disk full"); }] }]));
  const failed = { ...deps, messages: failing, records: failing, turns: { store: failing.turns, targets: failing.turnTargets, commits: failing.commits }, plugins: { ...deps.plugins, records: failing.plugins, storage: failing.pluginStorage(() => "aside") } };
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  // Paused as Household starts: its bot's queue is taken up then, and judged by nothing.
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: false, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "rss", url: "https://example.com/feed/rss", headers: {} } }, true);
  const EVENT = "house-inbox:feed:e1:sibling";
  failing.add("work", "sibling", { text: "External inbox event.\n{\"title\":\"held\"}", origin: "inbox", ref: EVENT as never });
  const status = () => failing.byRef("work", EVENT as never)?.status;
  const daemon = await startDaemon(failed);
  const YAML = await import("yaml");
  const edit = async (change: (yaml: { houses: { work: { features: { inboxes: boolean }; inboxes: { enabled: boolean }[] } } }) => void) => {
    const yaml = YAML.parse(await Bun.file(paths.configFile).text());
    change(yaml);
    await Bun.write(paths.configFile, YAML.stringify(yaml));
    await callControl<ReloadReport>(paths.socket, "/reload");
  };
  try {
    expect(status()).toBe("received");
    await edit((yaml) => { yaml.houses.work.inboxes[0]!.enabled = true; });
    await edit((yaml) => { yaml.houses.work.features.inboxes = false; });
    await edit((yaml) => { yaml.houses.work.features.inboxes = true; });
    await edit((yaml) => { yaml.houses.work.inboxes[0]!.enabled = false; });
    await edit((yaml) => { yaml.houses.work.inboxes[0]!.enabled = true; });
    await Bun.sleep(100);
    expect(status()).toBe("received");
    expect(runtime.execs.some((exec) => exec.includes("load-buffer") && exec.includes("held"))).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a save into a paused workspace that adds no problem is taken, and its answer says the workspace stays paused, and why: the API and the CLI", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  const daemon = await startDaemon(deps);
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    // Nothing to say of a workspace that runs.
    expect(((await api("PATCH", "/api/houses/work/pets/sibling", { title: "Sib" }))!.body as { paused?: string }).paused).toBeUndefined();
    await budgetByHand(paths, 1);
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual(["work"]);
    // The same budget, and a bot's title: taken, still paused, said with why.
    const budget = (await api("PUT", "/api/houses/work/resources", { cpus: 1, memoryMiB: 8192 }))!;
    expect([budget.status, (budget.body as { paused?: string }).paused]).toEqual([200, BUDGET]);
    const title = (await api("PATCH", "/api/houses/work/pets/sibling", { title: "Sibling" }))!;
    expect([title.status, (title.body as { paused?: string }).paused]).toEqual([200, BUDGET]);
    // One that would add to it is refused, as ever.
    expect((await api("PUT", "/api/houses/work/resources", { cpus: 1, memoryMiB: 512 }))!.status).toBe(400);
    // A secret saved: the same.
    const secret = (await api("POST", "/api/houses/work/secrets", { name: "qa", value: "qa-paused-secret", hosts: ["s.example.com"], env: "SECRET_QA" }))!;
    expect([secret.status, (secret.body as { paused?: string }).paused]).toEqual([201, BUDGET]);
    // The CLI's secret commands edit the config and reload: the reload says it.
    const env = { ...process.env, HOUSEHOLD_CONFIG_DIR: join(paths.configFile, ".."), HOUSEHOLD_STATE_DIR: paths.stateDir };
    const cli = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), "secret", "set", "work", "qa", "--note", "for QA"], { env, stdout: "pipe", stderr: "pipe" });
    const [cliOut, cliCode] = await Promise.all([new Response(cli.stdout).text(), cli.exited]);
    expect([cliCode, cliOut]).toEqual([0, expect.stringContaining(PAUSED(BUDGET))]);
    // The CLI says so, after what it did.
    const set = await said(() => runMore(paths, "workspace", ["budget", "work"], { cpus: "1" }));
    expect([set.error, set.out[0], set.err]).toEqual([undefined, "workspace 'work' budget set to 1 vCPU, 8 GiB", [`workspace 'work' ${PAUSED(BUDGET).slice("workspace work ".length)}`]]);
    // Fixed through Household: nothing more to say.
    expect(((await api("PUT", "/api/houses/work/resources", { cpus: 2, memoryMiB: 8192 }))!.body as { paused?: string }).paused).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("a disabled bot of a paused workspace reads as disabled, as anywhere else, in status and the admin; the enabled one as unavailable", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, houses(workspace("work", { owners: ["@oleg"], pets: ["sibling: {key: claude}", "beta: {key: claude, enabled: false}"] })));
  const daemon = await startDaemon(deps);
  try {
    expect(await pausedOf(paths)).toEqual(["work"]);
    expect((await placement(paths)).states.sort()).toEqual(["beta disabled", "sibling unavailable"]);
    const view = (await callControl<ApiAnswer>(paths.socket, "/api", { method: "GET", path: "/api/houses/work" }))!.body as HouseView;
    expect(view.pets.map(({ name, state, availability }) => [name, state, availability?.needs ?? null])).toEqual([["sibling", "unavailable", "workspace"], ["beta", "disabled", null]]);
  } finally {
    await daemon.stop();
  }
});

test("a route opened to a bot that cannot run finds its mailbox: its first message is kept and queued, never refused as an unknown bot", async () => {
  const { paths, config, runtime, deps, lines } = setup();
  runtime.output = () => READY;
  const OTHER = "778:another-bot-for-the-daemon-tests";
  // The channels opened, by their bot's token.
  const byToken = new Map<string, FakeChannel>();
  const openChannels = (houses: House[]) => {
    const result = deps.openChannels(houses);
    for (const house of houses) for (const channel of house.channels) {
      const opened = result.get(house.name)?.get(channelKey(channel))?.channel;
      if (opened instanceof FakeChannel) byToken.set((channel as { token: string }).token, opened);
    }
    return result;
  };
  await config.createHouse("work");
  await config.addPet("work", "chair", { key: "claude" });
  await config.addOwner("work", "telegram", "1");
  await config.addOwner("work", "telegram", "2");
  await config.addChannel("work", { kind: "telegram-private", token: BOT, chat: "1", pets: ["chair"] });
  await config.addChannel("work", { kind: "telegram-private", token: OTHER, chat: "2", pets: ["chair"] });
  const daemon = await startDaemon({ ...deps, openChannels });
  try {
    // The channel the reload takes away stops slowly: the routes of the config read are in force meanwhile.
    const leaving = byToken.get(OTHER)!;
    const { promise: gate, resolve: letGo } = Promise.withResolvers<void>();
    let stopping = false;
    leaving.stop = async () => { stopping = true; await gate; };
    await Bun.write(paths.configFile, `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      chair: {key: claude, agent: tester}\n      sibling: {agent: tester, key: claude}\n    people:\n      owners:\n        telegram: [1, 2]\n    channels:\n      - {kind: telegram-private, token: "${BOT}", chat: 1, pets: [sibling]}\n`);
    const reloading = callControl<ReloadReport>(paths.socket, "/reload");
    await waitFor(() => stopping);
    await byToken.get(BOT)!.say(text("are you there?"));
    expect(deps.messages.unfinished("work", "sibling").map(({ status, text }) => `${status} ${text}`)).toEqual(["received are you there?"]);
    // A bot that ran and cannot now is held from the reload's first step: what reaches it is queued, never typed.
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "chair", text: "hold on" })).toMatchObject({ waiting: true });
    expect(lines.join("\n")).not.toContain("unknown bot");
    letGo();
    expect((await reloading)!.warnings).toContain("workspace work: bot sibling is unavailable: needs its harness: unknown harness 'tester' (known harnesses: claude-code-tmux, codex-app-server)");
    // Its sender is told it waits, once, never why.
    await byToken.get(BOT)!.say(text("hello?"));
    expect(deps.messages.unfinished("work", "sibling").map(({ text }) => text)).toEqual(["are you there?", "hello?"]);
    expect(runtime.execs.some((exec) => exec.includes("< hold on"))).toBe(false);
    expect(deps.messages.unfinished("work", "chair").map(({ status, text }) => `${status} ${text}`)).toEqual(["received hold on"]);
    expect(byToken.get(BOT)!.calls.filter((call) => call.includes("can't run"))).toEqual(["notice General: Sibling can't run right now. Your messages are kept, and reach it once it can."]);
  } finally {
    await daemon.stop();
  }
});

test("a publication that fails leaves the old one in force: a bot that ran on it goes on; one found unready loses its access all the same and is stopped; each held one is listed", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "signed", { key: "claude", agent: "tester" });
  await config.addPet("work", "chair", { key: "claude" });
  const daemon = await startDaemon({ ...deps, agents });
  const plane = planes.get(paths.stateDir)!;
  try {
    expect((await placement(paths)).states).toEqual(["sibling running", "signed running", "chair running"]);
    // How the relay presented the signed-in bot to the agent API while it was placed.
    const asSigned = relayed(paths, "signed");
    const tools = async () => ((await (await fetch(`${policyOf(paths).agentApi}/mcp`, { method: "POST", headers: { ...asSigned, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json()) as { result: { tools: unknown[] } }).result.tools.length;
    expect(await tools()).toBeGreaterThan(0);
    // Its harness gone; a sign-in with no token (nothing keeps the tester's); a new bot that cannot run; a model typo;
    // then the gateway's certificates cannot be made, now and on the retry.
    await Bun.write(paths.configFile, `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\n  sub: {provider: anthropic, value: "claude-signin:org-1"}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude, agent: gone}\n      signed: {key: sub, agent: tester}\n      cousin: {key: claude, agent: gone}\n      chair: {key: claude, model: opus-typo}\n`);
    const failing = spyOn(plane, "reconcile").mockImplementation(async () => { throw new Error("the certificates could not be made"); });
    await expect(callControl(paths.socket, "/reload")).rejects.toThrow("internal error");
    // Nothing of the failed reload is said as in force: chair runs as it did, not "on its last working settings".
    expect(await placement(paths)).toEqual({ unavailable: ["cousin: harness", "signed: key"], onLast: [], states: ["sibling running", "chair running", "cousin unavailable", "signed unavailable"] });
    // The bot that ran goes on, delivered to as ever; the one held keeps what reaches it.
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "still there?" })).not.toHaveProperty("waiting");
    await waitFor(() => runtime.execs.includes("household.work.sibling: tmux load-buffer -b household - < still there?"));
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "signed", text: "and you?" })).toMatchObject({ waiting: true });
    expect(runtime.execs.some((exec) => exec.includes("< and you?"))).toBe(false);
    // The unready one has no access left, though no publication went through: no token, no key, no caller profile;
    // and its VM is stopped, kept.
    expect([plane.policy.tokens!.map(({ pet }) => pet), plane.policy.keys!.map(({ pet }) => pet)]).toEqual([["sibling", "chair"], ["sibling", "chair"]]);
    expect(await tools()).toBe(0);
    await waitFor(() => runtime.calls.includes("stop household.work.signed"));
    expect(runtime.containers.get("household.work.signed")!.state).toBe("stopped");
    expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
    // A reload was tried again, once, and failed the same.
    await waitFor(() => failing.mock.calls.length === 2);
    await callControl(paths.socket, "/status");
    expect(failing.mock.calls.length).toBe(2);
    failing.mockRestore();
  } finally {
    await daemon.stop();
  }
});

const RULE = "─".repeat(40);
const READY = `${RULE}\n❯\u00a0\n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`;

/** The identity headers the gateway relay sets for `pet` of work: with its token's placement and generation, if it has a token. */
function relayed(paths: ReturnType<typeof resolvePaths>, pet: string) {
  const secret = readFileSync(`${paths.gatewaySecretsDir}/household-agent-api`, "utf8");
  const token = policyOf(paths).tokens.find((entry) => entry.house === "work" && entry.pet === pet);
  return { "x-household-secret": secret, "x-household-house": "work", "x-household-pet": pet, ...(token?.placement === undefined ? {} : { "x-household-placement": token.placement }), ...(token ? { "x-household-generation": token.sha256 } : {}) };
}

/** Posts a hook payload to the agent API the way the gateway relay would. */
async function postEvent(paths: ReturnType<typeof resolvePaths>, pet: string, payload: object) {
  const url = `${policyOf(paths).agentApi}/events`;
  const headers = relayed(paths, pet);
  return fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
}

test("agent events reach the log; a send waits while a dialog is open and goes out when it closes", async () => {
  const { paths, config, runtime, lines, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const daemon = await startDaemon(deps);
  try {
    expect(await (await postEvent(paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: "hi" })).json()).toEqual({});
    const question = { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Red or green?" }] } };
    await postEvent(paths, "sibling", question);
    expect(lines.some((line) => line.includes("BOT   work/sibling dialog open (question): Red or green?"))).toBe(true);

    runtime.execs = [];
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "next" })).toEqual({
      activity: "dialog",
      queued: 1,
    });
    await Bun.sleep(50);
    expect(runtime.execs.some((exec) => exec.includes("paste-buffer"))).toBe(false);

    await postEvent(paths, "sibling", { ...question, hook_event_name: "PostToolUse" });
    await waitFor(() => runtime.execs.some((exec) => exec.includes("send-keys")));
    expect(runtime.execs).toContain("household.work.sibling: tmux load-buffer -b household - < next");
    expect(lines.some((line) => line.includes("BOT   work/sibling dialog closed"))).toBe(true);
    const events = readFileSync(paths.eventLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events.filter((e) => e.type === "agent").map((e) => e.event.kind)).toEqual([
      "prompt-accepted",
      "dialog-opened",
      "dialog-closed",
      "tool-finished",
    ]);
  } finally {
    await daemon.stop();
  }
});

/** A daemon with one Claude bot mid-turn, the calls its VM got since, and its state as the admin shows it. */
async function busyBot(relaunchClock?: ReturnType<typeof fakeClock>, extra: (runtime: FakeRuntime, paths: Paths) => Partial<DaemonDeps> = () => ({})) {
  const { paths, config, runtime, lines, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const daemon = await startDaemon({ ...deps, ...(relaunchClock ? { relaunchClock } : {}), ...extra(runtime, paths) });
  const api = (method: string, path: string, body?: unknown) => callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) });
  const state = async () => ((await api("GET", "/api/houses/work"))!.body as HouseView).pets.find((pet) => pet.name === "sibling")!.state;
  const vmCalls = () => runtime.calls.filter((call) => call.endsWith(" household.work.sibling"));
  const typed = (text: string) => runtime.execs.some((exec) => exec.includes(text));
  /** What Household typed that holds `text`, as the harness's prompt hook gives it back. */
  const prompt = (text: string) => runtime.execs.find((exec) => exec.includes("load-buffer") && exec.includes(text))!.split(" < ").slice(1).join(" < ");
  /** Whether Household submitted what it typed that holds `text` (Enter pressed after its paste): what a harness takes as a prompt. */
  const submitted = (text: string) => {
    const pasted = runtime.execs.findIndex((exec) => exec.includes("load-buffer") && exec.includes(text));
    return pasted >= 0 && runtime.execs.slice(pasted + 1).some((exec) => exec.includes("send-keys") && exec.endsWith(" Enter"));
  };
  await postEvent(paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: "long work" }); // mid-turn
  runtime.calls = [];
  runtime.execs = [];
  const toggle = () => api("PUT", "/api/houses/work/features", { features: { preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  return { paths, lines, daemon, api, state, vmCalls, typed, prompt, submitted, toggle, runtime, config, pets: deps.pets };
}
const RELAUNCHED = ["stop household.work.sibling", "launch household.work.sibling", "start household.work.sibling"];

test("a feature toggled mid-turn relaunches the bot when it is next idle: messages reach the busy bot meanwhile, and it reads as restarting", async () => {
  const bot = await busyBot();
  try {
    expect((await bot.toggle())!.status).toBe(200);
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: restarts to apply its changed instructions once it is idle")));
    expect(bot.vmCalls()).toEqual([]); // not stopped mid-turn
    expect(await bot.state()).toBe("restarting");
    // `house status` reads it the same way.
    expect((await status(bot.paths.socket))!.pets.find((pet) => pet.pet === "sibling")!.state).toBe("restarting");
    // The owner can still steer it: a message goes to the busy bot at once, as ever.
    await callControl(bot.paths.socket, "/send", { house: "work", pet: "sibling", text: "steer this way" });
    await waitFor(() => bot.typed("steer this way") && bot.lines.some((line) => line.includes("bot work/sibling: message delivered")));
    await postEvent(bot.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: bot.prompt("steer this way") });
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" }); // idle now
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"));
    expect(bot.vmCalls()).toEqual(RELAUNCHED);
    expect(bot.lines.some((line) => line.includes("bot work/sibling: restarting to apply its changed instructions"))).toBe(true);
    // Nothing is held once it runs again: the next message goes into the new session.
    await callControl(bot.paths.socket, "/send", { house: "work", pet: "sibling", text: "after the restart" });
    await waitFor(() => bot.typed("after the restart"));
    expect(await bot.state()).toBe("running");
  } finally { await bot.daemon.stop(); }
});

test("a permission mode changed mid-turn restarts the bot with notice at once: save your work, then restart", async () => {
  const bot = await busyBot();
  try {
    expect((await bot.api("PATCH", "/api/houses/work/pets/sibling", { mode: "manual" }))!.status).toBe(200);
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: restarts now to apply its changed permission mode, saving its work first")));
    expect(await bot.state()).toBe("restarting");
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    await waitFor(() => bot.typed("Save your work"));
    await postEvent(bot.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: bot.prompt("Save your work") });
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"), 5000);
    expect(bot.vmCalls().slice(0, 1)).toEqual(["stop household.work.sibling"]);
  } finally { await bot.daemon.stop(); }
});

test("after a restart with notice or Restart now, the next feature toggle mid-turn is still a relaunch between turns: the launch the restart used is what Household records", async () => {
  for (const how of ["notice", "now"] as const) {
    const bot = await busyBot();
    try {
      expect((await bot.api("PATCH", "/api/houses/work/pets/sibling", { mode: "manual" }))!.status).toBe(200);
      await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: restarts now to apply its changed permission mode, saving its work first")));
      if (how === "notice") {
        await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
        // The harness takes the notice as a real one does: once Household submitted it (Enter after its paste). Taken
        // before, its turn would end while the send still waits to press Enter, and that send would end later, at any
        // point of what follows, logging its submission as uncertain.
        await waitFor(() => bot.submitted("Save your work"), 5000);
        await postEvent(bot.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: bot.prompt("Save your work") });
        await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
      } else expect((await bot.api("POST", "/api/houses/work/pets/sibling/environment/restart", { mode: "now" }))!.status).toBe(200);
      await waitFor(() => bot.vmCalls().includes("start household.work.sibling"), 5000);
      await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling started")), 5000);
      // Busy again with the new session, and a feature is toggled: only its instructions changed since that restart.
      await postEvent(bot.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: "more long work" });
      const logged = bot.lines.length;
      expect((await bot.toggle())!.status).toBe(200);
      await waitFor(() => bot.lines.slice(logged).some((line) => line.includes("bot work/sibling: restarts")));
      expect([how, bot.lines.slice(logged).filter((line) => line.includes("bot work/sibling: restart"))]).toEqual([how, ["bot work/sibling: restarts to apply its changed instructions once it is idle"].map((text) => expect.stringContaining(text))]);
      expect(await bot.state()).toBe("restarting");
      // The notice, when one was sent, was submitted once: nothing of its send is left to end later.
      expect([how, bot.lines.filter((line) => line.includes("restart notification"))]).toEqual([how, []]);
    } finally { await bot.daemon.stop(); }
  }
});

test("a secret saved with a variable, then a feature toggled mid-turn: still a relaunch between turns, the secret no reason to restart at once", async () => {
  const bot = await busyBot();
  try {
    expect((await bot.api("POST", "/api/houses/work/secrets", { name: "github", value: "ghp_daemon-test-value-0123456789", hosts: ["api.github.com"], env: "GITHUB_TOKEN" }))!.status).toBe(201);
    const logged = bot.lines.length;
    expect((await bot.toggle())!.status).toBe(200);
    await waitFor(() => bot.lines.slice(logged).some((line) => line.includes("bot work/sibling: restarts")));
    expect(bot.lines.slice(logged).filter((line) => line.includes("bot work/sibling: restart"))).toEqual([expect.stringContaining("bot work/sibling: restarts to apply its changed instructions once it is idle")]);
    expect(bot.vmCalls()).toEqual([]);
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"));
    expect(bot.vmCalls()).toEqual(RELAUNCHED);
  } finally { await bot.daemon.stop(); }
});

test("only its instructions (a feature toggle) and its secrets wait for the bot to be idle: every other launch change, a harness setting too, restarts it with notice at once", async () => {
  expect(launchWords(["HOUSEHOLD_KEY", "HOUSEHOLD_INSTRUCTIONS"])).toBe("its changed key and instructions");
  const bot = await busyBot();
  try {
    // A harness setting of its own: not its instructions, so not a change to wait with.
    expect((await bot.api("PATCH", "/api/houses/work/pets/sibling", { settings: { subagentModel: "haiku" } }))!.status).toBe(200);
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: restarts")));
    expect(bot.lines.filter((line) => line.includes("bot work/sibling: restart"))).toEqual([expect.stringContaining("bot work/sibling: restarts now to apply its changed launch settings, saving its work first")]);
  } finally { await bot.daemon.stop(); }
});

test("which launch changes restart at once, as each harness launches: Claude's effort, Codex's ChatGPT apps, any unknown one; a feature toggle alone or with a secret waits", () => {
  const context = { caCertPath: "/ca.crt", eventsUrl: "http://relay/events", mcpUrl: "http://relay/mcp", instructions: "Be helpful.", model: "m" };
  const launch = (harness: string, extra: object, secrets: Record<string, string> = {}) => ({ env: { ...secrets, ...withClaudeCode().get(harness)!.env({ ...context, ...extra }) }, key: [], secrets: Object.keys(secrets) });
  const changes = (harness: string, before: object, after: object, secrets: [Record<string, string>, Record<string, string>] = [{}, {}]) => launchChanges(launch(harness, before, secrets[0]), launch(harness, after, secrets[1]));
  expect(restartsAtOnce(changes("claude-code-tmux", { reasoningEffort: "low" }, { reasoningEffort: "high" }))).toBe(true);
  expect(restartsAtOnce(changes("codex-app-server", { settings: { chatgptApps: "true" } }, { settings: { chatgptApps: "false" } }))).toBe(true);
  expect(restartsAtOnce(["SOMETHING_NEW"])).toBe(true);
  expect(restartsAtOnce(undefined)).toBe(true);
  for (const harness of ["claude-code-tmux", "codex-app-server"]) {
    expect(restartsAtOnce(changes(harness, {}, { instructions: "Be helpful. Preview on." }))).toBe(false);
    expect(restartsAtOnce(changes(harness, {}, { instructions: "Be helpful. Preview on." }, [{}, { GITHUB_TOKEN: "placeholder" }]))).toBe(false);
  }
});

test("a relaunch says what it applies in plain words", () => {
  expect(launchWords(["HOUSEHOLD_INSTRUCTIONS"])).toBe("its changed instructions");
  expect(launchWords(["HOUSEHOLD_INSTRUCTIONS", "HOUSEHOLD_PERMISSION_MODE", "HOUSEHOLD_MODEL"])).toBe("its changed instructions, permission mode and model");
  expect(launchWords(undefined)).toBe("its changed launch settings");
});

test("a message arriving while an idle bot's VM is being stopped for a relaunch is delivered into the new session, not failed", async () => {
  const bot = await busyBot();
  let unblock!: () => void;
  try {
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" }); // idle
    const stop = bot.runtime.stopContainer.bind(bot.runtime);
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    let stopping = false;
    bot.runtime.stopContainer = async (name: string) => { stopping = true; await blocked; return stop(name); };
    const toggled = bot.toggle();
    await waitFor(() => stopping); // the relaunch is stopping the VM now
    await callControl(bot.paths.socket, "/send", { house: "work", pet: "sibling", text: "during the stop" });
    await Bun.sleep(50);
    expect(bot.typed("during the stop")).toBe(false); // nothing typed into the VM going down
    unblock();
    await toggled;
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"));
    await waitFor(() => bot.typed("during the stop"));
    expect(bot.lines.some((line) => line.includes("during the stop") && line.includes("failed"))).toBe(false);
  } finally { unblock?.(); await bot.daemon.stop(); }
});

test("a message just typed to an idle bot (no event of it yet) keeps a feature toggle from relaunching it until it is answered", async () => {
  const bot = await busyBot();
  try {
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" }); // idle
    await callControl(bot.paths.socket, "/send", { house: "work", pet: "sibling", text: "just typed" });
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: message delivered")));
    await bot.toggle();
    await waitFor(() => bot.lines.some((line) => line.includes("once it is idle")));
    expect(bot.vmCalls()).toEqual([]); // not relaunched over the message it was just given
    await postEvent(bot.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: bot.prompt("just typed") });
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"));
  } finally { await bot.daemon.stop(); }
});

test("a permission mode changed while a relaunch waits for idle supersedes it: restarted with notice at once", async () => {
  const bot = await busyBot();
  try {
    await bot.toggle();
    await waitFor(() => bot.lines.some((line) => line.includes("once it is idle")));
    expect((await bot.api("PATCH", "/api/houses/work/pets/sibling", { mode: "manual" }))!.status).toBe(200);
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: restarts now to apply its changed instructions and permission mode, saving its work first")));
  } finally { await bot.daemon.stop(); }
});

test("a relaunch never strands a bot: a failed reload at idle lets messages go on and the next one relaunches it", async () => {
  const bot = await busyBot();
  try {
    await bot.toggle();
    await waitFor(() => bot.lines.some((line) => line.includes("once it is idle")));
    // The config breaks before the bot is idle: the reload its idle asks for fails.
    const config = readFileSync(bot.paths.configFile, "utf8");
    writeFileSync(bot.paths.configFile, `${config}\n  : not yaml [`);
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: not restarted to apply its changed instructions, as the reload failed")));
    expect(bot.vmCalls()).toEqual([]);
    await callControl(bot.paths.socket, "/send", { house: "work", pet: "sibling", text: "still heard" });
    await waitFor(() => bot.typed("still heard")); // not held
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: message delivered")));
    await postEvent(bot.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: bot.prompt("still heard") });
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    writeFileSync(bot.paths.configFile, config);
    await callControl(bot.paths.socket, "/reload");
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"));
    expect(bot.vmCalls()).toEqual(RELAUNCHED);
  } finally { await bot.daemon.stop(); }
});

test("a bot that stays busy past the deadline is restarted with notice; Restart now, a stop and a restart with notice each supersede a pending relaunch", async () => {
  const clock = fakeClock();
  const bot = await busyBot(clock);
  try {
    await bot.toggle();
    await waitFor(() => bot.lines.some((line) => line.includes("once it is idle")));
    clock.tick(10 * 60_000);
    await waitFor(() => bot.lines.some((line) => line.includes("bot work/sibling: restarts now to apply its changed instructions, saving its work first")));
    expect(await bot.state()).toBe("restarting");
    expect(bot.vmCalls()).toEqual([]);
    // It finishes its long turn: told to save its work, it does, and its VM restarts with its new instructions.
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    await waitFor(() => bot.typed("Save your work"));
    await postEvent(bot.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: bot.prompt("Save your work") });
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" });
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"), 5000);
    expect(bot.vmCalls()[0]).toBe("stop household.work.sibling");
    expect(bot.lines.some((line) => line.includes("bot work/sibling started"))).toBe(true);
  } finally { await bot.daemon.stop(); }
  for (const how of ["now", "stop", "notify"] as const) {
    const again = await busyBot();
    try {
      await again.toggle();
      await waitFor(() => again.lines.some((line) => line.includes("once it is idle")));
      if (how === "stop") {
        expect((await again.api("POST", "/api/houses/work/pets/sibling/disable", { mode: "now" }))!.status).toBe(200);
        expect((await again.api("PATCH", "/api/houses/work/pets/sibling", { enabled: true }))!.status).toBe(200);
      } else {
        const restart = again.api("POST", "/api/houses/work/pets/sibling/environment/restart", { mode: how });
        if (how === "notify") {
          // Superseded, not refused: the notice goes once the bot is idle, then the VM restarts.
          await postEvent(again.paths, "sibling", { hook_event_name: "Stop" });
          await waitFor(() => again.typed("Save your work"), 5000);
          await postEvent(again.paths, "sibling", { hook_event_name: "UserPromptSubmit", prompt: again.prompt("Save your work") });
          await postEvent(again.paths, "sibling", { hook_event_name: "Stop" });
        }
        expect((await restart)!.status).toBe(200);
      }
      // No relaunch left pending, nothing held: the bot runs, and a message reaches it.
      await waitFor(() => again.lines.some((line) => line.includes("bot work/sibling started")) );
      expect(await again.state()).toBe("running");
      again.runtime.execs = [];
      await callControl(again.paths.socket, "/send", { house: "work", pet: "sibling", text: `after ${how}` });
      await waitFor(() => again.typed(`after ${how}`));
    } finally { await again.daemon.stop(); }
  }
}, 30_000);

test("the CLI's budget, HTTP endpoint, inbox and connector commands go through the daemon's own routes, with the admin's defaults", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  // The HTTP channel plugin's switch, which it keeps from before it was a plugin: named as the features registry names it.
  await config.setHouseFeatures("work", { features: { httpChannels: true, inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, ["httpChannels", "inboxes"]);
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
  const port = (free.address() as { port: number }).port;
  await new Promise<void>((resolve) => free.close(() => resolve()));
  const source = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ version: 1, items: [] }) });
  const daemon = await startDaemon(deps);
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  const house = async () => (await config.load()).houses.find((each) => each.name === "work")!;
  try {
    // The budget: its Resources page's figures; set, the other one kept.
    await runMore(paths, "workspace", ["budget", "work"], {});
    expect(said).toContain("bots                    2 vCPU, 1 GiB");
    await runMore(paths, "workspace", ["budget", "work"], { memory: "3" });
    expect((await house()).resources).toEqual({ cpus: 8, memoryMiB: 3072 });
    // Never past the host's: the daemon's own bound, the host it was given.
    await expect(runMore(paths, "workspace", ["budget", "work"], { cpus: String(HOST.cpus + 1) })).rejects.toThrow(`${HOST.cpus + 1} vCPU, more than this host's ${HOST.cpus}`);
    expect((await house()).resources).toEqual({ cpus: 8, memoryMiB: 3072 });
    // An endpoint: the kind's defaults, a token made by the daemon and said once, its owner explicit.
    said.length = 0;
    expect(await runEndpoints(paths, "endpoint", ["add", "work", "homepod"], { pet: "sibling", port: String(port), owner: true })).toBe(true);
    const endpoint = (await house()).channels.find((channel) => channel.chat === "homepod")!;
    expect(endpoint).toMatchObject({ kind: "http-endpoint", fields: { port, bindAddress: "127.0.0.1", authHeader: "Authorization", waitSeconds: 20, replyText: "Got it." }, pets: ["sibling"] });
    expect(said).toEqual([`endpoint homepod of workspace 'work' added: POST http://127.0.0.1:${port}/homepod, bot sibling; callers speak as an owner (owner http homepod)`, `token (shown once: copy it now): ${(endpoint as { token: string }).token}`]);
    expect((await house()).people.owners).toContainEqual({ platform: "http", id: "homepod" });
    await runEndpoints(paths, "endpoint", ["ls", "work"], {});
    expect(said.at(-1)).toContain(`homepod  POST http://127.0.0.1:${port}/homepod  bot: sibling  header Authorization  token set  waits 20 s  callers: owner`);
    // An unknown path is said one way, whichever command names it.
    const unknown = (verb: string) => runEndpoints(paths, "endpoint", [verb, "work", "nope"], {}).then(() => "", (error: Error) => error.message);
    expect([await unknown("token"), await unknown("rm")]).toEqual(Array(2).fill("workspace 'work' has no HTTP endpoint nope: house endpoint ls work"));
    await runEndpoints(paths, "endpoint", ["token", "work", "homepod"], {});
    const rotated = ((await house()).channels.find((channel) => channel.chat === "homepod") as { token: string }).token;
    expect(rotated).not.toBe((endpoint as { token: string }).token);
    expect(said.at(-1)).toBe(`token (shown once: copy it now): ${rotated}`);
    // An inbox from the admin's form as JSON: named by its kind when given no name.
    const form = join(tempDir(), "inbox.json");
    // A form missing its fields is refused naming them as the owner knows them: bots, never the code's pets.
    writeFileSync(form, JSON.stringify({ source: { kind: "http", url: `http://127.0.0.1:${source.port}/events` } }));
    const refused = await runInboxes(paths, "inbox", ["add", "work", form]).then(() => "", (error: Error) => error.message);
    expect(refused).toContain("→ at bots");
    expect(refused).not.toMatch(/\bpets?\b/);
    writeFileSync(form, JSON.stringify({ source: { kind: "http", url: `http://127.0.0.1:${source.port}/events` }, channel: "homepod", bots: ["sibling"] }));
    await runInboxes(paths, "inbox", ["add", "work", form]);
    const inbox = (await house()).inboxes![0]!;
    expect(inbox.title).toBe("HTTP source 1");
    expect(inbox.pets).toEqual(["sibling"]);
    // With how its address is reached, as the save classified it (p5-design.md §3.6): a literal of this computer.
    expect(said.at(-1)).toBe(`inbox ${inbox.name} ("HTTP source 1") added to workspace 'work'; reached at this computer only`);
    await runInboxes(paths, "inbox", ["show", "work", inbox.name]);
    expect(JSON.parse(said.at(-1)!)).toMatchObject({ bots: ["sibling"] });
    expect(said.at(-1)).not.toContain('"pets"');
    writeFileSync(form, JSON.stringify({ ...inbox, intervalSeconds: 900 }));
    await runInboxes(paths, "inbox", ["set", "work", inbox.name, form]);
    expect((await house()).inboxes![0]!.intervalSeconds).toBe(900);
    expect(said.at(-1)).toBe(`inbox ${inbox.name} of workspace 'work' changed; reached at this computer only`);
    await runInboxes(paths, "inbox", ["run", "work", inbox.name]);
    expect(said.at(-1)).toMatch(new RegExp(`^inbox ${inbox.name}: checked `));
    await runInboxes(paths, "inbox", ["ls", "work"]);
    expect(said.at(-1)).toStartWith(`${inbox.name}  "HTTP source 1"  http`);
    await runInboxes(paths, "inbox", ["rm", "work", inbox.name]);
    expect((await house()).inboxes ?? []).toEqual([]);
    // The endpoint goes, its owner with it.
    await runEndpoints(paths, "endpoint", ["rm", "work", "homepod"], {});
    expect(said.at(-1)).toBe("endpoint homepod removed from workspace 'work', and its callers' owner http homepod with it");
    expect((await house()).people.owners.some((owner) => owner.platform === "http")).toBe(false);
    // Connectors: every kind the daemon has, each said how it connects; none connected.
    said.length = 0;
    await runConnectors(paths, "connector", ["ls", "work"], {});
    expect(said).toContain("Email (mail)  connect: house connector add work mail");
    expect(said.filter((line) => line === "  no accounts").length).toBe(said.filter((line) => !line.startsWith(" ")).length);
  } finally {
    log.mockRestore();
    source.stop(true);
    await daemon.stop();
  }
});

test("the agent API needs the secret and ignores unknown pets; send to an unknown pet fails", async () => {
  const { paths, config, deps } = setup();
  await config.createHouse("work");
  const daemon = await startDaemon(deps);
  try {
    const url = `${policyOf(paths).agentApi}/events`;
    const wrong = await fetch(url, { method: "POST", headers: { "x-household-secret": "guess" }, body: "{}" });
    expect(wrong.status).toBe(401);
    expect((await postEvent(paths, "ghost", { hook_event_name: "Stop" })).status).toBe(200);
    await expect(callControl(paths.socket, "/send", { house: "work", pet: "ghost", text: "x" })).rejects.toThrow(
      "unknown bot work/ghost",
    );
  } finally {
    await daemon.stop();
  }
});

test("after a restart, a pet left with a dialog on screen holds its messages until the screen shows none", async () => {
  const { paths, config, runtime, lines, deps, network } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  runtime.output = () => READY;
  await (await startDaemon(deps)).stop();
  runtime.output = () => "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel";
  runtime.execs = [];
  const daemon = await startDaemon({ ...deps, network: network() });
  try {
    expect(lines.some((line) => line.includes("BOT   work/sibling dialog open (unknown): already on screen"))).toBe(true);
    expect(runtime.calls.filter((call) => call === "run household.work.sibling")).toHaveLength(1); // adopted
    await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "x" });
    await Bun.sleep(50);
    expect(runtime.execs.some((exec) => exec.includes("paste-buffer"))).toBe(false);
  } finally {
    await daemon.stop();
  }
});

/** Calls the agent API's MCP server the way the gateway relay would. */
async function callMcp(paths: ReturnType<typeof resolvePaths>, pet: string, body: object) {
  const url = `${policyOf(paths).agentApi}/mcp`;
  const headers = { ...relayed(paths, pet), "content-type": "application/json" };
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) });
  return (await response.json()) as { result: any; error?: { code: number; message: string } };
}

test("every workspace has an open web chat that household.yaml does not list: each bot has its own place there", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.createHouse("home");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  const real = openChannels({ events: deps.events });
  const opened: Map<string, Map<string, Opened>>[] = [];
  const daemon = await startDaemon({ ...deps, openChannels: (houses: House[]) => { const result = real(houses); opened.push(result); return result; } });
  try {
    const last = opened.at(-1)!;
    expect([...last.keys()].sort()).toEqual(["home", "work"]);
    for (const house of ["home", "work"]) expect([house, [...last.get(house)!.keys()], last.get(house)!.get("web:admin")!.channel]).toEqual([house, ["web:admin"], expect.any(WebChannel)]);
    expect(await Bun.file(paths.configFile).text()).not.toMatch(/kind: web|web:admin/);
    const places = await callMcp(paths, "sibling", { method: "tools/call", params: { name: "places", arguments: {} } });
    expect(JSON.parse(places.result.content[0].text)).toEqual([expect.objectContaining({ id: "pet:sibling@c1", kind: "pet-thread", channel: "c1", channelKind: "web", channelName: "Web chat", available: true, placement: ["thread"] })]);
  } finally {
    await daemon.stop();
  }
});

test("a turn on the person's message gets its live message in the pet's thread; hooks are answered at once, the channel hanging or not", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  try {
    const channel = channels.get("work")!;
    await waitFor(() => channel.calls.length > 0);
    await channel.say(text("how's it going?"));
    await waitFor(() => runtime.execs.some((exec) => exec.includes("load-buffer")), 5_000);
    const typed = runtime.execs.find((exec) => exec.includes("load-buffer"))!.split(" < ").slice(1).join(" < ");
    const hook = async (payload: object) => ({ answer: await (await postEvent(paths, "sibling", { prompt_id: "t1", ...payload })).json() });
    // General forwarding notices are outward messages too. Let them finish before
    // opening progress so this test can deliberately hold an edit on that post.
    await waitFor(() => channel.calls.some(call => call.includes("From General:")));
    await hook({ hook_event_name: "UserPromptSubmit", prompt: typed });
    await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "uptime", description: "Shows the uptime" }, tool_use_id: "c1" });
    await waitFor(() => channel.statuses.length === 1);
    // In the pet's own thread, though the person wrote in General: where its reply goes. What it does now, its words.
    expect(channel.statuses).toEqual(["post status-1 🤖 Sibling: working Shows the uptime… [Stop]"]);

    // Hooks are answered at once, even while the channel hangs: its edits now never end, so a hook that waited for one
    // would never be answered (no clock needed to tell).
    channel.editHold = new Promise(() => {});
    for (const payload of [
      { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "uptime" }, tool_use_id: "c1", duration_ms: 12 },
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "df", description: "Shows disk space" }, tool_use_id: "c2" },
    ]) {
      const { answer } = await hook(payload);
      expect(answer).toEqual({});
    }
    await waitFor(() => channel.editing === 1, 5_000); // the edit to the new action, hanging
    // A further hook must not wait for the outstanding status edit either.
    const notification = await hook({ hook_event_name: "Notification", message: "Claude is waiting for your input", notification_type: "idle_prompt" });
    expect(notification.answer).toEqual({});
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("the person's message reaches the pet's session; its reply through MCP reaches the chat; a (re)started pet is announced", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  try {
    const channel = channels.get("work")!;
    await waitFor(() => channel.calls.length > 0);
    expect(channel.calls[0]).toStartWith("notice 🤖 Sibling: 🤖 Sibling started.");

    await channel.say(text("how's it going?"));
    await waitFor(() => channel.calls.includes("seen how's it going?"), 5_000); // after the batch window (1.2 s)
    // m1: the start notice, in sibling's thread; the person wrote in General: the same channel, c1; m3, m4: Household's notes about it.
    const header =
      `{"event":{"kind":"message","id":"m2"},"from":{"id":"p1","name":"Oleg","trust":"owner"},"channel":{"id":"c1","kind":"telegram-private","name":"Telegram Bot DM (threaded)","audience":"private","replyFormat":${replyFormatJson},"meta":{"message":1}},"place":{"id":"inbox@c1","kind":"house-inbox","title":"General"}}`;
    expect(runtime.execs).toContain(`household.work.sibling: tmux load-buffer -b household - < <household-message id="m2">\n<household-header>\n${header}\n</household-header>\n<household-content>\nhow's it going?\n</household-content>\n</household-message>`);

    const tools = await callMcp(paths, "sibling", { method: "tools/list" });
    expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["reply", "react", "history", "household_connectors_mail_accounts", "household_connectors_mail_operations", "household_connectors_mail_request", "household_connectors_mail_send_message", "household_connectors_mail_send_status", "household_connectors_mail_cancel_send", "secret_request", "volume_request", "workspace_resources", "sideworker_spawn", "sideworker_profiles", "sideworkers", "sideworker_close", "house_members", "house_send", "send_file", "disk_status", "channel_tools", "channel_tool", "edit_reply", "places", "place_create", "channel_format", "network_list", "network_request", "environment_setup", "environment_on_start", "environment_get", "environment_update", "household_connectors_google_accounts", "household_connectors_google_operations", "household_connectors_google_request", "household_connectors_microsoft_accounts", "household_connectors_microsoft_operations", "household_connectors_microsoft_request", "household_connectors_slack_accounts", "household_connectors_slack_operations", "household_connectors_slack_request", "cron_list", "cron_get", "cron_create", "cron_update", "cron_delete", "preview_open", "preview_list", "preview_close"]);
    const replyTo = (args: object) => callMcp(paths, "sibling", { method: "tools/call", params: { name: "reply", arguments: args } });
    expect((await replyTo({ text: "fine" })).result).toEqual({ content: [{ type: "text", text: '{"id":"m5","channel":"c1","place":"pet:sibling@c1"}' }] });
    expect(channel.calls).toContain("post 🤖 Sibling: fine");
    expect((await replyTo({ text: "and here", channel: "c1" })).result.content[0].text).toBe('{"id":"m6","channel":"c1","place":"pet:sibling@c1"}');
    // Channels are Household's ids, and only the pet's own: a raw id is no way to post somewhere else.
    const refused = async (args: object) => {
      const { result } = await replyTo(args);
      expect(result.isError).toBe(true);
      return result.content[0].text;
    };
    const raw = "is not a Household id: use an id from a header (event.id, from.id, channel.id)";
    expect(await refused({ text: "x", chat_id: 1 })).toBe("unknown arguments: chat_id (reply takes: place, text, format, buttons, channel)");
    expect(await refused({ text: "x", channel: 100200300 })).toBe(`100200300 ${raw}`);
    expect(await refused({ text: "x", channel: "General" })).toBe(`General ${raw}`);
    expect(await refused({ text: "x", channel: "c9" })).toBe("there is no channel c9 in your workspace (yours: c1, c2): use one of them, or leave channel out");
    const react = (args: object) => callMcp(paths, "sibling", { method: "tools/call", params: { name: "react", arguments: args } });
    expect((await react({ channel: "c1", message: "m2", emoji: "👍" })).result).toEqual({ content: [{ type: "text", text: '{"id":"m2","reaction":"👍"}' }] });
    expect(channel.calls).toContain("react how's it going?: 👍"); // m2: the person's message, by its channel ref
    expect((await react({ channel: "c1", message: "m2", emoji: "" })).result.content[0].text).toBe('{"id":"m2","reaction":null}');
    expect((await react({ channel: "c1", message: "m2", emoji: "👍", chat_id: 1 })).result.content[0].text).toBe("unknown arguments: chat_id (react takes: channel, message, emoji)");
    expect((await react({ message: "m2", emoji: "👍" })).result).toEqual({ content: [{ type: "text", text: "channel must be a Household id (a string), e.g. from a header" }], isError: true });
    for (const message of ["500", 500]) {
      expect((await react({ channel: "c1", message, emoji: "👍" })).result).toEqual({ content: [{ type: "text", text: `500 ${raw}` }], isError: true });
    }
    // A pet Household has not placed has no tools: its call is refused before any tool runs.
    const ghost = await callMcp(paths, "ghost", { method: "tools/call", params: { name: "reply", arguments: { text: "x" } } });
    expect(ghost.error).toEqual({ code: -32602, message: "unknown tool reply" });
  } finally {
    await daemon.stop();
  }
  expect(channels.get("work")!.stopped).toBe(true);
});

test("a dialog hook waits for the person's press in the chat and gets claude's answer; a reply's buttons come back as a message", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  try {
    const channel = channels.get("work")!;
    await waitFor(() => channel.calls.length > 0); // the start notice
    const tool_input = { questions: [{ question: "Red or green?", options: [{ label: "Red" }, { label: "Green" }], multiSelect: false }] };
    const hook = postEvent(paths, "sibling", { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input });
    await waitFor(() => channel.calls.some((call) => call.includes("Sibling asks")));
    const card = `post-${channel.calls.length}`;
    await channel.press(card, 1, "Green", { place: "c1" });
    expect(await (await hook).json()).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { ...tool_input, answers: { "Red or green?": "Green" } } } },
    });

    const call = { name: "reply", arguments: { text: "More?", buttons: [["Yes", "No"]] } };
    const reply = await callMcp(paths, "sibling", { method: "tools/call", params: call });
    const posted = `post-${channel.calls.length}`;
    const { id, channel: where } = JSON.parse(reply.result.content[0].text);
    expect(where).toBe("c1");
    expect(channel.calls.at(-1)).toBe("post 🤖 Sibling: More? {Yes|No}");
    const bad = { name: "reply", arguments: { text: "x", buttons: ["Yes"] } };
    expect((await callMcp(paths, "sibling", { method: "tools/call", params: bad })).result).toEqual({
      content: [{ type: "text", text: 'buttons must be rows of labels, e.g. [["Yes", "No"]]' }],
      isError: true,
    });
    runtime.execs = [];
    await channel.press(posted, 0, "Yes", { place: "c1" });
    await waitFor(() => runtime.execs.some((exec) => exec.includes("load-buffer")));
    const header = `{"event":{"kind":"button","label":"Yes","on":{"id":"${id}","excerpt":"More?"}},"from":{"id":"p1","name":"Oleg","trust":"owner"},"channel":{"id":"c1","kind":"telegram-private","name":"Telegram Bot DM (threaded)","audience":"private","replyFormat":${replyFormatJson}},"place":{"id":"inbox@c1","kind":"house-inbox","title":"General"}}`;
    expect(runtime.execs).toContain(`household.work.sibling: tmux load-buffer -b household - < <household-message>\n<household-header>\n${header}\n</household-header>\n</household-message>`);
  } finally {
    await daemon.stop();
  }
});

test("claude's permission card retires old progress, preserves its waiting state for following tools and answers the hook", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  try {
    const channel = channels.get("work")!;
    await waitFor(() => channel.calls.length > 0); // the start notice
    await channel.say(text("clean up the archives"));
    await waitFor(() => runtime.execs.some((exec) => exec.includes("load-buffer")), 5_000);
    const typed = runtime.execs.find((exec) => exec.includes("load-buffer"))!.split(" < ").slice(1).join(" < ");
    const event = (payload: object) => postEvent(paths, "sibling", { prompt_id: "t1", ...payload });
    await waitFor(() => channel.calls.some(call => call.includes("From General:")));
    await event({ hook_event_name: "UserPromptSubmit", prompt: typed });
    const tool_input = { command: 'rm "$x/$f.gz"', description: "Remove the extracted archive" };
    await event({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input, tool_use_id: "c1" });
    await waitFor(() => channel.statuses.length === 1, 5_000);
    // Keep the simulated native dialog visible while the card and its new progress segment post.
    runtime.output = () => "Do you want to proceed?\n❯ 1. Yes\n  2. No";
    const hook = event({ hook_event_name: "PermissionRequest", permission_mode: "bypassPermissions", tool_name: "Bash", tool_input });
    await waitFor(() => channel.calls.some((call) => call.includes("Sibling asks for permission")));
    const permissionRef = `post-${channel.calls.length}`;
    expect(channel.calls.at(-1)).toBe('notice General: 🤖 Sibling asks for permission (an action inside its VM):\n\n<blockquote>Bash: rm &quot;$x/$f.gz&quot;\n(Remove the extracted archive)</blockquote>\n\nNo answer in 30 s means no. {Yes|No}');
    await waitFor(() => channel.statuses.at(-1) === "drop status-1", 5_000);
    // The permission card remains answerable. Further work gets a new status below it,
    // retaining the real outstanding permission instead of completing that call.
    const nextInput = { command: "df", description: "Shows disk space" };
    await event({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: nextInput, tool_use_id: "c2" });
    await waitFor(() => channel.statuses.at(-1) === "post status-2 🤖 Sibling: working Waiting for permission: Remove the extracted archive [Stop]", 5_000);
    await channel.press(permissionRef, 0, "Yes", { place: "c1" });
    expect(await (await hook).json()).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    expect(channel.calls.at(-1)).toMatch(/^resolve post-\d+: Allowed$/);
    await event({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input, tool_use_id: "c1", duration_ms: 40 });
    await event({ hook_event_name: "Stop", last_assistant_message: "" });
    await waitFor(() => channel.statuses.at(-1) === "drop status-2", 5_000); // finished: the new segment goes
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a message queued when the daemon stopped is delivered after the restart", async () => {
  const { paths, config, runtime, deps, network } = setup();
  const store = new SqliteStore(`${tempDir()}/household.db`);
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  runtime.output = () => "Do you want to proceed?\n❯ 1. Yes\n  2. No"; // a dialog: nothing is pasted
  const first = await startDaemon({ ...deps, messages: store });
  await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "stay in touch" });
  await first.stop();
  expect(runtime.execs.some((exec) => exec.includes("load-buffer"))).toBe(false);

  runtime.output = () => READY;
  const second = await startDaemon({ ...deps, network: network(), messages: store });
  try {
    await waitFor(() => runtime.execs.includes("household.work.sibling: tmux load-buffer -b household - < stay in touch"));
  } finally {
    await second.stop();
  }
});

test("a house whose token is not a bot's runs without a chat, says so in the log and the reload's answer, and gets it once fixed", async () => {
  const { paths, config, lines, deps } = setup();
  await config.createHouse("work");
  await connect(config, "work", "not-a-bot-token");
  // Telegram's plugin opens it; nothing answers at its Bot API: the channel only fails to poll.
  const daemon = await startDaemon({ ...deps, openChannels: openChannels({ events: deps.events, messengers: deps.channels.messengers, needs: deps.channels.needs, kinds: deps.channels.kinds }), outbound: { origins: telegramOrigins("http://127.0.0.1:1") } });
  const problem = "plugin Telegram: its token is not a bot token (one looks like 123456789:AAH4x…, from @BotFather)";
  try {
    expect(lines.some((line) => line.includes(`ERROR workspace work, channel Telegram Bot DM (threaded): ${problem}`))).toBe(true);
    const missing = await callControl<ReloadReport>(paths.socket, "/reload");
    expect(missing!.warnings).toEqual([`workspace work, channel Telegram Bot DM (threaded): ${problem}`]);
    expect(lines.filter((line) => line.includes(problem))).toHaveLength(1); // logged once, not every reload
    await config.updateChannel("work", "1", { token: BOT });
    expect((await callControl<ReloadReport>(paths.socket, "/reload"))!.warnings).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test("a bot serves one house, whatever its token", async () => {
  const { paths, config, lines, deps } = setup();
  for (const [house, token] of [["work", BOT], ["home", "777:another-token-of-the-same-bot-0000"]] as const) {
    await config.createHouse(house);
    await connect(config, house, token);
  }
  // Telegram's plugin opens them; nothing answers at its Bot API: these channels only fail to poll.
  const daemon = await startDaemon({ ...deps, openChannels: openChannels({ events: deps.events, messengers: deps.channels.messengers, needs: deps.channels.needs, kinds: deps.channels.kinds }), outbound: { origins: telegramOrigins("http://127.0.0.1:1") } });
  try {
    expect(lines.some((line) => line.includes("ERROR workspace home, channel Telegram Bot DM (threaded): plugin Telegram: its bot is workspace work's, and a bot serves one workspace; no chat there"))).toBe(true);
    expect((await status(paths.socket))!.subjects.map((s) => subjectHouse(s.subject))).toEqual(["work", "home"]);
  } finally {
    await daemon.stop();
  }
});

/** `house start` (over a fake VM runtime) as a process; `HANG_BUILD`: its image build waits until cancelled. */
async function daemonProcess(config = "daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\n", hang = false, more: Record<string, string> = {}) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, config);
  const env: Record<string, string | undefined> = { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, HANG_BUILD: hang ? "1" : undefined, ...more };
  const proc = Bun.spawn(["bun", join(import.meta.dir, "run-daemon.ts")], { env, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join(""));
  return { paths, proc, output };
}

async function reaches(socket: string, proc: Bun.Subprocess, state: StatusReport["state"]): Promise<void> {
  const deadline = Date.now() + 5000;
  while ((await status(socket).catch(() => undefined))?.state !== state) {
    if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`the daemon did not reach ${state}`);
    await Bun.sleep(20);
  }
}

test("as a process: SIGTERM stops it cleanly (exit 0), also while it starts, and a second one does not kill it; a failed start exits 1", async () => {
  const term = await daemonProcess();
  const withPet = "daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: sk-ant-oat01-process}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n";
  const starting = await daemonProcess(withPet, true);
  try {
    await reaches(term.paths.socket, term.proc, "running");
    term.proc.kill("SIGTERM");
    term.proc.kill("SIGTERM");
    expect(await term.proc.exited).toBe(0);
    expect(await term.output).toContain("SIGTERM: stopping");
    expect(await term.output).toContain("stopped");
    expect(existsSync(term.paths.socket)).toBe(false);

    await reaches(starting.paths.socket, starting.proc, "starting"); // its pet's image is being built
    starting.proc.kill("SIGINT");
    expect(await starting.proc.exited).toBe(0);
    expect(await starting.output).toContain("stopped while starting (cancelled)");
  } finally {
    term.proc.kill(); // exact PIDs: only these test daemons, if a check above failed
    starting.proc.kill();
  }

  const broken = await daemonProcess("houses:\n  work: {}\n");
  expect(await broken.proc.exited).toBe(1);
  expect(await broken.output).toContain("invalid config");
}, 15_000);

test("as a process: once started, an error nothing handles is logged under a ref, redacted, and the daemon runs on; six uncaught exceptions within a minute stop it through the stop path with exit 1; one while it starts exits as before", async () => {
  const secret = "correct-horse-battery-staple"; // no credential's shape: only the saved secrets' redaction takes it out
  const config = `daemon:\n  agentPort: 0\n  webPort: 0\nhouses:\n  work:\n    network: {allow: []}\n    secrets:\n      plain: {value: ${secret}, hosts: [a.example.com], env: PLAIN}\n`;
  const withPet = "daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: sk-ant-oat01-process}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n";
  const some = await daemonProcess(config, false, { STRAYS: "some", STRAY_SECRET: secret });
  const loop = await daemonProcess(config, false, { STRAYS: "loop", STRAY_SECRET: secret });
  const starting = await daemonProcess(withPet, true, { THROW_AT_START: "1" });
  const log = (paths: Paths) => (existsSync(paths.eventLog) ? readFileSync(paths.eventLog, "utf8") : "");
  try {
    await reaches(some.paths.socket, some.proc, "running");
    some.proc.kill("SIGUSR2");
    await waitFor(() => log(some.paths).includes("an exception nothing caught"), 5_000);
    const report = await status(some.paths.socket);
    expect([report?.state, report?.strayErrors]).toEqual(["running", 8]);
    const lines = log(some.paths).split("\n").filter((line) => line.includes("an unexpected error (ref "));
    // Five rejections a minute one by one, the rest counted; each line with its ref, its kind and its words redacted.
    expect(lines.filter((line) => line.includes("a promise's rejection nothing handled): Error: rejected with [redacted] (at "))).toHaveLength(5);
    expect(lines.filter((line) => line.includes("an exception nothing caught): TypeError: thrown with [redacted] (at "))).toHaveLength(1);
    some.proc.kill("SIGTERM");
    expect(await some.proc.exited).toBe(0);
    expect(log(some.paths)).toContain("2 more unexpected error(s) (promise rejections nothing handled) in a minute");
    expect(log(some.paths)).not.toContain(secret);
    expect(await some.output).not.toContain(secret);

    await reaches(loop.paths.socket, loop.proc, "running");
    loop.proc.kill("SIGUSR2");
    expect(await loop.proc.exited).toBe(1);
    const said = await loop.output;
    expect(said).toContain(CRASH_LOOP_LINE);
    expect(said).toContain("unexpected errors: stopping");
    expect(said).toContain("stopped");
    expect(said).not.toContain(secret);
    expect(existsSync(loop.paths.socket)).toBe(false);

    // While it starts it exits with 1, never runs on half started: the guard (installed from the start, for the plugins'
    // crash-loop breaker) says it once in the log, as Bun's own handling would have on stderr.
    expect(await starting.proc.exited).toBe(1);
    expect(await starting.output).toContain("thrown while starting");
    expect(log(starting.paths).split("\n").filter((line) => line.includes("unexpected error"))).toEqual([expect.stringMatching(/an unexpected error while Household starts \(ref [0-9a-f]+, an exception nothing caught\): Error: thrown while starting .*; Household stops/)]);
  } finally {
    some.proc.kill(); // exact PIDs: only these test daemons, if a check above failed
    loop.proc.kill();
    starting.proc.kill();
  }
}, 20_000);

test("as a process: every exit cancels the runtime's lasting commands too (a renewal's), after the stop or with no stop to wait for", async () => {
  const withPet = "daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: sk-ant-oat01-process}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n";
  const logs = { clean: join(tempDir(), "cancels"), starting: join(tempDir(), "cancels"), crash: join(tempDir(), "cancels") };
  const clean = await daemonProcess(undefined, false, { CANCEL_LOG: logs.clean });
  const starting = await daemonProcess(withPet, true, { CANCEL_LOG: logs.starting });
  const crash = await daemonProcess(withPet, true, { CANCEL_LOG: logs.crash, THROW_AT_START: "1" });
  const cancels = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
  try {
    await reaches(clean.paths.socket, clean.proc, "running");
    clean.proc.kill("SIGTERM");
    expect(await clean.proc.exited).toBe(0);
    expect(cancels(logs.clean)).toEqual(["plain", "all"]); // at the signal (a renewal spared), then at the end of the stop
    await reaches(starting.paths.socket, starting.proc, "starting");
    starting.proc.kill("SIGINT");
    expect(await starting.proc.exited).toBe(0);
    expect(cancels(logs.starting)).toEqual(["plain", "all"]); // stopped while starting
    expect(await crash.proc.exited).toBe(1);
    expect(cancels(logs.crash).at(-1)).toBe("all"); // the crash guard's exit
  } finally {
    clean.proc.kill(); // exact PIDs: only these test daemons, if a check above failed
    starting.proc.kill();
    crash.proc.kill();
  }
}, 20_000);

test("as a process: a second start against a running daemon fails at the state dir's lock, before its database opens: no file, approval, mail send or scout run of the first changes", async () => {
  const first = await daemonProcess();
  try {
    await reaches(first.paths.socket, first.proc, "running");
    // What a second start's constructors and claims would rewrite if they ran: a scout run under way, an approval and a
    // mail send waiting, each of an earlier run.
    const seed = new Database(first.paths.database);
    const at = Date.now();
    seed.run(`INSERT INTO agents (agent_id, house, name, role, parent, created, state, status, cpus, memory_mib, launch, data) VALUES ('scout-x', 'work', 'scout-x', 'scout', 'alice', ?, 'active', 'running', 1, 512, NULL, ?)`,
      [at, JSON.stringify({ id: "scout-x", house: "work", scout: "general", parent: "alice", task: "t", report: "owner", status: "running", createdAt: at, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], definition: { name: "general" } })]);
    seed.run(`INSERT INTO approvals (id, provider, operation, operation_version, house, agent, account_id, account, policy, durable, key_namespace, idempotency_key, request_hash, params, fingerprint, state, run, created_at, updated_at, expires_at)
      VALUES ('a-1', 'connector:kind', 'op', 1, 'work', 'alice', '', 'me', 'approval', 0, 'writes', 'k', 'h', '{}', '', 'pending', 'run-elsewhere', ?, ?, ?)`, [at, at, at + 600_000]);
    seed.run(`INSERT INTO approvals (id, provider, operation, operation_version, house, agent, account_id, account, policy, durable, key_namespace, idempotency_key, request_hash, params, fingerprint, state, run, created_at, updated_at, expires_at)
      VALUES ('s-1', 'connector:mail', 'messages.send', 1, 'work', 'alice', '', 'me', 'approval', 0, 'smtp', 'k', 'h', '{}', '', 'pending', 'run-elsewhere', ?, ?, ?)`, [at, at, at + 600_000]);
    const rows = () => JSON.stringify([seed.query("SELECT * FROM agents ORDER BY seq").all(), seed.query("SELECT * FROM approvals ORDER BY id").all()]);
    const files = () => ["", "-wal"].map((suffix) => { const stat = statSync(`${first.paths.database}${suffix}`); return `${suffix}:${stat.size}:${stat.mtimeMs}:${readFileSync(`${first.paths.database}${suffix}`).toString("base64")}`; });
    const before = { rows: rows(), files: files(), lineage: readFileSync(approvalRunFile(first.paths.stateDir), "utf8") };

    // A second later: a start without the lock would get past its backup before migrating (named by the second) to
    // the database and its services' constructors, which is what this guards.
    await Bun.sleep(1100);
    const env = { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(first.paths.configFile), HOUSEHOLD_STATE_DIR: first.paths.stateDir, HOUSEHOLD_TELEGRAM_API: undefined };
    const second = Bun.spawn(["bun", join(import.meta.dir, "run-daemon.ts")], { env, stdout: "pipe", stderr: "pipe" });
    const output = await Promise.all([new Response(second.stdout).text(), new Response(second.stderr).text()]).then((parts) => parts.join(""));
    expect(await second.exited).toBe(1);
    expect({ rows: rows(), files: files(), lineage: readFileSync(approvalRunFile(first.paths.stateDir), "utf8") }).toEqual(before);
    expect(output).toContain(`a daemon is already running (pid ${first.proc.pid})`);
    seed.close();
    // The first runs on, and its lock is its own until it stops.
    expect((await status(first.paths.socket))?.state).toBe("running");
    expect(JSON.parse(readFileSync(instanceLockFile(first.paths.stateDir), "utf8"))).toMatchObject({ pid: first.proc.pid, holder: "daemon" });
    first.proc.kill("SIGTERM");
    expect(await first.proc.exited).toBe(0);
    expect(existsSync(instanceLockFile(first.paths.stateDir))).toBe(false);
  } finally {
    first.proc.kill();
  }
}, 15_000);

test("network approvals apply only network policy: temporary grants are the pet's, survive restart, expire, appear in admin and revoke; permanent grants enter config", async () => {
  const { paths, config, runtime, deps, network, channels } = setup();
  const clock = fakeClock();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  // The domain's addresses, as the stub DNS answers: what the owner is shown and the grant is pinned to.
  const networkResolve = async (host: string) => (host === "localtest.me" ? ["127.0.0.1"] : ["140.82.112.6"]);
  let daemon = await startDaemon({ ...deps, networkClock: clock, networkResolve });
  const request = async (domain: string, index: number) => {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: {
      name: "network_request", arguments: { domain, reason: "GitHub API for the requested issue lookup" },
    } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes(`wants to reach ${domain}</b>`)));
    const card = `post-${channel.calls.length}`;
    await channel.press(card, index, ["Allow 15 min", "Allow forever", "Deny"][index]!);
    // For good is asked again, on the same card.
    if (index === 1) {
      expect(channel.calls.at(-1)).toBe(`choices ${card}: {Yes, forever}{Cancel}`);
      await channel.press(card, 0, "Yes, forever");
    }
    return JSON.parse((await pending).result.content[0].text);
  };
  try {
    const runs = runtime.calls.filter((line) => line === "run household.work.sibling").length;
    expect((await request("api.github.com", 0)).status).toBe("temporary");
    expect(channels.get("work")!.calls.some((line) => line.includes("Resolves to: <code>140.82.112.6</code>"))).toBe(true);
    const grants = () => policyOf(paths).rules[0]!.grants ?? [];
    const first = (await status(paths.socket))!.subjects[0]!.grants?.find(({ entry }) => entry.host === "api.github.com");
    expect(first).toEqual({ pet: "sibling", entry: { host: "api.github.com", port: 443, expiresAt: 900_000, reach: { pinned: ["140.82.112.6"] } } });
    expect(policyOf(paths).rules[0]!.policy.allow.some(({ host }) => host === "api.github.com")).toBe(false);
    expect((await config.load()).houses[0]!.network.allow).toEqual([]);
    expect(runtime.calls.filter((line) => line === "run household.work.sibling")).toHaveLength(runs);
    await daemon.stop();
    clock.tick(60_000);
    daemon = await startDaemon({ ...deps, network: network(), networkClock: clock, networkResolve });
    expect((await status(paths.socket))!.subjects[0]!.grants).toContainEqual(first!);
    clock.tick(840_000);
    await waitFor(() => grants().length === 0);
    expect((await request("api.github.com", 0)).status).toBe("temporary");
    const dashboard = await callControl<DashboardLink>(paths.socket, "/dashboard");
    if (!dashboard || !("url" in dashboard)) throw new Error("web UI off");
    const origin = new URL(dashboard.url).origin;
    const login = await fetch(dashboard.url, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const shown = await (await fetch(`${origin}/api/houses/work`, { headers: { cookie } })).json() as { temporary: { domain: string; expiresAt: number }[] };
    expect(shown.temporary).toMatchObject([{ pet: "sibling", domain: "api.github.com", addresses: ["140.82.112.6"], expiresAt: 1_800_000 }]);
    expect((await fetch(`${origin}/api/houses/work/temporary/api.github.com?pet=sibling`, { method: "DELETE", headers: { cookie, origin } })).status).toBe(200);
    expect((await status(paths.socket))!.subjects[0]!.grants).toEqual([]);
    expect((await request("api.github.com", 1)).status).toBe("permanent");
    // A grant approved for good is the house's, kept apart from the owner's allowlist: public addresses only.
    expect((await config.load()).houses[0]!.network.allow).toContainEqual({ host: "api.github.com", port: 443, reach: "public" });
    expect(readFileSync(paths.configFile, "utf8")).toContain("granted:\n        - api.github.com\n");
    // A name that leads to the host itself is refused before any card: its owner is told instead.
    const before = channels.get("work")!.calls.length;
    const refused = JSON.parse((await callMcp(paths, "sibling", { method: "tools/call", params: {
      name: "network_request", arguments: { domain: "localtest.me", port: 8080, reason: "a local dev server" },
    } })).result.content[0].text);
    expect(refused.status).toBe("refused");
    const posted = channels.get("work")!.calls.slice(before);
    expect(posted.some((line) => line.includes("localtest.me:8080") && line.includes("127.0.0.1"))).toBe(true);
    expect(posted.some((line) => line.includes("wants to reach"))).toBe(false);
  } finally { await daemon.stop(); }
}, 15_000);

test("a grant update that finds a bot's sign-in gone holds it and drops its token, and the reload it queues stops it; one that finds it back places nothing itself, and the reload it asks for starts it", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  let signedIn = true;
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => { for (const { name } of keys) await onToken(name, signedIn ? "token-of-the-sign-in" : undefined); return { stop() {} }; }]]);
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(config, "work");
  const daemon = await startDaemon({ ...deps, agents, keepers, networkResolve: async () => ["140.82.112.6"] });
  const grant = async (domain: string) => {
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain, reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes(`wants to reach ${domain}</b>`)));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    expect(JSON.parse((await pending).result.content[0].text).status).toBe("temporary");
  };
  const tokens = () => policyOf(paths).tokens.map(({ pet }) => pet);
  // Who may act through a connection, as the connectors were last told; and the reload a shrink queues, held at its
  // publication, so what the shrink itself did shows.
  const callers = spyOn(MailConnectors.prototype, "setHouses");
  const plane = planes.get(paths.stateDir)!;
  const publish = plane.reconcile.bind(plane);
  const { promise: reloadHeld, resolve: letReloadGo } = Promise.withResolvers<void>();
  let publications = 0;
  /** The agents each publication gave keys to, in order. */
  const keyed: string[][] = [];
  try {
    expect(tokens()).toEqual(["sibling", "chair"]);
    signedIn = false;
    runtime.calls = [];
    spyOn(plane, "reconcile").mockImplementation(async (...args) => { keyed.push(args[1].pets.map(({ pet }) => pet)); if (++publications === 2) await reloadHeld; return publish(...args); });
    await grant("api.github.com");
    expect(tokens()).toEqual(["sibling"]);
    await waitFor(() => publications === 2);
    // In the same transition, before any reload: no connector counts it as a caller any more.
    expect(callers.mock.calls.at(-1)![0].find((house) => house.name === "work")!.pets.map(({ name }) => name)).toEqual(["sibling"]);
    await waitFor(() => runtime.calls.includes("stop household.work.chair"));
    letReloadGo();
    expect(await callControl(paths.socket, "/send", { house: "work", pet: "chair", text: "later" })).toMatchObject({ waiting: true });
    // Signed in again: the grant update's own publication places nothing; the reload it asks for (its token is back
    // while its bot waits) starts it.
    signedIn = true;
    runtime.calls = [];
    const before = keyed.length;
    await grant("uploads.github.com");
    expect(keyed[before]).toEqual(["sibling"]);
    await waitFor(() => tokens().includes("chair"));
    expect(tokens()).toEqual(["sibling", "chair"]);
    expect(runtime.calls).toContain("start household.work.chair");
    await waitFor(() => runtime.execs.includes("household.work.chair: tmux load-buffer -b household - < later"));
  } finally { letReloadGo(); callers.mockRestore(); await daemon.stop(); }
}, 15_000);

test("a bot found unable to run loses its access before anything waits on what was being typed to it, its publication done or failed", async () => {
 for (const publication of ["done", "failed"] as const) {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  // Its harness takes what is typed to it only when `typed` lets it: a submission under way all along.
  const { promise: typed, resolve: letTypingEnd } = Promise.withResolvers<void>();
  let typing = false;
  const agents = new Map(knownAgents()).set("tester", tester("refuse", { send: async () => { typing = true; await typed; return { status: "sent" }; } }));
  let signedIn = true;
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => { for (const { name } of keys) await onToken(name, signedIn ? "token-of-the-sign-in" : undefined); return { stop() {} }; }]]);
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(config, "work");
  const callers = spyOn(MailConnectors.prototype, "setHouses");
  const daemon = await startDaemon({ ...deps, agents, keepers, networkResolve: async () => ["140.82.112.6"] });
  try {
    const asChair = relayed(paths, "chair");
    const tools = async () => ((await (await fetch(`${policyOf(paths).agentApi}/mcp`, { method: "POST", headers: { ...asChair, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json()) as { result: { tools: unknown[] } }).result.tools.length;
    expect(await tools()).toBeGreaterThan(0);
    await callControl(paths.socket, "/send", { house: "work", pet: "chair", text: "a long one" });
    await waitFor(() => typing);
    // A grant update finds its sign-in gone, while what was typed to it has not settled.
    signedIn = false;
    const plane = planes.get(paths.stateDir)!;
    if (publication === "failed") spyOn(plane, "reconcile").mockImplementation(async () => { throw new Error("the certificates could not be made"); });
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    await waitFor(() => !policyOf(paths).tokens.some(({ pet }) => pet === "chair"));
    // Still typing: its token, key, caller profile and connector callers are gone all the same.
    expect(policyOf(paths).keys!.map(({ pet }) => pet)).toEqual(["sibling"]);
    expect(await tools()).toBe(0);
    await waitFor(() => callers.mock.calls.at(-1)![0].find((house) => house.name === "work")!.pets.every(({ name }) => name !== "chair"));
    letTypingEnd();
    await pending;
  } finally { letTypingEnd(); callers.mockRestore(); await daemon.stop(); }
 }
}, 30_000);

/**
 * Each connector service the daemon makes, as it is first told its workspaces; and a way to make a kind's next update
 * fail (its store, say). Restored by `restore`.
 */
function connectorServices() {
  const kinds = { mail: MailConnectors, whatsapp: WhatsAppConnectors } as const;
  const made = new Map<keyof typeof kinds, { available(caller: { house: string; pet: string }): boolean }>();
  const failing = new Set<keyof typeof kinds>();
  const updated: (keyof typeof kinds)[] = [];
  const spies = Object.entries(kinds).map(([name, kind]) => {
    const original = kind.prototype.setHouses;
    return spyOn(kind.prototype, "setHouses").mockImplementation(function (this: InstanceType<typeof kind>, houses: House[]) {
      const key = name as keyof typeof kinds;
      made.set(key, this);
      if (failing.delete(key)) throw new Error("its store could not be written");
      updated.push(key);
      return (original as (houses: House[]) => void).call(this, houses);
    });
  });
  return {
    available: (pet: string) => Object.fromEntries([...made].map(([name, service]) => [name, service.available({ house: "work", pet })])),
    fail: (name: keyof typeof kinds) => failing.add(name),
    updated,
    restore: () => { for (const spy of spies) spy.mockRestore(); },
  };
}

/** A bot on a sign-in the test turns off and on (`signedIn`), beside one on a plain key, both in the work chat. */
async function signedInBots(withConnectors: ReturnType<typeof connectorServices>) {
  const env = setup();
  env.runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  const sign = { in: true };
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => { for (const { name } of keys) await onToken(name, sign.in ? "token-of-the-sign-in" : undefined); return { stop() {} }; }]]);
  await env.config.createHouse("work");
  await env.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await env.config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await env.config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(env.config, "work");
  // WhatsApp's store too, as `runDaemon` gives it: two of core's own kinds of connector (Mail's and WhatsApp's).
  const daemon = await startDaemon({ ...env.deps, whatsapp: env.deps.records.whatsapp, agents, keepers, networkResolve: async () => ["140.82.112.6"] });
  const plane = planes.get(env.paths.stateDir)!;
  /** A grant update (the owner allowing sibling a host): it applies the network, and so finds what the sign-in is now. */
  const grant = async (domain: string) => {
    const channel = env.channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(env.paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain, reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes(`wants to reach ${domain}</b>`)));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    return pending;
  };
  /** How the relay and the agent API take chair now: its relay status with its token, and its tools' count. */
  const chairAccess = async (token: string, headers: Record<string, string>) => {
    const relay = (await fetch(`${plane.relayUrl}/events`, { method: "POST", body: "{}", headers: { "x-household-token": token } })).status;
    const tools = ((await (await fetch(`${policyOf(env.paths).agentApi}/mcp`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json()) as { result: { tools: unknown[] } }).result.tools.length;
    return { relay: relay === 403 ? "refused" : "taken", tools: tools > 0 ? "some" : "none", connectors: withConnectors.available("chair") };
  };
  return { ...env, daemon, plane, sign, grant, chairAccess };
}

test("a bot found unable to run is refused at the gateway, the relay, the agent API and every connector at once: before its publication is done; placed again, it is admitted again", async () => {
  const connectors = connectorServices();
  const env = await signedInBots(connectors);
  const { promise: published, resolve: letPublish } = Promise.withResolvers<void>();
  try {
    const token = env.services.tokens.tokenFor({ house: "work", pet: "chair" });
    const all = { mail: true, whatsapp: true };
    expect(await env.chairAccess(token, relayed(env.paths, "chair"))).toEqual({ relay: "taken", tools: "some", connectors: all });
    // Its sign-in goes; a grant update finds it, and its publication (certificates first) is held open.
    const publish = env.plane.reconcile.bind(env.plane);
    let holding = false;
    const held = spyOn(env.plane, "reconcile").mockImplementation(async (...args) => { holding = true; await published; return publish(...args); });
    env.sign.in = false;
    const granted = env.grant("api.github.com");
    await waitFor(() => holding);
    // Still in the published policy, and refused everywhere all the same.
    expect(policyOf(env.paths).tokens.map(({ pet }) => pet)).toContain("chair");
    const none = { mail: false, whatsapp: false };
    expect(await env.chairAccess(token, relayed(env.paths, "chair"))).toEqual({ relay: "refused", tools: "none", connectors: none });
    letPublish();
    await granted;
    held.mockRestore();
    // Signed in again: the reload that places it admits it again, on its new token.
    env.sign.in = true;
    await callControl(env.paths.socket, "/reload");
    const again = env.services.tokens.tokenFor({ house: "work", pet: "chair" });
    expect(await env.chairAccess(again, relayed(env.paths, "chair"))).toEqual({ relay: "taken", tools: "some", connectors: all });
  } finally { letPublish(); connectors.restore(); await env.daemon.stop(); }
}, 20_000);

test("the owner's log keeps out every secret seen since the start: a sign-in token after it rotated, a secret after it left the config, the relay token of a bot that went, and those live", async () => {
  const env = setup();
  env.runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  // None of a credential's shape: only the daemon's values take them out.
  const first = "first-token-of-the-sign-in", second = "second-token-of-the-sign-in", removed = "plain-secret-taken-out-of-the-config";
  let publish: KeeperOptions["onToken"] | undefined;
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => { publish = onToken; for (const { name } of keys) await onToken(name, first); return { stop() {} }; }]]);
  await Bun.write(env.paths.configFile, `version: ${CONFIG_VERSION}\n${await Bun.file(env.paths.configFile).text()}`);
  await env.config.createHouse("work");
  await env.config.addSecret("work", "plain", { value: removed, hosts: ["a.example.com"], env: "PLAIN" });
  await env.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await env.config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await env.config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await env.config.addPet("work", "desk", { title: "Desk", key: "claude" });
  await connect(env.config, "work");
  const daemon = await startDaemon({ ...env.deps, agents, keepers, petTokens: () => env.services.tokens.values(), plugins: { ...env.deps.plugins, bundled: bundledPlugins() } });
  const failing = spyOn(MemoryStore.prototype, "get");
  try {
    await waitFor(() => publish !== undefined && policyOf(env.paths).tokens.some(({ pet }) => pet === "desk"));
    const desk = env.services.tokens.tokenFor({ house: "work", pet: "desk" });
    // The sign-in renews: its first token is live no more. The secret and the bot desk leave the config, and a reload
    // applies that: desk's relay token is gone from the gateway.
    await publish!("sub", second);
    await env.config.removeSecret("work", "plain");
    await env.config.removePet("work", "desk");
    await callControl(env.paths.socket, "/reload");
    expect(env.services.tokens.values()).not.toContain(desk);
    // A token issued since the last publication, and one of a bot placed now.
    const issued = env.services.tokens.tokenFor({ house: "work", pet: "newcomer" });
    const relay = env.services.tokens.tokenFor({ house: "work", pet: "sibling" });
    const quoted = `sent ${first}, ${second}, ${removed}, ${desk}, ${issued} and ${relay}`;
    const masked = "sent [redacted], [redacted], [redacted], [redacted], [redacted] and [redacted]";
    // What a stray error's line is redacted with.
    expect(daemon.redact(quoted)).toBe(masked);
    // A tool's failure (a plugin's: memory's), logged under its ref: the same.
    failing.mockImplementation(() => { throw new Error(quoted); });
    const answer = await callMcp(env.paths, "sibling", { method: "tools/call", params: { name: "memory_get", arguments: { key: "notes" } } });
    expect(answer.result.isError).toBe(true);
    const line = env.lines.find((each) => each.includes("plugin memory: its tool memory_get failed (ref "));
    expect(line).toContain(`: ${masked}`);
    // The gateway's failure as a reload publishes, in the reload's line and in the control socket's: the same.
    const gateway = spyOn(planes.get(env.paths.stateDir)!, "reconcile").mockRejectedValue(new Error(quoted));
    try { await expect(callControl(env.paths.socket, "/reload")).rejects.toThrow("internal error (ref "); } finally { gateway.mockRestore(); }
    expect(env.lines.find((each) => each.includes("ERROR reload failed: "))).toContain(masked);
    expect(env.lines.find((each) => each.includes("control /reload failed (ref "))).toContain(masked);
    for (const leak of [first, second, removed, desk, issued, relay]) expect(env.lines.join("\n")).not.toContain(leak);
  } finally { failing.mockRestore(); await daemon.stop(); }
}, 20_000);

test("a scout run's secret value stays out of the owner's log once the run has ended and forgotten it", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.setScoutAgent("work", { agent: "claude-code-tmux", key: "claude" });
  const daemon = await startDaemon(deps);
  const value = "scout-only-value-of-the-run"; // no credential's shape, and in no config
  const runs = () => storedRuns((deps.records as SqliteStore).agentRecords);
  try {
    const spawned = await callMcp(paths, "sibling", { method: "tools/call", params: { name: "scout_spawn", arguments: { task: "Look", network: "open", values: { token: value } } } });
    const { id } = JSON.parse(spawned.result.content[0].text) as { id: string };
    // Not redacted with before it ends: each line's redaction remembers what is current, and this is about its end.
    await callMcp(paths, "sibling", { method: "tools/call", params: { name: "scout_cancel", arguments: { id } } });
    await waitFor(() => runs().some((run) => run.id === id && run.status === "cancelled" && run.cleanupPending === false));
    expect(daemon.redact(`sent ${value}`)).toBe("sent [redacted]");
  } finally { await daemon.stop(); }
}, 20_000);

test("a connector whose update fails holds up no other, lifts no revocation, and keeps no stop from being queued", async () => {
  const connectors = connectorServices();
  const env = await signedInBots(connectors);
  try {
    const token = env.services.tokens.tokenFor({ house: "work", pet: "chair" });
    env.sign.in = false;
    connectors.fail("mail");
    connectors.updated.length = 0;
    env.runtime.calls = [];
    await env.grant("api.github.com");
    // Email's update failed: the others are told all the same, and chair is refused by every connector.
    await waitFor(() => connectors.updated.includes("whatsapp"));
    expect(connectors.updated.slice(0, 1)).toEqual(["whatsapp"]);
    expect(await env.chairAccess(token, relayed(env.paths, "chair"))).toEqual({ relay: "refused", tools: "none", connectors: { mail: false, whatsapp: false } });
    expect(env.lines.some((line) => line.includes("connector Email is not working: its bots' access could not be updated"))).toBe(true);
    await waitFor(() => env.runtime.calls.includes("stop household.work.chair"));
  } finally { connectors.restore(); await env.daemon.stop(); }
}, 20_000);

test("a deleted bot's admission is pruned once a reload follows its deletion: what it had admitted is refused, and a bot made again under its name starts afresh", async () => {
  const { paths, config, runtime, deps, services } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "chair", { key: "claude" });
  const daemon = await startDaemon(deps);
  try {
    const admitted = services.revocations.admit({ house: "work", pet: "chair" });
    const housemate = services.revocations.admit({ house: "work", pet: "sibling" });
    expect(services.revocations.kept()).toEqual(["work/chair", "work/sibling"]);
    expect((await callControl<ApiAnswer>(paths.socket, "/api", { method: "DELETE", path: "/api/houses/work/pets/chair?files=keep" }))!.status).toBe(200);
    await callControl(paths.socket, "/reload");
    expect(services.revocations.kept()).not.toContain("work/chair");
    expect([services.revocations.admitted(admitted), admitted.signal.aborted]).toEqual([false, true]);
    expect([services.revocations.kept(), services.revocations.admitted(housemate)]).toEqual([["work/sibling"], true]);
  } finally { await daemon.stop(); }
});

test("the daemon refuses a gateway that checks no revocation set, or another than its own", async () => {
  const { paths, deps } = setup();
  await expect(startDaemon({ ...deps, revocations: new Revocations() })).rejects.toThrow("the gateway checks another revocation set than the daemon's");
  const ungated = new HostNetworkPlane({ tlsDir: paths.tlsDir, gatewaySecretsDir: paths.gatewaySecretsDir, tokens: new PetTokenRegistry(join(paths.stateDir, "pet-tokens.json")), guestHost: "127.0.0.1", proxyPort: 0, relayPort: 0 });
  await expect(startDaemon({ ...deps, network: ungated })).rejects.toThrow("the gateway checks no revocation set: give it the daemon's");
});

test("a stop queued for a bot found unable to run never stops it once a reload ahead of it placed it again", async () => {
  const { paths, config, runtime, deps, channels, lines } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  let signedIn = true;
  // The sign-in as the keeper finds it when it starts, published once `gate` (if any) lets it.
  let gate: Promise<void> | undefined;
  let keeping = false;
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => {
    const now = signedIn, waits = gate;
    keeping = true;
    await waits;
    for (const { name } of keys) await onToken(name, now ? "token-of-the-sign-in" : undefined);
    return { stop() {} };
  }]]);
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(config, "work");
  const daemon = await startDaemon({ ...deps, agents, keepers, networkResolve: async () => ["140.82.112.6"] });
  try {
    const { promise, resolve: letGo } = Promise.withResolvers<void>();
    signedIn = false;
    gate = promise;
    keeping = false;
    runtime.calls = [];
    // A grant update: it finds the sign-in gone (once its keeper answers).
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, "sibling", { method: "tools/call", params: { name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" } } });
    await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
    await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
    await waitFor(() => keeping);
    // Meanwhile a reload is asked for, and the bot signs in again: that reload runs before the stop the update queues.
    gate = undefined;
    // A reload reads the config as written, then joins the queue: waited for, as the request crosses a socket first.
    const withCurrent = config.withCurrent.bind(config);
    let reloadRead = false;
    const read = spyOn(config, "withCurrent").mockImplementation(async (work) => { const result = await withCurrent(work); reloadRead = true; return result; });
    const reloading = callControl(paths.socket, "/reload");
    await waitFor(() => reloadRead, 5_000);
    read.mockRestore();
    signedIn = true;
    letGo();
    await pending;
    await reloading;
    await callControl(paths.socket, "/reload"); // after the stop's turn, and the reload it queued
    // (Its new token relaunched it once, as any new token does; the queued stop did nothing.)
    expect(lines.filter((line) => line.includes("work/chair: stopped, not started"))).toEqual([]);
    expect(policyOf(paths).tokens.map(({ pet }) => pet)).toEqual(["sibling", "chair"]);
    expect(runtime.containers.get("household.work.chair")!.state).toBe("running");
  } finally { await daemon.stop(); }
}, 15_000);

test("a pet removed from the config takes its temporary grants with it, out of the gateway, on the reload", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "chair", { title: "Chair", key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon({ ...deps, networkResolve: async () => ["140.82.112.6"] });
  try {
    for (const pet of ["sibling", "chair"]) {
      const channel = channels.get("work")!;
      const before = channel.calls.length;
      const pending = callMcp(paths, pet, { method: "tools/call", params: {
        name: "network_request", arguments: { domain: "api.github.com", reason: "GitHub API for the requested issue lookup" },
      } });
      await waitFor(() => channel.calls.slice(before).some((line) => line.includes("wants to reach api.github.com</b>")));
      await channel.press(`post-${channel.calls.length}`, 0, "Allow 15 min");
      expect(JSON.parse((await pending).result.content[0].text).status).toBe("temporary");
    }
    const grants = () => policyOf(paths).rules[0]!.grants ?? [];
    expect(grants().map(({ pet }) => pet).sort()).toEqual(["chair", "sibling"]);
    await config.removePet("work", "sibling");
    await callControl(paths.socket, "/reload");
    expect(grants().map(({ pet }) => pet)).toEqual(["chair"]);
    expect((await status(paths.socket))!.subjects[0]!.grants!.map(({ pet }) => pet)).toEqual(["chair"]);
  } finally { await daemon.stop(); }
}, 15_000);

test("failed startup setup starts repair through normal delivery and exposes a scoped rerun without restarting the pet", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  const result = { status: "failed" as "failed" | "complete", logPath: "/home/pet/environment/setup.log", statusPath: "/home/pet/environment/setup.status" };
  const reruns: string[] = [];
  const scripts: (string | undefined)[] = [];
  Object.assign(runtime, {
    environmentSetupResult: () => result,
    runEnvironmentSetup: async (name: string, setup?: string) => { reruns.push(name); scripts.push(setup); return { ...result, status: "complete" as const }; },
  });
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  try {
    await waitFor(() => runtime.execs.some((entry) => entry.includes("Household: environment setup failed on this boot")), 5_000);
    expect(channels.get("work")!.calls.some((entry) => entry.includes("The setup script failed"))).toBe(true);
    expect(channels.get("work")!.calls.some((entry) => entry.includes("Environment is not ready"))).toBe(true);
    expect(channels.get("work")!.calls.some((entry) => /sibling started\./i.test(entry))).toBe(false);
    const launches = runtime.calls.filter((entry) => entry.startsWith("run "));
    const saved = await callMcp(paths, "sibling", { method: "tools/call", params: { name: "environment_update", arguments: { setup: "printf configured" } } });
    expect(saved.result.isError).toBeUndefined();
    expect(JSON.parse(saved.result.content[0].text).setup).toBe("printf configured");
    expect((await config.load()).houses[0]!.pets[0]!.environment?.setup).toBe("printf configured");
    expect((await callMcp(paths, "sibling", { method: "tools/call", params: { name: "environment_update", arguments: { setup: "attack", pet: "other" } } })).result.isError).toBe(true);
    const rerun = await callMcp(paths, "sibling", { method: "tools/call", params: { name: "environment_setup", arguments: {} } });
    expect(JSON.parse(rerun.result.content[0].text).status).toBe("complete");
    expect(reruns).toEqual(["household.work.sibling"]);
    expect(scripts).toEqual(["printf configured"]);
    expect(runtime.calls.filter((entry) => entry.startsWith("run "))).toEqual(launches);
    const promptsBefore = runtime.execs.filter((entry) => entry.includes("Household: environment setup failed on this boot")).length;
    await callControl(paths.socket, "/reload");
    const loaded = await callMcp(paths, "sibling", { method: "tools/call", params: { name: "environment_get", arguments: {} } });
    expect(JSON.parse(loaded.result.content[0].text).setup).toBe("printf configured");
    expect(runtime.calls.filter((entry) => entry.startsWith("run "))).toEqual(launches);
    await callMcp(paths, "sibling", { method: "tools/call", params: { name: "environment_update", arguments: { setup: "" } } });
    expect((await config.load()).houses[0]!.pets[0]!.environment).toBeUndefined();
    expect(runtime.execs.filter((entry) => entry.includes("Household: environment setup failed on this boot"))).toHaveLength(promptsBefore);
  } finally {
    await daemon.stop();
  }
});

test("web VM restart uses latest saved setup, preserves the VM and recovers after startup failure", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work");
  const lifecycle: string[] = [];
  let fail = false;
  Object.assign(runtime, {
    configureEnvironmentSetup: (_name: string, setup?: string) => { lifecycle.push(`setup ${setup}`); },
    stopContainer: async (name: string) => { lifecycle.push("stop"); runtime.containers.get(name)!.state = "stopped"; },
    startContainer: async (name: string) => { lifecycle.push("start"); if (fail) throw new Error("fixture start failure"); runtime.containers.get(name)!.state = "running"; },
  });
  const daemon = await startDaemon(deps);
  try {
    const dashboard = await callControl<DashboardLink>(paths.socket, "/dashboard");
    if (!dashboard || !("url" in dashboard)) throw new Error("web UI off");
    const origin = new URL(dashboard.url).origin;
    const login = await fetch(dashboard.url, { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { cookie, origin, "content-type": "application/json" };
    const path = `${origin}/api/houses/work/pets/sibling/environment`;
    const identity = runtime.containers.get("household.work.sibling");
    const births = runtime.calls.filter((entry) => entry.startsWith("run ")).length;
    expect((await fetch(path, { method: "PATCH", headers, body: JSON.stringify({ setup: "printf latest" }) })).status).toBe(200);
    lifecycle.length = 0;
    const notices = channels.get("work")!.calls;
    notices.length = 0;
    expect((await fetch(`${path}/restart`, { method: "POST", headers, body: "{}" })).status).toBe(200);
    expect(lifecycle).toEqual(["setup printf latest", "stop", "start"]);
    expect(notices).toEqual(["notice 🤖 Sibling: 🤖 Sibling stopped.", "notice 🤖 Sibling: 🤖 Sibling started."]);
    notices.length = 0;
    expect(runtime.containers.get("household.work.sibling")).toBe(identity);
    expect(runtime.calls.filter((entry) => entry.startsWith("run "))).toHaveLength(births);
    fail = true;
    expect((await fetch(`${path}/restart`, { method: "POST", headers, body: "{}" })).status).toBe(500);
    expect(notices).toEqual(["notice 🤖 Sibling: 🤖 Sibling stopped."]);
    const execCount = runtime.execs.length;
    await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "wait until recovery" });
    await Bun.sleep(20);
    expect(runtime.execs).toHaveLength(execCount);
    fail = false;
    expect((await fetch(`${path}/restart`, { method: "POST", headers, body: "{}" })).status).toBe(200);
    await waitFor(() => runtime.execs.some((entry) => entry.includes("wait until recovery")), 5000);
    expect(runtime.containers.get("household.work.sibling")).toBe(identity);
  } finally {
    await daemon.stop();
  }
});

test("host scheduler MCP -> durable inbox -> pet session, with Household clock and no Telegram post", async()=>{
  const {paths,config,runtime,deps,channels}=setup();
  await config.createHouse("work");await config.addPet("work","sibling",{key:"claude"});await config.setTimezone("UTC");await connect(config,"work");
  runtime.output=()=>READY;
  const daemon=await startDaemon({...deps,householdClock: true});
  try {
    const channel=channels.get("work")!;const before=channel.calls.length;
    const created=await callMcp(paths,"sibling",{method:"tools/call",params:{name:"cron_create",arguments:{name:"Scheduled probe",body:"Read your own notes silently.",at:new Date(Date.now()+100).toISOString().slice(0,-1)}}});
    expect(created.result.isError).toBeUndefined();
    await waitFor(()=>runtime.execs.some(x=>x.includes("load-buffer")&&x.includes("Read your own notes silently.")),4000);
    const prompt=runtime.execs.find(x=>x.includes("load-buffer")&&x.includes("Read your own notes silently."))!;
    expect(prompt).toContain("<household-clock>");expect(prompt).toContain('"timezone":"UTC"');
    expect(channel.calls).toHaveLength(before);expect(channel.statuses).toHaveLength(0);
    const listed=await callMcp(paths,"sibling",{method:"tools/call",params:{name:"cron_list",arguments:{}}});
    const view=JSON.parse(listed.result.content[0].text);
    expect(view.timezone).toBe("UTC");expect(view.runs).toHaveLength(1);
  }finally{await daemon.stop();}
});

test("a task due while its bot cannot run waits, and fires once when it runs again", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester());
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", agent: "tester" });
  await config.setTimezone("UTC");
  const daemon = await startDaemon({ ...deps, agents, householdClock: true });
  const fired = () => runtime.execs.filter((exec) => exec.includes("load-buffer") && exec.includes("Read your own notes silently.")).length;
  try {
    const created = await callMcp(paths, "sibling", { method: "tools/call", params: { name: "cron_create", arguments: { name: "Scheduled probe", body: "Read your own notes silently.", at: new Date(Date.now() + 1_000).toISOString().slice(0, -1) } } });
    expect(created.result.isError).toBeUndefined();
    agents.delete("tester");
    await callControl(paths.socket, "/reload");
    await Bun.sleep(2_000); // past its time
    expect(fired()).toBe(0);
    agents.set("tester", tester());
    await callControl(paths.socket, "/reload");
    await waitFor(() => fired() === 1, 4_000);
    await Bun.sleep(500);
    expect(fired()).toBe(1);
  } finally { await daemon.stop(); }
}, 15_000);

test("a task never fires for a bot held by the reload that makes it unavailable, while that reload is still publishing", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester());
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", agent: "tester" });
  await config.setTimezone("UTC");
  const daemon = await startDaemon({ ...deps, agents, householdClock: true });
  const plane = planes.get(paths.stateDir)!;
  const publish = plane.reconcile.bind(plane);
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>();
  let publishing = false;
  try {
    const created = await callMcp(paths, "sibling", { method: "tools/call", params: { name: "cron_create", arguments: { name: "Scheduled probe", body: "Read your own notes silently.", at: new Date(Date.now() + 1_000).toISOString().slice(0, -1) } } });
    expect(created.result.isError).toBeUndefined();
    agents.delete("tester");
    spyOn(plane, "reconcile").mockImplementation(async (...args) => { publishing = true; await held; return publish(...args); });
    const reloading = callControl(paths.socket, "/reload");
    await waitFor(() => publishing);
    await Bun.sleep(2_000); // past its time, the bot still placed but held
    expect(deps.messages.unfinished("work", "sibling").filter(({ origin }) => origin === "cron")).toEqual([]);
    letGo();
    await reloading;
  } finally { letGo(); await daemon.stop(); }
}, 15_000);

test("disabled pets stay stopped across daemon restart and enable reuses the same VM", async () => {
  const { paths, config, runtime, deps, network, channels } = setup();
  runtime.output = () => READY;
  Object.assign(runtime, {
    stopContainer: async (name: string) => { runtime.calls.push(`stop ${name}`); runtime.containers.get(name)!.state = "stopped"; },
    startContainer: async (name: string) => { runtime.calls.push(`start ${name}`); runtime.containers.get(name)!.state = "running"; },
  });
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work");
  let daemon = await startDaemon(deps);
  try {
    const notices = channels.get("work")!.calls;
    notices.length = 0;
    const vm = runtime.containers.get("household.work.sibling");
    await config.updatePet("work", "sibling", { enabled: false });
    await callControl(paths.socket, "/reload");
    expect((await status(paths.socket))!.pets[0]!.state).toBe("disabled");
    expect(vm!.state).toBe("stopped");
    expect(notices).toEqual(["notice 🤖 Sibling: 🤖 Sibling stopped."]);
    notices.length = 0;
    await callControl(paths.socket, "/reload");
    expect(notices).toEqual([]);
    await daemon.stop();
    daemon = await startDaemon({ ...deps, network: network(), pets: testServices(paths, runtime).pets });
    expect((await status(paths.socket))!.pets[0]!.state).toBe("disabled");
    expect(runtime.containers.get("household.work.sibling")).toBe(vm);
    expect(channels.get("work")!.calls).toEqual([]);
    await config.updatePet("work", "sibling", { enabled: true });
    await callControl(paths.socket, "/reload");
    expect((await status(paths.socket))!.pets[0]!.state).toBe("running");
    expect(channels.get("work")!.calls).toEqual(["notice 🤖 Sibling: 🤖 Sibling started."]);
    expect(runtime.containers.get("household.work.sibling")).toBe(vm);
  } finally { await daemon.stop(); }
});

test("a scout's subject is published as approved: its hosts and its harness's provider, every one reaching public addresses only; nothing installs", async () => {
  const { paths, config, runtime, deps } = setup();
  // Its agent ready: a scout that never is fails its run once its start is waited for (real time), its rule gone.
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work"); // a run's thread opens in its bot's channel
  await config.setHouseFeatures("work", { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.setScoutAgent("work", { agent: "claude-code-tmux", key: "claude" });
  const rule = () => policyOf(paths).rules.find((each) => each.subject.kind === "agent" && each.subject.role === "scout");
  const daemon = await startDaemon(deps);
  try {
    const started = await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/scout-runs", body: { task: "Read the meter", network: ["meter.example.com"] } });
    expect(started).toMatchObject({ status: 201 });
    await waitFor(() => rule() !== undefined);
    expect(rule()!.policy.allow.map((entry) => `${entry.host}:${entry.port}`)).toEqual(["meter.example.com:443", "api.anthropic.com:443"]);
    expect(rule()!.policy.allow.every((entry) => entry.reach === "public")).toBe(true);
    // No install step, no install hosts, nothing run before its agent (its image holds its tools and its /work link),
    // no guest services and no Docker disk: its harness's standard scout image as made ready, off the reload queue.
    const spec = runtime.specs.find((each) => each.labels?.["household.pet"]?.startsWith("scout-"))!;
    expect(spec.image).toBe("household-scout-claude-code-tmux");
    expect(spec.environmentSetup).toBeUndefined();
    expect(spec.environmentOnStart).toBeUndefined();
    expect(spec.noEnvironmentPhases).toBe(true);
    expect(spec.noGuestServices).toBe(true);
    expect(spec.mounts?.some((mount) => mount.type === "disk")).toBe(false);
    expect(spec.afterSetup).toBeUndefined();
  } finally {
    await daemon.stop();
  }
});

test("a scout's temporary grant is its own rule's, pinned to the addresses checked once allowed; its tunnels may stay open until it runs out", async () => {
  const { paths, config, runtime, deps, channels } = setup();
  const clock = fakeClock();
  // Its agent ready: one that never is fails its run once its start is waited for (real time), taking its VM and its
  // rule with it, whatever the test checks then.
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work"); // a run's thread opens in its bot's channel
  await config.setHouseFeatures("work", { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.setScoutAgent("work", { agent: "claude-code-tmux", key: "claude" });
  const daemon = await startDaemon({ ...deps, networkClock: clock, networkResolve: async () => ["140.82.112.6"] });
  try {
    const started = await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/scout-runs", body: { task: "Read the meter", network: ["meter.example.com"] } });
    const scout = (started!.body as { id: string }).id;
    await waitFor(() => policyOf(paths).tokens.some((entry) => entry.pet === scout) && runtime.containers.has(`household.work.${scout}`), 5000);
    const channel = channels.get("work")!;
    const before = channel.calls.length;
    const pending = callMcp(paths, scout, { method: "tools/call", params: { name: "network_request", arguments: { domain: "data.example.org", reason: "The meter's readings are published there" } } });
    const card = () => channel.calls.findIndex((line, index) => index >= before && line.includes("wants to reach data.example.org</b>"));
    await waitFor(() => card() >= 0, 5000);
    // The card's own post: others (the run's notices) may come after it, so never "the latest post".
    await channel.press(`post-${card() + 1}`, 0, "Allow 15 min");
    expect(JSON.parse((await pending).result.content[0].text)).toMatchObject({ status: "temporary", expiresAt: 900_000 });
    // As published: on the scout's own rule (`specsOf`), pinned to the addresses checked once its owner allowed it;
    // never on its workspace's rule, so never its housemates'.
    const rules = () => policyOf(paths).rules;
    const own = () => rules().find(({ subject }) => subject.kind === "agent" && subject.role === "scout" && subject.pet === scout)!;
    const grant = { pet: scout, entry: { host: "data.example.org", port: 443, expiresAt: 900_000, reach: { pinned: ["140.82.112.6"] } } };
    expect(own().grants).toEqual([grant]);
    expect(rules().find(({ subject }) => subject.kind === "house")!.grants ?? []).toEqual([]);
    const target = { host: "data.example.org", port: 443 };
    const opened = { pinned: ["140.82.112.6"] };
    expect(decide(rules(), { house: "work", pet: scout }, target, clock.now())).toMatchObject({ verdict: "allow", subject: own().subject, reach: opened });
    expect(decide(rules(), { house: "work", pet: "sibling" }, target, clock.now()).verdict).toBe("deny");
    // A tunnel it opened to that address may stay open until the grant runs out, and no longer.
    expect(openUntil(rules(), { house: "work", pet: scout }, target, opened, clock.now())).toBe(900_000);
    expect(openUntil(rules(), { house: "work", pet: scout }, target, opened, 899_999)).toBe(900_000);
    expect(openUntil(rules(), { house: "work", pet: scout }, target, opened, 900_000)).toBeUndefined();
    expect(openUntil(rules(), { house: "work", pet: scout }, target, { pinned: ["140.82.112.7"] }, clock.now())).toBeUndefined();
    // Run out, it is gone from the published rule.
    clock.tick(900_000);
    await waitFor(() => (own().grants ?? []).length === 0, 5000);
    expect(decide(rules(), { house: "work", pet: scout }, target, clock.now()).verdict).toBe("deny");
    expect(openUntil(rules(), { house: "work", pet: scout }, target, opened, clock.now())).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 15_000);

test("secret add/rotate/remove hot-applies gateway rules without restarting a pet or granting network", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const daemon = await startDaemon(deps);
  try {
    const lifecycle = () => runtime.calls.filter(line => /^(?:start|stop|launch|rm|create) /.test(line));
    const before = lifecycle();
    const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
    const added = await api("POST", "/api/houses/work/secrets", { name: "qa", value: "qa-hot-one", hosts: ["example.com"], env: "SECRET_QA" });
    expect(added!.status).toBe(201);
    expect(lifecycle()).toEqual(before);
    expect(policyOf(paths).rules[0]!.intercept).toContainEqual({ host: "example.com", port: 443 });
    expect(policyOf(paths).rules[0]!.policy.allow.some(entry => entry.host === "example.com")).toBe(false);
    expect(readFileSync(`${paths.gatewaySecretsDir}/secret.work.qa`, "utf8")).toBe("qa-hot-one");
    expect((await api("PATCH", "/api/houses/work/secrets/qa", { value: "qa-hot-two" }))!.status).toBe(200);
    expect(readFileSync(`${paths.gatewaySecretsDir}/secret.work.qa`, "utf8")).toBe("qa-hot-two");
    expect(lifecycle()).toEqual(before);
    expect((await api("DELETE", "/api/houses/work/secrets/qa"))!.status).toBe(200);
    expect(policyOf(paths).rules[0]!.intercept.some(entry => entry.host === "example.com")).toBe(false);
    expect(lifecycle()).toEqual(before);
  } finally { await daemon.stop(); }
});

test("startup keeps management available for legacy overcommit with disabled pet reservations", async () => {
  const { config, deps, paths } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { agent: "claude-code-tmux", key: "claude", cpus: 6, memoryMiB: 1024, enabled: false });
  setWorkers(deps.records.agentRecords, ([{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent", createdAt: 1, cpus: 4, memoryMiB: 1024 }]));
  const daemon = await startDaemon(deps);
  try {
    const budget = await callControl<{status: number; body: {available: {cpus: number}}}>(paths.socket, "/api", {method: "GET", path: "/api/houses/work/resources"});
    expect(budget!.status).toBe(200);
    expect(budget!.body.available.cpus).toBe(0);
    const closed = await callControl<{status: number}>(paths.socket, "/api", {method: "DELETE", path: "/api/houses/work/sideworkers/sw-one"});
    expect(closed!.status).toBe(200);
  } finally { await daemon.stop(); }
});

test("a bot that did not get ready is logged with what it showed, never an empty \"it shows:\"", () => {
  const pet = { house: "work", pet: "sibling" };
  expect(notReady({ ...pet, output: "Trust this folder?\n\n  [y/n]" })).toBe("started but is not ready; it shows: Trust this folder? | [y/n]");
  expect(notReady({ ...pet, output: "" })).toBe("started but is not ready; its readiness check saw nothing");
  expect(notReady({ ...pet, exited: true, output: "Codex startup failed while signing in: Codex request timed out" }))
    .toBe("started, but its agent exited before it got ready: Codex startup failed while signing in: Codex request timed out; `house bot restart work sibling` starts it again");
  expect(notReady({ ...pet, exited: true })).toBe("started, but its agent exited before it got ready without saying why; `house bot restart work sibling` starts it again");
});

test("a previously failed setup is still announced as degraded without automatic retry on restart", async () => {
  const { config, runtime, deps, channels } = setup();
  runtime.output = () => READY;
  Object.assign(runtime, { environmentSetupResult: (_name: string, phase: string) => phase === "setup"
    ? { status: "failed", attempted: false, logPath: "~/environment/setup.log", statusPath: "~/environment/setup.status" }
    : { status: "skipped", logPath: "~/environment/on-start.log", statusPath: "~/environment/on-start.status" } });
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  try {
    expect(channels.get("work")!.calls.some(call => call.includes("Environment is not ready (setup failed)"))).toBe(true);
    expect(runtime.execs.some(call => call.includes("Household: environment setup failed on this boot"))).toBe(false);
  } finally { await daemon.stop(); }
});

test("a resumed sideworker holds restored follow-ups until ready and dispatches its initial task first", async () => {
  const { config, deps } = setup();
  await config.createHouse("work");
  await config.setHouseFeatures("work", { features: { sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }); // off in a new workspace
  await config.addPet("work", "sibling", { agent: "claude-code-tmux", key: "claude" });
  await connect(config, "work");
  const sent: string[] = [];
  const sentWhileStarting: boolean[] = [];
  // Claude Code's harness replaced by core's own stub of it (its bundled plugin, which would provide the name, left out).
  const adapter = claudeCodeTmux;
  deps.plugins = { ...deps.plugins, bundled: deps.plugins.bundled!.filter((plugin) => (plugin.manifest as { household: { id: string } }).household.id !== "claude-code") };
  const replacement: typeof adapter = {
    ...adapter,
    dialogVisible: async () => false,
    isReady: async () => ({ ready: true }),
    async send(_exec, text, canSubmit) {
      if (!canSubmit()) return { status: "refused", reason: "startup blocked" };
      if (text.includes("INITIAL_TASK_RACE") || text.includes("FOLLOWUP_RACE")) {
        sent.push(text);
        sentWhileStarting.push(!!storedWorkers(deps.records.agentRecords)[0]?.starting);
      }
      return { status: "sent" };
    },
  };
  deps.agents = new Map([...deps.agents, [adapter.name, replacement]]);
  setWorkers(deps.records.agentRecords, ([{
    house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent", createdAt: 1,
    cpus: 1, memoryMiB: 1024, starting: { task: "INITIAL_TASK_RACE", reused: true },
  }]));
  deps.messages.add("work", "sw-one", { origin: "internal", text: "FOLLOWUP_RACE" });
  const daemon = await startDaemon(deps);
  try {
    await waitFor(() => sent.length === 2);
    expect(sent[0]).toContain("INITIAL_TASK_RACE");
    expect(sent[1]).toContain("FOLLOWUP_RACE");
    expect(sentWhileStarting).toEqual([false, false]);
    expect(storedWorkers(deps.records.agentRecords)[0]).toMatchObject({ name: "sw-one" });
    expect(storedWorkers(deps.records.agentRecords)[0]!.starting).toBeUndefined();
  } finally { await daemon.stop(); }
});

test("a sideworker whose bot is unavailable mid-start waits, and starts from the reload that places them again: one task, no deletion, no reload of its own", async () => {
  const { paths, config, runtime, deps, lines } = setup();
  runtime.output = () => READY;
  const tasks: string[] = [];
  const agents = new Map(knownAgents()).set("tester", tester("refuse", {
    isReady: async () => ({ ready: true }),
    dialogVisible: async () => false,
    async send(_exec, text) { if (text.includes("INITIAL_TASK")) tasks.push(text); return { status: "sent" }; },
  }));
  // Its bot's sign-in is gone as Household starts, with the worker's start (cut off by a restart) still to finish.
  let signedIn = false;
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => { for (const { name } of keys) await onToken(name, signedIn ? "token-of-the-sign-in" : undefined); return { stop() {} }; }]]);
  await config.createHouse("work");
  await config.setHouseFeatures("work", { features: { sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }); // off in a new workspace
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "sibling", { key: "sub", agent: "tester" });
  await connect(config, "work");
  setWorkers(deps.records.agentRecords, ([{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent", createdAt: 1, cpus: 1, memoryMiB: 1024, starting: { task: "INITIAL_TASK", reused: true } }]));
  const daemon = await startDaemon({ ...deps, agents, keepers });
  try {
    await waitFor(() => lines.some((line) => line.includes("sideworker work/sw-one: its start waits")));
    expect((await placement(paths)).unavailable).toEqual(["sibling: key", "sw-one: key"]);
    signedIn = true;
    const reloads = () => lines.filter((line) => line.includes("reconciled:")).length;
    const before = reloads();
    await callControl(paths.socket, "/reload");
    await waitFor(() => tasks.length === 1);
    await Bun.sleep(200);
    expect(tasks).toHaveLength(1);
    expect(reloads() - before).toBe(1);
    expect(storedWorkers(deps.records.agentRecords)[0]).toMatchObject({ name: "sw-one" });
    expect(storedWorkers(deps.records.agentRecords)[0]!.starting).toBeUndefined();
    expect(JSON.parse(deps.records.get("deletions.v1") ?? "[]")).toEqual([]);
    expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
  } finally { await daemon.stop(); }
});

test("write-only credentials: the control socket's answers (status, reload, dashboard, send, the API) carry no stored value", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  const SECRET = "ghp_control-socket-secret-0123456789";
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addChannel("work", { kind: "telegram-private", token: BOT, chat: "100", pets: ["sibling"] });
  const daemon = await startDaemon(deps);
  try {
    const values = [KEY, BOT, SECRET];
    const scan = (what: string, answer: unknown) => { for (const value of values) expect([what, JSON.stringify(answer ?? null).includes(value)]).toEqual([what, false]); };
    const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
    const added = await api("POST", "/api/houses/work/secrets", { name: "github", value: SECRET, hosts: ["api.github.com"], env: "GITHUB_TOKEN" });
    expect(added!.status).toBe(201);
    scan("POST secrets", added);
    for (const path of ["/api/keys", "/api/houses", "/api/houses/work", "/api/houses/work/secrets"]) {
      const answer = await api("GET", path);
      expect([path, answer!.status]).toEqual([path, 200]);
      scan(path, answer);
    }
    scan("/status", await callControl(paths.socket, "/status"));
    scan("/reload", await callControl(paths.socket, "/reload"));
    scan("/dashboard", await callControl(paths.socket, "/dashboard")); // a one-time sign-in link: never a stored value
    scan("/send", await callControl(paths.socket, "/send", { house: "work", pet: "sibling", text: "hello" }));
    const removed = await api("DELETE", "/api/houses/work/secrets/github");
    expect(removed!.status).toBe(200);
    scan("DELETE secrets", removed);
  } finally { await daemon.stop(); }
});

test("a pre-upgrade queued inbox event is given to its bot suppressed on the very first start: the state migration runs before any delivery", async () => {
  const { config, runtime, deps } = setup();
  runtime.output = () => READY;
  const hidden = "alice-private-feed-2024";
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  await config.putInbox("work", { name: "feed", title: "Feed", enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: { kind: "rss", url: `https://example.com/feeds/${hidden}/rss`, headers: {} } }, true);
  // Queued before the upgrade, as it came (no migration has run on this database yet).
  deps.records.add("work", "sibling", { text: `External inbox event.\n{"title":"New on https://example.com/feeds/${hidden}/rss"}`, origin: "inbox", ref: "house-inbox:feed:e1:sibling" as never });
  const daemon = await startDaemon(deps);
  try {
    await waitFor(() => runtime.execs.some((exec) => exec.includes("load-buffer") && exec.includes("External inbox event")), 5_000);
    const typed = runtime.execs.filter((exec) => exec.includes("load-buffer")).join("\n");
    expect(typed).toContain(HIDDEN);
    expect(typed).not.toContain(hidden);
  } finally { await daemon.stop(); }
}, 15_000);

test("after a restart, what a bot or a sideworker was answering when Household stopped is told once, where the person wrote or in the sideworker's thread", async () => {
  const { config, deps, channels, lines, runtime } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  const key = channelKey((await config.load()).houses[0]!.channels[0]!);
  const telegram = petPlaceKey("sibling", key);
  setWorkers(deps.records.agentRecords, [{ house: "work", name: "sw-one", parent: "sibling", channel: key, originPlace: telegram, placement: "thread", place: petPlaceKey("sw-one", key), cwd: "/home/agent", createdAt: 1, cpus: 1, memoryMiB: 1024 }]);
  // Each was with its agent as Household stopped.
  deps.messages.add("work", "sibling", { origin: "chat", text: "a busy question", place: telegram }, "delivered");
  deps.messages.add("work", "sw-one", { origin: "internal", text: "run the long task" }, "delivered");
  const daemon = await startDaemon(deps);
  try {
    const channel = channels.get("work")!;
    const told = () => channel.calls.filter((call) => call.includes("Household restarted while answering"));
    await waitFor(() => told().length === 2, 4_000);
    await Bun.sleep(50);
    // The person's, where they wrote; the sideworker's (its parent's errand), in its own thread.
    expect(told()).toEqual([
      'notice 🤖 Sibling: Household restarted while answering "a busy question". No reply will come: write again.',
      'notice ⛏️ sw-one: Household restarted while answering "run the long task". No reply will come: write again.',
    ]);
    expect(lines.filter((line) => line.includes("notice (no chat)"))).toEqual([]);
    expect(deps.messages.unfinished("work", "sibling")).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test("after a restart, a bot whose VM ran on through it keeps what it was answering: no notice that no reply will come, and its turn's end answers it", async () => {
  const { paths, config, deps, channels, runtime, network } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await connect(config, "work");
  const key = channelKey((await config.load()).houses[0]!.channels[0]!);
  // Its VM runs from the first start on, and is kept by the next.
  await (await startDaemon(deps)).stop();
  deps.messages.add("work", "sibling", { origin: "chat", text: "sleep then reply", place: petPlaceKey("sibling", key) }, "delivered");
  const daemon = await startDaemon({ ...deps, network: network() });
  try {
    expect(runtime.calls.filter((call) => call === "run household.work.sibling")).toHaveLength(1); // kept, not started anew
    const channel = channels.get("work")!;
    await Bun.sleep(200);
    expect(channel.calls.filter((call) => call.includes("Household restarted while answering"))).toEqual([]);
    expect(deps.messages.unfinished("work", "sibling").map((message) => message.status)).toEqual(["delivered"]);
    await postEvent(paths, "sibling", { hook_event_name: "Stop", last_assistant_message: "SLEEP-DONE" });
    await waitFor(() => deps.messages.unfinished("work", "sibling").length === 0, 4_000);
    expect(channel.calls.filter((call) => call.includes("Household restarted while answering"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test("a bot on a sign-in key with no token on this Household runs (its calls refused), and status and doctor say the key needs signing in", async () => {
  const { paths, runtime, deps } = setup();
  runtime.output = () => READY;
  await Bun.write(paths.configFile, `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\n  mine: {provider: anthropic, value: "claude-signin:org-1"}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: mine}\n      chair: {key: claude}\n`);
  const daemon = await startDaemon(deps);
  try {
    const report = (await status(paths.socket))!;
    // Fail closed as before: placed, with no token for the gateway to put in.
    expect(report.pets.map(({ pet, state }) => `${pet} ${state}`)).toEqual(["sibling running", "chair running"]);
    expect(report.unavailable).toBeUndefined();
    const line = "key mine (Claude sign-in): not signed in on this Household, so its bots (work/sibling) get no answers until it is signed in again: house key signin claude-signin mine, or Settings → Keys in the admin";
    expect(report.signedOut).toEqual([{ key: "mine", label: "Claude sign-in", source: "claude-signin", bots: ["work/sibling"] }]);
    expect(signedOutLines(report)).toEqual([line]);
    const fine = async () => ({ ok: true, stdout: "", stderr: "" });
    const findings = await doctor({ paths, config: deps.config, agents: deps.agents, run: fine, msb: fine });
    expect(findings.filter(({ text }) => text.startsWith("key "))).toEqual([{ ok: true, text: "key claude (subscription): bots work/chair" }, { ok: false, text: line }]);
  } finally {
    await daemon.stop();
  }
});

test("a sign-in's token withdrawn after its commit: said and listed at once; within the grace period back with no flap or notice; past it its bot is unavailable, told once, and placed again when it comes back", async () => {
  const { paths, config, runtime, deps, channels, lines } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  const sign = { in: true };
  // The keeper the last placement step started (the committed one, once that step is done): what it publishes now.
  let publish: (token: string | undefined) => Promise<void> = async () => {};
  // Its keeper saying the sign-in has ended (`KeeperOptions.ended`).
  let end: () => void = () => {};
  const keepers = new Map([["claude-signin", async ({ keys, onToken, ended }: KeeperOptions) => {
    for (const { name } of keys) await onToken(name, sign.in ? "token-of-the-sign-in" : undefined);
    publish = async (token) => { for (const { name } of keys) await onToken(name, token); };
    end = () => { for (const { name } of keys) ended?.(name); };
    return { stop() {} };
  }]]);
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(config, "work");
  // A grace period far longer than any step the test awaits inside it (a control-socket call on a loaded runner): the
  // "back within it" half never depends on how fast those steps run; the waits past it are longer still.
  const GRACE_MS = 3000;
  const daemon = await startDaemon({ ...deps, agents, keepers, signinGraceMs: GRACE_MS });
  const tokens = () => policyOf(paths).tokens.map(({ pet }) => pet);
  const withdrawn = () => lines.filter((line) => line.includes("key sub: token withdrawn: bots on key sub get no answers until it is renewed or signed in again"));
  const told = () => channels.get("work")!.calls.filter((line) => line.includes("Chair is unavailable: key <b>sub</b> (Claude sign-in) is not signed in"));
  const listed = { key: "sub", label: "Claude sign-in", source: "claude-signin", bots: ["work/chair"] };
  try {
    expect(tokens()).toEqual(["sibling", "chair"]);
    // Withdrawn, and back within the grace period (a refresh under way): said, listed meanwhile, and nothing else.
    sign.in = false;
    await publish(undefined);
    expect(withdrawn()).toHaveLength(1);
    expect((await status(paths.socket))!.signedOut).toEqual([listed]);
    sign.in = true;
    await publish("token-renewed");
    runtime.calls = [];
    // Past the grace period it would have run out at: no flap, no notice.
    await Bun.sleep(GRACE_MS + 500);
    expect(tokens()).toEqual(["sibling", "chair"]);
    expect([runtime.calls.filter((call) => call.includes("chair")), told()]).toEqual([[], []]);
    expect((await status(paths.socket))!.signedOut).toBeUndefined();
    // Withdrawn for good: once the grace period is over its bot is unavailable, needing its key, and its chat says so once.
    sign.in = false;
    await publish(undefined);
    expect(withdrawn()).toHaveLength(2);
    await waitFor(() => !tokens().includes("chair"), GRACE_MS + 5000);
    await waitFor(() => runtime.calls.includes("stop household.work.chair"), 5000);
    await callControl(paths.socket, "/reload"); // after the reload its stop queued: the keeper it started is the one in force
    await publish(undefined);
    await Bun.sleep(700);
    const report = (await status(paths.socket))!;
    expect(report.unavailable?.map(({ pet, needs }) => `${pet}: ${needs}`)).toEqual(["chair: key"]);
    expect(report.signedOut).toEqual([listed]);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain("sign in again: <code>house key signin claude-signin sub</code>, or Settings → Keys in the admin.");
    expect(withdrawn()).toHaveLength(2);
    // Its keeper says the sign-in has ended: status and doctor say so, with the command that signs it in again.
    end();
    const ended = (await status(paths.socket))!;
    expect(ended.signedOut).toEqual([{ ...listed, ended: true }]);
    expect(signedOutLines(ended)).toEqual(["key sub (Claude sign-in): its sign-in has ended, so its bots (work/chair) get no answers until it is signed in again: house key signin claude-signin sub, or Settings → Keys in the admin"]);
    // Back: placed again by itself, on the reload it asks for.
    sign.in = true;
    runtime.calls = [];
    await publish("token-signed-in-again");
    await waitFor(() => tokens().includes("chair"));
    await waitFor(() => runtime.calls.includes("start household.work.chair"));
    expect((await status(paths.socket))!.unavailable).toBeUndefined();
    expect(told()).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("token-signed-in-again");
  } finally { await daemon.stop(); }
}, 30_000);

test("a sign-in's token back while the reload after its grace period's shrink runs is never lost: that reload's end places its bot again", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  const sign = { in: true };
  let publish: (token: string | undefined) => Promise<void> = async () => {};
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => {
    for (const { name } of keys) await onToken(name, sign.in ? "token-of-the-sign-in" : undefined);
    publish = async (token) => { for (const { name } of keys) await onToken(name, token); };
    return { stop() {} };
  }]]);
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(config, "work");
  const daemon = await startDaemon({ ...deps, agents, keepers, signinGraceMs: 200 });
  const plane = planes.get(paths.stateDir)!;
  const reconcile = plane.reconcile.bind(plane);
  const { promise: held, resolve: letGo } = Promise.withResolvers<void>();
  let publications = 0;
  let holding = false;
  const tokens = () => policyOf(paths).tokens.map(({ pet }) => pet);
  try {
    // The grace period's shrink is the first publication from here; the reload it queues, the second: held there, its
    // keeper (started before it) finds the token back meanwhile, as the reload commits.
    spyOn(plane, "reconcile").mockImplementation(async (...args) => { if (++publications === 2) { holding = true; await held; } return reconcile(...args); });
    sign.in = false;
    await publish(undefined);
    await waitFor(() => holding);
    expect(tokens()).toEqual(["sibling"]);
    sign.in = true;
    await publish("token-back");
    letGo();
    await waitFor(() => tokens().includes("chair"), 5000);
    expect((await status(paths.socket))!.unavailable).toBeUndefined();
  } finally { letGo(); await daemon.stop(); }
}, 20_000);

test("a sign-in its bots run without (Claude's) keeps them placed past the grace period, with no notice; status names the key", async () => {
  const { paths, config, runtime, deps, channels, lines } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("empty"));
  let publish: (token: string | undefined) => Promise<void> = async () => {};
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: KeeperOptions) => {
    for (const { name } of keys) await onToken(name, "token-of-the-sign-in");
    publish = async (token) => { for (const { name } of keys) await onToken(name, token); };
    return { stop() {} };
  }]]);
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(config, "work");
  const daemon = await startDaemon({ ...deps, agents, keepers, signinGraceMs: 100 });
  const tokens = () => policyOf(paths).tokens.map(({ pet }) => pet);
  try {
    runtime.calls = [];
    await publish(undefined);
    await Bun.sleep(600);
    expect(tokens()).toEqual(["sibling", "chair"]);
    expect(runtime.calls.filter((call) => call.includes("chair"))).toEqual([]);
    expect(channels.get("work")!.calls.some((line) => line.includes("is unavailable: key"))).toBe(false);
    expect(lines.some((line) => line.includes("key sub: token withdrawn"))).toBe(true);
    const report = (await status(paths.socket))!;
    expect([report.unavailable, report.signedOut]).toEqual([undefined, [{ key: "sub", label: "Claude sign-in", source: "claude-signin", bots: ["work/chair"] }]]);
    // Back: it answers again with no restart.
    await publish("token-back");
    expect((await status(paths.socket))!.signedOut).toBeUndefined();
    expect(runtime.calls.filter((call) => call.includes("chair"))).toEqual([]);
  } finally { await daemon.stop(); }
}, 20_000);

test("a start checks backups right after it holds its socket: a refusal frees the socket and touches nothing; status says a backup running", async () => {
  const { paths, config, runtime, deps } = setup();
  await config.createHouse("work");
  await expect(startDaemon({ ...deps, afterBind: async () => { throw new HouseholdError("a restore is running (pid 1, since t): start Household once it is done"); } })).rejects.toThrow("a restore is running");
  expect(runtime.calls).toEqual([]);
  expect(await status(paths.socket)).toBeUndefined();
  const { lock } = BackupLock.acquire(paths.stateDir, "export", "daemon");
  const daemon = await startDaemon(deps);
  try {
    expect((await status(paths.socket))!.backup).toEqual([`backup: a backup is running (pid ${process.pid}, since ${lock.state.started})`]);
  } finally {
    await daemon.stop();
    lock.release();
  }
});

test("a start refuses before it writes anything while a restore runs, or after one cut off: no database made, no config migrated, no runtime built", async () => {
  const { runDaemon } = await import("../../src/app/daemon");
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const yaml = "houses: {}\n"; // an old config a start would migrate
  writeFileSync(paths.configFile, yaml);
  const built = () => { throw new Error("the runtime was built"); };
  const running = BackupLock.acquire(paths.stateDir, "import", "standalone").lock;
  await expect(runDaemon(paths, built)).rejects.toThrow(`a restore is running (pid ${process.pid}, since ${running.state.started}): start Household once it is done`);
  running.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [], written: [], homes: [] } });
  running.fail();
  await expect(runDaemon(paths, built)).rejects.toThrow("a restore stopped midway at t");
  expect(existsSync(paths.database)).toBe(false);
  expect(readFileSync(paths.configFile, "utf8")).toBe(yaml);
  expect(readdirSync(paths.stateDir).sort()).toEqual(["backup.lock"]);
});

test("the locks' order: a daemon's lock refuses an import before its backup lock is taken; a start during an import or a standalone export is refused at its own lock, saying which", async () => {
  const { runDaemon } = await import("../../src/app/daemon");
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, "houses: {}\n");
  const built = () => { throw new Error("the runtime was built"); };
  // A daemon holds its lock: an import is refused by it, and takes no backup lock.
  const daemon = await holdInstanceLock(paths.stateDir);
  let ran = false;
  await expect(withBackupLocks(paths.stateDir, "import", async () => { ran = true; })).rejects.toThrow(`a daemon is already running (pid ${process.pid}): stop it first`);
  expect(ran).toBe(false);
  expect(readdirSync(paths.stateDir)).toEqual(["daemon.lock"]);
  // With an export through it under way too, the daemon is what is named: the daemon's lock comes first.
  const exporting = BackupLock.acquire(paths.stateDir, "export", "daemon").lock;
  await expect(withBackupLocks(paths.stateDir, "import", async () => { ran = true; })).rejects.toThrow(`a daemon is already running (pid ${process.pid}): stop it first`);
  exporting.release();
  daemon.release();
  // An import, then an export with Household stopped: each holds both locks; a start meanwhile is refused at the
  // daemon's lock, naming the command, before it writes anything.
  for (const kind of ["import", "export"] as const) {
    const start = await withBackupLocks(paths.stateDir, kind, async (held) => {
      expect(readdirSync(paths.stateDir).sort()).toEqual(["backup.lock", "daemon.lock"]);
      expect(held.lock.state.mode).toBe("standalone");
      return runDaemon(paths, built).then(() => "started", (error: Error) => error.message);
    }, { throughDaemon: kind === "export" });
    expect(start).toStartWith(`\`house ${kind}\` is running (pid ${process.pid}): wait for it to finish${kind === "export" ? " (Household can start once it has)" : ""}`);
    expect(readdirSync(paths.stateDir)).toEqual([]);
  }
  expect(existsSync(paths.database)).toBe(false);
});

test("the start's backup check runs on the job queue: a reload asked meanwhile waits for it", async () => {
  const { paths, config, deps } = setup();
  await config.createHouse("work");
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  const starting = startDaemon({ ...deps, afterBind: async () => { order.push("check"); await gate.promise; order.push("checked"); } });
  while ((await status(paths.socket).catch(() => undefined)) === undefined) await Bun.sleep(10);
  const reload = callControl(paths.socket, "/reload").then(() => order.push("reloaded"));
  await Bun.sleep(100);
  expect(order).toEqual(["check"]);
  gate.resolve();
  const daemon = await starting;
  try {
    await reload;
    expect(order).toEqual(["check", "checked", "reloaded"]);
  } finally {
    await daemon.stop();
  }
});

test("`/backup/save`: only for the export holding the lock in daemon mode; a home copied held (its VM paused, recorded), streamed back, nothing staged left", async () => {
  const { paths, config, runtime, deps } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const home = join(homesRoot(paths), "household.work.sibling.home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "memory.md"), "Oleg loves elephants");
  runtime.homesDir = homesRoot(paths);
  const daemon = await startDaemon({ ...deps, backup: { runtime, mounts: () => runtime.mountedShares() } });
  try {
    const save = (body: unknown) => fetch("http://household/backup/save", { unix: paths.socket, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } as RequestInit);
    const target = { kind: "home", house: "work", name: "sibling" };
    const refused = async (body: unknown) => ((await (await save(body)).json()) as { error: string }).error;
    expect(await refused({ nonce: "x", target })).toBe("only the export holding the backup lock copies through Household: run `house export` again");
    const { lock } = BackupLock.acquire(paths.stateDir, "export", "standalone");
    expect(await refused({ nonce: lock.nonce, target })).toBe("only the export holding the backup lock copies through Household: run `house export` again");
    lock.update({ mode: "daemon" });
    expect(await refused({ nonce: lock.nonce, target: { kind: "home", house: "elsewhere", name: "x" } })).toBe("no workspace elsewhere to copy");
    expect(await refused({ nonce: lock.nonce, target: { kind: "home", house: "work", name: "ghost" } })).toBe("no home of work/ghost to copy");
    runtime.containers.set("household.work.sibling", { state: "running", labels: { "household.owner": deps.pets.instance } });
    runtime.calls = [];
    const answer = await save({ nonce: lock.nonce, target });
    expect(answer.headers.get("content-type")).toBe("application/x-tar");
    expect(answer.headers.get("x-household-frozen")).toBe("household.work.sibling");
    const tar = join(tempDir(), "copy.tar");
    await Bun.write(tar, answer);
    const listed = await runCommand(["tar", "-tf", tar]);
    expect(listed.stdout).toContain("memory.md");
    expect(runtime.calls).toEqual(["pause household.work.sibling", "unpause household.work.sibling"]);
    expect(readdirSync(join(paths.stateDir, "backup-staging"))).toEqual([]);
    // The export's side: written into a file of its own, what was frozen said; a refusal said as Household's.
    const into = join(tempDir(), "home.tar");
    expect(await saveThroughDaemon(paths.socket, { nonce: lock.nonce, target: { kind: "home", house: "work", name: "sibling" } }, into, new AbortController().signal)).toEqual(["household.work.sibling"]);
    expect((await runCommand(["tar", "-tf", into])).stdout).toContain("memory.md");
    await expect(saveThroughDaemon(paths.socket, { nonce: "wrong", target: { kind: "skills", house: "work" } }, join(tempDir(), "x.tar"), new AbortController().signal)).rejects.toThrow("Household could not copy workspace work's shared skills: only the export holding the backup lock copies through Household");
    lock.release();
  } finally {
    await daemon.stop();
  }
});


test("a daemon-mode export whose heartbeat is hours old (its process stopped, then going on): the daemon still copies for it, and no other backup or restore takes its lock meanwhile", async () => {
  const { paths, config, runtime, deps } = setup();
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const home = join(homesRoot(paths), "household.work.sibling.home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "memory.md"), "Oleg loves elephants");
  runtime.homesDir = homesRoot(paths);
  const daemon = await startDaemon({ ...deps, backup: { runtime, mounts: () => runtime.mountedShares() } });
  try {
    const { lock } = BackupLock.acquire(paths.stateDir, "export", "daemon");
    // Its heartbeat as a process stopped for hours left it.
    const file = join(paths.stateDir, "backup.lock");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), heartbeat: Date.now() - 10 * 60 * 60_000 }));
    for (const kind of ["import", "export"] as const) expect(() => BackupLock.acquire(paths.stateDir, kind, "pending", { settleMs: 0 })).toThrow("a backup is running");
    const into = join(tempDir(), "home.tar");
    await saveThroughDaemon(paths.socket, { nonce: lock.nonce, target: { kind: "home", house: "work", name: "sibling" } }, into, new AbortController().signal);
    expect((await runCommand(["tar", "-tf", into])).stdout).toContain("memory.md");
    expect(() => lock.update({})).not.toThrow(); // still its own at its check before publishing
    lock.release();
  } finally {
    await daemon.stop();
  }
});

test("a hold that lands mid-reload (a relaunch of the held bot) lapses that bot alone: the reload completes, the queue goes on, the reload after the hold relaunches it", async () => {
  const helper = "household.work.chair";
  const bot = await busyBot(undefined, (runtime, paths) => {
    runtime.homesDir = homesRoot(paths);
    return { backup: { runtime, mounts: () => runtime.mountedShares() } };
  });
  const home = join(homesRoot(bot.paths), "household.work.sibling.home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "memory.md"), "x");
  // Another bot whose VM writes this bot's home (by its mounts): its pause is where the hold waits, a while.
  await bot.config.addPet("work", "chair", { key: "claude" });
  await callControl(bot.paths.socket, "/reload");
  bot.runtime.mounts.set(helper, [{ path: home, readOnly: false }]);
  bot.runtime.calls = [];
  const pauseGate = Promise.withResolvers<void>();
  let pausing = false;
  const pause = bot.runtime.pause.bind(bot.runtime);
  bot.runtime.pause = async (name) => { if (name === helper) { pausing = true; await pauseGate.promise; } return pause(name); };
  const stopGate = Promise.withResolvers<void>();
  let stopping = false;
  const stop = bot.runtime.stopContainer.bind(bot.runtime);
  bot.runtime.stopContainer = async (name: string) => { if (name === "household.work.sibling") { stopping = true; await stopGate.promise; } return stop(name); };
  const { lock } = BackupLock.acquire(bot.paths.stateDir, "export", "daemon");
  try {
    await postEvent(bot.paths, "sibling", { hook_event_name: "Stop" }); // idle: the toggle relaunches it at once
    const toggled = bot.toggle();
    await waitFor(() => stopping); // its relaunch is stopping the VM (its gate passed)
    // The hold, marked and its lock taken, waits for the stop in flight: it asks whether the VM's lifecycle call is over.
    let draining = false;
    const idle = bot.pets.lifecycleIdle.bind(bot.pets);
    const asked = spyOn(bot.pets, "lifecycleIdle").mockImplementation((name) => { if (name === "household.work.sibling") draining = true; return idle(name); });
    const saving = fetch("http://household/backup/save", { unix: bot.paths.socket, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: lock.nonce, target: { kind: "home", house: "work", name: "sibling" } }) } as RequestInit);
    await waitFor(() => draining, 5_000); // the request crosses a socket first
    asked.mockRestore();
    stopGate.resolve();
    // The relaunch's next lifecycle call is refused (held): that bot lapses, the reload completes.
    expect((await toggled)!.status).toBe(200);
    expect(bot.vmCalls()).toEqual(["stop household.work.sibling"]);
    // The hold waits in its freeze: the job queue does not; another reload goes through meanwhile.
    await waitFor(() => pausing);
    await callControl(bot.paths.socket, "/reload");
    pauseGate.resolve();
    const copy = await saving;
    expect(copy.headers.get("content-type")).toBe("application/x-tar");
    await copy.arrayBuffer();
    // The reload after the hold relaunches the bot that lapsed.
    await waitFor(() => bot.vmCalls().includes("start household.work.sibling"));
    expect(bot.vmCalls()).toEqual(RELAUNCHED);
  } finally {
    stopGate.resolve();
    pauseGate.resolve();
    lock.release();
    await bot.daemon.stop();
  }
});

test("the export's side checks the copy it is sent: one cut short is no archive", async () => {
  const socket = join(tempDir(), "s.sock");
  const control = await serveControl(socket, { "/backup/save": async () => new Response("not a tar at all", { headers: { "content-type": "application/x-tar" } }) });
  try {
    await expect(saveThroughDaemon(socket, { nonce: "n", target: { kind: "home", house: "work", name: "sibling" } }, join(tempDir(), "x.tar"), new AbortController().signal)).rejects.toThrow("the copy of work/sibling's home Household sent is not a whole archive: run the export again");
  } finally {
    await control.stop();
  }
});

test("`/api/parked`: the admin's and the CLI's one way to parked data; replacing what is in the way is refused while Household runs", async () => {
  const { paths, config, deps } = setup();
  await config.createHouse("work");
  const daemon = await startDaemon(deps);
  try {
    const api = (method: string, path: string, body?: unknown) => callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) });
    expect((await api("GET", "/api/parked"))!.body).toEqual({ entries: [], unreadable: [] });
    expect((await api("POST", "/api/parked/a/b/restore", { force: true }))!).toEqual({ status: 409, body: { error: "replacing what is in the way needs Household stopped: stop it, then run `house parked restore <entry> --force`" } });
    expect((await api("DELETE", "/api/parked/a/b"))!).toEqual({ status: 400, body: { error: "no parked entry a/b" } });
  } finally {
    await daemon.stop();
  }
});

test("`house status` says the parked data as it is now: an entry removed through the daemon is no longer said", async () => {
  const { paths, config, deps } = setup();
  await config.createHouse("work");
  const from = join(tempDir(), "ghost.tar");
  writeFileSync(from, "a home");
  const parking = [{ entry: { name: "volumes", label: "bot homes no restored bot has", reason: "unclaimed" as const, files: ["ghost.tar"] }, from: { files: { "ghost.tar": from } } }];
  writeParked(paths.stateDir, "20261223-1200-abcd", planParked({ created: "2026-12-23T12:00:00.000Z", household: "0.0.0" }, "2026-12-23T12:00:00.000Z", parking), parking);
  // As `runDaemon` gives it: read at each status, never the lines of the start.
  const daemon = await startDaemon({ ...deps, parked: (keys) => parkedLines(paths.stateDir, [], keys) });
  try {
    expect((await status(paths.socket))!.parked).toEqual([expect.stringContaining("parked: bot homes no restored bot has, 1 file(s)")]);
    await callControl(paths.socket, "/api", { method: "DELETE", path: "/api/parked/20261223-1200-abcd/volumes" });
    expect((await status(paths.socket))!.parked).toBeUndefined();
  } finally {
    await daemon.stop();
  }
});

/**
 * A fake clock for the harness watch, and its minutes. The watch arms its next look only once its last pass is over (a
 * start it made, and that start's notices, included): a minute waits for that before it moves the clock on, or the look
 * that minute brings is lost (a slow machine takes longer over the pass).
 */
function watchClock() {
  const clock = fakeClock();
  let armed = 0;
  const harnessClock: Clock = {
    now: () => clock.now(),
    after(ms, run) {
      armed++;
      let done = false;
      const settle = () => { if (!done) { done = true; armed--; } };
      const cancel = clock.after(ms, () => { settle(); run(); });
      return () => { settle(); cancel(); };
    },
  };
  /** A minute on, once the next look is armed, and the look it brings given time to settle. */
  const minute = async () => {
    await waitFor(() => armed > 0, 5_000);
    clock.tick(60_000);
    await Bun.sleep(50);
  };
  return { harnessClock, minute };
}

test("a harness that stopped inside its running VM is started again, that bot alone (its session going on), at most three times in half an hour; then its owner is told once, until a restart or reload of theirs", async () => {
  const { paths, config, runtime, lines, deps, channels } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addPet("work", "other", { key: "claude" });
  await connect(config, "work");
  const { harnessClock, minute } = watchClock();
  const daemon = await startDaemon({ ...deps, harnessClock });
  try {
    const notices = channels.get("work")!.calls;
    notices.length = 0;
    const vm = runtime.containers.get("household.work.sibling")!;
    const other = runtime.containers.get("household.work.other")!;
    const starts = (name = "sibling") => runtime.calls.filter((call) => call === `start household.work.${name}`).length;
    const reloads = () => lines.filter((line) => line.includes("reconciled:")).length;
    const reloaded = reloads();
    // Its harness's process ends; its VM runs on. The other bot's ended too, long ago, and Household gave up on it.
    vm.state = "exited";
    await minute();
    expect(starts()).toBe(0); // one look proves little
    await minute();
    await waitFor(() => starts() === 1 && vm.state === "running");
    await waitFor(() => notices.some((notice) => notice.endsWith("Sibling started.")));
    await waitFor(() => lines.some((line) => line.includes("bot work/sibling: its harness had stopped in its running VM; started it again (1 of 3 in 30 min)")));
    // That bot alone: no reload, nothing else started; no new VM, no new session.
    expect(reloads()).toBe(reloaded);
    expect(starts("other")).toBe(0);
    expect(runtime.calls.filter((call) => call.endsWith(" household.work.sibling"))).not.toContain("stop household.work.sibling");
    expect(runtime.containers.get("household.work.sibling")).toBe(vm);
    // It keeps stopping (the other one too): started again twice more, then left as it is and its owner told, once.
    for (const expected of [2, 3]) {
      vm.state = "exited";
      other.state = "exited";
      await minute();
      await minute();
      await waitFor(() => starts() === expected && vm.state === "running" && starts("other") === expected - 1 && other.state === "running");
    }
    notices.length = 0;
    vm.state = "exited";
    other.state = "exited";
    for (let look = 0; look < 6; look++) await minute();
    await waitFor(() => starts("other") === 3 && other.state === "running");
    other.state = "exited";
    for (let look = 0; look < 4; look++) await minute();
    expect(starts()).toBe(3);
    expect(starts("other")).toBe(3);
    const gaveUp = notices.filter((notice) => notice.includes("its harness keeps stopping"));
    expect(gaveUp).toContain("notice 🤖 Sibling: 🤖 Sibling: its harness keeps stopping. Household has started this bot's harness (or its sideworkers') again 3 times in 30 minutes and leaves it stopped now; messages to it wait. Restart it once its problem is fixed: `house bot restart work sibling`, or Restart on its page in the admin.");
    expect(gaveUp).toHaveLength(2);
    // Its owner restarts it: watched again, with a whole budget; the other bot stays as Household left it.
    const api = (method: string, path: string, body?: unknown) => callControl<{ status: number }>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) });
    expect((await api("POST", "/api/houses/work/pets/sibling/environment/restart", { mode: "now" }))!.status).toBe(200);
    expect(vm.state).toBe("running");
    const before = starts();
    vm.state = "exited";
    await minute();
    await minute();
    await waitFor(() => starts() === before + 1 && vm.state === "running");
    for (let look = 0; look < 4; look++) await minute();
    expect(starts("other")).toBe(3);
    // Its owner's reload starts the other one, and gives it its budget back too.
    await callControl(paths.socket, "/reload");
    expect(other.state).toBe("running");
    other.state = "exited";
    await minute();
    await minute();
    await waitFor(() => starts("other") === 5 && other.state === "running");
  } finally { await daemon.stop(); }
});

test("restarting or stopping a bot whose harness is known gone (its VM's main job exited) skips the wait for it to save its work", async () => {
  for (const how of ["restart", "disable"] as const) {
    const { paths, config, runtime, lines, deps } = setup();
    runtime.output = () => READY;
    await config.createHouse("work");
    await config.addPet("work", "sibling", { key: "claude" });
    const daemon = await startDaemon({ ...deps, harnessClock: fakeClock() });
    try {
      // Its harness's process is over (the watch gave up on it, or has not looked yet); its VM runs on.
      runtime.containers.get("household.work.sibling")!.state = "exited";
      const api = (method: string, path: string, body?: unknown) => callControl<{ status: number }>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) });
      const started = Date.now();
      const answer = how === "restart"
        ? await api("POST", "/api/houses/work/pets/sibling/environment/restart", { mode: "notify" })
        : await api("POST", "/api/houses/work/pets/sibling/disable", { mode: "notify" });
      expect({ how, status: answer!.status }).toEqual({ how, status: 200 });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(lines.some((line) => line.includes(`bot work/sibling: its harness is not running, so it is ${how === "restart" ? "restarted" : "stopped"} without waiting for it to save its work`))).toBe(true);
      expect(lines.some((line) => line.includes("restart grace period expired"))).toBe(false);
    } finally { await daemon.stop(); }
  }
}, 20_000);

test("house bot restart and disable say they ask the harness to save its work only when it runs; one gone is not asked, and they say so", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const daemon = await startDaemon({ ...deps, harnessClock: fakeClock() });
  try {
    const harness = async () => (await callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method: "GET", path: "/api/houses/work/pets/sibling/harness" }))!.body;
    expect(await harness()).toEqual({ running: true });
    // A bot that is not there: not found, never "running".
    expect(await callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method: "GET", path: "/api/houses/work/pets/nobody/harness" })).toMatchObject({ status: 404, body: { error: "bot not found" } });
    // Restart now asks nothing of it, and says nothing of saving.
    const now = await said(() => runMore(paths, "pet", ["restart", "work", "sibling"], { now: true }));
    expect(now).toEqual({ out: ["bot 'sibling' of workspace 'work' restarted"], err: [] });
    // Its harness's process is over; its VM runs on.
    runtime.containers.get("household.work.sibling")!.state = "exited";
    expect(await harness()).toEqual({ running: false });
    const restarted = await said(() => runMore(paths, "pet", ["restart", "work", "sibling"], {}));
    expect(restarted).toEqual({ out: ["its harness is not running, so it is restarted without waiting for it to save its work", "bot 'sibling' of workspace 'work' restarted"], err: [] });
    runtime.containers.get("household.work.sibling")!.state = "exited";
    const stopped = await said(() => runMore(paths, "pet", ["disable", "work", "sibling"], {}));
    expect(stopped).toEqual({ out: ["its harness is not running, so it is stopped without waiting for it to save its work", "bot 'sibling' of workspace 'work' disabled: its VM is stopped, its files and memory stay"], err: [] });
    for (const out of [restarted.out, stopped.out]) expect(out.join("\n")).not.toContain("asking the harness");
  } finally { await daemon.stop(); }
}, 20_000);

test("a disabled bot whose harness is gone is never started by the watch", async () => {
  const { config, runtime, deps, lines } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const clock = fakeClock();
  const daemon = await startDaemon({ ...deps, harnessClock: clock });
  try {
    await config.updatePet("work", "sibling", { enabled: false });
    await callControl(deps.paths.socket, "/reload");
    const vm = runtime.containers.get("household.work.sibling")!;
    vm.state = "exited";
    runtime.calls = [];
    for (let look = 0; look < 4; look++) { clock.tick(60_000); await Bun.sleep(30); }
    expect(runtime.calls.filter((call) => call.startsWith("start "))).toEqual([]);
    expect(lines.some((line) => line.includes("its harness stopped"))).toBe(false);
  } finally { await daemon.stop(); }
});

test("a sideworker's starts count against its bot: the two together get three", async () => {
  const { config, runtime, lines, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.setHouseFeatures("work", { features: { sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  setWorkers(deps.records.agentRecords, ([{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent", createdAt: 1, cpus: 1, memoryMiB: 512 }]));
  const { harnessClock, minute } = watchClock();
  const daemon = await startDaemon({ ...deps, harnessClock });
  try {
    const bot = runtime.containers.get("household.work.sibling")!;
    const worker = runtime.containers.get("household.work.sw-one")!;
    const starts = (name: string) => runtime.calls.filter((call) => call === `start household.work.${name}`).length;
    for (const expected of [1, 2]) {
      bot.state = "exited";
      await minute();
      await minute();
      await waitFor(() => starts("sibling") === expected && bot.state === "running");
    }
    worker.state = "exited";
    await minute();
    await minute();
    await waitFor(() => starts("sw-one") === 1 && worker.state === "running");
    await waitFor(() => lines.some((line) => line.includes("bot work/sw-one: its harness had stopped in its running VM; started it again (3 of 3 in 30 min)")));
    // Its bot's budget is spent: neither is started again.
    worker.state = "exited";
    bot.state = "exited";
    for (let look = 0; look < 4; look++) await minute();
    expect(starts("sibling")).toBe(2);
    expect(starts("sw-one")).toBe(1);
    expect(lines.some((line) => line.includes("its harness stopped again in its running VM, after 3 starts in 30 min"))).toBe(true);
  } finally { await daemon.stop(); }
});

test("one that may no longer be started by the time its start's turn comes on the queue (its owner restarting it) is left: not counted, said why", async () => {
  const { paths, config, runtime, lines, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  const { harnessClock, minute } = watchClock();
  const daemon = await startDaemon({ ...deps, harnessClock });
  try {
    const vm = runtime.containers.get("household.work.sibling")!;
    // A reload holds the queue: it is making another bot's VM.
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    runtime.duringSetup = (spec) => (spec.name === "household.work.late" ? gate : undefined);
    await config.addPet("work", "late", { key: "claude" });
    const reloading = callControl(paths.socket, "/reload");
    await waitFor(() => runtime.calls.includes("run household.work.late"));
    // Its harness stops; the watch's start waits behind that reload.
    vm.state = "exited";
    await minute();
    await minute();
    // Meanwhile its owner restarts it.
    // It has arrived once it reads the bot's config, marked restarting by then (the request crosses a socket first;
    // nothing else reads the config meanwhile).
    let restartRead = false;
    const load = config.load.bind(config);
    const reading = spyOn(config, "load").mockImplementation(() => { restartRead = true; return load(); });
    const restart = callControl<{ status: number }>(paths.socket, "/api", { method: "POST", path: "/api/houses/work/pets/sibling/environment/restart", body: { mode: "now" } });
    await waitFor(() => restartRead, 5_000);
    reading.mockRestore();
    open();
    await reloading;
    expect((await restart)!.status).toBe(200);
    await waitFor(() => lines.some((line) => line.includes("bot work/sibling: its harness stopped in its running VM and could not be started again now: it may not run now")));
    expect(lines.some((line) => line.includes("started it again"))).toBe(false);
    expect(vm.state).toBe("running"); // its owner's restart
  } finally { await daemon.stop(); }
});

test("a stop waits for a sign-in renewal under way, whichever harness's keeper runs it (one with no jobs of its own to wait on), and lets none start meanwhile", async () => {
  const { config, runtime, deps } = setup();
  runtime.output = () => READY;
  const agents = new Map(knownAgents()).set("tester", tester("refuse"));
  let keeper: KeeperOptions | undefined;
  const keepers = new Map([["claude-signin", async (options: KeeperOptions) => { keeper = options; for (const { name } of options.keys) await options.onToken(name, "token-of-the-sign-in"); return { stop() {} }; }]]);
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub", agent: "tester" });
  await connect(config, "work");
  const daemon = await startDaemon({ ...deps, agents, keepers });
  expect(keeper!.mayRenew!()).toBe(true);
  keeper!.renewing!("sub", true); // it has handed the refresh token in: its new tokens are the only live ones until saved
  let stopped = false;
  const stopping = daemon.stop().then(() => { stopped = true; });
  try {
    // From the stop's first step no renewal starts (none would be waited for); the one under way is.
    expect(keeper!.mayRenew!()).toBe(false);
    await Bun.sleep(500);
    expect(stopped).toBe(false);
  } finally { keeper!.renewing!("sub", false); }
  await stopping;
  expect(stopped).toBe(true);
}, 15_000);

test("a sign-in renewal's commands are lasting (a stop's cancel spares them), whatever harness's source boots its VM; a new sign-in's are not", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = (container) => container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" : READY;
  const { seedLegacyPair } = await import("../plugins/claude-signin-kit");
  const { dirname } = await import("node:path");
  // A sign-in due for renewal: the keeper's first look publishes it, its timer renews it a second later.
  seedLegacyPair(dirname(paths.configFile), "sub", { accessToken: "sk-ant-oat01-due-0123456789", refreshToken: "sk-ant-ort01-due-0123456789", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" });
  await config.createHouse("work");
  await config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addPet("work", "chair", { title: "Chair", key: "sub" });
  await connect(config, "work");
  const daemon = await startDaemon(deps);
  const utility = (exec: string) => exec.slice(0, exec.indexOf(":"));
  try {
    await waitFor(() => runtime.execs.some((exec) => exec.startsWith("household-utility-") && exec.includes(".household-renew")), 5000);
    const renewing = utility(runtime.execs.find((exec) => exec.includes(".household-renew"))!);
    await waitFor(() => runtime.execs.some((exec) => utility(exec) === renewing && exec.includes("credentials.json")));
    expect(runtime.lastingExecs.length).toBeGreaterThan(0);
    expect(runtime.execs.filter((exec) => utility(exec) === renewing)).toEqual(runtime.lastingExecs);
    // A new sign-in rotates nothing: its VM's commands are cancelled at a stop as any other.
    const answer = await callControl<ApiAnswer>(paths.socket, "/api", { method: "POST", path: "/api/keys/claude/signin", body: { name: "other" } });
    expect(answer!.status).toBe(201);
    const signin = runtime.execs.map(utility).filter((name) => name.startsWith("household-utility-") && name !== renewing);
    expect(signin.length).toBeGreaterThan(0);
    expect(runtime.lastingExecs.some((exec) => signin.includes(utility(exec)))).toBe(false);
  } finally { await daemon.stop(); }
}, 20_000);

test("an inbox edit through the API while its workspace is paused withdraws nothing queued: the workspace's queue waits for it to run (P5.5)", async () => {
  const { paths, config, runtime, deps } = setup();
  runtime.output = () => READY;
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude", cpus: 2 });
  await connect(config, "work");
  await config.setHouseFeatures("work", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
  const inbox = (name: string) => ({ name, title: name, enabled: true, intervalSeconds: 86400, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce" as const, initial: "new" as const, source: { kind: "rss" as const, url: `https://example.com/${name}/rss`, headers: {} } });
  await config.putInbox("work", inbox("feed"), true);
  await config.putInbox("work", inbox("news"), true);
  await budgetByHand(paths, 1);
  const EVENT = "house-inbox:feed:e1:sibling";
  deps.records.add("work", "sibling", { text: "External inbox event.\n{\"title\":\"queued before\"}", origin: "inbox", ref: EVENT as never });
  const queued = () => deps.messages.unfinished("work", "sibling").filter(({ ref }) => ref === EVENT).map(({ status }) => status);
  const daemon = await startDaemon({ ...deps, inboxPoller: async () => ({ items: [] }) });
  const api = (method: string, path: string, body?: object) => callControl<ApiAnswer>(paths.socket, "/api", { method, path, body });
  try {
    expect(await pausedOf(paths)).toEqual(["work"]);
    // By hand meanwhile: feed paused in its config (its reload would withdraw the event, but the workspace is paused).
    const YAML = await import("yaml");
    const yaml = YAML.parse(await Bun.file(paths.configFile).text());
    yaml.houses.work.inboxes[0].enabled = false;
    await Bun.write(paths.configFile, YAML.stringify(yaml));
    // An unrelated edit of news through the API: feed's queued event is left alone.
    const news = ((await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[]).find(({ inbox: each }) => each.name === "news")!.inbox;
    expect((await api("PUT", "/api/houses/work/inboxes/news", { ...news, title: "News 2" }))!.status).toBe(200);
    expect(queued()).toEqual(["received"]);
    // An edit of feed itself (its title, its config paused by hand): still nothing withdrawn while the workspace is paused.
    const feed = ((await api("GET", "/api/houses/work/inboxes"))!.body as InboxView[]).find(({ inbox: each }) => each.name === "feed")!.inbox;
    expect((await api("PUT", "/api/houses/work/inboxes/feed", { ...feed, title: "Feed 2" }))!.status).toBe(200);
    expect(queued()).toEqual(["received"]);
    // feed resumed again before the workspace runs: its event is still there, delivered once it runs.
    expect((await api("PUT", "/api/houses/work/inboxes/feed/enabled", { enabled: true }))!.status).toBe(200);
    expect(queued()).toEqual(["received"]);
    await budgetByHand(paths, 4);
    await callControl<ReloadReport>(paths.socket, "/reload");
    expect(await pausedOf(paths)).toEqual([]);
    await waitFor(() => runtime.execs.some((exec) => exec.includes("External inbox event.")), 5_000);
  } finally {
    await daemon.stop();
  }
}, 20_000);
