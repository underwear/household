import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import type { StatusReport } from "../../src/app/daemon";
import { exportHousehold } from "../../src/app/export";
import { ChannelRegistry } from "../../src/app/kinds";
import { instanceId } from "../../src/app/pet-plane";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import { TIMING } from "../../src/app/mailbox";
import { basisOf } from "../../src/core/approval-records";
import type { InboundMessage, SenderRef } from "../../src/core/channel";
import { approvalRunFile } from "../../src/infra/approval-store";
import { callControl } from "../../src/infra/control-socket";
import { tempDir, waitFor } from "../helpers";
import { text } from "./fake-channel";
import type { AgentEvent } from "../../src/core/agent-events";
import type { Contributions, HouseholdPlugin, PluginContext } from "../../src/core/plugin";
import { FAKE_HARNESS, FIXTURE, FIXTURE_CONNECTION, fakeHarness, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";
import { cronsOf } from "../cron-rows";

/*
 * The step-3 gate's seed and snapshots (p3-design.md §10), on the B0 fixture (household-fixture.ts, as
 * degradation.test.ts runs it): a workspace with bots A (`sibling`) and B (`other`) on a fake harness and A's
 * sideworker S (`sw-one`); the HTTP channel's switch on, endpoint `homepod` for A whose callers are the owner
 * `http: homepod`; the fixture's Telegram-kind fake channel, where G is a guest; the memories an older release left
 * for A and B (entries, history, an FTS hit); a message queued through the endpoint, A's last place on it, a cron job;
 * a waiting Google change; and an archive (`house export`) made before the gate's start. The channels open as the
 * daemon opens them (the real web chat and the plugins' messengers; core's messengers faked: nothing reaches Telegram).
 */

/**
 * How long a message may take to reach a bot's agent (or its queue) here. Delivery batches for `TIMING.batchMs` (1.2 s)
 * on purpose, and measured locally under load every delivery took 1.2 to 1.33 s (108 of them); a hosted CI
 * runner is several times slower and stalls now and then, which a flat 5 s did not always cover. Polled every 20 ms, so a
 * delivery that comes is seen at once: the margin costs only a run that fails anyway.
 */
const DELIVERED_MS = TIMING.batchMs + 15_000;

/** A database Household v0.20.2 left, with memories for `work/sibling` and `work/other` (memory-daemon.test.ts says how it was made). */
export const FROM_MAIN = join(import.meta.dir, "..", "fixtures", "memory-upgrade", "main-b4417a95.db");
/** A, its sideworker S, and B. */
export const A = FIXTURE.bot, S = FIXTURE.worker, B = "other";
export const VM_A = `household.${FIXTURE.house}.${A}`, VM_S = `household.${FIXTURE.house}.${S}`, VM_B = `household.${FIXTURE.house}.${B}`;
/** The endpoint's path, token, and the owner its callers speak as. */
export const ENDPOINT = "homepod";
export const ENDPOINT_TOKEN = "gate-endpoint-token-0123456789";
/** The guest who writes in the Telegram-kind chat (the owner there is `fake.user.1`). */
export const GUEST = "fake.user.99" as SenderRef;
export const OWNER = "fake.user.1" as SenderRef;
/** The waiting change's id. */
export const APPROVAL = "0b9b0e0c-6b8e-4d7a-9a51-00000000a0a1";
/** A's own place on the endpoint, as last-place records name it. */
export const A_ON_ENDPOINT = `pet:${A}@http-endpoint:${ENDPOINT}`;
/** The text of the message queued through the endpoint before the start. */
export const QUEUED_THROUGH_ENDPOINT = "queued through the endpoint";
/** A's core note, as the older release left it. */
export const CORE_A = "Prefers short answers. Lives in Valencia. Μνήμη: owner speaks Greek too.";

/** The bundled plugins but those named (`[]`: all of them). */
export const bundledBut = (...ids: string[]): BundledPlugin[] => bundledPlugins().filter((plugin) => !ids.includes((plugin.manifest as { household: { id: string } }).household.id));
/**
 * None of the step-3 gate's pilots (the HTTP channel, memory): the bundled plugins without them. Telegram's stays, the
 * fixture's chat being its (a plugin since P4.2).
 */
export const noPilots = (): BundledPlugin[] => bundledBut("http-channel", "memory");

/** What the spied pilots' activations were given and gave: each activation's ctx, in order. */
export interface Spied {
  /** The HTTP channel's: its ctx, and how many requests its endpoints were handed. */
  http: { ctx: PluginContext; takes: number; onMessage: ((message: InboundMessage) => Promise<string | void>)[] }[];
  /** Memory's: its ctx and its contributions as its code gave them (its raw tools and routes). */
  memory: { ctx: PluginContext; contributions: Contributions; rowsAtFirstTools?: number }[];
}

/** What the spy does with an activation's contributions, by the plugin's id (`spiedPlugins`). */
type Spy = (id: string, ctx: PluginContext, contributions: Contributions | undefined) => Contributions | undefined;
/** Where a pilot's local copy finds the spy (its `daemon.ts`, `pilotCopy`): a test's own global, set while it runs. */
const SPY = "householdGateSpy";
/** The spy taken away (after each test). */
export const unspy = () => { delete (globalThis as Record<string, unknown>)[SPY]; };

/**
 * The pilots, their activations spied on (`Spied`), as Household ships them (`bundled`) and as their local copies run
 * (`pilotCopy` asks the spy too); memory's archive of a deleted bot throwing while `archiveFails()` says so (a drain
 * that keeps failing).
 */
export function spiedPlugins(options: { archiveFails?: () => boolean } = {}): { bundled: BundledPlugin[]; spied: Spied } {
  const spied: Spied = { http: [], memory: [] };
  const spy: Spy = (id, ctx, contributions) => {
    if (!contributions) return contributions;
    if (id === "memory") {
      const generation: Spied["memory"][number] = { ctx, contributions };
      spied.memory.push(generation);
      // How many rows A has when its tools are first asked for: a deleted bot's are cleared before that.
      const tools = contributions.tools!;
      contributions.tools = { tools: () => {
        generation.rowsAtFirstTools ??= (ctx.storage!.query("SELECT count(*) AS n FROM pet_memory WHERE house = ? AND pet = ?").get(FIXTURE.house, A) as { n: number }).n;
        return tools.tools();
      } };
      const data = contributions.botData!;
      const archive = data.archive!.bind(data);
      contributions.botData = { ...data, archive: (bot) => { if (options.archiveFails?.()) throw new Error("the archive could not be written"); return archive(bot); } };
    }
    if (id === "http-channel") {
      const generation: Spied["http"][number] = { ctx, takes: 0, onMessage: [] };
      spied.http.push(generation);
      const messenger = contributions.messenger!;
      const patched = new WeakSet<object>();
      const reconcile = messenger.reconcile.bind(messenger);
      contributions.messenger = {
        reconcile: (wanted, reserved) => {
          const opened = reconcile(wanted, reserved);
          for (const result of opened.values()) {
            const channel = (result as { channel?: { take(request: Request): Promise<Response>; start(onMessage: (message: InboundMessage) => Promise<string | void>): void } }).channel;
            if (!channel || patched.has(channel)) continue;
            patched.add(channel);
            const take = channel.take.bind(channel);
            channel.take = (request) => { generation.takes++; return take(request); };
            // What core gave it to pass messages on, as it was given (the host's wrapper, bound to this activation).
            const start = channel.start.bind(channel);
            channel.start = (onMessage) => { generation.onMessage.push(onMessage); start(onMessage); };
          }
          return opened;
        },
      };
    }
    return contributions;
  };
  (globalThis as Record<string, unknown>)[SPY] = spy;
  const bundled = bundledPlugins().map((plugin): BundledPlugin => {
    const id = (plugin.manifest as { household: { id: string } }).household.id;
    return {
      ...plugin,
      load: async () => {
        const module = await plugin.load() as HouseholdPlugin;
        return { ...module, activate: async (ctx: PluginContext) => spy(id, ctx, await module.activate!(ctx)) };
      },
    };
  });
  return { bundled, spied };
}

/** The range of this Household's minor version (`>=0.20.0 <0.21.0`): what a local plugin's manifest says it runs on. */
export function thisMinor(): string {
  const [major, minor] = VERSION.split(".").map(Number) as [number, number];
  return `>=${major}.${minor}.0 <${major}.${minor + 1}.0`;
}

/** Where the pilots are in Household's source. */
const PILOTS = join(import.meta.dir, "..", "..", "src", "plugins");

/**
 * A local copy of the pilot `id` (src/plugins/<id>), as an owner would add it with --override: the same files, its
 * manifest saying which Household it runs on (a local plugin must; a bundled one ships with Household), and its entry
 * a wrapper that hands its activation's contributions to the gate's spy when a test has one (`spiedPlugins`).
 */
export function pilotCopy(id: "http-channel" | "memory"): string {
  const root = join(tempDir(), id);
  cpSync(join(PILOTS, id), root, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(root, "package.json"), JSON.stringify({ ...manifest, engines: { household: thisMinor() } }, null, 2));
  renameSync(join(root, "daemon.ts"), join(root, "pilot.ts"));
  writeFileSync(join(root, "daemon.ts"), [
    "// The pilot's own entry (pilot.ts), its activation handed to the step-3 gate's spy when a test has one.",
    'import * as pilot from "./pilot.ts";',
    "export const describe = pilot.describe;",
    "export const migrations = pilot.migrations;",
    "export async function activate(ctx) {",
    "  const given = await pilot.activate(ctx);",
    `  const spy = globalThis.${SPY};`,
    `  return typeof spy === "function" ? spy(${JSON.stringify(id)}, ctx, given) : given;`,
    "}",
    "",
  ].join("\n"));
  return root;
}

/** A local plugin's folder (`daemon.ts` its entry, `files` more of it), as `house plugin add` is given it. */
export function localPlugin(id: string, daemon: string, household: Record<string, unknown> = {}, files: Record<string, string> = {}): string {
  const root = join(tempDir(), id);
  const manifest = { name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: thisMinor() }, household: { id, label: id, description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: [], ...household } };
  for (const [path, words] of Object.entries({ "package.json": JSON.stringify(manifest), "daemon.ts": daemon, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), words);
  }
  return root;
}

