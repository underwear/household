import { afterEach, expect, test } from "bun:test";
import { ScoutSecretAccess } from "../../src/app/scout-secret-access";
import { inboxesFor } from "../plugins/inbox-kit";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { HomeAccess } from "../../src/app/homes";
import { guardedHomes, HomeLocks } from "../../src/app/home-locks";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { channelChecks } from "../../src/app/channel-fields";
import { slackActive } from "../plugins/slack-kit";
import { Deletions, outcomeOf, type KeptVm } from "../../src/app/deletions";
import { petEnvironment } from "../../src/app/environment";
import { configCheck } from "../../src/app/kinds";
import { httpFeatures, withHttpChecks, withHttpKinds, withHttpPlatforms } from "../plugins/http-channel-kit";
import { telegramSetupDeps } from "../plugins/telegram-kit";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import type { House } from "../../src/core/household";
import { memoryHost } from "./memory-plugin";
import { cronKit, World } from "../plugins/cron-kit";
import { ChatWatches } from "../../src/app/chat-watches";
import { BotReservations } from "../../src/app/bot-reservations";
import { SourceSignins } from "../../src/app/source-signins";
import { Onboarding } from "../../src/app/onboarding";
import { Sideworkers } from "../../src/app/sideworkers";
import { WebAuth } from "../../src/app/web-auth";
import { webRoutes, type ApiHandler } from "../../src/app/web-routes";
import { CredentialTimes, GeneratedTokens, reconcileCredentials } from "../../src/app/credentials";
import type { HouseView } from "../../src/app/web-views";
import { ConfigStore } from "../../src/infra/config-store";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { EventLog } from "../../src/infra/event-log";
import { HouseSkills, PetSkills } from "../../src/infra/house-skills";
import { PetInstructions } from "../../src/infra/pet-instructions";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { serveWeb } from "../../src/infra/web-server";
import { fakeTelegram } from "../fake-telegram";
import { tempDir } from "../helpers";
import { setWorkers } from "../agent-records-helpers";
import { SourceAccounts } from "../../src/app/source-accounts";
import type { CredentialSourceContribution, DescribedCredentialSource, PluginContext, PluginLib } from "../../src/core/plugin";
import { VAULT_HOSTS, vaultPlugin, VaultService } from "../plugins/fixture-source";

/** The Vault fixture's source, on, in core's accounts frame (redacting only what it marks). */
function vaultAccounts(): SourceAccounts {
  const plugin = vaultPlugin(new VaultService());
  const described = plugin.describe!({} as PluginLib).credentialSources![0] as DescribedCredentialSource;
  const contribution = (plugin.activate!({} as PluginContext) as { credentialSources: CredentialSourceContribution[] }).credentialSources[0]!;
  const marks = new Map<string, string>();
  return new SourceAccounts({
    sources: () => [{ plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: "Vault", hosts: VAULT_HOSTS, state: "active", active: true, described, contribution, generation: 1, run: (_what, fn) => fn() }],
    mark: (_plugin, slot, value) => { marks.set(slot, value); }, unmark: (_plugin, slot) => { marks.delete(slot); }, trouble: () => {},
    redact: (text) => [...marks.values()].reduce((out, value) => out.split(value).join("[redacted]"), text), log: () => {},
  });
}

/**
 * Stored credentials are write-only: no answer of the web API, to any route and method, carries one. Every route of
 * the API's own table (`ApiHandler.routes`) is driven to a 2xx at least once with credentials of every kind stored,
 * and every answer (errors too) is searched for each value. A route added without a request here fails the test.
 */

const servers: { stop: () => Promise<void> | void }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
});

const KEY = "sk-ant-oat01-scan-first-key-0123456789abcdef";
const KEY_TWO = "sk-ant-api03-scan-second-key-0123456789abcdef";
const BOT = `4242:${"A".repeat(35)}`;
const BOT_NEW = `4242:${"B".repeat(35)}`;
const OTHER_BOT = `4343:${"C".repeat(35)}`;
const SLACK_BOT = `xoxb-${"1".repeat(24)}`;
const SLACK_APP = `xapp-1-${"2".repeat(24)}`;
const SECRET = "ghp_scan-test-secret-value-0123456789";
const ENDPOINT = "endpoint-scan-token-0123456789abcdef";
const INBOX_BOT = `5555:${"E".repeat(35)}`;
const PASSWORD = "imap-scan-password-0123456789";
const HEADER = "header-scan-token-0123456789abcdef";
/** A URL that carries a credential: a token-like path segment and a query token. */
const URL_SEGMENT = "SegmentToken0123456789abcdefXYZ";
const URL_QUERY = "query-scan-token-0123456789";
const HOOK_URL = `https://hooks.example.com/v1/${URL_SEGMENT}/events?token=${URL_QUERY}`;

