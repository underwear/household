import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StatusReport } from "../../src/app/daemon";
import { credentialRoot } from "../../src/app/credential-sources";
import { keySecret } from "../../src/app/gateway";
import type { AgentEvent } from "../../src/core/agent-events";
import type { HouseholdPlugin, PluginContext } from "../../src/core/plugin";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { basisOf } from "../../src/core/approval-records";
import { approvalRunFile } from "../../src/infra/approval-store";
import { callControl } from "../../src/infra/control-socket";
import { scheduleNext } from "../../src/infra/schedule";
import { credentialsFile, EXCHANGE, parseStatus, READ_BACK, RENEW_STATUS, VERIFY, type ClaudeCredentials } from "../../src/plugins/claude-signin/facts";
import { tempDir, waitFor } from "../helpers";
import { ensureCertificates } from "../../src/infra/certificates";
import { credentials, FACTS, ORG, profileAnswer, seedLegacyPair, statusJson } from "../plugins/claude-signin-kit";
import { storeText } from "../plugins/codex-chatgpt-kit";
import { codexSubscription } from "./codex-source";
import { fakeCodexUtility } from "./codex-utility-fake";
import { FIXTURE, FIXTURE_CONNECTION, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";
import { configSnapshot, exported, stoppedOnFailure } from "./plugins-gate-fixture";
import { TIMING } from "../../src/app/mailbox";

/*
 * The step-6 gate's seed (p6-design.md §9), on the step-1 degradation fixture (household-fixture.ts: workspace `work`,
 * its bot with a Telegram-kind chat, a Google connection bound to it, its last place, a message queued for it, a cron job
 * and a sideworker), every bot on a harness Household ships as a plugin:
 * - A (`sibling`, the fixture's bot) on Claude Code (`claude-code-tmux`) with a Claude sign-in key `claude` whose pair is
 *   in `claude-auth/claude/` as v0.26 wrote it (due for renewal when the seed says so, else hours from it); its
 *   sideworker S (`sw-one`); a pending approval of A (a Google change), A's Google binding and last place, a message
 *   queued for A (the fixture's own was answered in the seed's run);
 * - B (`coder`) on Codex (`codex-app-server`) with a ChatGPT sign-in key `chatgpt` whose store is in
 *   `codex-auth/chatgpt/auth.json` as Codex writes it; the workspace's scouts run on B's harness and key, so a scout run
 *   R (`scoutRun`) is B's; a message queued for B (B has no channel of its own: its last place is its web chat's, which
 *   needs no record);
 * - C (`keeper`) on Claude Code with the fixture's API key `fake`, a cron job of C and a message queued for it;
 * - a workspace secret (a value Household swaps in at the gateway, never in a VM);
 * - an archive (`house export`) made after the seed's run, with Household stopped.
 *
 * Fakes: a runtime whose Claude Code VMs show its screen (the input box, a paste and Enter typed into it, `typed`), whose
 * Codex VMs answer its bridge (ready, idle, a send acknowledged), and whose utility VMs play Claude Code's renewal (the
 * pinned exchange, read-back and status; `claude`) and Codex's (`codex`, codex-utility-fake.ts); nothing reaches a
 * provider. The seed's daemon ran once with every bundled plugin on (incarnations stamped, VMs made), then stopped.
 */

export const W = FIXTURE.house;
export const A = FIXTURE.bot, S = FIXTURE.worker, B = "coder", C = "keeper";
export const VM = (pet: string) => `household.${W}.${pet}`;
export const CLAUDE_KEY = "claude", CHATGPT_KEY = "chatgpt", API_KEY = "fake";
export const CODEX_ACCOUNT = "own-account";
export const CLAUDE_MARKER = `${FACTS.marker.prefix}${ORG}`;
export const CHATGPT_MARKER = `codex-chatgpt:${CODEX_ACCOUNT}`;
/** The fixture's API key's value (household-fixture.ts writes it). */
export const API_VALUE = "sk-ant-api03-fixture-key";
/** The workspace secret's name and value. */
export const SECRET = { name: "github", value: "ghp_gateSecretValue0123456789abcdefABCDEF" } as const;
/** The pending approval of A. */
export const APPROVAL = "0b9b0e0c-6b8e-4d7a-9a51-00000000a6a6";
/** What a message may take to reach a bot (delivery batches on purpose; as the earlier gates' `DELIVERED`). */
export const DELIVERED = TIMING.batchMs + 15_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RULE = "─".repeat(40);
/** Claude Code's screen with its input box holding `typed`. */
const claudeScreen = (typed = "") => `${RULE}\n❯\u00a0${typed}\n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`;
/** What Codex's bridge answers its status and send: ready, idle, no dialog, the input taken. */
const CODEX_BRIDGE = JSON.stringify({ ready: true, busy: false, dialog: false, sent: true });

/** What the fake Claude Code in a utility VM answers, and saw. */
export interface ClaudeUtility {
  /** The status Claude Code prints (`claude auth status`), or none (a failure). */
  status: () => string | undefined;
  /** The pair a renewal leaves (its rotated tokens). */
  renewed: () => ClaudeCredentials;
  /** Each renewal exchange, once the provider has rotated, holds until this resolves (the VM's write of the new pair lags). */
  gate?: () => Promise<void>;
  /** The pairs the provider rotated to, in turn. */
  rotated: ClaudeCredentials[];
  /** The pair each refresh token handed in was rotated to, by that refresh token. */
  rotations: Map<string, ClaudeCredentials>;
  /** The refresh tokens handed in, in turn (each exchange's stdin's first line). */
  exchanged: string[];
  /** The refresh tokens the fake provider has retired: an exchange spends the one it was given (rotation). */
  dead: Set<string>;
  inExchange: number;
}

/**
 * The seed (above), its daemon stopped. `due`: A's Claude token is due for renewal at the next start (within the
 * keeper's 90 minutes), else 8 hours away.
 */
export async function p6Gate(options: { due?: boolean } = {}) {
  const provider = await fakeProvider();
  const f = await householdFixture({ upstream: provider.upstream });
  const now = Date.now();
  const configDir = dirname(f.paths.configFile);
  // A on Claude Code with its sign-in, as v0.26 left the pair.
  let claudePair = credentials(now + 8 * HOUR, { refreshTokenExpiresAt: now + 20 * DAY, subscriptionType: "max" });
  seedLegacyPair(configDir, CLAUDE_KEY, claudePair);
  await f.config.addKey(CLAUDE_KEY, { provider: "anthropic", value: CLAUDE_MARKER, note: "Claude sign-in" });
  await f.config.updatePet(W, A, { agent: "claude-code-tmux", key: CLAUDE_KEY });
  // B on Codex with its ChatGPT sign-in, as Codex wrote the store: not due for days.
  const codexHome = join(credentialRoot(f.paths.configFile, codexSubscription), CHATGPT_KEY);
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const codexStore = storeText({ expiresAt: now + 10 * DAY, issuedAt: now - DAY, lastRefreshAt: now - HOUR, account: CODEX_ACCOUNT, refresh: "refresh-first" });
  writeFileSync(join(codexHome, "auth.json"), codexStore, { mode: 0o600 });
  await f.config.addKey(CHATGPT_KEY, { provider: "openai", value: CHATGPT_MARKER });
  await f.config.addPet(W, B, { title: "Coder", agent: "codex-app-server", key: CHATGPT_KEY });
  // Scouts on B's harness and key: a scout run is B's (R).
  await f.config.setScoutAgent(W, { agent: "codex-app-server", key: CHATGPT_KEY });
  // Room for a scout run beside the four bots.
  await f.config.setWorkspaceResources(W, { cpus: 16, memoryMiB: 16_384 });
  // C on Claude Code with an API key.
  await f.config.addPet(W, C, { title: "Keeper", agent: "claude-code-tmux", key: API_KEY });
  // (Workspace secrets need the config's migrations, as a start applies them.)
  await f.config.migrate();
  await f.config.addSecret(W, SECRET.name, { value: SECRET.value, hosts: ["api.github.com"], env: "GITHUB_TOKEN" });

  const claude: ClaudeUtility = {
    status: () => statusJson({ orgId: ORG }),
    renewed: () => credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * DAY }),
    exchanged: [], rotated: [], rotations: new Map(), dead: new Set(), inExchange: 0,
  };
  /** What was pasted and submitted into each Claude Code VM's input box, in order. */
  const typed: { vm: string; text: string }[] = [];
  fakeVms(f, claude, typed);
  /** What holds each Codex renewal exchange (a row sets `gate`), none unless set. */
  const codexHold: { gate?: () => Promise<void> } = {};
  const codex = fakeCodexUtility(f.runtime, { gate: () => codexHold.gate?.() ?? Promise.resolve() });

  // The seed's run: every bundled plugin on, A, B, C and S placed and their tokens given; then stopped.
  let daemon = await f.start();
  try {
    await waitFor(() => [A, B, C, S].every((pet) => f.gateway.policy.tokens.some((entry) => entry.pet === pet)), 15_000);
    await waitFor(() => gatewayToken(f, CLAUDE_KEY) !== "" && gatewayToken(f, CHATGPT_KEY) !== "", 10_000);
    // The message the fixture queued for A reaches it, and its turn ends (a stop mid-typing would leave it stuck).
    await waitFor(() => typed.some((each) => each.vm === VM(A) && each.text.includes("queued before the start")), DELIVERED);
    await events(f, A, [{ kind: "prompt-accepted", text: typed.find((each) => each.vm === VM(A))!.text, turn: "seed" }]);
    await events(f, A, [{ kind: "turn-finished", text: "Done.", turn: "seed" }]);
    await waitFor(() => f.read((store) => store.unfinished(W, A).every((each) => each.status === "delivered")), 10_000);
  } finally {
    await daemon.stop();
  }
  // What the run left: the cron job of C, a message queued for each of A, B and C, A's pending Google change.
  const run = readFileSync(approvalRunFile(f.paths.stateDir), "utf8").trim();
  const created = new Date().toISOString();
  f.read((store) => {
    (store as unknown as { db: Database }).db.run("INSERT INTO cron_jobs (id,house,pet,name,body,at,cron,localAt,revision,state,created,updated) VALUES (?,?,?,?,?,?,?,NULL,1,'scheduled',?,?)",
      [`gate-p6-${Date.now()}`, W, C, "Evening check", "Check the house.", scheduleNext("0 21 * * *", "UTC", Date.now()), "0 21 * * *", created, created]);
    store.add(W, A, { origin: "cli", text: "queued for A" });
    store.add(W, B, { origin: "cli", text: "queued for B" });
    store.add(W, C, { origin: "cli", text: "queued for C" });
    const at = Date.now();
    const content = { calendarId: "primary", summary: "Lunch", start: { date: "2026-03-01" }, end: { date: "2026-03-02" }, sendUpdates: "none" };
    const incarnation = store.incarnations.current(W, A)!.id;
    const basis = basisOf({ provider: "connector:google", operation: "calendar.events.insert", operationVersion: 1, house: W, agent: A, incarnation, connection: FIXTURE_CONNECTION, accountId: "fixture-subject", account: "owner@example.com", preview: { kind: "change", where: "Google Calendar", action: "Create an event", shown: [] }, content, blobs: [] });
    store.approvals.insert({
      id: APPROVAL, provider: "connector:google", operation: "calendar.events.insert", operationVersion: 1, house: W, agent: A, incarnation, connection: FIXTURE_CONNECTION,
      accountId: "fixture-subject", account: "owner@example.com", policy: "approval", durable: true, keyNamespace: "writes", idempotencyKey: "gate-p6-key", requestHash: "gate-p6-hash",
      params: content, basis, fingerprint: createHash("sha256").update(basis).digest("hex"), state: "pending", cards: [], run, createdAt: at, updatedAt: at, expiresAt: at + HOUR, data: { label: "Google" },
    });
  });
  const archive = await exported(f, "before-the-gate.tar.gz");
  // Due: A's pair as v0.26 left it an hour before its access token ends (within the keeper's 90 minutes), so the first
  // start renews it (after its first look).
  if (options.due) {
    claudePair = credentials(Date.now() + HOUR, { refreshTokenExpiresAt: Date.now() + 20 * DAY, subscriptionType: "max" });
    seedLegacyPair(configDir, CLAUDE_KEY, claudePair);
  }
  const startFixture = f.start;
  const gate = Object.assign(f, {
    claude, codex, codexHold, typed, archive, claudePair, codexStore, configDir, codexHome, provider,
    /**
     * A request as `pet`'s agent makes it from its VM: through the gateway's proxy with its token, to `url` with its
     * harness's placeholder in `header` (Anthropic's Bearer for a Claude sign-in or setup token): status and text.
     */
    asBot: async (pet: string, url: string, headers: Record<string, string>) => {
      const token = f.tokens.tokenFor({ house: W, pet });
      const proxy = f.gateway.proxyUrl.replace("http://", `http://household:${token}@`);
      const ca = readFileSync(join(f.paths.tlsDir, "ca.crt"), "utf8");
      const answer = await fetch(url, { method: "POST", proxy, headers, body: "{}", tls: { ca }, keepalive: false });
      return { status: answer.status, text: await answer.text() };
    },
    /** `pet`'s VM's environment as launched (its placeholders). */
    envOf: (pet: string) => f.runtime.containers.get(VM(pet))?.env ?? {},
    database: fixtureDatabase(f.paths.stateDir),
    /** Starts the daemon; waits for the bots `ready` names (A, B, C and S unless told) to have their tokens. */
    start: async (extra: Parameters<HouseholdFixture["start"]>[0] = {}, ready: readonly string[] = [A, B, C, S]) => {
      daemon = await startFixture(extra);
      return await stoppedOnFailure(daemon, () => waitFor(() => ready.every((pet) => f.gateway.policy.tokens.some((entry) => entry.pet === pet)), 15_000));
    },
    status: async () => (await callControl<StatusReport>(f.paths.socket, "/status"))!,
    /** Why `pet` is not running as the daemon says (unavailable or kept), or undefined when it runs. */
    problem: async (pet: string) => {
      const report = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
      return [...(report.unavailable ?? []), ...(report.keptBots ?? [])].find((each) => each.house === W && each.pet === pet)?.reason;
    },
    /** Whether `pet` has a token at the gateway now (placed). */
    placed: (pet: string) => f.gateway.policy.tokens.some((entry) => entry.house === W && entry.pet === pet),
    /** The plugin's state as the API lists it (and why, when not working). */
    pluginState: async (id: string) => {
      const plugin = (((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins).find((each) => each.id === id);
      return plugin?.reason ? `${plugin.state}: ${plugin.reason}` : plugin?.state;
    },
    /** Turns plugin `id` off or on through the API (as the admin and `house plugin` do). */
    turn: async (id: string, on: boolean) => {
      const answer = (await f.api("POST", `/api/plugins/${id}/${on ? "enable" : "disable"}`, {}))!;
      if (answer.status !== 200) throw new Error(`turning ${id} ${on ? "on" : "off"} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
      return answer.body;
    },
    /** What Household told `pet`'s chats (its notices), as its chat history keeps them (every bot under the name). */
    notices: (pet: string) => noticesOf(f, pet),
    /** The format each of those notices was sent in (`plain` or `html`), in turn. */
    noticeFormats: (pet: string) => noticesOf(f, pet, 0, true),
    /** The same, of the bot under the name now only: its chat history from its incarnation's floor on. */
    lifeNotices: (pet: string) => noticesOf(f, pet, f.read((store) => store.incarnations.current(W, pet)?.historyFloor ?? 0)),
    /** The texts typed and submitted into `pet`'s Claude Code VM, or sent to its Codex bridge, with `words` in them. */
    given: (pet: string, words: string) => [
      ...typed.filter((each) => each.vm === VM(pet) && each.text.includes(words)).map((each) => each.text),
      ...f.runtime.execs.filter((exec) => exec.startsWith(`${VM(pet)}: `) && exec.includes(" send < ") && exec.includes(words)),
    ],
    /** `pet`'s agent takes the turn that carries `words` and ends it (as its hook posts to the agent API). */
    finish: async (pet: string, words: string) => {
      await waitFor(() => gate.given(pet, words).length > 0, DELIVERED);
      await events(f, pet, [{ kind: "prompt-accepted", text: gate.given(pet, words)[0]!, turn: words }]);
      await events(f, pet, [{ kind: "turn-finished", text: "Done.", turn: words }]);
    },
    /** A message to `pet` as `house send` gives it (the control socket's `/send`): whether it was queued, and waits. */
    send: (pet: string, text: string) => callControl<{ queued?: number; waiting?: boolean }>(f.paths.socket, "/send", { house: W, pet, text }),
    /** The messages of `pet` waiting to be typed (texts). */
    queued: (pet: string) => f.read((store) => store.unfinished(W, pet).filter((each) => each.status === "received").map((each) => each.text)),
    /** Every message of `pet` (text and status), in order. */
    messages: (pet: string) => f.read((store) => (store as unknown as { db: Database }).db.query("SELECT text, status FROM messages WHERE house = ? AND pet = ? ORDER BY id").all(W, pet) as { text: string; status: string }[]),
    /**
     * A scout run of `meter` for B (on B's harness and key), started through the owner's API with `values` (its data),
     * if any: its name, once it has
     * started (its task given to its agent). Not as soon as its VM is there: a run still starting when its bot becomes
     * unavailable is cancelled, not held with it (docs/bots.md), so a row that turns B off right away would race it.
     */
    scoutRun: async (values?: Record<string, string>) => {
      const answer = (await f.api("POST", `/api/houses/${W}/scout-runs`, { task: "Read the meter", network: ["meter.example.com"], pet: B, ...(values ? { values } : {}) }))!;
      if (answer.status !== 201) throw new Error(`the scout run answered ${answer.status}: ${JSON.stringify(answer.body)}`);
      const run = (answer.body as { id: string }).id;
      await waitFor(() => f.runtime.containers.has(VM(run)), 10_000);
      await waitFor(() => gate.given(run, "Read the meter").length > 0, DELIVERED);
      return run;
    },
    gatewayToken: (key: string) => gatewayToken(f, key),
    /** The bytes of every file under the source folders (claude-auth/, codex-auth/), by path. */
    sourceFiles: () => filesUnder(configDir, ["claude-auth", "codex-auth"]),
    /** The gateway's token and secret files, by name. */
    gatewayFiles: () => filesUnder(f.paths.gatewaySecretsDir, ["."]),
  });
  return gate;
}
export type P6Gate = Awaited<ReturnType<typeof p6Gate>>;

/**
 * What the gate compares (p6-design.md §9, snapshots): household.yaml (values and comments, its plugins' section apart);
 * the source folders' bytes; the VMs with their labels (state apart: a row says which it stops); the homes; the agent
 * records (sideworkers); every message kept (text and pet), the last places, the Google binding, the approvals and the
 * cron jobs.
 */
export function p6Snapshot(g: P6Gate) {
  const db = new Database(g.database, { readonly: true });
  try {
    const all = <T>(sql: string) => db.query(sql).all() as T[];
    return {
      config: configSnapshot(g),
      sources: g.sourceFiles(),
      vms: Object.fromEntries([...g.runtime.containers].filter(([name]) => !name.startsWith("household-utility-")).map(([name, info]) => [name, info.labels])),
      homes: [...g.runtime.volumes.keys()].sort(),
      agents: all("SELECT house, name, role, parent FROM agents ORDER BY house, name"),
      messages: all<{ id: number; pet: string; text: string }>("SELECT id, pet, text FROM messages ORDER BY id"),
      lastPlaces: all("SELECT key, value FROM state WHERE key LIKE 'chat.last-place.%' ORDER BY key"),
      bindings: all("SELECT value FROM state WHERE key = 'house.connectors.google.v1'"),
      approvals: all("SELECT id, state FROM approvals ORDER BY id"),
      crons: all("SELECT house, pet, name, cron, state FROM cron_jobs ORDER BY house, pet, name"),
    };
  } finally { db.close(); }
}

/**
 * The providers behind the gateway's interception, stood in for by a local TLS server: api.anthropic.com and chatgpt.com
 * resolve to a public address (never dialed) and their requests come here, answered 200 with what they carried.
 */
/** Every fake provider still listening: `stopProviders` (each test file's afterEach) stops them, a failed setup's too. */
const providers = new Set<{ stop: () => void }>();
export function stopProviders(): void {
  for (const provider of providers) provider.stop();
  providers.clear();
}

async function fakeProvider() {
  const hosts = ["api.anthropic.com", "chatgpt.com"];
  const { files } = await ensureCertificates(join(tempDir(), "provider"), hosts);
  const seen: { host: string; path: string; authorization: string | null; apiKey: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: { cert: readFileSync(files.leafCert, "utf8"), key: readFileSync(files.leafKey, "utf8") },
    fetch: (request) => {
      seen.push({ host: request.headers.get("host") ?? "", path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), apiKey: request.headers.get("x-api-key") });
      return Response.json({ ok: true });
    },
  });
  const handle = { stop: () => { providers.delete(handle); void server.stop(true); } };
  providers.add(handle);
  return {
    seen,
    stop: handle.stop,
    upstream: {
      resolve: async (host: string) => (hosts.includes(host) ? ["160.79.104.10"] : []),
      upstreamCa: readFileSync(files.caCert, "utf8"),
      upstreamAt: (target: { host: string }) => (hosts.includes(target.host) ? { address: "127.0.0.1", port: server.port! } : undefined),
    },
  };
}

/**
 * The bundled plugins, the harness plugins' (`ids`) wrapped so every function of what they describe and of the drivers
 * they activate records the arguments it is given (`recorded`, one line per call: its path and its arguments as JSON,
 * functions shown as `[fn]`), and every function of their ctx what it returns to them: what Household hands harness
 * code.
 */
export function spiedHarnesses(ids: readonly string[] = ["claude-code", "codex"]): { bundled: BundledPlugin[]; recorded: string[] } {
  const recorded: string[] = [];
  const show = (args: unknown[]) => {
    try { return JSON.stringify(args, (_key, value: unknown) => (typeof value === "function" ? "[fn]" : value instanceof Map ? Object.fromEntries(value) : value)); } catch { return args.map(String).join(", "); }
  };
  const spied = <T>(value: T, path: string): T => {
    if (typeof value === "function") {
      const fn = value as unknown as (...args: unknown[]) => unknown;
      return ((...args: unknown[]) => { recorded.push(`${path}(${show(args)})`); return fn(...args); }) as unknown as T;
    }
    if (Array.isArray(value)) return value.map((each, at) => spied(each, `${path}[${at}]`)) as unknown as T;
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, spied(each, `${path}.${key}`)])) as T;
    }
    return value;
  };
  /** What Household hands the plugin's code back: every function of its ctx (its plain parts; `lib`'s pure helpers
   * apart) records what it returns, as `path => value`, a promise's once it resolves (a rejection's reason is not
   * recorded: it is an error of Household's, never a value). */
  const given = <T>(value: T, path: string): T => {
    if (typeof value === "function") {
      const fn = value as unknown as (...args: unknown[]) => unknown;
      return ((...args: unknown[]) => {
        const out = fn(...args);
        if (out instanceof Promise) void out.then((settled) => { recorded.push(`${path} => ${show([settled])}`); }, () => {});
        else recorded.push(`${path} => ${show([out])}`);
        return out;
      }) as unknown as T;
    }
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, key === "lib" ? each : given(each, `${path}.${key}`)])) as T;
    }
    return value;
  };
  const bundled = bundledPlugins().map((plugin): BundledPlugin => {
    const id = (plugin.manifest as { household: { id: string } }).household.id;
    if (!ids.includes(id)) return plugin;
    return {
      ...plugin,
      load: async () => {
        const module = await plugin.load() as HouseholdPlugin;
        return {
          ...module,
          describe: (lib: unknown) => spied((module.describe as (lib: unknown) => unknown)(lib), `${id}.describe`),
          activate: async (ctx: PluginContext) => spied(await module.activate!(given(ctx, `${id}.ctx`)), `${id}.activate`),
        };
      },
    };
  });
  return { bundled, recorded };
}

/** The gateway's token file for key `key` ("" when absent or emptied). */
export function gatewayToken(f: HouseholdFixture, key: string): string {
  try { return readFileSync(join(f.paths.gatewaySecretsDir, keySecret(key)), "utf8"); } catch { return ""; }
}

/** Every file under `root`'s `folders`, its bytes as text, by its path from `root`. */
function filesUnder(root: string, folders: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string) => {
    let names: string[];
    try { names = readdirSync(join(root, path)); } catch { return; }
    for (const name of names.sort()) {
      const relative = path === "." ? name : join(path, name);
      if (statSync(join(root, relative)).isDirectory()) walk(relative);
      else out[relative] = readFileSync(join(root, relative), "utf8");
    }
  };
  for (const folder of folders) walk(folder);
  return out;
}

/** Household's notices to `pet` as its chat history keeps them (their texts), those after `floor` (a record's key). */
function noticesOf(f: HouseholdFixture, pet: string, floor = 0, formats = false): string[] {
  const db = new Database(fixtureDatabase(f.paths.stateDir), { readonly: true });
  try {
    const rows = db.query("SELECT text, json_extract(look, '$.format') AS format FROM chat_messages WHERE house = ? AND pet = ? AND id > ? AND json_extract(sender, '$.kind') = 'household' ORDER BY id").all(W, pet, floor) as { text: string; format: string | null }[];
    return rows.map((row) => (formats ? `${row.format ?? "plain"}: ${row.text}` : row.text));
  } catch {
    return [];
  } finally { db.close(); }
}

/** What `pet`'s agent says it does, as its hook posts it through the relay (the agent API's `/events`). */
async function events(f: HouseholdFixture, pet: string, said: AgentEvent[]) {
  const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
  const token = f.gateway.policy.tokens.find((entry) => entry.house === W && entry.pet === pet);
  const headers = { "x-household-secret": secret, "x-household-house": W, "x-household-pet": pet, ...(token?.placement === undefined ? {} : { "x-household-placement": token.placement }), ...(token ? { "x-household-generation": token.sha256 } : {}), "content-type": "application/json" };
  const answer = await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify({ events: said }) });
  if (!answer.ok) throw new Error(`events answered ${answer.status}`);
}

/**
 * The fake VMs' answers: Claude Code's screen in a Claude bot's VM (its input box takes a paste, Enter submits it), Codex's
 * bridge in a Codex bot's VM, and Claude Code's renewal in a utility VM (the pinned exchange rotating the pair and
 * spending the refresh token it was given, the read-back, the status check). Codex's renewal is codex-utility-fake.ts's.
 */
function fakeVms(f: HouseholdFixture, claude: ClaudeUtility, typed: { vm: string; text: string }[]) {
  const boxes = new Map<string, { box: string; loaded: string }>();
  const isClaude = (container: string) => [VM(A), VM(C), VM(S)].includes(container);
  f.runtime.output = (container) => (isClaude(container) ? claudeScreen(boxes.get(container)?.box ?? "") : CODEX_BRIDGE);
  // A VM made, started or stopped shows a fresh screen (its session is a new one).
  for (const method of ["runContainer", "startContainer", "stopContainer"] as const) {
    const original = (f.runtime[method] as (name: never, ...rest: never[]) => Promise<void>).bind(f.runtime);
    (f.runtime as unknown as Record<string, unknown>)[method] = async (first: string | { name: string }, ...rest: never[]) => {
      boxes.delete(typeof first === "string" ? first : first.name);
      return original(first as never, ...rest);
    };
  }
  const exec = f.runtime.exec.bind(f.runtime);
  /** What each renewal VM's exchange wrote (its read-back), by VM: never another VM's. */
  const renewed = new Map<string, string>();
  const same = (command: readonly string[], want: readonly string[]) => command.length === want.length && command.every((part, at) => part === want[at]);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (container.startsWith("household-utility-")) {
      if (same(command, EXCHANGE)) {
        const ran = await exec(container, command, stdin, timeoutMs, still, options);
        if ((ran as { fenced?: true }).fenced || !ran.ok) return ran;
        const token = (stdin ?? "").split("\n")[0]!;
        claude.exchanged.push(token);
        // The provider rotates at once (the old refresh token is spent); the VM's write of the new pair may lag (`gate`).
        if (claude.dead.has(token)) return { ok: false, output: "" };
        claude.dead.add(token);
        const made = claude.renewed();
        claude.rotated.push(made);
        claude.rotations.set(token, made);
        const pair = credentialsFile(made);
        claude.inExchange++;
        try { await claude.gate?.(); } finally { claude.inExchange--; }
        renewed.set(container, pair);
        return { ok: true, output: "" };
      }
      if (same(command, READ_BACK)) {
        const ran = await exec(container, command, stdin, timeoutMs, still, options);
        if ((ran as { fenced?: true }).fenced) return ran;
        const pair = renewed.get(container);
        return pair ? { ok: true, output: pair } : { ok: false, output: "" };
      }
      if (same(command, RENEW_STATUS) || same(command, VERIFY)) {
        const ran = await exec(container, command, stdin, timeoutMs, still, options);
        if ((ran as { fenced?: true }).fenced) return ran;
        const said = claude.status();
        // A verification asks the provider's profile: the same organization, in its answer's shape.
        const org = said === undefined || !same(command, VERIFY) ? undefined : parseStatus(said)?.orgId;
        if (same(command, VERIFY)) return org ? { ok: true, output: profileAnswer(org) } : { ok: false, output: "" };
        return said ? { ok: true, output: said } : { ok: false, output: "" };
      }
      return exec(container, command, stdin, timeoutMs, still, options);
    }
    if (!isClaude(container) || command[0] !== "tmux") return exec(container, command, stdin, timeoutMs, still, options);
    const ran = await exec(container, command, stdin, timeoutMs, still, options);
    if (!ran.ok || (ran as { fenced?: true }).fenced) return ran;
    const state = boxes.get(container) ?? { box: "", loaded: "" };
    boxes.set(container, state);
    if (command[1] === "load-buffer") state.loaded = stdin ?? "";
    else if (command[1] === "paste-buffer") state.box = state.loaded.split("\n")[0]!;
    else if (command[1] === "send-keys" && command.at(-1) === "Enter") { typed.push({ vm: container, text: state.loaded }); state.box = ""; }
    else if (command[1] === "capture-pane") return { ok: true, output: claudeScreen(state.box) };
    return ran;
  };
}