/** A bundled fixture plugin (a registry entry: its manifest, its module). */
export const fixturePlugin = (id: string, module: Record<string, unknown>, household: Record<string, unknown> = {}): BundledPlugin => ({
  manifest: { name: `household-plugin-${id}`, version: "1.0.0", type: "module", household: { id, label: `Fixture ${id}`, description: "A fixture.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: [], ...household } },
  load: async () => module,
});

/** A port nothing listens on now. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * A port for the fixture's endpoint that no `listen(0)` can be handed: free now, and below every system's ephemeral range
 * (Linux 32768+, macOS 49152+) and Household's gateway range (20000–32000). A port probed with `freePort` is released
 * before the daemon starts, and on Linux the daemon's own servers on port 0 (the web admin, the agent API) were sometimes
 * given that very port first: the endpoint could not listen, and the web admin answered its POST with 403 (CI, ubuntu).
 */
export function quietPort(): number {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = 10_000 + Math.floor(Math.random() * 10_000);
    try { Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true); return port; } catch { /* taken: another */ }
  }
  throw new Error("no free port below the ephemeral range for the fixture's endpoint");
}

export type Gate = Awaited<ReturnType<typeof gateFixture>>;
/** Where the pilots come from: Household's own (bundled), or local copies of them added with --override. */
export type Source = "bundled" | "local";