/** A credential source's form's secret field (a private key, say): sent once, never answered. */
const SOURCE_SECRET = "source-form-secret-value-0123456789";

const VALUES = [KEY, KEY_TWO, BOT, BOT_NEW, OTHER_BOT, SLACK_BOT, SLACK_APP, SECRET, ENDPOINT, INBOX_BOT, PASSWORD, HEADER, URL_SEGMENT, URL_QUERY, SOURCE_SECRET];

const CONFIG =
  `version: ${CONFIG_VERSION}\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network:\n      allow: [github.com]\n    pets:\n      sibling:\n        key: claude\n` +
  `    people: {owners: {telegram: [100200300]}}\n    channels:\n      - {kind: telegram-private, name: DM, token: "${BOT}", chat: 100200300, pets: [sibling]}\n`;
const HOST = { cpus: 8, memoryMiB: 16384 };

/** A Slack Web API with one workspace app (SLACK_BOT, in TTEST): every member's DM with it is DONE. */
function fakeSlack() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const method = new URL(request.url).pathname.split("/").pop()!;
    if (request.headers.get("authorization") !== `Bearer ${SLACK_BOT}`) return Response.json({ ok: false, error: "invalid_auth" });
    if (method === "auth.test") return Response.json({ ok: true, team_id: "TTEST", bot_id: "BBOT", user_id: "UBOT", user: "household" });
    const user = new URLSearchParams(await request.text()).get("users") ?? "";
    return Response.json({ ok: true, channel: { id: "DONE", user, is_im: true } });
  } });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