/**
 * The seeded fixture, its daemon stopped: `start()` starts it (every bot ready); the helpers below reach it as a bot,
 * the owner, the endpoint's caller and the chat's guest would.
 */
export async function gateFixture(options: { source?: Source; houseSkills?: true } = {}) {
  const registry = new ChannelRegistry();
  // `houseSkills`: the workspaces' shared skills as the daemon has them, so a VM whose harness has a skills directory
  // mounts the skills folder (the step-5 gate's guest-skills rows).
  const f = await householdFixture({ database: FROM_MAIN, channels: registry, gatewayPorts: true, ...(options.houseSkills ? { houseSkills: true as const } : {}) });
  const port = quietPort();
  // Never one a listen(0) of the daemon's could be handed before the endpoint listens (`quietPort`).
  if (port >= 20_000) throw new Error(`the fixture's endpoint port ${port} is one the daemon's own servers could be given`);
  // Its harness says what its agent does as the test tells it (`answer`): a prompt taken, a turn finished.
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), translate: (payload) => (payload as { events?: AgentEvent[] }).events ?? [] });
  await f.config.addPet(FIXTURE.house, B, { title: "Other", agent: "fake-harness", key: "fake" });
  // The endpoint, its owner and its workspace's switch, as `house endpoint add … --owner` writes them (its kind is the
  // plugin's: known to the config only once the plugin has described it, so written as YAML here, a comment kept).
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  doc.setIn(["houses", FIXTURE.house, "features", "httpChannels"], true);
  doc.setIn(["houses", FIXTURE.house, "people", "owners", "http"], doc.createNode([ENDPOINT]));
  const endpoint = doc.createNode({ kind: "http-endpoint", chat: ENDPOINT, token: ENDPOINT_TOKEN, port, bindAddress: "127.0.0.1", authHeader: "Authorization", waitSeconds: 20, replyText: "Got it.", pets: [A] });
  endpoint.commentBefore = " the HomePod's shortcut";
  doc.addIn(["houses", FIXTURE.house, "channels"], endpoint);
  writeFileSync(f.paths.configFile, doc.toString());

  // A first run, A not ready: a request through the endpoint leaves its message queued for A, the endpoint A's last
  // place. Stopped, then a Google change left waiting (on the run the start wrote), and the archive made.
  f.runtime.output = (vm) => (vm === VM_A ? "" : "READY");
  let daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === B), 10_000);
    // The endpoint listens (the plugin's messenger opened it at the first reload).
    expect(await fetch(`http://127.0.0.1:${port}/`, { method: "POST" }).then((answer) => answer.status, () => 0)).toBe(401);
    // A caller that hangs up soon: its message stays queued for A, which is not ready.
    await post(port, QUEUED_THROUGH_ENDPOINT, ENDPOINT_TOKEN, AbortSignal.timeout(300));
    await waitFor(() => queued(f, A).some((each) => each.text.includes(QUEUED_THROUGH_ENDPOINT)), DELIVERED_MS);
    // The pilots as local copies: Household's own turned off (an id that is on is never added over), the copies added
    // with --override (`house plugin add`, over the control socket) and on; they replace Household's own from the next
    // start.
    if (options.source === "local") {
      for (const id of ["http-channel", "memory"] as const) {
        expect((await f.api("POST", `/api/plugins/${id}/disable`, {}))!.status).toBe(200);
        const preview = (await f.api("POST", "/api/plugins", { folder: pilotCopy(id), override: true }))!;
        expect([preview.status, preview.body]).toEqual([200, expect.anything()]);
        const { nonce, digest } = (preview.body as { preview: { nonce: string; digest: string } }).preview;
        expect((await f.api("POST", "/api/plugins", { nonce, confirm: digest }))!.status).toBe(200);
        await f.config.setPlugin(id, { enabled: true });
      }
    }
  } finally {
    await daemon.stop();
  }
  const run = readFileSync(approvalRunFile(f.paths.stateDir), "utf8").trim();
  // A's last place: its own on the endpoint (where it last answered a request).
  f.read((store) => store.set(`chat.last-place.${FIXTURE.house}/${A}`, A_ON_ENDPOINT));
  f.read((store) => {
    const now = Date.now();
    const content = { calendarId: "primary", summary: "Lunch", start: { date: "2026-03-01" }, end: { date: "2026-03-02" }, sendUpdates: "none" };
    const incarnation = store.incarnations.current(FIXTURE.house, A)!.id;
    const basis = basisOf({ provider: "connector:google", operation: "calendar.events.insert", operationVersion: 1, house: FIXTURE.house, agent: A, incarnation, connection: FIXTURE_CONNECTION, accountId: "fixture-subject", account: "owner@example.com", preview: { kind: "change", where: "Google Calendar", action: "Create an event", shown: [] }, content, blobs: [] });
    store.approvals.insert({
      id: APPROVAL, provider: "connector:google", operation: "calendar.events.insert", operationVersion: 1, house: FIXTURE.house, agent: A, incarnation, connection: FIXTURE_CONNECTION,
      accountId: "fixture-subject", account: "owner@example.com", policy: "approval", durable: true, keyNamespace: "writes", idempotencyKey: "gate-key", requestHash: "gate-hash",
      params: content, basis, fingerprint: createHash("sha256").update(basis).digest("hex"), state: "pending", cards: [], run, createdAt: now, updatedAt: now, expiresAt: now + 3_600_000, data: { label: "Google" },
    });
  });
  // The fixture's VMs are its test instance's: an export copies them as this state dir's own.
  const archive = await exported(f, "before-the-start.tar.gz");
  f.runtime.output = () => "READY";

  const startFixture = f.start;
  // The fixture itself, with more: its getters (the running daemon's gateway, its channel) stay live.
  const gate = Object.assign(f, {
    port, archive,
    /** The kinds, platforms and their checks the daemon knows now (core's and the plugins' on), as the config reads them. */
    registry,
    /** Starts the daemon, every bot ready once its VM is there; waits for A, B and S to have their tokens. */
    start: async (extra: Parameters<HouseholdFixture["start"]>[0] = {}) => {
      daemon = await startFixture(extra);
      // A check after the start that fails stops the daemon it started (its sockets and timers never outlive the row).
      return await stoppedOnFailure(daemon, async () => {
        if (options.source === "local" && !extra.plugins?.loader) {
          const sources = Object.fromEntries((((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; source: string; override?: true }[] }).plugins).map(({ id, source, override }) => [id, `${source}${override ? " (override)" : ""}`]));
          expect(sources).toMatchObject({ "http-channel": "local (override)", memory: "local (override)" });
        }
        await waitFor(() => [A, B, S].every((pet) => f.gateway.policy.tokens.some((entry) => entry.pet === pet)), 10_000);
      });
    },
    /**
     * The context blocks `pet` would be sent with its next message now, as the running daemon makes them (a block only
     * goes again when it changes, so what an agent was last given proves nothing of what it would get).
     */
    context: (pet: string) => daemon.context(FIXTURE.house, pet),
    /** Whether `pet` would be sent memory's block now. */
    hasMemoryBlock: (pet: string) => daemon.context(FIXTURE.house, pet).includes("<household-memory>"),
    /** The database's file. */
    database: fixtureDatabase(f.paths.stateDir),
    /** A request to the endpoint: its status and text, or the error a closed port gives. */
    post: (words: string, token = ENDPOINT_TOKEN, signal?: AbortSignal) => post(port, words, token, signal),
    /** Whether the endpoint's port takes connections now. */
    listening: () => fetch(`http://127.0.0.1:${port}/`, { method: "POST" }).then(() => true, () => false),
    /** The names of `pet`'s memory tools, as it lists them. */
    memoryTools: async (pet: string) => (((await f.mcp(pet, { method: "tools/list" })).result?.tools ?? []) as { name: string }[]).map((each) => each.name).filter((name) => name.startsWith("memory_")),
    /** A tool call as `pet`: its answer's JSON, or the error's words. */
    call: async (pet: string, name: string, args: Record<string, unknown>) => {
      const answer = await f.mcp(pet, { method: "tools/call", params: { name, arguments: args } });
      if (answer.error) return { error: answer.error.message };
      const words = answer.result?.content?.[0]?.text ?? "";
      if (answer.result?.isError) return { error: words };
      try { return JSON.parse(words); } catch { return words; }
    },
    /** What went to `vm`'s agent (each `fake-send`), in order. */
    sentTo: (vm: string) => f.runtime.execs.filter((exec) => exec.startsWith(`${vm}: fake-send `)),
    /** What `pet`'s agent says it does (the agent API's `/events`, as the relay posts them). */
    events: async (pet: string, events: AgentEvent[]) => {
      const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
      const token = f.gateway.policy.tokens.find((entry) => entry.house === FIXTURE.house && entry.pet === pet);
      const headers = { "x-household-secret": secret, "x-household-house": FIXTURE.house, "x-household-pet": pet, ...(token?.placement === undefined ? {} : { "x-household-placement": token.placement }), ...(token ? { "x-household-generation": token.sha256 } : {}), "content-type": "application/json" };
      const answer = await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify({ events }) });
      if (!answer.ok) throw new Error(`events answered ${answer.status}`);
    },
    /**
     * `pet` answers what it was last given that has `words` in it, as an agent does: the prompt taken, its reply in the
     * place the message came from (`reply`), the turn over. Resolves to what `reply` answered.
     */
    answer: async (pet: string, words: string, reply: string) => {
      const vm = `household.${FIXTURE.house}.${pet}`;
      await waitFor(() => gate.sentTo(vm).some((exec) => exec.includes(words)), DELIVERED_MS);
      const typed = gate.sentTo(vm).findLast((exec) => exec.includes(words))!.slice(`${vm}: fake-send `.length);
      await gate.events(pet, [{ kind: "prompt-accepted", text: typed, turn: words }]);
      const place = /"place":\{"id":"([^"]+)"/.exec(typed.slice(typed.lastIndexOf("<household-message")))?.[1];
      const said = await gate.call(pet, "reply", { text: reply, ...(place ? { place } : {}) });
      await gate.events(pet, [{ kind: "turn-finished", text: reply, turn: words }]);
      return said;
    },
    /** The plugins as the API lists them: id → state (and why, when not working). */
    // The step-3 gate's plugins (the pilots and the test's own), not the bundled messengers moved in step 4 (Telegram's:
    // the fixture's chat is its, on throughout; Slack's, on and idle), nor the connectors moved in step 4 (Google's, the
    // Slack connector's and Microsoft To Do's: on throughout, unused here), nor HTTP previews (a plugin since P5.10, its
    // rows in its own tests), nor Scheduled tasks (P5.4: on throughout), nor Claude Code and Codex (harness plugins since
    // P6.6 and P6.7: on throughout), nor ChatGPT sign-in (P6.9: on throughout).
    plugins: async () => Object.fromEntries((((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins).filter(({ id }) => id !== "telegram" && id !== "slack" && id !== "google" && id !== "slack-connector" && id !== "microsoft" && id !== "github-app" && id !== "preview" && id !== "cron" && id !== "inbox" && id !== "mail" && id !== "claude-code" && id !== "claude-signin" && id !== "codex" && id !== "codex-chatgpt").map(({ id, state, reason }) => [id, reason ? `${state}: ${reason}` : state])),
    status: async () => (await callControl<StatusReport>(f.paths.socket, "/status"))!,
    /** The owner writes to `pet` in the web chat: resolves once it is kept, to its record's id. */
    webWrite: async (pet: string, words: string) => {
      const page = (await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${pet}/chat`))!.body as { incarnation: string | null };
      const sent = (await f.api("POST", `/api/houses/${FIXTURE.house}/pets/${pet}/chat/messages`, { text: words, incarnation: page.incarnation }))!;
      return sent;
    },
    /** What `pet`'s web chat shows: each entry's kind and words. */
    webEntries: async (pet: string) => (((await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${pet}/chat/messages`))!.body as { entries?: { text?: string; from?: { kind: string } }[] }).entries ?? []),
    /** Someone writes in the Telegram-kind chat; resolves once the message is kept, to the trust its header has. */
    sayInChat: async (from: SenderRef, words: string) => {
      await f.channel!.say(text(words, { from: { ref: from, name: from === GUEST ? "Guest" : "Oleg" } }));
      await waitFor(() => trustOf(f, words) !== undefined, DELIVERED_MS);
      return trustOf(f, words);
    },
    /** The trust the header of the message with `words` has, once it is kept. */
    trustOf: (words: string) => trustOf(f, words),
  });
  return gate;
}

/**
 * `daemon`, once `ready` (what a start waits for after the daemon runs) has passed; when it fails, the daemon is stopped
 * first and the failure thrown, with the stop's own failure beside it should stopping fail too.
 */
export async function stoppedOnFailure<T extends { stop(): Promise<void> }>(daemon: T, ready: () => Promise<void>): Promise<T> {
  try {
    await ready();
    return daemon;
  } catch (error) {
    try { await daemon.stop(); } catch (stopping) { throw new AggregateError([error, stopping], "the start's checks failed, and stopping the daemon failed too"); }
    throw error;
  }
}

/** `house export` with the daemon stopped, into a new file named `name`: its path. */
export async function exported(f: HouseholdFixture, name: string): Promise<string> {
  // The fixture's VMs are its test instance's: an export copies them as this state dir's own (as they were after).
  const labels = new Map([...f.runtime.containers].map(([vm, info]) => [vm, info.labels]));
  for (const info of f.runtime.containers.values()) info.labels = { ...info.labels, "household.owner": instanceId(f.paths.stateDir) };
  const file = join(tempDir(), name);
  try { await exportHousehold({ paths: f.paths, runtime: f.runtime, log: () => {} }, file); } finally {
    for (const [vm, info] of f.runtime.containers) info.labels = labels.get(vm) ?? info.labels;
  }
  return file;
}