function fixture() {
  const dir = realpathSync(tempDir());
  const telegram = fakeTelegram(BOT, BOT_NEW, OTHER_BOT);
  servers.push({ stop: () => telegram.stop() });
  const slack = fakeSlack();
  servers.push(slack);
  const configFile = join(dir, "household.yaml");
  writeFileSync(configFile, CONFIG);
  const store = new ConfigStore(configFile, withHttpKinds, [], configCheck(withClaudeCode(), HOST, withHttpPlatforms));
  const db = new SqliteStore(":memory:");
  servers.push({ stop: () => db.close() });
  const auth = new WebAuth(new SqliteStore(":memory:"));
  const logged: string[] = [];
  const houseInboxes = inboxesFor(new SqliteStore(":memory:"), { post: async () => {}, pet: () => {} }, async () => ({ items: [] }));
  const kept: KeptVm[] = [{ house: "work", pet: "old", state: "stopped", vm: "id:o" }];
  const deletions = new Deletions(new SqliteStore(":memory:"));
  setWorkers(db.agentRecords, [{ house: "work", name: "sw-scan", parent: "sibling", cwd: "/home/agent/projects/demo", createdAt: 1, cpus: 1, memoryMiB: 512 }]);
  const sideworkers = new Sideworkers({ place: () => { throw new Error("not called"); }, store: db, registry: db.agentRecords, agents: withClaudeCode(), configured: async () => { throw new Error("not called"); }, reload: async () => {}, resolveDirectory: async (_h, _p, cwd) => cwd, ready: async () => true, dispatch: async () => {}, isIdle: async () => true, send: () => {}, log: () => {} });
  const telegramSetup = telegramSetupDeps(telegram.url);
  const onboarding = new Onboarding({
    ...telegramSetup.onboarding,
  });
  servers.push({ stop: () => onboarding.stopAll() });
  // Sign-ins (the VM side faked) under the built-in sources' ids: a code sign-in and a device one.
  const sourceSignins = new SourceSignins({
    apply: async () => { await store.load(); },
    flows: [
      { source: { id: "claude-signin", service: "Claude" }, mint: { kind: "code", flow: {
        start: async (key) => ({ id: "signin-1", key, url: "https://claude.example/oauth", startedAt: 1 }),
        finish: async () => ({ email: "me@example.com", orgName: "Home" }) as never,
        cancel: async () => {},
        cancelKey: async () => {},
        waitingFor: (key) => (key === "claude" ? { id: "signin-1", key, url: "https://claude.example/oauth", startedAt: 1 } : undefined),
        progress: () => undefined,
      } } },
      { source: { id: "codex-chatgpt", service: "ChatGPT" }, mint: { kind: "device", flow: {
        start: async () => ({ url: "https://auth.example/codex/device", code: "ABCD-12345", done: new Promise<void>(() => {}), cancel: () => true }),
      } } },
    ],
  });
  servers.push({ stop: () => sourceSignins.stopAll() });
  // The work DM's bot runs: its groups are its channel's; any other bot's are watched.
  const reservations = new BotReservations();
  const chatWatches = new ChatWatches({ reservations, live: (house, bot) => (house === "work" && bot === "telegram:4242" ? { chats: [{ id: "-1001", title: "Work", type: "supergroup", at: 1, by: "100200300" }], running: true } : undefined), taken: () => [], owners: () => ["100200300"] });
  servers.push({ stop: () => chatWatches.stopAll() });
  let grants = [{ house: "work", pet: "sibling", domain: "api.github.com", port: 443, addresses: ["140.82.112.6"], reason: "issues", expiresAt: Date.now() + 900_000 }];
  const previews = [{ id: "p1", house: "work", pet: "sibling", port: 3000, title: "App", status: "active" as const, requested_at: new Date().toISOString() }];
  const eventLog = join(dir, "events.jsonl");
  const environmentResult = { status: "complete" as const, logPath: "/home/agent/environment/setup.log", statusPath: "/home/agent/environment/setup.status" };
  const times = new CredentialTimes(db, new Uint8Array(32).fill(3), withHttpKinds), tokens = new GeneratedTokens(db, new Uint8Array(32).fill(3), withHttpKinds);
  // As the daemon does: every write noted under the config's lock; reads never note.
  reconcileCredentials(store, times, tokens);
  const slackOn = slackActive(slack.url);
  const checks = new Map([...withHttpChecks(channelChecks(), telegram.url), ...slackOn.checks]);
  const memory = memoryHost(":memory:", [{ name: "work", pets: [{ name: "sibling" }], features: {} }] as unknown as House[]);
  // Scheduled tasks, the plugin's routes (and their old paths), on a plugin host of their own.
  const tasks = cronKit({ world: new World([{ house: "work", pet: "sibling" }]) });
  const tasksOn = tasks.start();
  const handle: ApiHandler = webRoutes({
    // "Scouts may use": the owner's record, in a database of its own here.
    scoutAccess: new ScoutSecretAccess(new SqliteStore(":memory:")),
    // Parked data: stand-ins (app/parked.ts is tested on its own); no credential in what they say.
    parked: { list: () => ({ entries: [], unreadable: [] }), restore: async () => [], remove: async () => {} },
    auth,
    config: store,
    agents: withClaudeCode(),
    channelKinds: withHttpKinds(),
    platforms: withHttpPlatforms(),
    checks,
    features: httpFeatures(),
    resolveChat: slackOn.resolveChat,

    // Telegram's setup, at the plugin's paths and the ones it had before it was a plugin.
    setupRoutes: telegramSetup.routes(store, () => onboarding, { kinds: withHttpKinds(), platforms: withHttpPlatforms(), checks }),
    apply: async () => { houseInboxes.setHouses((await store.load()).houses); },
    petStates: async () => [{ house: "work", pet: "sibling", agent: "claude-code-tmux", container: "household.work.sibling", state: "running" }],
    channelProblem: () => undefined,
    removal: { deletions, kept: () => kept, vm: (house, pet) => { const found = kept.find((vm) => vm.house === house && vm.pet === pet); return found?.vm ? { vm: found.vm } : undefined; }, vms: (house) => kept.filter((vm) => vm.house === house).map((vm) => vm.pet), heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined,
      exclusive: (job) => job(), busy: () => false, outcome: (id, pet) => outcomeOf(pet, deletions.all().find((intent) => intent.id === id), undefined) },
    state: () => "running",
    version: "0.1.0",
    events: new EventLog(eventLog, (line) => logged.push(line)),
    eventLog,
    host: HOST,
    applyWaitMs: 200,
    houseInboxes,
    sideworkers,
    // Memory and scheduled tasks, the plugins' routes (and their old paths), each on a plugin host of its own.
    pluginOwnerApi: async (request) => await pluginOwnerApi({ host: (await memory).host, config: store, aliases: LEGACY_GRANTS.memory!.botRoutes })(request) ?? (await tasksOn, await tasks.owner(request.clone())),
    monitoring: { history: () => ({ from: 0, to: 60_000, interval: 60_000, samples: [] }), latest: () => null },
    environment: petEnvironment(store, { environmentSetupResult: () => environmentResult, runEnvironmentSetup: async () => environmentResult }, (job) => job(), () => true, async () => {}, undefined, async () => {}),
    previews: { list: (caller) => previews.filter((p) => p.house === caller.house && p.pet === caller.pet), close: async (_caller, id) => { previews.splice(previews.findIndex((p) => p.id === id), 1); } },
    networkRequests: { active: (house) => grants.filter((grant) => house === undefined || grant.house === house), revoke: async (house, pet, domain) => { grants = grants.filter((g) => g.house !== house || g.pet !== pet || g.domain !== domain); } },
    // A model list that fails unexpectedly, its error quoting a stored secret: what the log keeps is masked.
    modelCatalog: { list: async (_agent, key) => { if (key === "boom") throw new Error(`boom ${SECRET} ${HOOK_URL}`); return { models: [{ id: "m", label: "M" }], source: "live" as const }; } },
    terminalSnapshot: async () => ({ text: "$ _" }),
    petLog: async (_house, _pet, source) => ({ source, text: "ran", cursor: "c", missing: false }),
    onboarding,
    chatWatches,
    chatWatchers: telegramSetup.chatWatchers,
    sourceSignins,
    signins: () => undefined,
    removeSignin: async (_key, edit) => ({ value: await edit({}), done: Promise.resolve() }),
    instructions: guardedHomes(new HomeAccess(new HomeLocks(), () => undefined, async () => {}), async () => {}, new PetInstructions(join(dir, "homes")), new PetSkills(join(dir, "homes"))).instructions,
    skills: new HouseSkills(join(dir, "house-skills")),
    petSkills: guardedHomes(new HomeAccess(new HomeLocks(), () => undefined, async () => {}), async () => {}, new PetInstructions(join(dir, "homes")), new PetSkills(join(dir, "homes"))).skills,
    homesDir: join(dir, "homes"),
    protectedDirs: () => [],
    secretValues: () => VALUES,
    // A plugin's credential source (the Vault fixture's own code), its accounts added by its form.
    sources: vaultAccounts(),
    credentialTimes: times,
    generatedTokens: tokens,
  });
  const server = serveWeb({ port: 0, assets: new Map(), handle });
  servers.push(server);
  const origin = `http://127.0.0.1:${server.port}`;
  const cookieName = `household_session_${server.port}`;
  let session = "";
  const call = (method: string, path: string, body?: unknown) =>
    fetch(origin + path, {
      method,
      redirect: "manual",
      headers: { origin, ...(session ? { cookie: `${cookieName}=${session}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const signIn = async () => {
    houseInboxes.setHouses((await store.load()).houses);
    const response = await call("GET", `/login?token=${auth.mintToken()}`);
    session = new RegExp(`${cookieName}=([^;]+)`).exec(response.headers.get("set-cookie") ?? "")![1]!;
  };
  return { dir, call, signIn, handle, logged, store, configFile };
}

test("write-only credentials: every route of the web API, every method, answers without a stored credential; each is driven to a 2xx", async () => {
  const f = fixture();
  await f.signIn();
  /** Every request made: its method, path and status; every answer searched whole (body and headers). */
  const made: { method: string; path: string; status: number }[] = [];
  const scan = async (method: string, path: string, body?: unknown, status?: number) => {
    const response = await f.call(method, path, body);
    const text = await response.text();
    const headers = JSON.stringify([...response.headers.entries()]);
    for (const value of VALUES) expect([method, path, text.includes(value) || headers.includes(value)]).toEqual([method, path, false]);
    made.push({ method, path: path.split("?")[0]!, status: response.status });
    if (status !== undefined) expect([method, path, response.status, text]).toEqual([method, path, status, expect.any(String)]);
    return text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text;
  };
  const W = "/api/houses/work";
  const P = `${W}/pets/sibling`;

  // Reads first, with only the config's key and bot token stored.
  for (const path of ["/api/me", "/api/keys", "/api/houses", W, "/api/kept-vms", "/api/timezone", "/api/builtin-skills", "/api/logs"]) await scan("GET", path, undefined, 200);
  await scan("GET", "/api/features", undefined, 200);
  await scan("PUT", `${W}/features`, { features: { httpChannels: true, inboxes: true, sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, 200);

  // Keys, written and read; a second key, changed and removed.
  await scan("POST", "/api/keys", { name: "api", provider: "anthropic", value: KEY_TWO }, 201);
  await scan("PATCH", "/api/keys/api", { note: "scan", value: "" }, 200);
  await scan("GET", "/api/keys", undefined, 200);
  // Claude sign-ins (the VM side faked): start, the code by id and by key, progress, cancel.
  await scan("POST", "/api/keys/claude/signin", { name: "claude" }, 201);
  await scan("POST", "/api/keys/claude/signin/signin-1", { code: "code-1" }, 201);
  await scan("POST", "/api/keys/claude/claude-signin/code", { code: "code-2" }, 201);
  await scan("GET", "/api/keys/claude/claude-signin", undefined, 200);
  await scan("DELETE", "/api/keys/claude/signin/signin-1", undefined, 200);
  await scan("DELETE", "/api/keys/claude/claude-signin", undefined, 200);
  // The same by source id (`house key signin`): the sources, start, state, the code by id and by key, cancel.
  await scan("GET", "/api/sources", undefined, 200);
  await scan("POST", "/api/sources/claude-signin/signin", { key: "claude" }, 201);
  await scan("GET", "/api/sources/claude-signin/signin/claude", undefined, 200);
  await scan("POST", "/api/sources/claude-signin/signin/signin-1/code", { code: "code-3" }, 201);
  await scan("POST", "/api/sources/claude-signin/keys/claude/code", { code: "code-4" }, 201);
  await scan("DELETE", "/api/sources/claude-signin/signin/claude?id=signin-1", undefined, 200);

  // A workspace secret.
  await scan("POST", `${W}/secrets`, { name: "github", value: SECRET, hosts: ["api.github.com"], env: "GITHUB_TOKEN" }, 201);
  await scan("PATCH", `${W}/secrets/github`, { note: "scan", value: " " }, 200);
  // Its two switches: hidden from bots and back, Scouts may use on and off.
  await scan("PUT", `${W}/secrets/github/bots`, { visible: false }, 200);
  await scan("PUT", `${W}/secrets/github/bots`, { visible: true }, 200);
  await scan("PUT", `${W}/secrets/github/scouts`, { on: true }, 200);
  await scan("PUT", `${W}/secrets/github/scouts`, { on: false }, 200);
  await scan("GET", `${W}/secrets`, undefined, 200);
  // A credential source's account, added by its form (its secret field never answered), a secret from it, both removed.
  await scan("GET", `${W}/sources`, undefined, 200);
  await scan("POST", `${W}/sources/vault/accounts`, { revision: "0", flow: "form", fields: { name: "acct-3", secret: SOURCE_SECRET } }, 201);
  const chosen = (await scan("GET", `${W}/sources`, undefined, 200)) as { revision: string; accounts: { id: string; version: string }[] }[];
  await scan("POST", `${W}/secrets`, { name: "vaulted", from: { source: "vault", revision: chosen[0]!.revision, account: "acct-3", version: chosen[0]!.accounts.find((each) => each.id === "acct-3")!.version }, env: "VAULTED_TOKEN" }, 201);
  await scan("GET", `${W}/secrets`, undefined, 200);
  await scan("DELETE", `${W}/secrets/vaulted`, undefined, 200);
  const listed = (await scan("GET", `${W}/sources`, undefined, 200)) as { revision: string; accounts: { id: string; version: string }[] }[];
  await scan("DELETE", `${W}/sources/vault/accounts/acct-3?revision=${encodeURIComponent(listed[0]!.revision)}&version=${encodeURIComponent(listed[0]!.accounts.find((each) => each.id === "acct-3")!.version)}`, undefined, 200);
  // A workspace with an account, deleted keeping it (an orphan), the orphans listed and pruned on their consent.
  await scan("POST", "/api/houses", { name: "lab" }, 201);
  const lab = (await scan("GET", "/api/houses/lab/sources", undefined, 200)) as { revision: string }[];
  await scan("POST", "/api/houses/lab/sources/vault/accounts", { revision: lab[0]!.revision, flow: "form", fields: { name: "acct-4", secret: SOURCE_SECRET } }, 201);
  const view = (await scan("GET", "/api/houses/lab/source-accounts", undefined, 200)) as { revision: string };
  await scan("DELETE", `/api/houses/lab?files=keep&accounts=keep&revision=${encodeURIComponent(view.revision)}`, undefined, 200);
  const orphans = (await scan("GET", "/api/sources/orphans", undefined, 200)) as { house: string; consent: string }[];
  await scan("DELETE", `/api/sources/orphans/lab?consent=${encodeURIComponent(orphans.find((each) => each.house === "lab")!.consent)}`, undefined, 200);

  // Channels of every kind with a token: an endpoint, a Slack DM; changed with their tokens left out.
  await scan("POST", `${W}/channels`, { kind: "http-endpoint", chat: "homepod", token: ENDPOINT, port: "8790", bindAddress: "127.0.0.1", authHeader: "Authorization", replyText: "Got it.", waitSeconds: "20", pets: [], owner: true }, 201);
  await scan("POST", `${W}/slack/resolve`, { token: SLACK_BOT, appToken: SLACK_APP, member: "U123" }, 200);
  await scan("POST", `${W}/channels`, { kind: "slack-private", chat: "TTEST:DONE", token: SLACK_BOT, appToken: SLACK_APP, slackMember: "U123" }, 201);
  await scan("PATCH", `${W}/channels/homepod`, { token: "", note: "scan" }, 200);
  // A token typed by hand shows only that it is set, and since when: not its last four, a fingerprint, nor its length.
  const endpoint = async () => ((await scan("GET", W, undefined, 200)) as HouseView).channels.find((channel) => channel.chat === "homepod")!.secrets.token!;
  expect(await endpoint()).toMatchObject({ last4: null, fingerprint: null, length: null });
  expect((await endpoint()).createdAt).toEqual(expect.any(Number));
  // One Household generated shows both: it is 24 random bytes.
  const { token: generated } = await scan("POST", "/api/endpoint-token", undefined, 200) as { token: string };
  expect(generated).toMatch(/^[A-Za-z0-9_-]{32}$/);
  await scan("PATCH", `${W}/channels/homepod`, { token: generated }, 200);
  expect(await endpoint()).toMatchObject({ last4: generated.slice(-4), fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
  await scan("PATCH", `${W}/channels/homepod`, { token: ENDPOINT }, 200); // typed again: set, and when only
  expect(await endpoint()).toMatchObject({ last4: null, fingerprint: null, length: null });
  await scan("PATCH", `${W}/channels/TTEST:DONE`, { token: "", appToken: "", note: "scan" }, 200);
  await scan("PATCH", `${W}/channels/100200300`, { token: "", note: "scan" }, 200);
  // The groups a bot sees: of a channel's bot (its token stays in the config), and of a new bot by its typed token.
  for (const of of [{ channel: "100200300" }, { kind: "telegram-plain-group", token: OTHER_BOT }]) {
    const { id } = await scan("POST", `${W}/chat-watches`, of, 201) as { id: string };
    await scan("GET", `${W}/chat-watches/${id}`, undefined, 200);
    await scan("DELETE", `${W}/chat-watches/${id}`, undefined, 200);
  }
  await scan("POST", "/api/onboarding/slack", { house: "work", token: SLACK_BOT, appToken: SLACK_APP, member: "U123" }, 200);

  // Inboxes with every kind of credential, and one whose URL carries tokens.
  const inbox = { title: "Scan", enabled: true, intervalSeconds: 300, channel: "100200300", pets: [] };
  const telegramInbox = { ...inbox, name: "updates", source: { kind: "telegram-bot", token: INBOX_BOT } };
  const mailInbox = { ...inbox, name: "mail", source: { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: PASSWORD, mailbox: "INBOX" } };
  const httpInbox = { ...inbox, name: "feed", source: { kind: "http", url: HOOK_URL, headers: { Authorization: `Bearer ${HEADER}`, Accept: "application/json" } } };
  await scan("POST", `${W}/inboxes/test`, httpInbox, 200);
  for (const each of [telegramInbox, mailInbox, httpInbox]) await scan("POST", `${W}/inboxes`, each, 201);
  const views = await scan("GET", `${W}/inboxes`, undefined, 200) as { inbox: { name: string; source: { url?: string } } }[];
  const shownUrl = views.find((view) => view.inbox.name === "feed")!.inbox.source.url!;
  await scan("PUT", `${W}/inboxes/updates`, { ...telegramInbox, title: "Kept", source: { kind: "telegram-bot", token: "" } }, 200);
  await scan("PUT", `${W}/inboxes/mail`, { ...mailInbox, title: "Kept", source: { ...mailInbox.source, password: "" } }, 200);
  await scan("PUT", `${W}/inboxes/feed`, { ...httpInbox, title: "Kept", source: { ...httpInbox.source, url: shownUrl, headers: { Authorization: "", Accept: "" } } }, 200);
  await scan("PUT", `${W}/inboxes/feed/subscribers/sibling`, { subscribed: true, quiet: false }, 200);
  await scan("PUT", `${W}/inboxes/feed/enabled`, { enabled: false }, 200);
  await scan("PUT", `${W}/inboxes/feed/enabled`, { enabled: true }, 200);
  await scan("POST", `${W}/inboxes/feed/poll`, undefined, 200);
  // All kept, as stored: the edits that left them out changed nothing of them.
  const stored = await Bun.file(f.configFile).text();
  for (const value of [KEY, KEY_TWO, BOT, SLACK_BOT, SLACK_APP, SECRET, ENDPOINT, INBOX_BOT, PASSWORD, HEADER, HOOK_URL]) expect(stored).toContain(value);
  // A kept password, header value or hidden URL part goes only where the saved one went: elsewhere, it is asked again.
  for (const [method, path] of [["PUT", `${W}/inboxes/mail`], ["POST", `${W}/inboxes/test`]] as const) {
    const error = await scan(method, path, { ...mailInbox, source: { ...mailInbox.source, host: "evil.example.net", password: "" } }, 400) as { error: string };
    expect(error.error).toStartWith("Enter the password again");
  }
  await scan("PUT", `${W}/inboxes/feed`, { ...httpInbox, source: { ...httpInbox.source, url: "https://evil.example.net/events", headers: { Authorization: "" } } }, 400);
  await scan("PUT", `${W}/inboxes/feed`, { ...httpInbox, source: { ...httpInbox.source, url: shownUrl.replace("hooks.example.com", "evil.example.net"), headers: {} } }, 400);
  expect(await Bun.file(f.configFile).text()).toBe(stored);

  // Owners, the allowlist, temporary grants, resources, sideworker profiles, the timezone.
  await scan("POST", `${W}/owners`, { platform: "telegram", id: "777", note: "Ann" }, 201);
  await scan("PATCH", `${W}/owners/telegram/777`, { note: "Ann B" }, 200);
  await scan("POST", `${W}/owners`, { platform: "telegram", id: "778" }, 201);
  const byRef = ((await (await f.call("GET", W)).json()) as { owners: { id: string; ref: string }[] }).owners.find(({ id }) => id === "778")!.ref;
  await scan("DELETE", `${W}/owners/${byRef}`, undefined, 200);
  await scan("POST", `${W}/allow`, { host: "pypi.org" }, 200);
  await scan("POST", `${W}/allow/bulk`, { hosts: ["files.pythonhosted.org"] }, 200);
  await scan("GET", `${W}/resources`, undefined, 200);
  await scan("GET", `${W}/connectors`, undefined, 200);
  await scan("PUT", `${W}/resources`, { cpus: 8, memoryMiB: 8192 }, 200);
  await scan("PUT", `${W}/sideworker-profiles`, { profiles: [{ name: "review", agent: "claude-code-tmux", key: "claude", model: "sonnet" }] }, 200);
  await scan("PUT", "/api/timezone", { timezone: "Europe/Madrid" }, 200);
  await scan("GET", "/api/parked", undefined, 200);
  await scan("POST", "/api/parked/r/e/restore", {}, 200);
  await scan("DELETE", "/api/parked/r/e", undefined, 200);

  // Bots: added, changed; their pages' parts.
  await scan("POST", `${W}/pets`, { name: "chair", key: "claude", channels: [] }, 201);
  await scan("PATCH", `${W}/pets/chair`, { title: "Chair" }, 200);
  await scan("GET", "/api/agents/claude-code-tmux/models?key=claude", undefined, 200);
  const instructions = await scan("GET", `${P}/instructions`, undefined, 200) as { revision: string };
  await scan("PUT", `${P}/instructions`, { content: "# Sibling", revision: instructions.revision }, 200);
  await scan("GET", `${W}/metrics`, undefined, 200);
  await scan("GET", `${P}/metrics?range=1h`, undefined, 200);
  await scan("GET", `${P}/previews`, undefined, 200);
  await scan("DELETE", `${P}/previews/p1`, undefined, 200);
  await scan("GET", `${P}/terminal`, undefined, 200);
  await scan("GET", `${P}/logs?source=setup`, undefined, 200);
  await scan("GET", "/api/logs", undefined, 200);
  // Memory (its plugin's routes), by its paths and by its old ones.
  for (const [at, key] of [[`${P}/plugins/memory/entries`, "user.note"], [`${P}/memory`, "user.old"]] as const) {
    const entry = await scan("PUT", at, { key, value: "hello", revision: 0 }, 200) as { revision: number };
    await scan("GET", at, undefined, 200);
    await scan("GET", `${at}/${key}`, undefined, 200);
    await scan("GET", `${at}/${key}/history`, undefined, 200);
    await scan("DELETE", at, { key, revision: entry.revision }, 200);
  }
  // Scheduled tasks (their plugin's routes), by their paths and by their old ones.
  for (const at of [`${P}/plugins/cron/tasks`, `${P}/crons`]) {
    const job = await scan("POST", at, { name: "Reminder", body: "Check", at: new Date(Date.now() + 3_600_000).toISOString().slice(0, -1) }, 201) as { id: string };
    await scan("GET", at, undefined, 200);
    await scan("PUT", `${at}/${job.id}`, { name: "Daily", body: "Check", cron: "0 9 * * *", revision: 1 }, 200);
    await scan("DELETE", `${at}/${job.id}`, { revision: 2 }, 200);
  }
  // Environment and the VM.
  await scan("PATCH", `${P}/environment`, { setup: "printf ready" }, 200);
  await scan("GET", `${P}/environment`, undefined, 200);
  await scan("POST", `${P}/environment/run`, {}, 200);
  await scan("GET", `${P}/harness`, undefined, 200);
  await scan("POST", `${P}/environment/restart`, {}, 200);
  await scan("POST", `${P}/disable`, { mode: "now" }, 200);
  // Skills: the workspace's and a bot's own.
  const skill = await scan("PUT", `${W}/skills/file`, { path: "review/SKILL.md", content: "# Review", revision: null }, 200) as { path: string; revision: string };
  await scan("GET", `${W}/skills`, undefined, 200);
  await scan("GET", `${W}/skills/file?path=review%2FSKILL.md`, undefined, 200);
  await scan("DELETE", `${W}/skills/file`, { path: skill.path, revision: skill.revision }, 200);
  const own = await scan("PUT", `${P}/skills/file`, { path: "mine/SKILL.md", content: "# Mine", revision: null }, 200) as { path: string; revision: string };
  await scan("GET", `${P}/skills`, undefined, 200);
  await scan("GET", `${P}/skills/file?path=mine%2FSKILL.md`, undefined, 200);
  await scan("DELETE", `${P}/skills/file`, { path: own.path, revision: own.revision }, 200);
  // Volumes.
  const folder = join(f.dir, "shared");
  mkdirSync(folder);
  await scan("POST", `${W}/volumes/check`, { path: folder }, 200);
  await scan("POST", `${W}/volumes`, { name: "shared", path: folder, access: "read", bots: ["sibling"] }, 201);
  await scan("PUT", `${W}/volumes/shared`, { path: folder, access: "write", bots: ["sibling"] }, 200);
  await scan("GET", `${W}/volumes`, undefined, 200);
  await scan("DELETE", `${W}/volumes/shared`, undefined, 200);
  // Sideworkers.
  await scan("GET", `${W}/sideworkers`, undefined, 200);
  await scan("DELETE", `${W}/sideworkers/sw-scan`, undefined, 200);

  // Setup: a ChatGPT sign-in, a Telegram bot watched, a new workspace made at once.
  const login = await scan("POST", "/api/onboarding/codex/login", { name: "chatgpt" }, 201) as { id: string };
  await scan("GET", `/api/onboarding/codex/login/${login.id}`, undefined, 200);
  await scan("DELETE", `/api/onboarding/codex/login/${login.id}`, undefined, 200);
  const listen = await scan("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-dm", token: OTHER_BOT }, 201) as { id: string };
  await scan("GET", `/api/onboarding/telegram/${listen.id}`, undefined, 200);
  await scan("POST", `/api/onboarding/telegram/${listen.id}/again`, undefined, 200);
  await scan("POST", `/api/onboarding/telegram/${listen.id}/check`, undefined, 200);
  await scan("DELETE", `/api/onboarding/telegram/${listen.id}`, undefined, 200); // house onboard stopped looking
  await scan("POST", "/api/onboarding/setup", { key: "claude", workspace: { name: "lab", cpus: 2, memoryMiB: 2048 }, channel: null }, 201);
  await scan("POST", "/api/houses", { name: "spare" }, 201);
  await scan("GET", "/api/houses", undefined, 200);

  // An unexpected failure quoting a stored value: a 500 whose log line has it masked.
  const failed = await scan("GET", "/api/agents/claude-code-tmux/models?key=boom", undefined, 500) as { error: string };
  expect(failed.error).toMatch(/^internal error \(ref [0-9a-f]{8}\): see Household's log$/); // a ref, never the text
  const ref = /ref ([0-9a-f]{8})/.exec(failed.error)![1]!;
  const failure = f.logged.find((line) => line.includes(`(ref ${ref})`) && line.includes("boom"));
  expect(failure).toBeDefined();
  for (const value of VALUES) expect([value, failure!.includes(value)]).toEqual([value, false]);

  // Everything removed, route by route.
  await scan("DELETE", `${W}/houses-none`, undefined); // an unknown path: a 404, scanned too
  await scan("DELETE", `${W}/temporary/api.github.com?pet=sibling`, undefined, 200);
  await scan("DELETE", `${W}/allow/pypi.org`, undefined, 200);
  await scan("DELETE", `${W}/owners/telegram/777`, undefined, 200);
  await scan("DELETE", `${W}/inboxes/feed`, undefined, 200);
  await scan("DELETE", `${W}/channels/homepod`, undefined, 200);
  await scan("DELETE", `${W}/secrets/github`, undefined, 200);
  await scan("DELETE", `${W}/pets/chair?files=keep`, undefined, 200);
  await scan("DELETE", "/api/keys/api", undefined, 200);
  await scan("DELETE", "/api/kept-vms/work/old?vm=id:o", undefined, 200);
  await scan("DELETE", "/api/unreadable-agents", undefined, 200);
  await scan("DELETE", "/api/houses/spare?files=keep", undefined, 200);
  await scan("DELETE", "/api/houses/lab?files=keep", undefined, 200);

  // Coverage: every route of the table answered 2xx to some request of this test.
  const routes = f.handle.routes;
  // One concrete route per entry: an alternation would count one 2xx for every route behind it.
  for (const { method, pattern } of routes) expect([method, pattern.source, pattern.source.includes("|")]).toEqual([method, pattern.source, false]);
  expect(routes.length).toBeGreaterThan(90);
  const uncovered = routes.filter(({ method, pattern }) => !made.some((each) => each.method === method && pattern.test(each.path) && each.status >= 200 && each.status < 300));
  expect(uncovered.map(({ method, pattern }) => `${method} ${pattern.source}`)).toEqual([]);
});