/** A request to the endpoint on `port`. */
async function post(port: number, words: string, token: string, signal?: AbortSignal): Promise<{ status: number; text: string } | { refused: string }> {
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/${ENDPOINT}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" }, body: words, ...(signal ? { signal } : {}) });
    return { status: answer.status, text: await answer.text() };
  } catch (error) {
    return { refused: (error as Error).name };
  }
}

/** `pet`'s messages not answered or failed yet. */
export const queued = (f: HouseholdFixture, pet: string) => f.read((store) => store.unfinished(FIXTURE.house, pet).map(({ text: words, status }) => ({ text: words, status })));

/** The trust the header of the latest message with `words` has (undefined: none kept yet). */
function trustOf(f: HouseholdFixture, words: string): string | undefined {
  const db = new Database(fixtureDatabase(f.paths.stateDir), { readonly: true });
  try {
    const rows = db.query("SELECT meta FROM messages WHERE text LIKE ? ORDER BY id DESC LIMIT 1").all(`%${words}%`) as { meta: string | null }[];
    if (!rows[0]?.meta) return undefined;
    return (JSON.parse(rows[0].meta) as { from?: { trust?: string } }).from?.trust;
  } finally { db.close(); }
}

/** What memory's tables hold: every row, every version, the search index's hits, and the owners' versions. */
export function memorySnapshot(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const search = (words: string) => (db.query("SELECT m.house, m.pet, m.key FROM pet_memory m WHERE m.id IN (SELECT rowid FROM pet_memory_search WHERE pet_memory_search MATCH ?) ORDER BY m.house, m.pet, m.key").all(words) as { house: string; pet: string; key: string }[]).map((row) => `${row.house}/${row.pet}/${row.key}`);
    return {
      rows: db.query("SELECT house, pet, key, value, revision, updated, actor FROM pet_memory ORDER BY id").all(),
      versions: db.query("SELECT house, pet, key, value, revision, updated, actor FROM pet_memory_history ORDER BY house, pet, key, revision").all(),
      searches: { deploy: search('"deploy"*'), greek: search('"μνήμη"*') },
      owners: db.query("SELECT owner, version FROM owner_versions ORDER BY owner").all(),
    };
  } finally { db.close(); }
}

/** household.yaml as written, its plugins' section left out (what turning a plugin on or off writes): values and comments. */
export function configSnapshot(f: HouseholdFixture): string {
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  doc.delete("plugins");
  return doc.toString();
}

/**
 * What the gate compares after each scenario (p3-design.md §10, snapshots): household.yaml (values and comments, its
 * plugins' section apart); memory's rows and the owners' versions; every message kept (none lost), the cron jobs, the
 * last places, the approvals; the gateway's rules and the bots it admits, and the grants.
 */
export function snapshot(f: Gate) {
  return {
    config: configSnapshot(f),
    memory: memorySnapshot(f.database),
    ...f.read((store) => ({
      crons: [A, B].flatMap((pet) => cronsOf(store).view(FIXTURE.house, pet).jobs.map(({ name, cron }) => `${pet} ${name} ${cron}`)),
      grants: store.get("network.temporary-grants.v1") ?? null,
    })),
    ...rows(f.database),
    gateway: { rules: f.gateway.policy.rules, admitted: f.gateway.policy.tokens.map(({ house, pet }) => `${house}/${pet}`).sort() },
  };
}

/** Every message kept (none lost), the last places, the approvals: read on a connection of its own. */
function rows(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const all = <T>(sql: string) => db.query(sql).all() as T[];
    return {
      messages: all<{ id: number; pet: string; text: string }>("SELECT id, pet, text FROM messages ORDER BY id"),
      lastPlaces: all<{ key: string; value: string }>("SELECT key, value FROM state WHERE key LIKE 'chat.last-place.%' ORDER BY key"),
      approvals: all<{ id: string; state: string }>("SELECT id, state FROM approvals ORDER BY id"),
    };
  } finally { db.close(); }
}

/** The gate's daemon started with both pilots on, what the seed queued answered: the snapshot then. */
export async function baseline(g: Gate, extra: Parameters<Gate["start"]>[0] = {}) {
  const daemon = await g.start(extra);
  await g.answer(A, "queued before the start", "Done.");
  await g.answer(A, QUEUED_THROUGH_ENDPOINT, "Done too.");
  expect(await g.plugins()).toMatchObject({ "http-channel": "active", memory: "active" });
  // (What `live` says with both pilots on is `LIVE`: each row asserts it, or what it changed, at its end.)
  return { daemon, before: snapshot(g) };
}

/** The snapshot now is `before`'s: every message `before` had still kept (more may have come). */
export function unchanged(g: Gate, before: ReturnType<typeof snapshot>) {
  const now = snapshot(g);
  expect(now.messages.slice(0, before.messages.length)).toEqual(before.messages);
  expect({ ...now, messages: [] }).toEqual({ ...before, messages: [] });
}

/** Why the endpoint is not open, as the admin shows it (null: it is). */
export const endpointProblem = async (g: Gate) => (((await g.api("GET", `/api/houses/${FIXTURE.house}`))!.body as { channels: { kind: string; problem: string | null }[] }).channels.find((channel) => channel.kind === "http-endpoint"))?.problem ?? null;

/** The words `vm`'s agent was last given with `words` in them. */
export const given = (g: Gate, vm: string, words: string) => g.sentTo(vm).findLast((exec) => exec.includes(words));

/** The owners that resolve to trust and the ports that listen (`live`). */
export interface Live { trust: Record<string, string | undefined>; ports: { web: boolean; agent: boolean; proxy: boolean; relay: boolean; endpoint: boolean; plugins: string[] } }

/** What `live` says with both pilots on: both owners trusted through their channels, every port listening, the HTTP channel's. */
export const LIVE = {
  trust: { "telegram 1 via the Telegram-kind chat": "owner", "http homepod via the endpoint": "owner" },
  ports: { web: true, agent: true, proxy: true, relay: true, endpoint: true, plugins: [expect.stringMatching(/^http-channel \d+$/)] },
};

/** `LIVE` with the HTTP channel off: no endpoint to trust through, nothing of it listening. */
export const LIVE_HTTP_OFF = { trust: { "telegram 1 via the Telegram-kind chat": "owner" }, ports: { ...LIVE.ports, endpoint: false, plugins: [] } };

/** Whether something takes connections on `port` on loopback now. */
const takes = (port: number) => new Promise<boolean>((resolve) => {
  const socket = createConnection({ host: "127.0.0.1", port }, () => { socket.destroy(); resolve(true); });
  socket.on("error", () => resolve(false));
});

/**
 * What the gate compares besides `snapshot` (p3-design.md §10): the owners that resolve to trust, each configured
 * owner through each open channel of its platform (A answering each probe, so nothing waits on it), and the ports that
 * listen: Household's own (web UI, agent API, the gateway's proxy and relay), the plugins', the endpoint's. Its probes
 * move A's last place: take it before `snapshot`, or after the last comparison of it.
 */
export async function live(g: Gate): Promise<Live> {
  const trust: Record<string, string | undefined> = {};
  const probe = `trust probe ${Date.now()}`;
  trust["telegram 1 via the Telegram-kind chat"] = await g.sayInChat(OWNER, `${probe}, the owner`);
  await g.answer(A, `${probe}, the owner`, "Seen.");
  if (await g.listening()) {
    const asked = g.post(`${probe}, the HomePod`);
    await g.answer(A, `${probe}, the HomePod`, "Heard.");
    expect(await asked).toEqual({ status: 200, text: "Heard." });
    trust["http homepod via the endpoint"] = g.trustOf(`${probe}, the HomePod`);
  }
  const status = await g.status();
  const web = Number(new URL((status.web as { url: string }).url).port);
  const agent = Number(new URL(g.gateway.policy.agentApi!).port);
  const plugins = (((await g.api("GET", "/api/plugins"))!.body as { plugins: { id: string; ports: number[] }[] }).plugins).filter(({ ports }) => ports.length).map(({ id, ports }) => `${id} ${ports.join(" ")}`);
  return {
    trust,
    ports: { web: await takes(web), agent: await takes(agent), proxy: await takes(g.gateway.proxyPort), relay: await takes(g.gateway.relayPort), endpoint: await takes(g.port), plugins },
  };
}
