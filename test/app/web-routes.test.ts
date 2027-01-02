import { metricGap } from "../../src/core/metrics";
import { inboxesFor } from "../plugins/inbox-kit";
import { claudeAgents, withClaudeCode } from "../plugins/claude-code-kit";
import type { FieldCheck } from "../../src/core/channels";
import { HomeAccess } from "../../src/app/homes";
import { guardedHomes, HomeLocks } from "../../src/app/home-locks";
import { diskStatusTool } from "../../src/app/storage-tools";
import { Deletions, outcomeOf, type KeptVm } from "../../src/app/deletions";
import { oauthCookie } from "../../src/core/connect-flows";
import { Sideworkers } from "../../src/app/sideworkers";
import { PetInstructions } from "../../src/infra/pet-instructions";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import type { House } from "../../src/core/household";
import { memoryHost } from "./memory-plugin";
import { cronKit, World } from "../plugins/cron-kit";
import { HouseSkills, PetSkills } from "../../src/infra/house-skills";
import { petEnvironment, type PetEnvironment } from "../../src/app/environment";
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keyKind, knownAgents, reservedEnvOf, setupCatalogOf, type Agents } from "../../src/app/agents";
import { SourceSignins, type SourceFlow } from "../../src/app/source-signins";
import { SourceAccounts } from "../../src/app/source-accounts";
import { countFileOf } from "../../src/infra/config-count";
import type { SourceProvider } from "../../src/app/source-values";
import { outcomeLines, type AccountsOutcome } from "../../src/core/secret-sources";
import type { CredentialSourceContribution, DescribedCredentialSource, PluginContext, PluginLib } from "../../src/core/plugin";
import { VAULT_HOSTS, vaultPlugin, VaultService } from "../plugins/fixture-source";
import type { CodeSignin, DeviceSignin } from "../../src/core/credential-source";
import { createPlaceholderJwt } from "../../src/plugins/codex/daemon";
import { channelChecks, fieldRefusal } from "../../src/app/channel-fields";
import { ConfigInvalid } from "../../src/infra/config-schema";
import { configCheck, ownerProblem } from "../../src/app/kinds";
import { http, httpEndpoint, httpFeatures, withHttpChecks, withHttpKinds, withHttpPlatforms } from "../plugins/http-channel-kit";
import { slack, slackActive, slackPrivate } from "../plugins/slack-kit";
import { telegram, telegramPrivate, telegramDm, telegramGroup, telegramPlainGroup, telegramSetupDeps } from "../plugins/telegram-kit";
import { bundledRegistry } from "../plugins/http-channel-kit";
import { web, webChat } from "../../src/channel-adapters/web";
import { cookieValue, sessionCookieName, WebAuth } from "../../src/app/web-auth";
import { fieldErrors, SCOUTS_OFF_WORDS, webRoutes, withoutPaths, type WebRoutesDeps } from "../../src/app/web-routes";
import { ScoutSecretAccess } from "../../src/app/scout-secret-access";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { houseInboxSchema } from "../../src/core/house-inboxes";
import { FeatureRegistry, houseFeatures } from "../../src/core/house-features";
import type { HouseView, KeysView, KeyView, MeView, VolumesView, WorkspaceBudgetView, WriteView } from "../../src/app/web-views";
import type { InboxView } from "../../src/core/house-inboxes";
import { configParts } from "../../src/core/config-parts";
import { findHouse } from "../../src/core/household";
import { ConfigStore, type EditOptions } from "../../src/infra/config-store";
import { HouseholdError } from "../../src/core/errors";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { serveWeb, type WebAssets } from "../../src/infra/web-server";
import { fakeTelegram } from "../fake-telegram";
import { Onboarding } from "../../src/app/onboarding";
import { ChatWatches, type ChatWatchView } from "../../src/app/chat-watches";
import { BotReservations, followWrittenConfig, WrittenBots } from "../../src/app/bot-reservations";
import { setupRefusesBot } from "../../src/cli/onboard";
import type { SeenChat } from "../../src/core/channel";
import { tempDir, waitFor } from "../helpers";
import { describeCredential, keyCredentialKind } from "../../src/app/credentials";
import type { HomeVolume } from "../../src/core/names";
import { setWorkers } from "../agent-records-helpers";
import { ApprovalService } from "../../src/app/approvals";
import { approvalRoutes, type ApprovalsView } from "../../src/app/approval-routes";

const encode = (text: string) => new TextEncoder().encode(text);
const ASSETS: WebAssets = new Map([
  ["/index.html", { body: encode("<!doctype html><title>Household</title>"), type: "text/html;charset=utf-8" }],
  ["/chunk-abc.js", { body: encode("console.log(1)"), type: "text/javascript;charset=utf-8" }],
]);

const servers: { stop: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
});

/** Bot tokens the fake Bot API knows (bots 4242 and 4343), and one it does not. */
const BOT = `4242:${"A".repeat(35)}`;
const BOT_NEW = `4242:${"B".repeat(35)}`;
const OTHER_BOT = `4343:${"C".repeat(35)}`;
const UNKNOWN_BOT = `4444:${"D".repeat(35)}`;
/** The tokens of the Slack app the fake Web API knows. */
const SLACK_BOT = `xoxb-${"1".repeat(24)}`;
const SLACK_APP = `xapp-1-${"2".repeat(24)}`;

/** A Slack Web API with one workspace app (SLACK_BOT, in TTEST): the DM `conversations.open` gives each member is in `dms`; every method asked is in `calls`. */
function fakeSlack() {
  const dms = new Map([["U123", "DONE"]]);
  const calls: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const method = new URL(request.url).pathname.split("/").pop()!;
    calls.push(method);
    if (request.headers.get("authorization") !== `Bearer ${SLACK_BOT}`) return Response.json({ ok: false, error: "invalid_auth" });
    if (method === "auth.test") return Response.json({ ok: true, team_id: "TTEST", bot_id: "BBOT", user_id: "UBOT", user: "household" });
    const user = new URLSearchParams(await request.text()).get("users") ?? "";
    return Response.json({ ok: true, channel: { id: dms.get(user), user, is_im: true } });
  } });
  return { url: `http://127.0.0.1:${server.port}/`, dms, calls, stop: async () => server.stop(true) };
}
const KEY = "sk-ant-oat01-web-routes-test-key";
/** The machine the routes and the config check weigh pets against: 8 CPUs, 16 GiB. */
const HOST = { cpus: 8, memoryMiB: 16384 };

const CONFIG =
  `# my household\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work: # the rich house\n    network:\n      allow: [github.com] # keep me\n    pets:\n      sibling:\n        key: claude\n` +
  `    people: {owners: {telegram: [100200300]}}\n    channels:\n      - {kind: telegram-private, name: DM, token: "${BOT}", chat: 100200300, pets: [sibling]}\n`;

function setup(config = CONFIG, networkRequests?: WebRoutesDeps["networkRequests"], modelCatalog?: WebRoutesDeps["modelCatalog"], environment?: (store: ConfigStore) => PetEnvironment, terminalSnapshot?: WebRoutesDeps["terminalSnapshot"], _scheduler?: undefined, ownerApi?: WebRoutesDeps["pluginOwnerApi"], monitoring?: WebRoutesDeps["monitoring"], sideworkers?: WebRoutesDeps["sideworkers"], onboarding?: (store: ConfigStore, telegramApi: string) => Onboarding, currentBoot?: WebRoutesDeps["currentBoot"], more?: (telegramApi: string, store: ConfigStore) => Partial<WebRoutesDeps>) {
  const dir = tempDir();
  const telegram = fakeTelegram(BOT, BOT_NEW, OTHER_BOT);
  servers.push({ stop: async () => telegram.stop() });
  const slack = fakeSlack();
  servers.push(slack);
  const configFile = join(dir, "household.yaml");
  writeFileSync(configFile, config);
  const auth = new WebAuth(new SqliteStore(":memory:"));
  const applied: string[] = [];
  const logged: string[] = [];
  const added: string[] = [];
  let applyError: Error | undefined;
  let applyHold: Promise<void> | undefined;
  let statesError: Error | undefined;
  // The HTTP channel plugin on, as a daemon has it by default: its kind, platform, token check and kept switch.
  const store = new ConfigStore(configFile, withHttpKinds, reservedEnvOf(claudeAgents()), configCheck(claudeAgents(), HOST, withHttpPlatforms));
  const inboxPosts: string[] = [];
  const inboxPets: string[] = [];
  const houseInboxes = inboxesFor(new SqliteStore(":memory:"), { post: async (_h, _i, event) => { inboxPosts.push(event.title); }, pet: (_h, _i, pet) => { inboxPets.push(pet); } });
  /**
   * A connector kind's routes as core's frame answers them (a plugin's, Google's), reduced to what the web layer decides:
   * which requests reach them. Its sign-in sets the callback's own cookie; its callback refuses a state it never made.
   */
  const connectorRoutes = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (url.pathname === "/api/houses/work/connectors/google" && request.method === "GET") return Response.json({ kind: "google", connections: [] });
    if (url.pathname === "/api/houses/work/connectors/google/flows" && request.method === "POST") return Response.json({ id: "flow-1", url: "https://accounts.google.com/o/oauth2/v2/auth?state=s" }, { headers: { "set-cookie": oauthCookie(url.port, "google", cookieValue(request.headers.get("cookie"), sessionCookieName(url.port))!) } });
    if (url.pathname === "/api/connectors/google/callback") return new Response("This sign-in expired or does not match this admin.", { status: 400, headers: { "set-cookie": oauthCookie(url.port, "google", "", true) } });
    return undefined;
  };
  const problems = new Map<string, string>();
  /** The VMs kept since their bots left the config by hand, as the daemon would list them; the intents recorded. */
  const kept: KeptVm[] = [];
  const deletions = new Deletions(new SqliteStore(":memory:"));
  /** The reload queue as removals see it: whether a job runs, and what they wait for. */
  const removalQueue = { busy: false, hold: Promise.resolve() as Promise<unknown> };
  // Telegram's token checks as its activation gives them (asking the fake Bot API), and its setup's wait when given.
  // Slack's as its activation gives them, over the fake Slack; its setup finds a member's DM there.
  const slackOn = slackActive(slack.url);
  const checks = new Map([...withHttpChecks(channelChecks(), telegram.url), ...slackOn.checks]);
  const made = onboarding?.(store, telegram.url);
  const server = serveWeb({
    port: 0,
    assets: ASSETS,
    handle: webRoutes({
      connectorRoutes,
      auth,
      houseInboxes,
      sideworkers,
      monitoring,
      currentBoot,
      ...(ownerApi ? { pluginOwnerApi: ownerApi } : {}),
      instructions: guardedHomes(new HomeAccess(new HomeLocks(), () => undefined, async () => {}), async () => {}, new PetInstructions(join(dir, "homes")), new PetSkills(join(dir, "homes"))).instructions,
      skills: new HouseSkills(join(dir, "house-skills")),
      petSkills: guardedHomes(new HomeAccess(new HomeLocks(), () => undefined, async () => {}), async () => {}, new PetInstructions(join(dir, "homes")), new PetSkills(join(dir, "homes"))).skills,
      skillAdded: (house, pet, name) => added.push(`${house}/${pet ?? "*"}:${name}`),
      networkRequests,
      modelCatalog,
      terminalSnapshot,
      environment: environment?.(store),
      config: store,
      agents: claudeAgents(),
      channelKinds: withHttpKinds(),
      platforms: withHttpPlatforms(),
      checks,
      features: httpFeatures(),
      resolveChat: slackOn.resolveChat,

      apply: async () => {
        applied.push("reload");
        await applyHold;
        houseInboxes.setHouses((await store.load()).houses);
        if (applyError) throw applyError;
      },
      petStates: async () => {
        if (statesError) throw statesError;
        return [{ house: "work", pet: "sibling", agent: "claude-code-tmux", container: "household.work.sibling", state: "running" }];
      },
      channelProblem: (house, key) => problems.get(`${house}/${key}`),
      removal: { deletions, kept: () => kept, vm: (house, pet) => { const found = kept.find((vm) => vm.house === house && vm.pet === pet); return found?.vm ? { vm: found.vm } : undefined; }, vms: (house) => kept.filter((vm) => vm.house === house).map((vm) => vm.pet), heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined,
        exclusive: async (job) => { await removalQueue.hold; return job(); }, busy: () => removalQueue.busy,
        outcome: (id, pet) => outcomeOf(pet, deletions.all().find((intent) => intent.id === id), undefined) },
      state: () => "running",
      version: "0.1.0",
      events: new EventLog(join(dir, "events.jsonl"), (line) => logged.push(line)),
      host: HOST,
      applyWaitMs: 200,
      ...(made ? { onboarding: made, setupRoutes: telegramSetupDeps(telegram.url).routes(store, () => made, { kinds: withHttpKinds(), platforms: withHttpPlatforms(), checks }) } : {}),
      ...more?.(telegram.url, store),
    }),
  });
  servers.push(server);
  const origin = `http://127.0.0.1:${server.port}`;
  const name = `household_session_${server.port}`;
  let session = "";
  const cookie = () => `household_session_1=other; ${name}=${session}`;
  /** A request as the UI makes it: right Host (fetch sets it), this origin, the session cookie once signed in. */
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      method,
      redirect: "manual",
      headers: { origin, ...(session ? { cookie: cookie() } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  const signIn = async () => {
    houseInboxes.setHouses((await store.load()).houses);
    const response = await call("GET", `/login?token=${auth.mintToken()}`);
    session = new RegExp(`${name}=([^;]+)`).exec(response.headers.get("set-cookie") ?? "")![1]!;
    return response;
  };
  const text = () => Bun.file(configFile).text();
  return {
    auth, origin, name, call, signIn, text, applied, logged, cookie, configFile, store, telegram, slack, dir, added, kept, deletions, removalQueue,
    problems, inboxPosts, inboxPets, houseInboxes,
    failApply: (error: Error) => (applyError = error),
    /** Reloads wait for `hold` (a bot starting, say). */
    holdApply: (hold: Promise<void>) => (applyHold = hold),
    failStates: (error: Error) => (statesError = error),
  };
}

test("signing in: the link sets this port's session cookie and sends the browser to /, without the token; a used link fails", async () => {
  const { auth, call, name } = setup();
  const token = auth.mintToken();
  const response = await call("GET", `/login?token=${token}`);
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/");
  expect(response.headers.get("set-cookie")).toMatch(new RegExp(`^${name}=[\\w-]{43}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800$`));
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");

  const again = await call("GET", `/login?token=${token}`);
  expect(again.headers.get("location")).toBe("/?signin=failed");
  expect(again.headers.get("set-cookie")).toBeNull();
});

test("many failed sign-ins do not lock the owner out", async () => {
  const { auth, call } = setup();
  for (let i = 0; i < 20; i++) expect((await call("GET", `/login?token=wrong${i}`)).headers.get("location")).toBe("/?signin=failed");
  expect((await call("GET", `/login?token=${auth.mintToken()}`)).headers.get("location")).toBe("/");
});

test("without a session: the page (the sign-in screen) and its files, but /api answers 401; every answer has the security headers", async () => {
  const { call } = setup();
  for (const path of ["/", "/houses/work", "/chunk-abc.js"]) {
    const response = await call("GET", path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  }
  expect(await (await call("GET", "/houses/work")).text()).toContain("<title>Household</title>");
  for (const [method, path] of [["GET", "/api/me"], ["GET", "/api/houses"], ["POST", "/api/houses"], ["DELETE", "/api/houses/work"]] as const) {
    const response = await call(method, path, method === "POST" ? { name: "lab" } : undefined);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "not signed in: run `house dashboard`" });
  }
});

test("another port's cookie of the same session id is not this one's", async () => {
  const { call, signIn, origin, cookie } = setup();
  await signIn();
  const theirs = cookie().replace(/household_session_\d+=/g, "household_session_1=");
  expect((await fetch(`${origin}/api/me`, { headers: { cookie: theirs } })).status).toBe(401);
  expect((await call("GET", "/api/me")).status).toBe(200);
});

test("a request naming another host (DNS rebinding, a container's host.docker.internal) is refused, signed in or not", async () => {
  const { call, signIn, origin } = setup();
  await signIn();
  const port = new URL(origin).port;
  for (const host of ["evil.example", `evil.example:${port}`, `host.docker.internal:${port}`, "127.0.0.1:1"]) {
    expect((await call("GET", "/api/houses", undefined, { host })).status).toBe(421);
    expect((await call("GET", "/", undefined, { host })).status).toBe(421);
  }
  expect((await call("GET", "/", undefined, { host: `localhost:${port}`, origin: `http://localhost:${port}` })).status).toBe(200);
});

test("a write must come from this origin: none or another is refused before anything changes", async () => {
  const { call, signIn, text, applied, origin, cookie } = setup();
  await signIn();
  const before = await text();
  expect((await call("POST", "/api/houses", { name: "lab" }, { origin: "http://evil.example" })).status).toBe(403);
  expect((await call("POST", "/api/houses", { name: "lab" }, { origin: "http://localhost:1" })).status).toBe(403);
  expect((await fetch(`${origin}/api/houses/work`, { method: "DELETE", headers: { cookie: cookie() } })).status).toBe(403);
  expect(await text()).toBe(before);
  expect(applied).toEqual([]);
});

test("sign-out ends the session", async () => {
  const { call, signIn, name } = setup();
  await signIn();
  expect((await call("GET", "/api/me")).status).toBe(200);
  const out = await call("POST", "/api/logout");
  expect(out.status).toBe(204);
  expect(out.headers.get("set-cookie")).toStartWith(`${name}=; `);
  expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
  expect((await call("GET", "/api/me")).status).toBe(401);
});

test("houses: list and one, with the hosts their pets' agents add; me", async () => {
  const { call, signIn } = setup();
  await signIn();
  expect(await (await call("GET", "/api/me")).json()).toEqual({
    version: "0.1.0",
    state: "running",
    // Its permission modes as claude calls them, bypass by default.
    agents: expect.arrayContaining([{ name: "claude-code-tmux", label: "Claude Code", description: expect.any(String), accountSignin: null, terminal: true, attach: ["tmux", "attach-session", "-t", "main"], dynamicModels: false, modelOptions: expect.any(Array), models: ["opus", "sonnet", "haiku", "fable"], defaultModel: "opus", modes: [{ id: "auto", label: "Auto" }, { id: "manual", label: "Manual" }, { id: "acceptEdits", label: "Accept edits" }, { id: "plan", label: "Plan" }, { id: "bypassPermissions", label: "Bypass permissions" }, { id: "dontAsk", label: "Don't ask" }], defaultMode: "bypassPermissions", settings: [expect.objectContaining({ key: "claudeAiConnectors", checkbox: true, petOnly: true, defaultLabel: "disabled" }), { key: "subagentModel", label: "Subagent model", description: expect.any(String), options: [{ id: "opus", label: "opus" }, { id: "sonnet", label: "sonnet" }, { id: "haiku", label: "haiku" }, { id: "fable", label: "fable" }], defaultLabel: "the bot's own model" }], providers: ["anthropic"] }]),
    // The kinds, with their own fields, as their adapters describe them; the web chat's is built in (no form offers it).
    // Their own fields' schemas stay on the server: a form renders the fields as they are.
    // The bundled messengers' first (Telegram's, then the HTTP channel's), then core's.
    channelKinds: [telegramDm, telegramGroup, telegramPlainGroup, telegramPrivate, httpEndpoint, slackPrivate, webChat].map(({ schema: _schema, ...spec }) => spec),
    platforms: [telegram, http, slack, web].map(({ valid: _valid, botOf: _bot, ...spec }) => spec), // its checks stay on the server
    providers: ["anthropic", "openai"],
    // What setup offers, from the declarations: with no sources given here, the harnesses' pasted keys alone.
    setup: { providers: [expect.objectContaining({ id: "anthropic", harness: "claude-code-tmux" }), expect.objectContaining({ id: "openai", harness: "codex-app-server" })], methods: ["claude-subscription", "anthropic-api", "openai-api"].map((id) => expect.objectContaining({ id })) },
    // What the harnesses keep for themselves: the forms refuse a secret's variable among them as the server does.
    reservedEnv: ["ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_"],
    noteMax: 200,
    host: HOST, // the most one pet may be given
  });
  expect(telegramPrivate).toMatchObject({ platform: "telegram", audience: "private", chat: { key: "chat" }, fields: [{ key: "token", mono: true, wide: true }] });
  const work: HouseView = {
    name: "work",
    features: { preview: false, sideworkers: true, scouts: false, inboxes: false, httpChannels: false },
    preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" },
    resources: expect.objectContaining({ revision: "none" }),
    sideworkerProfiles: [],
    parts: { features: expect.stringMatching(/^[0-9a-f]{16}$/), sideworkerProfiles: "none" },
    allow: [
      { host: "github.com", byAgent: false },
      { host: "api.anthropic.com", byAgent: true },
    ],
    owners: [{ platform: "telegram", id: "100200300", note: null, problem: null, ref: expect.stringMatching(/^\d+\.[0-9a-f]{16}$/) }],
    channels: [
      // Never its token (write-only): what it is, its bot (its id until Telegram has said its @username), and what tells it apart.
      { id: expect.stringMatching(/^0\.[0-9a-f]{16}$/) as never, kind: "telegram-private", platform: "telegram", label: "Telegram Bot DM (threaded)", name: "DM", ownName: "DM", note: null, fields: { token: "" }, secrets: { token: { ...describeCredential(BOT, "token"), createdAt: null, updatedAt: null } }, shown: { token: expect.stringMatching(/^(bot 4242|@fake_bot)$/) as never }, chat: "100200300", pets: ["sibling"], default: "sibling", forwardGeneral: false, problem: null },
    ],
    pets: [{ name: "sibling", cpus: 2, memoryMiB: 1024, enabled: true, title: "Sibling", ownTitle: null, display: "🤖 Sibling", emoji: "🤖", ownEmoji: null, aliases: [], agent: "claude-code-tmux", model: "opus", reasoningEffort: null, settings: {}, lifecycle: null, mode: "bypassPermissions", key: "claude", problem: null, state: "running", homePlace: null, availability: null }],
  };
  const list = await call("GET", "/api/houses");
  expect(list.headers.get("cache-control")).toBe("no-store");
  expect(await list.json()).toEqual([work]);
  expect(await (await call("GET", "/api/houses/work")).json()).toEqual(work);
  const unknown = await call("GET", "/api/houses/home");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual({ error: "unknown workspace 'home'" });
});

test("create a house, add and remove hosts, delete it: in household.yaml with its comments, each reloaded", async () => {
  const { call, signIn, text, applied, store } = setup();
  await signIn();
  const created = await call("POST", "/api/houses", { name: "lab" });
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ house: { name: "lab", features: { preview: false, sideworkers: false, scouts: false, inboxes: false, httpChannels: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" }, resources: expect.objectContaining({ revision: expect.stringMatching(/^[0-9a-f]{16}$/) }), sideworkerProfiles: [], parts: { features: expect.stringMatching(/^[0-9a-f]{16}$/), sideworkerProfiles: "none" }, allow: [], owners: [], channels: [], pets: [] } } satisfies WriteView);
  // A new workspace: scouts and sideworkers written out off (the owner turns them on); "work", which sets none, reads as ever.
  const after = await store.load();
  expect(after.houses.find((house) => house.name === "lab")!.features).toEqual({ scouts: false, sideworkers: false });
  expect(houseFeatures(after.houses.find((house) => house.name === "work")!)).toEqual({ scouts: false, sideworkers: true });
  expect(applied).toEqual(["reload"]);

  const added = await call("POST", "/api/houses/work/allow", { host: "db.internal:5432" });
  expect(((await added.json()) as WriteView).house!.allow.map((entry) => entry.host)).toEqual(["github.com", "db.internal:5432", "api.anthropic.com"]);
  // Another editor (the CLI) adds a host meanwhile: a tab that still shows the old list removes one host, not that one.
  await store.allowHost("work", "pypi.org");
  const removed = await call("DELETE", `/api/houses/work/allow/${encodeURIComponent("db.internal:5432")}`);
  expect(((await removed.json()) as WriteView).house!.allow.map((entry) => entry.host)).toEqual(["github.com", "pypi.org", "api.anthropic.com"]);

  await call("POST", "/api/houses/work/allow", { host: "example.org" });
  const yaml = await text();
  expect(yaml).toStartWith("# my household\nkeys:\n");
  expect(yaml).toContain("# the rich house"); // the yaml library moves it below its key
  expect(yaml).toContain("allow: [ github.com, pypi.org, example.org ] # keep me");

  const deleted = await call("DELETE", "/api/houses/lab?files=keep");
  expect(await deleted.json()).toEqual({});
  expect(await text()).not.toContain("lab");
  expect(applied).toHaveLength(5);
});

test("invalid input is a 400 with the reason, an unknown house or a bad URI a 404; nothing is written or reloaded", async () => {
  const { call, signIn, text, applied } = setup();
  await signIn();
  const before = await text();
  const cases: [string, string, unknown, number, string][] = [
    ["POST", "/api/houses", { name: "Lab" }, 400, "invalid workspace name 'Lab'"],
    ["POST", "/api/houses", { name: "work" }, 400, "workspace 'work' already exists"],
    ["POST", "/api/houses", { name: 7 }, 400, "expected string"],
    ["POST", "/api/houses", "{not json", 400, "the body must be JSON"],
    ["POST", "/api/houses/work/allow", { host: "a b" }, 400, "'a b' is not host or host:port (wildcards: *.example.com, * for any public host, *:* on any port)"],
    ["POST", "/api/houses/home/allow", { host: "example.com" }, 404, "unknown workspace 'home'"],
    ["PATCH", "/api/houses/work", { telegram: null }, 405, "method not allowed"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: BOT, chat: "12", pets: ["nobody"] }, 400, "'nobody' is not a bot of workspace work"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-group", token: BOT, chat: "12" }, 400, "must be a Telegram supergroup id"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: BOT, chat: "12", phone: "+34600000000" }, 400, "a Telegram Bot DM (threaded) channel has no field 'phone' (its fields: token)"], // another kind's
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", chat: "12" }, 400, "Bot token is required"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: "telegram-work", chat: "12" }, 400, "that is not a bot token: one looks like 123456789:AAH4x… (from @BotFather)"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: UNKNOWN_BOT, chat: "12" }, 400, "Telegram does not know this bot token (revoked, or mistyped?)"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: BOT, chat: "12", pets: "sibling" }, 400, "expected array"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: BOT, chat: "100200300" }, 400, "the same chat as an earlier channel"],
    ["PATCH", "/api/houses/work/channels/1", { name: "x" }, 404, "workspace 'work' has no channel of chat '1'"],
    ["PATCH", "/api/houses/work/channels/100200300", { chat: "1" }, 400, "a channel's chat names it"], // another chat is another channel, by the schema
    ["PATCH", "/api/houses/work/channels/%20100200300%20", { phone: "1" }, 400, "has no field 'phone'"], // found by its trimmed chat
    ["PATCH", "/api/houses/home/channels/1", { token: UNKNOWN_BOT }, 404, "unknown workspace 'home'"], // before the token is looked at
    ["POST", "/api/houses/home/channels", { kind: "telegram-private", token: UNKNOWN_BOT, chat: "1" }, 404, "unknown workspace 'home'"],
    ["PATCH", "/api/houses/work/channels/777", { token: BOT }, 404, "workspace 'work' has no channel of chat '777'"],
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: BOT }, 400, "chat"],
    ["PATCH", "/api/houses/work/channels/100200300", { phone: "1" }, 400, "a Telegram Bot DM (threaded) channel has no field 'phone'"],
    ["POST", "/api/keys", { name: "gpt", provider: "mistral", value: "x" }, 400, "unknown provider 'mistral' (known: anthropic, openai)"],
    ["POST", "/api/keys", { name: "claude", provider: "anthropic", value: "x" }, 400, "key 'claude' already exists"],
    ["POST", "/api/keys", { name: "spaced", provider: "anthropic", value: "a b" }, 400, "printable ASCII without spaces"],
    // A value only Household writes: a sign-in's reference (any harness's), a bot's placeholder; refused as typed.
    ["POST", "/api/keys", { name: "typed", provider: "anthropic", value: " claude-signin:org-1 " }, 400, "that value is how Household refers to a Claude sign-in it keeps itself, not a key: sign in through Household instead"],
    ["POST", "/api/keys", { name: "typed", provider: "openai", value: "codex-chatgpt:acct-1" }, 400, "that value is how Household refers to a ChatGPT subscription it keeps itself, not a key"],
    ["POST", "/api/keys", { name: "typed", provider: "anthropic", value: `sk-ant-oat01-household-placeholder-${"x".repeat(71)}AA` }, 400, "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself"],
    // A ChatGPT subscription's placeholder is made per account: no value the harness takes as a key, refused all the same.
    ["POST", "/api/keys", { name: "typed", provider: "openai", value: createPlaceholderJwt("acct-1") }, 400, "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself"],
    ["PATCH", "/api/keys/claude", { value: "claude-signin:org-1" }, 400, "that value is how Household refers to a Claude sign-in it keeps itself"],
    // Codex's placeholders written over a key's value: refused too (the API key's by its value, a sign-in's by its suffix).
    ["PATCH", "/api/keys/claude", { value: ` ${createPlaceholderJwt("acct-2")} ` }, 400, "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself"],
    ["POST", "/api/keys", { name: "typed", provider: "openai", value: "sk-household-codex-placeholder-not-a-real-key" }, 400, "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself"],
    ["PATCH", "/api/keys/nope", { note: "x" }, 404, "unknown key 'nope'"],
    ["DELETE", "/api/keys/claude", undefined, 400, "key 'claude' is in use by work/sibling: give it another key first"], // one check, the store's
    ["POST", "/api/houses/work/pets", { name: "chair", key: "nope" }, 400, "bot work/chair: unknown key 'nope' (one of: claude)"],
    ["POST", "/api/houses/work/pets", { name: "chair" }, 400, "bot work/chair: no key: name the key it runs on (key:; one of: claude)"], // always named
    ["POST", "/api/houses/work/channels", { kind: "telegram-private", token: BOT, chat: "abc" }, 400, "must be a Telegram chat id"],
    ["POST", "/api/houses/work/channels", { kind: "web", chat: "admin" }, 400, "Web chat is built in: every workspace has it, and it is not added or changed as a channel"],
    ["POST", "/api/houses/work/channels", { kind: "whatsapp", chat: "1" }, 400, "unknown channel kind 'whatsapp' (known: telegram-dm, telegram-group, telegram-plain-group, telegram-private, http-endpoint, slack-private)"],
    ["POST", "/api/houses/work/owners", { platform: "web", id: "admin" }, 400, "Web chat's owner is built in"],
    ["POST", "/api/houses/work/owners", { platform: "telegram", id: " " }, 400, "is not a person's id"],
    ["POST", "/api/houses/work/owners", { platform: "telegram", id: "@oleg" }, 400, "'@oleg' is not a Telegram user id (A number; @userinfobot tells yours)"], // the platform's check
    ["POST", "/api/houses/work/owners", { platform: "telegram", id: "9007199254740992" }, 400, "is not a Telegram user id"], // past 2^53 - 1
    ["POST", "/api/houses/work/owners", { platform: "Telegram", id: "1" }, 400, "unknown platform 'Telegram' (known: telegram, http, slack)"],
    // What this build doesn't have is refused when saved, in the words it always had (a config may hold it: B12).
    ["PATCH", "/api/houses/work/owners/whatsapp/1", { note: "Vera" }, 400, "unknown platform 'whatsapp' (known: telegram, http, slack)"],
    ["PATCH", "/api/keys/claude", { provider: "mistral", value: "x" }, 400, "unknown provider 'mistral' (known: anthropic, openai)"],
    ["PUT", "/api/houses/work/features", { features: { teleport: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, 400, '✖ Unrecognized key: "teleport"\n  → at features'],
    ["POST", "/api/houses/work/owners", { id: "7" }, 400, "platform"],
    ["POST", "/api/houses/work/pets", { name: "Chair" }, 400, "invalid bot name 'Chair'"],
    ["POST", "/api/houses/work/pets", { name: "sibling" }, 400, "bot 'sibling' already exists"],
    ["POST", "/api/houses/work/pets", { name: "chair", model: "gpt-9" }, 400, "unknown model 'gpt-9' for harness claude-code-tmux (its models: opus, sonnet, haiku, fable)"],
    ["POST", "/api/houses/work/pets", { name: "chair", agent: "codex" }, 400, "unknown harness 'codex'"],
    ["POST", "/api/houses/work/pets", { name: "chair", key: "claude", mode: "yolo" }, 400, "unknown mode 'yolo' for harness claude-code-tmux (its modes: auto, manual, acceptEdits, plan, bypassPermissions, dontAsk)"],
    ["PATCH", "/api/houses/work/pets/sibling", { aliases: ["a, b"] }, 400, "an alias has no , : or line break"],
    ["PATCH", "/api/houses/work/pets/sibling", { emoji: "🦉🦉" }, 400, "must be one emoji"],
    ["PATCH", "/api/houses/work/pets/nobody", { title: "X" }, 404, "workspace 'work' has no bot 'nobody'"],
    ["DELETE", "/api/houses/work/pets/nobody?files=keep", undefined, 404, "workspace 'work' has no bot 'nobody'"],
    ["DELETE", "/api/houses/home?files=keep", undefined, 404, "unknown workspace 'home'"],
    ["GET", "/api/houses/%E0%A4%A", undefined, 404, "not found"],
    ["DELETE", "/api/houses/work/allow/%E0%A4%A", undefined, 404, "not found"],
    ["PUT", "/api/houses/work", {}, 405, "method not allowed"],
    ["GET", "/api/nothing", undefined, 404, "not found"],
  ];
  for (const [method, path, body, status, error] of cases) {
    const response = await call(method, path, body);
    expect([method, path, response.status]).toEqual([method, path, status]);
    expect(((await response.json()) as { error: string }).error).toContain(error);
  }
  expect(await text()).toBe(before);
  expect(applied).toEqual([]);
});

test("error bodies carry no absolute paths; an unexpected failure is a generic 500, its details in the log", async () => {
  expect(withoutPaths("invalid config /Users/me/.config/household/household.yaml:\n✖ at houses.work")).toBe("invalid config household.yaml:\n✖ at houses.work");
  expect(withoutPaths("'db.internal:5432' and http://127.0.0.1:8780/login stay")).toBe("'db.internal:5432' and http://127.0.0.1:8780/login stay");

  const { call, signIn, configFile } = setup();
  await signIn();
  writeFileSync(configFile, "houses:\n  work:\n    netwrok: {}\n");
  const invalid = await call("GET", "/api/houses");
  expect(invalid.status).toBe(400);
  const { error } = (await invalid.json()) as { error: string };
  expect(error).toStartWith("invalid config household.yaml:");
  expect(error).not.toContain(configFile);
  // An owner's error (it names the config's path; no bot is told it) reads here as before: 400, its path cut.
  writeFileSync(configFile, "houses: [\n");
  const unreadable = await call("GET", "/api/houses");
  expect(unreadable.status).toBe(400);
  const yaml = ((await unreadable.json()) as { error: string }).error;
  expect(yaml).toStartWith("invalid YAML in household.yaml:");
  expect(yaml).not.toContain(configFile);

  writeFileSync(configFile, CONFIG);
  const broken = setup();
  await broken.signIn();
  broken.failApply(new Error("docker exploded in /Users/me/secret-place"));
  const notApplied = await broken.call("POST", "/api/houses", { name: "lab" });
  expect(notApplied.status).toBe(500);
  expect(await notApplied.json()).toEqual({ error: "saved in household.yaml, but the daemon could not apply it: see its log" });
  expect(await broken.text()).toContain("lab:");
  expect(broken.logged.some((line) => line.includes("ERROR"))).toBe(false); // the reload logs its own failure

  broken.failStates(new Error("docker ps failed in /Users/me/secret-place"));
  const internal = await broken.call("GET", "/api/houses");
  expect(internal.status).toBe(500);
  const told = (await internal.json() as { error: string }).error;
  expect(told).toMatch(/^internal error \(ref [0-9a-f]{8}\): see Household's log$/);
  const ref = /ref ([0-9a-f]{8})/.exec(told)![1]!;
  expect(broken.logged.some((line) => line.includes(`web: GET /api/houses failed (ref ${ref})`) && line.includes("docker ps failed in /Users/me/secret-place"))).toBe(true);
});

test("a channel can be created before assigning bots and owners, and the last owner can be removed", async () => {
  const { call, signIn, store, applied } = setup();
  await signIn();
  expect((await call("POST", "/api/houses", { name: "lab" })).status).toBe(201);
  const added = await call("POST", "/api/houses/lab/channels", { kind: "telegram-dm", token: OTHER_BOT, chat: "555", pets: [] });
  expect(added.status).toBe(201);
  expect((await added.json() as WriteView).house).toMatchObject({ owners: [], channels: [{ chat: "555", pets: [] }] });

  expect((await call("POST", "/api/houses/lab/pets", { name: "helper", key: "claude" })).status).toBe(201);
  const assigned = await call("PATCH", "/api/houses/lab/channels/555", { pets: ["helper"] });
  expect(assigned.status).toBe(200);
  expect((await assigned.json() as WriteView).house).toMatchObject({ owners: [], channels: [{ chat: "555", pets: ["helper"] }] });

  expect((await call("POST", "/api/houses/lab/owners", { platform: "telegram", id: "555" })).status).toBe(201);
  const removed = await call("DELETE", "/api/houses/lab/owners/telegram/555");
  expect(removed.status).toBe(200);
  expect((await removed.json() as WriteView).house).toMatchObject({ owners: [], channels: [{ chat: "555", pets: ["helper"] }] });
  expect((await store.load()).houses.find((house) => house.name === "lab")).toMatchObject({ people: { owners: [] }, channels: [{ chat: "555", pets: ["helper"] }] });
  expect(applied).toHaveLength(6);
});

test("channels, owners and pets: added, changed and removed in household.yaml (comments kept), each reloaded; a pet removed leaves its channels", async () => {
  const { call, signIn, text, applied, problems } = setup(CONFIG.replace("      sibling:\n", "      sibling: # the first\n"));
  await signIn();
  const house = async (response: Response) => ((await response.json()) as WriteView).house!;

  // Owners: one more, then it goes again.
  const oleg = { platform: "telegram" as const, id: "100200300", note: null, problem: null, ref: expect.stringMatching(/^\d+\.[0-9a-f]{16}$/) };
  expect((await house(await call("POST", "/api/houses/work/owners", { platform: "telegram", id: "777" }))).owners).toEqual([oleg, { platform: "telegram" as const, id: "777", note: null, problem: null, ref: expect.stringMatching(/^\d+\.[0-9a-f]{16}$/) }]);
  expect(await text()).toContain("{ owners: { telegram: [ 100200300, 777 ] } }"); // the flow style the file had
  const noted = await house(await call("PATCH", "/api/houses/work/owners/telegram/777", { note: " Vera " }));
  expect(noted.owners[1]).toEqual({ platform: "telegram", id: "777", note: "Vera", problem: null, ref: expect.stringMatching(/^\d+\.[0-9a-f]{16}$/) });
  expect((await call("PATCH", "/api/houses/work/owners/telegram/1", { note: "x" })).status).toBe(404);
  expect((await house(await call("POST", "/api/houses/work/owners", { platform: "telegram", id: "778", note: "test" }))).owners[2]).toMatchObject({ id: "778", note: "test" });
  await call("DELETE", "/api/houses/work/owners/telegram/778");
  expect((await house(await call("DELETE", "/api/houses/work/owners/telegram/777"))).owners).toEqual([oleg]);

  // Pets: added with its agent and model, changed.
  const added = await call("POST", "/api/houses/work/pets", { name: "chair", title: "Chair", aliases: ["Armchair"], agent: "claude-code-tmux", model: "sonnet", key: "claude" });
  expect(added.status).toBe(201);
  expect((await house(added)).pets[1]).toMatchObject({ name: "chair", title: "Chair", ownTitle: "Chair", aliases: ["Armchair"], model: "sonnet" });
  expect((await house(await call("PATCH", "/api/houses/work/pets/chair", { emoji: "🪑" }))).pets[1]).toMatchObject({ emoji: "🪑", ownEmoji: "🪑" });
  const changed = await house(await call("PATCH", "/api/houses/work/pets/chair", { title: null, emoji: null, aliases: [], model: "haiku" }));
  expect(changed.pets[1]).toMatchObject({ title: "Chair", ownTitle: null, display: "🤖 Chair", emoji: "🤖", ownEmoji: null, aliases: [], model: "haiku", problem: null });
  expect(changed.pets[0]).toMatchObject({ model: "opus" });

  // Channels: a second one with both pets (default required), changed, a problem shown.
  const channel = { kind: "telegram-private", token: OTHER_BOT, chat: "555", name: "Home", note: "test bot", pets: ["sibling", "chair"], default: "chair" };
  const two = await house(await call("POST", "/api/houses/work/channels", channel));
  expect(two.channels[1]).toEqual({ id: expect.stringMatching(/^1\.[0-9a-f]{16}$/) as never, kind: "telegram-private", platform: "telegram", label: "Telegram Bot DM (threaded)", name: "Home", ownName: "Home", note: "test bot", fields: { token: "" }, secrets: { token: { ...describeCredential(OTHER_BOT, "token"), createdAt: null, updatedAt: null } }, shown: { token: "@fake_bot" }, chat: "555", pets: ["sibling", "chair"], default: "chair", forwardGeneral: false, problem: null });
  const noDefault = await call("POST", "/api/houses/work/channels", { ...channel, chat: "556", default: null });
  expect(((await noDefault.json()) as { error: string }).error).toContain("default is required when a channel has two bots or more");
  problems.set("work/telegram-private:555", "bot secret 'telegram-home' is missing or unreadable");
  const edited = await house(await call("PATCH", "/api/houses/work/channels/555", { name: null }));
  expect(edited.channels[1]).toMatchObject({ name: "Telegram Bot DM (threaded)", ownName: null, chat: "555", problem: "bot secret 'telegram-home' is missing or unreadable" });
  // Forwarding General: a switch of a threaded channel; refused for a plain DM, which has no General.
  expect((await house(await call("PATCH", "/api/houses/work/channels/555", { forwardGeneral: true }))).channels[1]).toMatchObject({ forwardGeneral: true });
  expect((await house(await call("PATCH", "/api/houses/work/channels/555", { forwardGeneral: false }))).channels[1]).toMatchObject({ forwardGeneral: false });
  const plainDm = await call("POST", "/api/houses/work/channels", { kind: "telegram-dm", token: OTHER_BOT, chat: "557", pets: [], forwardGeneral: true });
  expect(((await plainDm.json()) as { error: string }).error).toContain("forwarding General is only for");

  // Removing chair, the default of a channel that keeps one pet: it leaves that channel, sibling is its default now.
  const removed = await house(await call("DELETE", "/api/houses/work/pets/chair?files=keep"));
  expect(removed.pets.map((pet) => pet.name)).toEqual(["sibling"]);
  expect(removed.channels[1]).toMatchObject({ pets: ["sibling"], default: "sibling" });
  expect((await house(await call("DELETE", "/api/houses/work/channels/555"))).channels).toHaveLength(1);

  const yaml = await text();
  expect(yaml).toStartWith("# my household\n");
  expect(yaml).toContain("# the first");
  expect(yaml).toContain("# keep me");
  expect(yaml).not.toContain("chair");
  expect(applied).toHaveLength(14); // every write but the refused ones
});

test("a pet that is the default of a channel keeping two pets or more is not removed: the owner picks another default", async () => {
  const config = CONFIG.replace("      sibling:\n        key: claude\n", "      sibling:\n        key: claude\n      chair: {key: claude}\n      desk: {key: claude}\n").replace("pets: [sibling]}", "pets: [sibling, chair, desk], default: chair}");
  const { call, signIn, text, applied } = setup(config);
  await signIn();
  const before = await text();
  const refused = await call("DELETE", "/api/houses/work/pets/chair?files=keep");
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: string }).error).toBe("chair is the default of channel DM (chat 100200300), which has other bots: make another one its default first");
  expect(await text()).toBe(before);
  expect(applied).toEqual([]);
  // Not the default: it just leaves the channel.
  const removed = (await (await call("DELETE", "/api/houses/work/pets/desk?files=keep")).json()) as WriteView;
  expect(removed.house!.channels[0]).toMatchObject({ pets: ["sibling", "chair"], default: "chair" });
});

test("removing a bot or a workspace asks for their VMs' deletion; a kept VM is deleted by its own route, the one listed, never through the config", async () => {
  const { call, signIn, text, kept, deletions } = setup();
  await signIn();
  kept.push({ house: "work", pet: "old", state: "stopped", vm: "id:o" }, { house: "gone", pet: "older", state: "stopped", vm: "id:g" }, { house: "work", pet: "desk", state: "stopped", vm: "id:d" });
  expect(await (await call("GET", "/api/kept-vms")).json()).toEqual(kept);
  const before = await text();
  // What becomes of the files is never assumed: without the owner's choice, refused before anything is asked or edited.
  for (const [path, said] of [
    ["/api/houses/work/pets/sibling", "say what becomes of the bot's files: files=keep (its home folder archived, with its memory) or files=delete"],
    ["/api/houses/work/pets/old?files=archive", "say what becomes of the bot's files: files=keep (its home folder archived, with its memory) or files=delete"],
    // A workspace's: its bots' files, each one's home.
    ["/api/houses/work", "say what becomes of its bots' files: files=keep (each one's home folder archived, with its memory) or files=delete"],
  ]) {
    const refused = await call("DELETE", path!);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(said!);
  }
  expect(await text()).toBe(before);
  expect(deletions.all()).toEqual([]);
  // Kept: only its deletion is asked; the config does not change.
  expect((await call("DELETE", "/api/houses/work/pets/old?files=keep")).status).toBe(200);
  expect(await text()).toBe(before);
  expect((await call("DELETE", "/api/houses/gone?files=keep")).status).toBe(200);
  // The kept VM route: the one listed, by its identity; refused for a bot of the config or another VM.
  const refusedBot = await call("DELETE", "/api/kept-vms/work/sibling?vm=id:s");
  expect(refusedBot.status).toBe(409);
  expect(((await refusedBot.json()) as { error: string }).error).toBe("'sibling' is a bot of workspace 'work' again: remove the bot instead");
  expect((await call("DELETE", "/api/kept-vms/work/desk?vm=id:another")).status).toBe(409);
  expect((await call("DELETE", "/api/kept-vms/work/desk")).status).toBe(400);
  expect((await call("DELETE", "/api/kept-vms/work/desk?vm=id:d")).status).toBe(200);
  expect(await text()).toBe(before);
  // In the config: it leaves it (no VM of it is known here: its intent covers none, and its files go).
  expect((await call("DELETE", "/api/houses/work/pets/sibling?files=keep")).status).toBe(200);
  expect(await text()).not.toContain("sibling:");
  expect(deletions.active().map(({ house, pet, reason, vm }) => `${house}/${pet} (${reason}) ${vm}`)).toEqual(["work/old (bot) id:o", "gone/older (workspace) id:g", "work/desk (bot) id:d", "work/sibling (bot) undefined"]);
  // Neither: refused, nothing asked.
  expect((await call("DELETE", "/api/houses/work/pets/nobody?files=keep")).status).toBe(404);
  expect((await call("DELETE", "/api/houses/nowhere?files=keep")).status).toBe(404);
  expect(deletions.active()).toHaveLength(4);
  // The owner's choice goes with each bot's deletion; a kept VM's deletion from its own route takes no files.
  expect(deletions.active().map(({ pet, files }) => `${pet}: ${files ?? "VM only"}`)).toEqual(["old: keep", "older: keep", "desk: VM only", "sibling: keep"]);
});

test("M30: a removal behind a reload shares one wait with its own reload: queued past it (202); in just inside it, its reload gets only what is left", async () => {
  const { call, signIn, kept, removalQueue, holdApply } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ applyWaitMs: 1000 }));
  await signIn();
  kept.push({ house: "work", pet: "old", state: "stopped", vm: "id:o" });
  let release!: () => void;
  removalQueue.busy = true;
  removalQueue.hold = new Promise<void>((resolve) => { release = resolve; });
  holdApply(new Promise<void>(() => {}));
  // Out of the queue at 0.8 s of its 1 s, its reload held: answered at about 1 s ("applying"), never 1.8 s.
  const started = performance.now();
  setTimeout(release, 800);
  const answer = await call("DELETE", "/api/houses/work/pets/old?files=keep");
  const took = performance.now() - started;
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ applying: true });
  expect(took).toBeLessThan(1500);
});

test("a removal behind a reload under way answers that it waits (202), then runs; one not behind a reload answers what it did", async () => {
  const { call, signIn, text, kept, deletions, removalQueue, applied } = setup();
  await signIn();
  kept.push({ house: "work", pet: "old", state: "stopped", vm: "id:o" });
  let release!: () => void;
  removalQueue.busy = true;
  removalQueue.hold = new Promise<void>((resolve) => { release = resolve; });
  const waiting = await call("DELETE", "/api/houses/work/pets/old?files=keep");
  expect(waiting.status).toBe(202);
  expect(await waiting.json()).toEqual({ queued: true });
  expect(deletions.active()).toEqual([]);
  release();
  // It runs, then reloads: its deletion is recorded by then.
  await waitFor(() => applied.length > 0);
  expect(deletions.active()).toMatchObject([{ pet: "old", vm: "id:o" }]);
  // Not behind one: the answer says what became of it.
  removalQueue.busy = false;
  const before = await text();
  kept.push({ house: "work", pet: "desk", state: "stopped", vm: "id:d" });
  expect(await (await call("DELETE", "/api/houses/work/pets/desk?files=keep")).json()).toMatchObject({ outcomes: [{ pet: "desk", vm: "pending", disk: "pending" }], deleting: ["desk"] });
  expect(await text()).toBe(before);
});

test("a removal whose config edit landed but whose record of it could not be kept says so: removed, the deletion waits for the owner", async () => {
  const { call, signIn, text, kept, deletions } = setup();
  await signIn();
  kept.push({ house: "work", pet: "sibling", state: "running", vm: "id:s" });
  const written = deletions.written.bind(deletions);
  deletions.written = () => { throw new Error("database is locked"); };
  const answer = await call("DELETE", "/api/houses/work/pets/sibling?files=keep");
  deletions.written = written;
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ unconfirmed: ["sibling"], outcomes: [{ pet: "sibling", vm: "needs-owner", disk: "kept" }] });
  expect(await text()).not.toContain("sibling:");
  expect(deletions.all()).toMatchObject([{ pet: "sibling", phase: "proposed", needsOwner: expect.stringContaining("was saved in household.yaml") }]);
});

test("a pet whose model was typed wrong in household.yaml is shown marked, and can be fixed from the page", async () => {
  const { call, signIn } = setup(CONFIG.replace("      sibling:\n        key: claude\n", "      sibling: {model: gpt-9, key: claude}\n"));
  await signIn();
  const [work] = (await (await call("GET", "/api/houses")).json()) as HouseView[];
  expect(work!.pets[0]).toMatchObject({ model: "gpt-9", problem: "unknown model 'gpt-9' for harness claude-code-tmux (its models: opus, sonnet, haiku, fable)" });
  const fixed = (await (await call("PATCH", "/api/houses/work/pets/sibling", { model: "opus" })).json()) as WriteView;
  expect(fixed.house!.pets[0]).toMatchObject({ model: "opus", problem: null });
});

test("one bot, one house, by the bot's id: another house's bot is refused; a new token of a bot goes to this house's other channels on it", async () => {
  const { call, signIn, text, logged, telegram } = setup();
  await signIn();
  const added = await call("POST", "/api/houses/work/channels", { kind: "telegram-private", token: BOT_NEW, chat: "555" });
  expect(added.status).toBe(201);
  expect((await text()).match(new RegExp(BOT_NEW, "g"))).toHaveLength(2); // DM goes on with the new token too
  expect(await text()).not.toContain(BOT);
  expect(logged.join("\n")).not.toContain(BOT_NEW);

  await call("POST", "/api/houses", { name: "home" });
  await call("POST", "/api/houses/home/owners", { platform: "telegram", id: "5" });
  const calls = telegram.sent("getMe").length;
  const before = await text();
  const refused = await call("POST", "/api/houses/home/channels", { kind: "telegram-private", token: BOT, chat: "5" });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: string }).error).toBe("@fake_bot is workspace work's bot, and a bot serves one workspace");
  expect(telegram.sent("getMe")).toHaveLength(calls + 1); // asked who it is; nothing written
  expect(await text()).toBe(before);
});

test("a bot token given in the form: checked with Telegram (not again when unchanged), kept in the config as given (trimmed), never shown back nor logged; left empty, kept", async () => {
  const { call, signIn, text, logged, telegram } = setup();
  await signIn();
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await call(method, path, body);
    return { status: response.status, answer: (await response.json()) as WriteView & { error?: string } };
  };

  const added = await send("POST", "/api/houses/work/channels", { kind: "telegram-private", token: ` ${OTHER_BOT} `, chat: "555", name: "Home" });
  expect(added.status).toBe(201);
  const asked = () => telegram.calls.filter((each) => each.method === "getMe" && each.bot === "4343").length;
  expect(asked()).toBe(1); // checked once; what it said is remembered for the view
  expect(added.answer.house!.channels[1]).toMatchObject({ fields: { token: "" }, secrets: { token: { ...describeCredential(OTHER_BOT, "token"), createdAt: null, updatedAt: null } }, shown: { token: "@fake_bot" } });
  expect(JSON.stringify(added.answer)).not.toContain(OTHER_BOT);
  expect(await text()).toContain(`token: ${OTHER_BOT}`);
  // Write-only: an edit that leaves it empty (the form never had it) keeps it, and asks Telegram nothing.
  for (const token of [undefined, "", " "]) {
    expect((await send("PATCH", "/api/houses/work/channels/555", { token, note: "kept" })).status).toBe(200);
    expect(await text()).toContain(`token: ${OTHER_BOT}`);
  }

  // Editing with the token as it is asks Telegram nothing; a changed one is checked; one Telegram refuses changes nothing.
  expect((await send("PATCH", "/api/houses/work/channels/555", { token: OTHER_BOT, name: "Home 2" })).status).toBe(200);
  expect(asked()).toBe(1);
  const before = await text();
  expect((await send("PATCH", "/api/houses/work/channels/555", { token: UNKNOWN_BOT })).answer.error).toBe("Telegram does not know this bot token (revoked, or mistyped?)");
  expect(await text()).toBe(before);
  for (const token of [BOT, BOT_NEW, OTHER_BOT, UNKNOWN_BOT]) expect(logged.join("\n")).not.toContain(token);
});

test("keys: listed with their kind, what tells the value apart (never the value) and pets; added, changed, removed (not while a pet runs on it); a pet picks one", async () => {
  const { call, signIn, text, logged, applied } = setup();
  await signIn();
  const keys = async (response: Response) => ((await response.json()) as KeysView).keys;
  const noTimes = { createdAt: null, updatedAt: null };
  const claude: KeyView = { name: "claude", provider: "anthropic", kind: "subscription", credential: describeCredential(KEY, keyCredentialKind(KEY)), ...noTimes, note: null, pets: ["work/sibling"], houses: null, allowOverage: false, allowance: null, accountConnectors: false, signin: null, source: null };
  expect(await (await call("GET", "/api/keys")).json()).toEqual([claude]);

  const added = await call("POST", "/api/keys", { name: "api", provider: "anthropic", value: " sk-ant-api03-web-routes-test ", note: "pay as you go" });
  expect(added.status).toBe(201);
  expect(await keys(added)).toEqual([claude, { name: "api", provider: "anthropic", kind: "API key", credential: describeCredential("sk-ant-api03-web-routes-test", keyCredentialKind("sk-ant-api03-web-routes-test")), ...noTimes, note: "pay as you go", pets: [], houses: null, allowOverage: false, allowance: null, accountConnectors: false, signin: null, source: null }]);
  // Two keys fit now; sibling names its own, as every pet does: nothing changes for it.
  const [work] = (await (await call("GET", "/api/houses")).json()) as HouseView[];
  expect(work!.pets[0]).toMatchObject({ key: "claude", problem: null });
  const picked = (await (await call("PATCH", "/api/houses/work/pets/sibling", { key: "api" })).json()) as WriteView;
  expect(picked.house!.pets[0]).toMatchObject({ key: "api", problem: null });
  expect(await text()).toContain("sibling:\n        key: api");

  // An edit without a value keeps it (write-only: the form never had it); a new one replaces it.
  expect(await keys(await call("PATCH", "/api/keys/claude", { note: "Max" }))).toContainEqual({ ...claude, note: "Max", pets: [] });
  expect(await text()).toContain(`value: ${KEY}`);
  expect(await keys(await call("PATCH", "/api/keys/claude", { value: "sk-ant-oat01-rotated", note: "Max" }))).toContainEqual({ ...claude, credential: describeCredential("sk-ant-oat01-rotated", keyCredentialKind("sk-ant-oat01-rotated")), note: "Max", pets: [] });
  const inUse = await call("DELETE", "/api/keys/api");
  expect(((await inUse.json()) as { error: string }).error).toBe("key 'api' is in use by work/sibling: give it another key first");
  expect(await keys(await call("DELETE", "/api/keys/claude"))).toEqual([{ name: "api", provider: "anthropic", kind: "API key", credential: describeCredential("sk-ant-api03-web-routes-test", keyCredentialKind("sk-ant-api03-web-routes-test")), ...noTimes, note: "pay as you go", pets: ["work/sibling"], houses: null, allowOverage: false, allowance: null, accountConnectors: false, signin: null, source: null }]);
  expect(applied).toHaveLength(5);
  expect(logged.some((line) => line.includes("web: key api added"))).toBe(true);
  for (const value of [KEY, "sk-ant-oat01-rotated", "sk-ant-api03-web-routes-test"]) expect(logged.join("\n")).not.toContain(value);
});

test("temporary grants are separate from config allowances; only signed-in owners may revoke one pet's without a full reload", async () => {
  let active = [{ house: "work", pet: "sibling", domain: "api.github.com", port: 443, addresses: ["140.82.112.6"], reason: "GitHub issue lookup", expiresAt: Date.now() + 900_000 }];
  active.push({ ...active[0]!, port: 22 });
  const removed: string[] = [];
  const { call, signIn, applied, text } = setup(CONFIG, {
    active: (house) => active.filter((grant) => house === undefined || grant.house === house),
    revoke: async (house, pet, domain, port = 443) => { removed.push(`${house}/${pet}/${domain}:${port}`); active = active.filter((grant) => grant.house !== house || grant.pet !== pet || grant.domain !== domain || grant.port !== port); },
  });
  expect((await call("DELETE", "/api/houses/work/temporary/api.github.com")).status).toBe(401);
  await signIn();
  const shown = await (await call("GET", "/api/houses/work")).json() as HouseView;
  expect(shown.temporary).toEqual(active);
  expect(shown.allow.some(({ host }) => host === "api.github.com")).toBe(false);
  const before = await text();
  expect((await call("DELETE", "/api/houses/work/temporary/*.github.com")).status).toBe(400);
  expect((await call("DELETE", "/api/houses/unknown/temporary/api.github.com")).status).toBe(404);
  for (const query of ["port=&pet=sibling", "port=0&pet=sibling", "port=65536&pet=sibling", "port=22.5&pet=sibling", "port=abc&pet=sibling", "port=22&port=443&pet=sibling", "port=-1&pet=sibling", "port=1e2&pet=sibling",
    "port=22", "port=22&pet=", "port=22&pet=Sibling", "port=22&pet=sibling&pet=chair"]) {
    expect((await call("DELETE", `/api/houses/work/temporary/api.github.com?${query}`)).status).toBe(400);
  }
  expect(removed).toEqual([]);
  const exact = await call("DELETE", "/api/houses/work/temporary/api.github.com?port=22&pet=sibling");
  expect(exact.status).toBe(200);
  expect(((await exact.json()) as WriteView).house!.temporary!.map(({ port }) => port)).toEqual([443]);
  const revoked = await call("DELETE", "/api/houses/work/temporary/api.github.com?pet=sibling");
  expect(revoked.status).toBe(200);
  expect(((await revoked.json()) as WriteView).house!.temporary).toEqual([]);
  expect(removed).toEqual(["work/sibling/api.github.com:22", "work/sibling/api.github.com:443"]);
  expect(applied).toEqual([]);
  expect(await text()).toBe(before);
});


test("native model picker is authenticated and scoped to an explicit key; /me advertises native discovery and mode descriptions", async () => {
  const calls: string[] = [];
  const view = { models: [{ id: "gpt-6-astra", label: "Astra" }], source: "live" as const };
  const env = setup(CONFIG, undefined, { list: async (agent, key) => { calls.push(`${agent}/${key}`); return view; } });
  expect((await env.call("GET", "/api/agents/codex-app-server/models?key=one")).status).toBe(401);
  await env.signIn();
  expect((await env.call("GET", "/api/agents/codex-app-server/models")).status).toBe(400);
  const response = await env.call("GET", "/api/agents/codex-app-server/models?key=one");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(view);
  expect(calls).toEqual(["codex-app-server/one"]);
  const me = await (await env.call("GET", "/api/me")).json() as { agents: { name: string; dynamicModels?: boolean; modes: { description?: string }[] }[] };
  const codex = me.agents.find(({ name }) => name === "codex-app-server")!;
  expect(codex.dynamicModels).toBe(true);
  expect(codex.modes.some(({ description }) => !!description)).toBe(true);
});

test("pet reasoning effort is saved, returned, preserved on unrelated writes and cleared with null", async () => {
  const { call, signIn } = setup();
  await signIn();
  const saved = await call("PATCH", "/api/houses/work/pets/sibling", { reasoningEffort: "high" });
  expect(saved.status).toBe(200);
  expect((await saved.json()).house.pets[0].reasoningEffort).toBe("high");
  const changed = await call("PATCH", "/api/houses/work/pets/sibling", { title: "Effort test" });
  expect((await changed.json()).house.pets[0].reasoningEffort).toBe("high");
  const cleared = await call("PATCH", "/api/houses/work/pets/sibling", { reasoningEffort: null });
  expect((await cleared.json()).house.pets[0].reasoningEffort).toBeNull();
});

test("bulk allowlist route requires owner session and origin, adds one atomic batch and reloads once", async () => {
  const { call, signIn, text, applied } = setup();
  const path = "/api/houses/work/allow/bulk";
  const batch = { hosts: ["github.com:443", "pypi.org", "PyPI.org:443", "files.pythonhosted.org"] };
  const before = await text();
  expect((await call("POST", path, batch)).status).toBe(401);
  await signIn();
  expect((await call("POST", path, batch, { origin: "https://evil.example" })).status).toBe(403);
  expect((await call("POST", path, { hosts: ["pypi.org", "bad host"] })).status).toBe(400);
  expect((await call("POST", path, { hosts: [] })).status).toBe(400);
  expect((await call("POST", path, { hosts: ["pypi.org"], hidden: true })).status).toBe(400);
  expect(await text()).toBe(before);
  expect(applied).toEqual([]);
  const response = await call("POST", path, batch);
  expect(response.status).toBe(200);
  const view = await response.json() as WriteView;
  expect(view.house!.allow.filter((entry) => !entry.byAgent).map((entry) => entry.host)).toEqual(["github.com", "pypi.org", "files.pythonhosted.org"]);
  expect(applied).toEqual(["reload"]);
  expect((await call("POST", path, batch)).status).toBe(200);
  expect((await call("POST", "/api/houses/missing/allow/bulk", batch)).status).toBe(404);
});


test("environment API requires sign-in, saves and runs latest script without reload, and clears it", async () => {
  const calls: unknown[][] = [];
  const result = { status: "complete" as const, logPath: "/home/pet/environment/setup.log", statusPath: "/home/pet/environment/setup.status" };
  const { call, signIn, applied, store } = setup(CONFIG, undefined, undefined, (store) => petEnvironment(store, {
    environmentSetupResult: (_h, _p, phase) => phase === "onStart" ? undefined : result,
    runEnvironmentSetup: async (...args) => { calls.push(args); return result; },
  }, (job) => job(), () => true));
  const path = "/api/houses/work/pets/sibling/environment";
  expect((await call("GET", path)).status).toBe(401);
  expect((await call("PATCH", path, { setup: "attack" })).status).toBe(401);
  expect((await call("POST", `${path}/run`, {})).status).toBe(401);
  await signIn();
  expect((await call("PATCH", path, { setup: "printf ready" })).status).toBe(200);
  expect(await (await call("GET", path)).json()).toEqual({ setup: "printf ready", onStart: null, lastRun: result, onStartLastRun: null });
  expect((await call("POST", `${path}/run`, { command: "attack" })).status).toBe(400);
  expect((await call("POST", `${path}/run`, {})).status).toBe(200);
  expect(calls).toEqual([["work", "sibling", "printf ready", "setup"]]);
  expect((await call("PATCH", path, { setup: null })).status).toBe(200);
  expect((await store.load()).houses[0]!.pets[0]!.environment).toBeUndefined();
  expect((await call("PATCH", path, { setup: "x".repeat(65537) })).status).toBe(400);
  expect((await call("GET", path.replace("sibling", "missing"))).status).toBe(404);
  expect(applied).toEqual([]);
});


test("environment restart is authenticated, validates its body and uses saved config without reload", async () => {
  const restarts: unknown[][] = [];
  const { call, signIn, applied } = setup(CONFIG, undefined, undefined, (store) => petEnvironment(store, {
    environmentSetupResult: () => undefined,
    runEnvironmentSetup: async () => { throw new Error("unexpected direct setup"); },
  }, (job) => job(), () => true, async (...args) => { restarts.push(args); }));
  const path = "/api/houses/work/pets/sibling/environment";
  expect((await call("POST", `${path}/restart`, {})).status).toBe(401);
  await signIn();
  await call("PATCH", path, { setup: "printf latest" });
  expect((await call("POST", `${path}/restart`, { setup: "attack" })).status).toBe(400);
  const response = await call("POST", `${path}/restart`, {});
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ setup: "printf latest", onStart: null, lastRun: null, onStartLastRun: null });
  expect(restarts).toEqual([["work", "sibling", "printf latest", undefined]]);
  expect((await call("POST", path.replace("sibling", "missing") + "/restart", {})).status).toBe(404);
  expect(applied).toEqual([]);
});

test("terminal requires authentication, configured pet and read-only adapter capability", async () => {
  const captures: string[][] = [];
  const env = setup(CONFIG, undefined, undefined, undefined, async (...args) => {
    captures.push(args);
    return { text: "<script>screen text</script>\n❯" };
  });
  expect((await env.call("GET", "/api/houses/work/pets/sibling/terminal")).status).toBe(401);
  expect(captures).toEqual([]);
  await env.signIn();
  for (const path of ["/api/houses/missing/pets/sibling/terminal", "/api/houses/work/pets/missing/terminal"]) {
    const response = await env.call("GET", path);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  const response = await env.call("GET", "/api/houses/work/pets/sibling/terminal?command=send-keys&session=other");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ text: "<script>screen text</script>\n❯" });
  expect(captures).toEqual([["work", "sibling", "claude-code-tmux"]]);
  expect((await env.call("POST", "/api/houses/work/pets/sibling/terminal", { command: "send-keys" })).status).toBe(405);
  expect(captures).toHaveLength(1);

  const codexConfig = CONFIG.replace(`provider: anthropic, value: ${KEY}`, "provider: openai, value: sk-test").replace("key: claude", "key: claude\n        agent: codex-app-server");
  const unsupported = setup(codexConfig, undefined, undefined, undefined, async () => { throw new Error("must not capture"); });
  await unsupported.signIn();
  const refused = await unsupported.call("GET", "/api/houses/work/pets/sibling/terminal");
  expect(refused.status).toBe(400);
  expect(refused.headers.get("cache-control")).toBe("no-store");
});

test("terminal reports unavailable VM without returning guest output", async () => {
  const env = setup(CONFIG, undefined, undefined, undefined, async () => undefined);
  await env.signIn();
  const response = await env.call("GET", "/api/houses/work/pets/sibling/terminal");
  expect(response.status).toBe(409);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ error: "the bot's terminal is unavailable; its VM must be running" });
});


test("skills routes require a session and an existing house; writes use revisions without reloading pets", async () => {
  const env = setup();
  expect((await env.call("GET", "/api/houses/work/skills")).status).toBe(401);
  await env.signIn();
  expect((await env.call("GET", "/api/houses/missing/skills")).status).toBe(404);
  const path = "/api/houses/work/skills/file";
  const created = await env.call("PUT", path, {path:"review/SKILL.md",content:"# Review",revision:null});
  expect(created.status).toBe(200);
  expect(env.added).toEqual(["work/*:review"]); // a new skill is announced to the house's pets
  const file = await created.json();
  expect((await env.call("GET", path + "?path=review%2FSKILL.md")).status).toBe(200);
  expect((await env.call("PUT", path, {...file,content:"updated"})).status).toBe(200);
  expect(env.added).toHaveLength(1); // an edit is not
  expect((await env.call("PUT", path, {...file,content:"stale"})).status).toBe(409);
  expect((await env.call("DELETE", path, {path:file.path,revision:file.revision})).status).toBe(409);
  expect((await env.call("PUT", path, {path:"../escape",content:"bad",revision:null})).status).toBe(400);
  expect((await env.call("GET", "/api/houses/work/skills")).headers.get("cache-control")).toBe("no-store");
  expect(env.applied).toEqual([]);
});

test("Household's own skills are listed read-only, and a pet's link to one is not offered for editing", async () => {
  const env = setup();
  expect((await env.call("GET", "/api/builtin-skills")).status).toBe(401);
  await env.signIn();
  const builtin = await (await env.call("GET", "/api/builtin-skills")).json() as { name: string; description: string; content: string }[];
  expect(builtin.map((skill) => skill.name)).toContain("household-sideworkers");
  expect(builtin.every((skill) => skill.name.startsWith("household-") && skill.description && skill.content.startsWith("---\n"))).toBe(true);
  // A VM links each one into the house's shared skills; the editor leaves those links out.
  await env.call("PUT", "/api/houses/work/skills/file", { path: "review/SKILL.md", content: "# Review", revision: null });
  const house = join(realpathSync(join(env.dir, "house-skills")), "work");
  symlinkSync("/opt/household/builtin-skills/household-network", join(house, "household-network"));
  symlinkSync("/opt/household/skills/.x", join(house, "household-zzz")); // a pet's, posing as one: stays in sight
  const listed = await (await env.call("GET", "/api/houses/work/skills")).json() as { path: string }[];
  expect(listed.map((entry) => entry.path)).toEqual(["household-zzz", "review", "review/SKILL.md"]);
  expect((await env.call("PUT", "/api/houses/work/skills/file", { path: "Household-x/SKILL.md", content: "#", revision: null })).status).toBe(400);
  // Their names are Household's: neither the house nor a pet may write one.
  const reserved = await env.call("PUT", "/api/houses/work/skills/file", { path: "household-network/SKILL.md", content: "# Mine", revision: null });
  expect(reserved.status).toBe(400);
  expect(((await reserved.json()) as { error: string }).error).toContain("household-");
});

test("the built-in skills listed are the ones VMs get (the assembled folder's), each a plugin gives with that plugin; a VM's link to one is left out of the editor", async () => {
  const assembled = [
    { name: "household-memory", description: "Remember.", content: "---\nname: household-memory\n---\n", plugin: { id: "memory", label: "Memory" } },
    { name: "household-network", description: "Reach a host.", content: "---\nname: household-network\n---\n" },
  ];
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ builtinSkills: () => assembled }));
  await env.signIn();
  expect(await (await env.call("GET", "/api/builtin-skills")).json()).toEqual(assembled);
  await env.call("PUT", "/api/houses/work/skills/file", { path: "review/SKILL.md", content: "# Review", revision: null });
  const house = join(realpathSync(join(env.dir, "house-skills")), "work");
  symlinkSync("/opt/household/builtin-skills/household-memory", join(house, "household-memory"));
  const listed = await (await env.call("GET", "/api/houses/work/skills")).json() as { path: string }[];
  expect(listed.map((entry) => entry.path)).toEqual(["review", "review/SKILL.md"]);
});

test("per-pet scheduled tasks (the scheduled tasks plugin's routes, and their old paths) require web auth and validate revisions and schedules", async () => {
  const kit=cronKit({world:new World([{house:"work",pet:"sibling"}])});await kit.start();
  const {call,signIn,applied}=setup(CONFIG,undefined,undefined,undefined,undefined,undefined,kit.owner);
  for (const path of ["/api/houses/work/pets/sibling/plugins/cron/tasks","/api/houses/work/pets/sibling/crons"]) {
    const fields={name:"Reminder",body:"Check status",at:new Date(kit.clock.now+3600_000).toISOString().slice(0,-1)};
    if (path.endsWith("tasks")) { expect((await call("POST",path,fields)).status).toBe(401); await signIn(); }
    const response=await call("POST",path,fields);expect(response.status).toBe(201);const job=await response.json();
    expect((await call("GET",path.replace("sibling","other"))).status).toBe(404);
    expect((await call("POST",path,{...fields,at:"yesterday"})).status).toBe(400);
    expect((await call("PUT",`${path}/${job.id}`,{...fields,revision:99})).status).toBe(409);
    expect((await call("PUT",`${path}/${job.id}`,{name:"Daily",body:"Check",cron:"0 9 * * *",revision:1})).status).toBe(200);
    expect((await call("DELETE",`${path}/${job.id}`,{revision:2})).status).toBe(200);
    const view=await (await call("GET",path)).json();expect(view.jobs.find((each:{id:string})=>each.id===job.id).state).toBe("deleted");
  }
  expect(applied).toHaveLength(0);
});

test("Household timezone is a global setting, validated and applied once", async()=>{
  const {call,signIn,text,applied}=setup();await signIn();
  expect((await call("PUT","/api/timezone",{timezone:"Not/AZone"})).status).toBe(400);
  expect((await call("PUT","/api/timezone",{timezone:"Europe/Madrid"})).status).toBe(200);
  expect(await (await call("GET","/api/timezone")).json()).toEqual({timezone:"Europe/Madrid"});
  expect(await text()).toContain("timezone: Europe/Madrid");expect(applied).toEqual(["reload"]);
});


test("memory API (the plugin's routes, and its old paths) requires auth, scopes identities, reports stale edits and exposes recovery history", async () => {
  for (const url of ["/api/houses/work/pets/sibling/plugins/memory/entries", "/api/houses/work/pets/sibling/memory"]) {
    const plugin=await memoryHost(":memory:",[{name:"work",pets:[{name:"sibling"}],features:{}}] as unknown as House[]);
    const {call,signIn,store}=setup(CONFIG,undefined,undefined,undefined,undefined,undefined,async(request)=>pluginOwnerApi({host:plugin.host,config:store,aliases:LEGACY_GRANTS.memory!.botRoutes})(request));
    expect((await call("GET",url)).status).toBe(401);
    await signIn();
    let response=await call("PUT",url,{key:"user.preference",value:"Grüß dich",revision:0});
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({revision:1,actor:"owner"});
    expect((await call("PUT",url,{key:"user.preference",value:"stale",revision:0})).status).toBe(409);
    expect((await call("GET",url.replace("sibling","missing"))).status).toBe(404);
    expect((await call("PUT",url,{key:"core",value:"x".repeat(8001),revision:0})).status).toBe(400);
    response=await call("GET",url+"?query="+encodeURIComponent("Grü"));
    expect((await response.json()).entries).toHaveLength(1);
    expect((await call("DELETE",url,{key:"user.preference",revision:1})).status).toBe(200);
    expect((await (await call("GET",url)).json()).entries).toHaveLength(0);
    expect((await (await call("GET",url+"?deleted=true")).json()).entries[0].deleted).toBe(true);
    const history=await (await call("GET",url+"/user.preference/history")).json();
    expect(history.map((v:any)=>v.value)).toEqual([null,"Grüß dich"]);
    expect((await call("PUT",url,{key:"user.preference",value:history[1].value,revision:2})).status).toBe(200);
  }
});

test("pet enabled flag defaults on and persists boolean updates without changing its other fields", async () => {
  const { call, signIn, store } = setup();
  await signIn();
  for (const enabled of [false, true]) {
    const response = await call("PATCH", "/api/houses/work/pets/sibling", { enabled });
    expect(response.status).toBe(200);
    const config = await store.load();
    expect(config.houses[0]!.pets[0]).toMatchObject({ name: "sibling", key: "claude", enabled });
    const view = await (await call("GET", "/api/houses/work")).json();
    expect(view.pets[0].enabled).toBe(enabled);
  }
  expect((await call("PATCH", "/api/houses/work/pets/sibling", { enabled: "false" })).status).toBe(400);
});


test("instruction API uses the configured adapter and detects conflicting saves", async () => {
  const { call, signIn } = setup();
  const path = "/api/houses/work/pets/sibling/instructions";
  expect((await call("GET", path)).status).toBe(401);
  await signIn();
  const initial = await (await call("GET",path)).json();
  expect(initial.path).toBe("work/CLAUDE.md");
  const response = await call("PUT",path,{content:"# My pet",revision:initial.revision});
  expect(response.status).toBe(200);
  expect((await response.json()).content).toBe("# My pet");
  expect((await call("PUT",path,{content:"stale",revision:initial.revision})).status).toBe(409);
  expect((await call("PUT",path,{content:"bad",revision:initial.revision,path:"/tmp/bad"})).status).toBe(400);
  expect((await call("GET","/api/houses/work/pets/missing/instructions")).status).toBe(404);
});


test("metrics API is authenticated, validates history range and scopes only configured pets", async () => {
  const calls: string[][] = [];
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, {
    history(house, pet, range) { calls.push([house, pet, range]); return { from: 0, to: 60_000, interval: 60_000, samples: [] }; },
  });
  const path = "/api/houses/work/pets/sibling/metrics";
  expect((await call("GET", path)).status).toBe(401);
  await signIn();
  expect((await call("GET", path + "?range=7d")).status).toBe(200);
  expect(calls).toEqual([["work", "sibling", "7d"]]);
  expect((await call("GET", path + "?range=all")).status).toBe(400);
  expect((await call("GET", path.replace("sibling", "missing"))).status).toBe(404);
  expect((await call("GET", path.replace("work", "missing"))).status).toBe(404);
  expect(calls).toHaveLength(1);
});


test("pet CPU and RAM are validated against the schema and this host, persisted, preserved on unrelated edits and resettable", async () => {
  const { call, signIn, store } = setup();
  await signIn();
  const path = "/api/houses/work/pets/sibling";
  const error = async (fields: object) => {
    const response = await call("PATCH", path, fields);
    expect(response.status).toBe(400);
    return ((await response.json()) as { error: string }).error;
  };
  for (const fields of [{cpus: 0}, {cpus: 1.5}, {cpus: 1025}, {memoryMiB: 128}, {memoryMiB: 513}]) await error(fields);
  // Beyond the host: refused, saying what it has.
  expect(await error({cpus: 9})).toBe("bot work/sibling: 9 vCPU, more than this host's 8");
  expect(await error({memoryMiB: 16384 + 128})).toBe("bot work/sibling: 16.125 GiB of RAM, more than this host's 16 GiB");
  expect((await call("PATCH", path, {cpus: 8, memoryMiB: 16384})).status).toBe(200); // all of it: a warning in the UI, not a refusal
  expect((await call("PATCH", path, {memoryMiB: 512})).status).toBe(200);
  expect((await call("PATCH", path, {cpus: 4, memoryMiB: 4096})).status).toBe(200);
  await call("PATCH", path, {title: "New name"});
  expect((await store.load()).houses[0]!.pets[0]).toMatchObject({cpus: 4, memoryMiB: 4096, title: "New name"});
  expect((await call("PATCH", path, {cpus: null, memoryMiB: null})).status).toBe(200);
  const pet = (await store.load()).houses[0]!.pets[0]!;
  expect(pet.cpus).toBeUndefined(); expect(pet.memoryMiB).toBeUndefined();
  const shown = (await (await call("GET", "/api/houses/work")).json()) as HouseView;
  expect(shown.pets[0]).toMatchObject({cpus: 2, memoryMiB: 1024}); // the defaults
});

test("a new pet joins the channels it is added with in the same write: each keeps its default, one alone needs none", async () => {
  const config = CONFIG.replace("pets: [sibling]}\n", "pets: [sibling]}\n      - {kind: telegram-private, token: \"${OTHER_BOT}\", chat: 555, pets: []}\n".replace("${OTHER_BOT}", OTHER_BOT));
  const { call, signIn, applied, text } = setup(config);
  await signIn();
  const added = await call("POST", "/api/houses/work/pets", { name: "chair", key: "claude", channels: ["100200300", "555"] });
  expect(added.status).toBe(201);
  const house = ((await added.json()) as WriteView).house!;
  expect(house.channels.map(({ chat, pets, default: first }) => ({ chat, pets, default: first }))).toEqual([
    { chat: "100200300", pets: ["sibling", "chair"], default: "sibling" }, // the one there stays the default, now written
    { chat: "555", pets: ["chair"], default: "chair" },
  ]);
  expect(await text()).toContain("pets: [ sibling, chair ],\n          default: sibling\n");
  expect(applied).toEqual(["reload"]); // one reload: it starts in its channels
  // A new pet restarts every night at 04:00 until its owner says otherwise.
  expect(house.pets.find((pet) => pet.name === "chair")!.lifecycle).toEqual({ enabled: true, every: "daily", at: "04:00", notice: 5 });
  // A chat the house has no channel of: nothing written.
  const before = await text();
  expect((await call("POST", "/api/houses/work/pets", { name: "desk", key: "claude", channels: ["999"] })).status).toBe(404);
  expect(await text()).toBe(before);
});


test("house metrics summary requires authentication and reads configured pets, a disabled one's host storage too", async () => {
  const calls: string[][] = [];
  const stopped = { ...metricGap(1, "stopped"), storage: { home: { bytes: 5, partial: false, at: 1 }, system: null, docker: null, free: null }, placement: "bot" };
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, {
    history: () => ({from: 0, to: 0, interval: 60000, samples: []}),
    latest(house, pet) { calls.push([house, pet]); return calls.length > 1 ? stopped : null; },
  });
  const path = "/api/houses/work/metrics";
  expect((await call("GET", path)).status).toBe(401);
  await signIn();
  expect(await (await call("GET", path)).json()).toEqual({ sibling: null });
  expect(calls).toEqual([["work", "sibling"]]);
  expect((await call("GET", "/api/houses/other/metrics")).status).toBe(404);
  await call("PATCH", "/api/houses/work/pets/sibling", {enabled:false});
  // Disabled, its home and kept disks are still on the host: `house bot show` and the admin show them.
  expect(await (await call("GET", path)).json()).toEqual({ sibling: stopped });
});

test("a bot's figures in the admin are only its own: a sample of the agent that had its name before is not shown as its", async () => {
  const sample = (at: number, placement?: string) => ({ ...metricGap(at, "stopped"), storage: { home: { bytes: at, partial: false, at }, system: null, docker: null, free: null }, ...(placement ? { placement } : {}) });
  let latest = sample(3, "sideworker/other");
  const history = [sample(1, "sideworker/other"), sample(2), sample(3, "bot"), sample(4, "bot")];
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, {
    history: () => ({ from: 0, to: 4, interval: 60_000, samples: history }),
    latest: () => latest,
  });
  await signIn();
  // `sibling` is a bot now; the last sample under its name was a closed sideworker's: none is shown.
  expect(await (await call("GET", "/api/houses/work/metrics")).json()).toEqual({ sibling: null });
  latest = sample(5, "bot");
  expect(await (await call("GET", "/api/houses/work/metrics")).json()).toEqual({ sibling: latest });
  // Its charts leave out the other agent's samples, and an unbound one newer than the first bound sample of the name.
  const view = await (await call("GET", "/api/houses/work/pets/sibling/metrics?range=1h")).json() as { samples: { at: number }[] };
  expect(view.samples.map((each) => each.at)).toEqual([3, 4]);
});

test("an upgrade keeps a bot's charts: unbound samples from before stay in the admin, never in the bot's own disk_status", async () => {
  const sample = (at: number, placement?: string) => ({ ...metricGap(at, "stopped"), storage: { home: { bytes: at, partial: false, at }, system: null, docker: null, free: null }, ...(placement ? { placement, vm: "vm-1" } : {}) });
  const legacy = [sample(1), sample(2)];
  let samples = legacy;
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, {
    history: () => ({ from: 0, to: 4, interval: 60_000, samples }),
    latest: () => samples.at(-1)!,
  });
  await signIn();
  const shown = async () => ((await (await call("GET", "/api/houses/work/pets/sibling/metrics?range=7d")).json()) as { samples: { at: number }[] }).samples.map((each) => each.at);
  // Before the first bound sample: the unbound ones are the bot's, in its charts and as its latest.
  expect(await shown()).toEqual([1, 2]);
  expect(((await (await call("GET", "/api/houses/work/metrics")).json()) as Record<string, { at: number }>).sibling!.at).toBe(2);
  // Then bound ones: both kept in the admin.
  samples = [...legacy, sample(3, "bot"), sample(4, "bot")];
  expect(await shown()).toEqual([1, 2, 3, 4]);
  // The bot itself never gets an unbound sample: its last, unbound, is no figure for disk_status.
  const tool = diskStatusTool({ last: () => legacy.at(-1)!, placed: async () => ({ placement: "bot", vm: "vm-1" }), boot: async () => null, now: () => 3 });
  expect(await tool.call({ house: "work", pet: "sibling" }, {})).toStartWith("No storage figures for you yet");
  const bound = diskStatusTool({ last: () => samples.at(-1)!, placed: async () => ({ placement: "bot", vm: "vm-1" }), boot: async () => null, now: () => 5 });
  expect(await bound.call({ house: "work", pet: "sibling" }, {})).toContain("home (~): 4 B on the host");
});

test("the admin's room left in a bot's home is only of its VM's current boot; its charts keep earlier samples as taken", async () => {
  const GiB = 1024 ** 3;
  const sample = (at: number, boot: string) => ({ ...metricGap(at, "unavailable"), status: "ok" as const, home: { left: at * GiB }, boot, placement: "bot", storage: { home: { bytes: 5, partial: false, at }, system: null, docker: null, free: null } });
  const samples = [sample(1, "boot_a"), sample(2, "boot_a")];
  let boot: string | null = "boot_a";
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, { history: () => ({ from: 0, to: 2, interval: 60_000, samples }), latest: () => samples.at(-1)! }, undefined, undefined, async () => boot);
  await signIn();
  type Shown = { home: { left: number } | null; roomStale?: string };
  const now = async () => ((await (await call("GET", "/api/houses/work/metrics")).json()) as Record<string, Shown>).sibling!;
  const charts = async () => ((await (await call("GET", "/api/houses/work/pets/sibling/metrics?range=1h")).json()) as { samples: Shown[] }).samples;
  // Of the current boot: shown as measured.
  expect(await now()).toMatchObject({ home: { left: 2 * GiB } });
  expect((await now()).roomStale).toBeUndefined();
  // Restarted since (a new boot on record), or a boot that cannot be read: no room now, said which; the charts' earlier samples unchanged.
  for (const [each, why] of [["boot_b", "restarted"], [null, "unverified"]] as const) {
    boot = each;
    expect(await now()).toMatchObject({ home: null, roomStale: why });
    expect(await charts() as unknown[]).toEqual([samples[0]!, { ...samples[1]!, home: null, roomStale: why }]);
  }
  // A sample with no boot on record cannot be verified either, whatever the VM's boot.
  boot = "boot_a";
  samples[1] = { ...samples[1]!, boot: undefined as unknown as string };
  expect(await now()).toMatchObject({ home: null, roomStale: "unverified" });
});

test("a grant approved from chat shows as such in the allowlist and is removed like any entry", async () => {
  const { call, signIn, text } = setup(CONFIG.replace("allow: [github.com] # keep me", "allow: [github.com] # keep me\n      granted: [api.example.org]"));
  await signIn();
  const shown = await (await call("GET", "/api/houses/work")).json() as HouseView;
  expect(shown.allow.filter(({ byAgent }) => !byAgent)).toEqual([{ host: "github.com", byAgent: false }, { host: "api.example.org", byAgent: false, granted: true }]);
  expect((await call("DELETE", "/api/houses/work/allow/api.example.org")).status).toBe(200);
  expect(await text()).not.toContain("api.example.org");
});

test("a pet's personal skills are in work/.agents/skills whatever its agent, apart from the shared ones", async () => {
  const env = setup();
  const base = "/api/houses/work/pets/sibling/skills";
  expect((await env.call("GET", base)).status).toBe(401);
  await env.signIn();
  expect((await env.call("GET", "/api/houses/work/pets/missing/skills")).status).toBe(404);
  const empty = await (await env.call("GET", base)).json();
  expect(empty).toEqual({ path: "/home/agent/work/.agents/skills", entries: [] }); // a Claude pet's too: .claude/skills links there
  const created = await env.call("PUT", base + "/file", { path: "review/SKILL.md", content: "# Pet review", revision: null });
  expect(created.status).toBe(200);
  expect(env.added).toEqual(["work/sibling:review"]); // announced to that pet alone
  const file = await created.json();
  expect((await (await env.call("GET", base + "/file?path=review%2FSKILL.md")).json()).content).toBe("# Pet review");
  expect(await (await env.call("GET", "/api/houses/work/skills")).json()).toEqual([]);
  expect((await env.call("PUT", base + "/file", { ...file, content: "updated" })).status).toBe(200);
  expect((await env.call("PUT", base + "/file", { ...file, content: "stale" })).status).toBe(409);
  expect((await env.call("PUT", base + "/file", { path: "../escape", content: "bad", revision: null })).status).toBe(400);
  expect(env.applied).toEqual([]);
});


test("sideworkers have no workspace default size: the old endpoint is gone, and the view has none", async () => {
  const { call, signIn } = setup();
  await signIn();
  expect((await call("PUT", "/api/houses/work/sideworker-limits", { cpus: 1, memoryMiB: 512 })).status).toBe(404);
  expect(await (await call("GET", "/api/houses/work")).json()).not.toHaveProperty("sideworkerLimits");
});

test("worker views are readable without becoming configured pets and their skills edit the parent project", async () => {
  const db = new SqliteStore(":memory:");
  const record = { house: "work", name: "sw-test", parent: "sibling", cwd: "/home/agent/projects/demo", createdAt: 1, cpus: 1, memoryMiB: 512 };
  setWorkers(db.agentRecords, ([record]));
  let reloaded = 0;
  const workers = new Sideworkers({ place: () => { throw new Error("not called"); }, store: db, registry: db.agentRecords, agents: claudeAgents(), configured: async () => { throw new Error("not called"); }, reload: async () => { reloaded++; }, resolveDirectory: async (_house, _pet, cwd) => cwd, ready: async () => true, dispatch: async () => {}, isIdle: async () => true, send: () => {}, log: () => {} });
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, workers);
  const endpoint = "/api/houses/work/sideworkers";
  expect((await env.call("DELETE", endpoint + "/sw-test")).status).toBe(401);
  await env.signIn();
  expect(await (await env.call("GET", endpoint)).json()).toEqual([record]);
  const house = (await (await env.call("GET", "/api/houses")).json())[0];
  expect(house.pets.find((pet: { name: string }) => pet.name === record.name)).toMatchObject({ sideworker: { parent: "sibling", cwd: record.cwd }, cpus: 1, memoryMiB: 512 });
  expect(house.channels[0].pets).toEqual(["sibling"]);
  const skills = "/api/houses/work/pets/sw-test/skills";
  expect(await (await env.call("GET", skills)).json()).toEqual({ path: "/home/agent/projects/demo/.claude/skills", entries: [] });
  expect((await env.call("PUT", skills + "/file", { path: "review/SKILL.md", content: "# Project review", revision: null })).status).toBe(200);
  const parent = new PetSkills(join(env.configFile, "..", "homes")).at("household.work.sibling.home" as HomeVolume, "projects/demo/.claude/skills");
  expect((await parent.read("review/SKILL.md")).content).toBe("# Project review");
  expect((await env.call("PATCH", "/api/houses/work/pets/sw-test", { title: "Not configurable" })).status).toBe(404);
  expect((await env.call("DELETE", endpoint + "/sw-test")).status).toBe(200);
  expect(reloaded).toBe(1);
  expect(await (await env.call("GET", endpoint)).json()).toEqual([]);
  expect((await env.call("GET", skills)).status).toBe(404);
  expect((await env.call("DELETE", endpoint + "/sw-test")).status).toBe(404);
  expect((await parent.read("review/SKILL.md")).content).toBe("# Project review");
  expect(await env.text()).not.toContain("sw-test");
});

test("house sideworker profile API validates adapter settings without storing invalid profiles", async () => {
  const env = setup(); await env.signIn();
  const path = "/api/houses/work/sideworker-profiles";
  const profile = { name: "claude-review", agent: "claude-code-tmux", key: "claude", model: "sonnet", mode: "auto" };
  const answer = await env.call("PUT", path, { profiles: [profile] });
  expect(answer.status).toBe(200);
  expect((await answer.json()).house.sideworkerProfiles).toEqual([profile]);
  for (const invalid of [{ ...profile, agent: "missing" }, { ...profile, key: "missing" }, { ...profile, model: "missing" }, { ...profile, mode: "invalid" }, { ...profile, reasoningEffort: "invalid" }]) {
    expect((await env.call("PUT", path, { profiles: [invalid] })).status).toBe(400);
  }
  expect((await env.store.load()).houses[0]!.sideworkerProfiles).toEqual([profile]);
  expect((await env.call("PUT", path, { profiles: [profile, profile] })).status).toBe(400);
  expect((await env.call("PUT", "/api/houses/absent/sideworker-profiles", { profiles: [] })).status).toBe(404);
});

test("active worker snapshot protects its credential after the profile is removed", async () => {
  const db = new SqliteStore(":memory:");
  setWorkers(db.agentRecords, ([{ house: "work", name: "sw-snapshot", parent: "sibling", parentHome: "/home/agent", cwd: "/home/agent/work", createdAt: 1, cpus: 1, memoryMiB: 512,
    profile: "removed-profile", launch: { agent: "codex-app-server", key: "worker-only", model: "gpt-6.1-terra", mode: "auto" } }]));
  const workers = new Sideworkers({ place: () => { throw new Error("not called"); }, agents: claudeAgents(), store: db, registry: db.agentRecords, configured: async () => { throw new Error("unused"); }, reload: async () => {}, resolveDirectory: async (_h, _p, cwd) => cwd, ready: async () => true, dispatch: async () => {}, isIdle: async () => true, send: () => {}, log: () => {} });
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, workers);
  await env.store.addKey("worker-only", { provider: "openai", value: "sk-household-worker-test-key" });
  await env.signIn();
  expect((await env.call("DELETE", "/api/keys/worker-only")).status).toBe(400);
  expect((await env.call("PATCH", "/api/keys/worker-only", { provider: "anthropic", value: "sk-ant-api03-invalid-for-worker" })).status).toBe(400);
  expect((await env.call("PATCH", "/api/keys/worker-only", { value: "sk-household-valid-rotation" })).status).toBe(200);
  expect((await env.store.load()).keys.find(key => key.name === "worker-only")!.provider).toBe("openai");
  db.close();
});

test("a Claude worker in the parent's work directory edits canonical personal skills without following its harness symlink", async () => {
  const db = new SqliteStore(":memory:");
  setWorkers(db.agentRecords, ([{ house: "work", name: "sw-personal", parent: "sibling", parentHome: "/home/agent", cwd: "/home/agent/work", createdAt: 1, cpus: 1, memoryMiB: 512 }]));
  const workers = new Sideworkers({ place: () => { throw new Error("not called"); }, store: db, registry: db.agentRecords, agents: claudeAgents(), configured: async () => { throw new Error("not called"); }, reload: async () => {}, resolveDirectory: async (_house, _pet, cwd) => cwd, ready: async () => true, dispatch: async () => {}, isIdle: async () => true, send: () => {}, log: () => {} });
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, workers);
  await env.signIn();
  const parentSkills = "/api/houses/work/pets/sibling/skills";
  expect((await env.call("PUT", parentSkills + "/file", { path: "review/SKILL.md", content: "# Personal", revision: null })).status).toBe(200);
  const workspace = join(env.configFile, "..", "homes", "household.work.sibling.home", "work");
  mkdirSync(join(workspace, ".claude"));
  symlinkSync("../.agents/skills", join(workspace, ".claude/skills"));
  const workerSkills = "/api/houses/work/pets/sw-personal/skills";
  const listed = await env.call("GET", workerSkills);
  expect(listed.status).toBe(200);
  expect((await listed.json()).path).toBe("/home/agent/work/.agents/skills");
  const read = await (await env.call("GET", workerSkills + "/file?path=review%2FSKILL.md")).json();
  expect(read.content).toBe("# Personal");
  expect((await env.call("PUT", workerSkills + "/file", { path: "review/SKILL.md", content: "# Updated", revision: read.revision })).status).toBe(200);
  expect((await (await env.call("GET", parentSkills + "/file?path=review%2FSKILL.md")).json()).content).toBe("# Updated");
});

test("house feature settings require owner session, validate addresses, persist and reload", async () => {
  const env = setup();
  const path = "/api/houses/work/features";
  const settings = { features: { preview: true, sideworkers: false }, preview: { bindAddress: "127.0.0.1", publicHost: "localhost" } };
  expect((await env.call("PUT", path, settings)).status).toBe(401);
  await env.signIn();
  const response = await env.call("PUT", path, settings);
  expect(response.status).toBe(200);
  expect((await response.json()).house).toMatchObject(settings);
  expect((await env.store.load()).houses[0]).toMatchObject(settings);
  expect(env.applied).toEqual(["reload"]);
  expect((await env.call("PUT", path, { ...settings, features: { preview: "true" } })).status).toBe(400);
  expect((await env.call("PUT", path, { ...settings, preview: { ...settings.preview, publicHost: "localhost:8780" } })).status).toBe(400);
  expect((await env.call("PUT", "/api/houses/missing/features", settings)).status).toBe(404);
});

test("the features list comes from the registry: Household's own in the owner's order, then the plugins' on, each one a save may set", async () => {
  const contributed = [{ name: "notes", label: "Notes", description: "Bots keep notes.", default: true, plugin: "notes" }];
  let on = true;
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ features: new FeatureRegistry(() => (on ? contributed : [])) }));
  expect((await env.call("GET", "/api/features")).status).toBe(401);
  await env.signIn();
  const listed = await (await env.call("GET", "/api/features")).json() as { name: string; plugin?: string }[];
  // Then the switches Household keeps reading though a plugin brings each (`preview`, `inboxes`), their plugins not on here.
  expect(listed.map((feature) => feature.name)).toEqual(["sideworkers", "scouts", "notes", "preview", "inboxes"]);
  expect(listed.at(-3)).toEqual(contributed[0]!);
  const house = async () => ((await (await env.call("GET", "/api/houses")).json()) as HouseView[]).find((each) => each.name === "work")!;
  expect((await house()).features).toMatchObject({ notes: true, sideworkers: true });
  const preview = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };
  expect((await env.call("PUT", "/api/houses/work/features", { features: { notes: false }, preview })).status).toBe(200);
  expect((await env.store.load()).houses[0]!.features).toMatchObject({ notes: false });
  expect((await house()).features).toMatchObject({ notes: false });
  // Its plugin off: no switch of that name, refused as any name this build does not have; what is written stays.
  on = false;
  expect((await (await env.call("GET", "/api/features")).json() as { name: string }[]).map((feature) => feature.name)).not.toContain("notes");
  const refused = await env.call("PUT", "/api/houses/work/features", { features: { notes: true }, preview });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toContain('Unrecognized key: "notes"');
  expect((await house()).features).not.toHaveProperty("notes");
  expect((await env.store.load()).houses[0]!.features).toMatchObject({ notes: false });
});

test("a preview switch an override describes as on by default: an unset workspace still reads off everywhere, and saving another switch writes it off, as core reads it", async () => {
  const override = [{ name: "preview", label: "HTTP previews", description: "An override's words.", default: true, plugin: "preview", botsOnly: true as const }];
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ features: new FeatureRegistry(() => override) }));
  await env.signIn();
  const house = async () => ((await (await env.call("GET", "/api/houses")).json()) as HouseView[]).find((each) => each.name === "work")!;
  expect((await env.store.load()).houses[0]!.features?.preview).toBeUndefined();
  const before = await house();
  expect(before.features!.preview).toBe(false);
  expect(((await (await env.call("GET", "/api/features")).json()) as { name: string; default: boolean }[]).find((feature) => feature.name === "preview")!.default).toBe(false);
  // `house features <ws> scouts=on` and the admin send the whole map back: preview goes as core reads it, off.
  expect((await env.call("PUT", "/api/houses/work/features", { features: { ...before.features!, scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } })).status).toBe(200);
  expect((await env.store.load()).houses[0]!.features).toMatchObject({ scouts: true, preview: false });
});

test("Slack onboarding requires a session and rejects invalid credentials without changing config", async () => {
  const { call, signIn, text } = setup();
  const before = await text();
  const fields = { token: "invalid", appToken: "invalid", member: "U123" };
  expect((await call("POST", "/api/houses/work/slack/resolve", fields)).status).toBe(401);
  await signIn();
  expect((await call("POST", "/api/houses/work/slack/resolve", fields)).status).toBe(400);
  expect((await call("POST", "/api/houses/missing/slack/resolve", fields)).status).toBe(404);
  expect(await text()).toBe(before);
});

test("a Slack DM channel is saved to the DM Slack gives when it is saved: one that changed since it was found is refused", async () => {
  const { call, signIn, store, slack } = setup();
  await signIn();
  const found = await call("POST", "/api/houses/work/slack/resolve", { token: SLACK_BOT, appToken: SLACK_APP, member: "U123" });
  expect(await found.json()).toEqual({ chat: "TTEST:DONE", owner: "TTEST:U123", url: "https://app.slack.com/client/TTEST/DONE" });
  const channel = { kind: "slack-private", chat: "TTEST:DONE", token: SLACK_BOT, appToken: SLACK_APP, slackMember: "U123" };
  slack.dms.set("U123", "DTWO"); // the member's DM with the app is another one now
  const stale = await call("POST", "/api/houses/work/channels", channel);
  expect(stale.status).toBe(400);
  expect(await stale.text()).toContain("Slack destination changed. Go back and find your DM again.");
  expect((await store.load()).houses[0]!.channels.some((each) => each.kind === "slack-private")).toBe(false);
  slack.dms.set("U123", "DONE");
  expect((await call("POST", "/api/houses/work/channels", channel)).status).toBe(201);
  const work = (await store.load()).houses[0]!;
  expect(work.channels.find((each) => each.kind === "slack-private")).toMatchObject({ chat: "TTEST:DONE", token: SLACK_BOT, fields: { appToken: SLACK_APP } });
  expect(work.people.owners).toContainEqual({ platform: "slack", id: "TTEST:U123" });
  expect(slack.calls.filter((method) => method === "conversations.open")).toHaveLength(3); // found once, then again at each save
});

test("a member's chat a plugin's setup finds is taken only with an owner of its kind's platform: anything else is refused, nothing written", async () => {
  // A setup that names someone who is no Slack member as the owner (a plugin's mistake, or worse).
  const { call, signIn, store, text } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ resolveChat: async () => ({ chat: "TTEST:DONE", owner: "100200300", url: "https://app.slack.com/client/TTEST/DONE" }) }));
  await signIn();
  const before = await text();
  // What the owner check says (an id of another platform, a Telegram user's, as no Slack member): the refusal's own words.
  const words = ownerProblem(withHttpPlatforms(), { platform: "slack", id: "100200300" })!;
  expect(words).toContain("100200300");
  const found = await call("POST", "/api/houses/work/slack/resolve", { token: SLACK_BOT, appToken: SLACK_APP, member: "U123" });
  expect(found.status).toBe(400);
  expect(((await found.json()) as { error: string }).error).toBe(words);
  const added = await call("POST", "/api/houses/work/channels", { kind: "slack-private", chat: "TTEST:DONE", token: SLACK_BOT, appToken: SLACK_APP, slackMember: "U123" });
  expect(added.status).toBe(400);
  expect(((await added.json()) as { error: string }).error).toBe(words);
  expect(await text()).toBe(before);
  expect((await store.load()).houses[0]!.people.owners).not.toContainEqual({ platform: "slack", id: "100200300" });
});

test("inbox API creates, tests, polls, deduplicates, changes frequency and removes a host source", async () => {
  const events: { id: string; title: string; text: string }[] = [];
  const source = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ version: 1, items: events }) });
  try {
    const s = setup();
    const body = { name: "incoming", title: "Incoming", enabled: true, intervalSeconds: 60, channel: "100200300", pets: ["sibling"], initial: "new", source: { kind: "http", url: `http://127.0.0.1:${source.port}/events`, headers: { Authorization: "Bearer test-only" } } };
    const path = "/api/houses/work/inboxes";
    expect((await s.call("GET", path)).status).toBe(401);
    await s.signIn();
    expect((await s.call("POST", path + "/test", body)).status).toBe(200);
    expect(s.inboxPosts).toEqual([]);
    expect((await s.call("POST", path, body)).status).toBe(201);
    expect((await s.call("POST", path + "/incoming/poll")).status).toBe(400); // inboxes are off by default
    expect((await s.call("PUT", "/api/houses/work/features", { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } })).status).toBe(200);
    expect((await s.call("POST", path + "/incoming/poll")).status).toBe(200);
    events.push({ id: "one", title: "New message", text: "body" });
    expect((await s.call("POST", path + "/incoming/poll")).status).toBe(200);
    expect((await s.call("POST", path + "/incoming/poll")).status).toBe(200);
    expect(s.inboxPosts).toEqual(["New message"]);
    expect(s.inboxPets).toEqual(["sibling"]);
    expect((await s.call("PUT", path + "/incoming", { ...body, intervalSeconds: 900 })).status).toBe(200);
    const list = await (await s.call("GET", path)).json();
    expect(list[0].inbox.intervalSeconds).toBe(900);
    expect(list[0].status.pendingCount).toBe(0);
    const subscriber = path + "/incoming/subscribers/sibling";
    expect((await s.call("PUT", subscriber, { subscribed: true, quiet: true })).status).toBe(200);
    expect((await (await s.call("GET", path)).json())[0].inbox).toMatchObject({ pets: ["sibling"], quiet: ["sibling"] });
    expect((await s.call("PUT", subscriber, { subscribed: false, quiet: true })).status).toBe(200);
    expect((await (await s.call("GET", path)).json())[0].inbox).toMatchObject({ pets: [], quiet: [] });
    expect((await s.call("PUT", path + "/incoming/subscribers/stranger", { subscribed: true, quiet: false })).status).toBe(400);
    expect((await s.call("PUT", subscriber, { subscribed: true })).status).toBe(400);
    expect((await s.call("PUT", path + "/incoming", { ...body, pets: ["missing"] })).status).toBe(400);
    expect((await s.call("DELETE", path + "/incoming")).status).toBe(200);
    expect(await (await s.call("GET", path)).json()).toEqual([]);
  } finally { source.stop(true); }
});


test("a connector's sign-in and its accounts require the dashboard session and same-origin writes; only its callback takes the sign-in's own cookie", async () => {
  const s = setup();
  const path = "/api/houses/work/connectors/google";
  expect((await s.call("GET", path)).status).toBe(401);
  expect((await s.call("GET", "/api/connectors/google/callback?code=private-code&state=bad")).status).toBe(401);
  await s.signIn();
  expect((await s.call("GET", path)).status).toBe(200);
  expect((await s.call("POST", path + "/flows", { flow: "oauth", fields: { services: ["gmail"] }, pets: ["sibling"] }, { origin: "https://evil.test" })).status).toBe(403);
  const result = await s.call("POST", path + "/flows", { flow: "oauth", fields: { services: ["gmail"] }, pets: ["sibling"] });
  expect(result.status).toBe(200);
  expect((await result.json()).url).toStartWith("https://accounts.google.com/");
  const oauthCookie = result.headers.get("set-cookie")!;
  expect(oauthCookie).toContain("SameSite=Lax; Path=/api/connectors/google/callback; Max-Age=600");
  const callbackCookie = oauthCookie.split(";")[0]!;
  expect((await s.call("GET", path, undefined, { cookie: callbackCookie })).status).toBe(401);
  const callback = await s.call("GET", "/api/connectors/google/callback?code=private-code&state=bad", undefined, { cookie: callbackCookie });
  expect(callback.status).toBe(400); // authenticated, but bad OAuth state
  expect(callback.headers.get("set-cookie")).toContain("Max-Age=0");
  const bad = await s.call("GET", "/api/connectors/google/callback?code=private-code&state=bad");
  expect(bad.status).toBe(400);
  expect(await bad.text()).not.toContain("private-code");
});

test("workspace resources API reports reservations and validates edits against pets and host", async () => {
  const { call, signIn } = setup(); await signIn();
  const path = "/api/houses/work/resources";
  const budget = await (await call("GET", path)).json();
  expect(budget).toMatchObject({ total: { cpus: 8, memoryMiB: 8192 }, reserved: { cpus: 2, memoryMiB: 1024 }, available: { cpus: 6, memoryMiB: 7168 } });
  expect((await call("PUT", path, { cpus: 4, memoryMiB: 4096 })).status).toBe(200);
  expect((await (await call("GET", path)).json()).available).toEqual({ cpus: 2, memoryMiB: 3072 });
  expect((await call("PUT", path, { cpus: 1, memoryMiB: 4096 })).status).toBe(400);
  expect((await call("PUT", path, { cpus: HOST.cpus + 1, memoryMiB: 4096 })).status).toBe(400);
  expect((await call("GET", "/api/houses/missing/resources")).status).toBe(404);
});

/** What the owner is told when a save's part changed since the page or command read it (`ChangedSince`). */
const changedSince = (what: string) => `${what} changed since you looked (another change, or Household restarted): nothing was saved. Look at it again, then make your change.`;

test("a volume saved from a stale view (a bot removed from it since) is refused in words: the bot gets no access back; the revision read now saves, an older client's save without one too", async () => {
  const { call, signIn, store } = setup(); await signIn();
  const folder = tempDir();
  expect((await call("POST", "/api/houses/work/volumes", { name: "photos", path: folder, access: "read", bots: ["sibling"] })).status).toBe(201);
  const shown = (await (await call("GET", "/api/houses/work/volumes")).json() as VolumesView).volumes[0]!;
  expect(shown.revision).toMatch(/^[0-9a-f]{16}$/);
  // Another page (or `house volume set`) takes the bot off it.
  expect((await call("PUT", "/api/houses/work/volumes/photos", { path: folder, access: "read", bots: [], revision: shown.revision })).status).toBe(200);
  // The first page, still showing it with the bot, changes its access: what it sends would give the bot the folder back.
  const stale = await call("PUT", "/api/houses/work/volumes/photos", { path: folder, access: "write", bots: ["sibling"], revision: shown.revision });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error).toBe(changedSince("Volume 'photos'"));
  expect(findHouse(await store.load(), "work")!.volumes).toEqual([{ name: "photos", path: realpathSync(folder), access: "read", bots: [] }]);
  const now = (await (await call("GET", "/api/houses/work/volumes")).json() as VolumesView).volumes[0]!;
  expect(now.revision).not.toBe(shown.revision);
  expect((await call("PUT", "/api/houses/work/volumes/photos", { path: folder, access: "write", bots: [], revision: now.revision })).status).toBe(200);
  expect((await call("PUT", "/api/houses/work/volumes/photos", { path: folder, access: "read", bots: [] })).status).toBe(200);
  expect((await call("PUT", "/api/houses/work/volumes/photos", { path: folder, access: "read", bots: [], revision: "seen" })).status).toBe(400);
});

test("a workspace's budget, sideworker profiles and features saved from a stale view are refused in words, nothing written; each save gives the revision its view had", async () => {
  const { call, signIn, store } = setup(); await signIn();
  const house = async () => (await (await call("GET", "/api/houses/work")).json()) as HouseView;
  const work = async () => findHouse(await store.load(), "work")!;
  // The budget: from its page's poll (GET …/resources) and the workspace's view alike.
  const budget = await (await call("GET", "/api/houses/work/resources")).json() as WorkspaceBudgetView;
  expect(budget.revision).toBe("none"); // none written yet
  expect((await house()).resources!.revision).toBe("none");
  expect((await call("PUT", "/api/houses/work/resources", { cpus: 4, memoryMiB: 4096, revision: budget.revision })).status).toBe(200);
  const staleBudget = await call("PUT", "/api/houses/work/resources", { cpus: 6, memoryMiB: 8192, revision: budget.revision });
  expect(staleBudget.status).toBe(409);
  expect((await staleBudget.json()).error).toBe(changedSince("The budget of workspace 'work'"));
  expect((await work()).resources).toEqual({ cpus: 4, memoryMiB: 4096 });
  expect((await call("PUT", "/api/houses/work/resources", { cpus: 6, memoryMiB: 8192, revision: (await house()).resources!.revision })).status).toBe(200);
  // The sideworker profiles: a stale list would bring a removed profile back.
  const profile = { name: "claude-review", agent: "claude-code-tmux", key: "claude", model: "sonnet", mode: "auto" };
  const opened = (await house()).parts!;
  expect(opened.sideworkerProfiles).toBe("none");
  expect((await call("PUT", "/api/houses/work/sideworker-profiles", { profiles: [profile], revision: opened.sideworkerProfiles })).status).toBe(200);
  const staleProfiles = await call("PUT", "/api/houses/work/sideworker-profiles", { profiles: [], revision: opened.sideworkerProfiles });
  expect(staleProfiles.status).toBe(409);
  expect((await staleProfiles.json()).error).toBe(changedSince("The sideworker profiles of workspace 'work'"));
  expect((await work()).sideworkerProfiles).toEqual([profile]);
  // The features: a stale page would turn back a switch changed since.
  const preview = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };
  const answer = await (await call("PUT", "/api/houses/work/features", { features: { sideworkers: true }, preview, revision: opened.features })).json() as WriteView;
  expect(answer.house!.parts!.features).not.toBe(opened.features);
  const staleFeatures = await call("PUT", "/api/houses/work/features", { features: { sideworkers: false, inboxes: true }, preview, revision: opened.features });
  expect(staleFeatures.status).toBe(409);
  expect((await staleFeatures.json()).error).toBe(changedSince("The features of workspace 'work'"));
  expect((await work()).features).toMatchObject({ sideworkers: true });
  expect((await work()).features?.inboxes).not.toBe(true);
  expect((await call("PUT", "/api/houses/work/features", { features: { inboxes: true }, preview, revision: answer.house!.parts!.features })).status).toBe(200);
});

test("an inbox saved from a stale view (a bot unsubscribed since) is refused in words; its revision is keyed, of this run only", async () => {
  const { call, signIn, store } = setup(); await signIn();
  const body = { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/rss" } };
  expect((await call("POST", "/api/houses/work/inboxes", body)).status).toBe(201);
  const shown = ((await (await call("GET", "/api/houses/work/inboxes")).json()) as InboxView[])[0]!;
  expect(shown.revision).toMatch(/^[0-9a-f]{16}$/);
  expect((await call("PUT", "/api/houses/work/inboxes/feed", { ...body, pets: [], revision: shown.revision })).status).toBe(200);
  const stale = await call("PUT", "/api/houses/work/inboxes/feed", { ...body, intervalSeconds: 600, revision: shown.revision });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error).toBe(changedSince("Inbox 'feed'"));
  const saved = findHouse(await store.load(), "work")!.inboxes![0]!;
  expect([saved.pets, saved.intervalSeconds]).toEqual([[], 300]);
  // Another store (Household restarted) keys its revisions otherwise: one shown before reads as changed.
  const restarted = new ConfigStore(store["path"], withHttpKinds, reservedEnvOf(claudeAgents()));
  const now = ((await (await call("GET", "/api/houses/work/inboxes")).json()) as InboxView[])[0]!.revision;
  expect(restarted.partRevision(configParts.inbox("work", "feed"), await restarted.load())).not.toBe(now);
  expect(store.partRevision(configParts.inbox("work", "feed"), await store.load())).toBe(now!);
  expect((await call("PUT", "/api/houses/work/inboxes/feed", { ...body, pets: [], revision: 7 })).status).toBe(400);
});

test("an inbox shown as last applied, while a save waits for its reload, carries a revision the config as written can't match: its form is refused, the bot unsubscribed meanwhile stays off (GPT H1, Opus M1)", async () => {
  const s = setup(); await s.signIn();
  const body = { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/rss" } };
  expect((await s.call("POST", "/api/houses/work/inboxes", body)).status).toBe(201);
  let release!: () => void;
  s.holdApply(new Promise<void>((resolve) => { release = resolve; }));
  try {
    const first = ((await (await s.call("GET", "/api/houses/work/inboxes")).json()) as InboxView[])[0]!;
    expect((await s.call("PUT", "/api/houses/work/inboxes/feed", { ...body, pets: [], revision: first.revision })).status).toBe(200);
    // Another tab opens the form now: the running inboxes still the old ones (the reload held), the bot still shown.
    const opened = ((await (await s.call("GET", "/api/houses/work/inboxes")).json()) as InboxView[])[0]!;
    expect(opened.inbox.pets).toEqual(["sibling"]);
    const stale = await s.call("PUT", "/api/houses/work/inboxes/feed", { ...body, pets: opened.inbox.pets, title: "Feed 2", revision: opened.revision });
    expect(stale.status).toBe(409);
    expect(findHouse(await s.store.load(), "work")!.inboxes![0]!).toMatchObject({ pets: [], title: "Feed" });
  } finally { release(); }
  // Applied: the list shows what the config holds, and its revision saves.
  const shownNow = async () => ((await (await s.call("GET", "/api/houses/work/inboxes")).json()) as InboxView[])[0]!;
  for (let tries = 0; (await shownNow()).inbox.pets.length > 0; tries++) { if (tries > 100) throw new Error("not applied"); await Bun.sleep(20); }
  expect((await s.call("PUT", "/api/houses/work/inboxes/feed", { ...body, pets: [], title: "Feed 2", revision: (await shownNow()).revision })).status).toBe(200);
});

test("a bot's Silent switch pressed on a page older than its removal from the inbox is refused: it is never subscribed again (GPT H2)", async () => {
  const s = setup(); await s.signIn();
  const body = { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/rss" } };
  expect((await s.call("POST", "/api/houses/work/inboxes", body)).status).toBe(201);
  const page = ((await (await s.call("GET", "/api/houses/work/inboxes")).json()) as InboxView[])[0]!;
  // The workspace's page takes it off.
  expect((await s.call("PUT", "/api/houses/work/inboxes/feed", { ...body, pets: [], revision: page.revision })).status).toBe(200);
  // The bot's page, still showing it subscribed, turns Silent on (its switch sends subscribed too).
  const stale = await s.call("PUT", "/api/houses/work/inboxes/feed/subscribers/sibling", { subscribed: true, quiet: true, revision: page.revision });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error).toBe(changedSince("Inbox 'feed'"));
  expect(findHouse(await s.store.load(), "work")!.inboxes![0]!).toMatchObject({ pets: [], quiet: [] });
  const now = ((await (await s.call("GET", "/api/houses/work/inboxes")).json()) as InboxView[])[0]!;
  expect(now.inbox.pets).toEqual([]); // applied with the save's answer
  expect((await s.call("PUT", "/api/houses/work/inboxes/feed/subscribers/sibling", { subscribed: true, quiet: true, revision: now.revision })).status).toBe(200);
});

test("a volume save refused as changed since makes no folder: a new folder is made only once the save is accepted (GPT M1, Opus m3)", async () => {
  const { call, signIn } = setup(); await signIn();
  const folder = tempDir();
  expect((await call("POST", "/api/houses/work/volumes", { name: "photos", path: folder, access: "read", bots: [] })).status).toBe(201);
  const shown = (await (await call("GET", "/api/houses/work/volumes")).json() as VolumesView).volumes[0]!;
  expect((await call("PUT", "/api/houses/work/volumes/photos", { path: folder, access: "read", bots: [], note: "elsewhere", revision: shown.revision })).status).toBe(200);
  const moved = join(tempDir(), "new", "nested");
  expect((await call("PUT", "/api/houses/work/volumes/photos", { path: moved, access: "read", bots: [], revision: shown.revision })).status).toBe(409);
  expect(existsSync(join(moved, ".."))).toBe(false);
  // Accepted: made then.
  const now = (await (await call("GET", "/api/houses/work/volumes")).json() as VolumesView).volumes[0]!;
  expect((await call("PUT", "/api/houses/work/volumes/photos", { path: moved, access: "read", bots: [], revision: now.revision })).status).toBe(200);
  expect(existsSync(moved)).toBe(true);
  // A new volume refused (its name taken) makes none either.
  const other = join(tempDir(), "other");
  expect((await call("POST", "/api/houses/work/volumes", { name: "photos", path: other, access: "read", bots: [] })).status).toBe(400);
  expect(existsSync(other)).toBe(false);
});

test("an inbox whose plugin field holds a YAML alias inside itself keeps the list answering, with a revision that guards its edit (GPT M4)", async () => {
  const config = CONFIG + `    inboxes:\n      - {name: feed, title: Feed, channel: "100200300", pets: [], enabled: false, source: {kind: custom, nested: &a [*a]}}\n`;
  const s = setup(config); await s.signIn();
  expect((await s.call("PUT", "/api/timezone", { timezone: "UTC" })).status).toBe(200); // a reload: the inbox as applied
  const listed = await s.call("GET", "/api/houses/work/inboxes");
  expect(listed.status).toBe(200);
  const [view] = (await listed.json()) as InboxView[];
  expect(view!.revision).toMatch(/^[0-9a-f]{16}$/);
  expect(view!.revision).toBe(s.store.partRevision(configParts.inbox("work", "feed"), await s.store.load()));
});

/** The setup's Telegram waits, read from the fake Bot API. */
const onboardingOf = () => (store: ConfigStore, telegramApi: string) => new Onboarding({
  ...telegramSetupDeps(telegramApi).onboarding,
});

/** Sign-ins of two fake sources under the built-in ids (the old routes' words name them): a code one and a device one. */
function fakeSignins() {
  const asked: string[] = [];
  let finishDevice!: () => void;
  let pending: { id: string; key: string } | undefined;
  let links = 0;
  const code: CodeSignin = {
    start: async (key) => { asked.push(`code start ${key}`); pending = { id: `link-${++links}`, key }; return { ...pending, url: "https://signin.example/oauth?state=s", startedAt: 1 }; },
    finish: async (id, given) => { asked.push(`code finish ${id} ${given}`); if (pending?.id !== id) throw new Error("That sign-in has ended"); pending = undefined; return { orgId: "org-1", email: "me@example.com", orgName: "Home" }; },
    cancel: async (id) => { asked.push(`code cancel ${id}`); if (pending?.id === id) pending = undefined; },
    cancelKey: async (key) => { asked.push(`code cancelKey ${key}`); pending = undefined; },
    waitingFor: (key) => (pending?.key === key ? { ...pending, url: "https://signin.example/oauth?state=s", startedAt: 1 } : undefined),
    progress: () => undefined,
  };
  const device: DeviceSignin = {
    start: async (name, note) => { asked.push(`device start ${name} ${note ?? "-"}`); return { url: "https://auth.example/device", code: "ABCD-12345", done: new Promise<void>((resolve) => { finishDevice = resolve; }), cancel: () => { asked.push(`device cancel ${name}`); return true; } }; },
  };
  const flows: SourceFlow[] = [
    { source: { id: "claude-signin", service: "Fake", about: ["what it means"] }, mint: { kind: "code", flow: code } },
    { source: { id: "codex-chatgpt", service: "Fake device" }, mint: { kind: "device", flow: device } },
  ];
  return { asked, flows, finish: () => finishDevice() };
}

test("/api/me carries setup's catalog as the registry declares it, and each harness's label and the sign-in its connectors need", async () => {
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ setup: setupCatalogOf(withClaudeCode()) }));
  await signIn();
  const me = await (await call("GET", "/api/me")).json() as MeView;
  expect(me.setup).toEqual(setupCatalogOf(withClaudeCode()));
  expect(me.setup.methods.filter((method) => method.input.kind === "signin").map((method) => method.input)).toEqual([
    { kind: "signin", source: "claude-signin", service: "Claude", flow: "code", connectors: "claude.ai connectors", keepsAccount: true },
    // A stored source since P6.9: a ChatGPT key stays with its account too (D1).
    { kind: "signin", source: "codex-chatgpt", service: "ChatGPT", flow: "device", connectors: "ChatGPT apps", keepsAccount: true },
  ]);
  expect(me.agents.map(({ name, label, accountSignin }) => [name, label, accountSignin])).toEqual([
    ["claude-code-tmux", "Claude Code", { service: "Claude", connectors: "claude.ai connectors" }],
    ["codex-app-server", "Codex", { service: "ChatGPT", connectors: "ChatGPT apps" }],
  ]);
});

test("sign-ins by source id: the generic routes, and the old ones as aliases of them, for a code and a device sign-in", async () => {
  const fake = fakeSignins();
  let signins!: SourceSignins;
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (_api, store) => ({ sourceSignins: signins = new SourceSignins({ flows: fake.flows, apply: async () => { await store.load(); } }) }));
  servers.push({ stop: async () => signins.stopAll() });
  await signIn();
  const body = async (response: Response) => await response.json() as Record<string, unknown>;
  expect(await body(await call("GET", "/api/sources")) as unknown).toEqual([
    { id: "claude-signin", service: "Fake", flow: "code", about: ["what it means"] },
    { id: "codex-chatgpt", service: "Fake device", flow: "device", about: [] },
  ]);
  // Code: started by key, its state by key, finished by the sign-in's id, or by key (a CLI's --code), cancelled by key.
  const started = await call("POST", "/api/sources/claude-signin/signin", { key: "fresh" });
  expect(started.status).toBe(201);
  const link = await body(started);
  expect(link).toEqual({ id: "link-1", key: "fresh", flow: "code", url: "https://signin.example/oauth?state=s" });
  expect(await body(await call("GET", "/api/sources/claude-signin/signin/fresh"))).toEqual({ flow: "code", id: "link-1", status: "waiting", progress: null });
  // A DELETE naming another sign-in leaves this one alone.
  await call("DELETE", "/api/sources/claude-signin/signin/fresh?id=someone-else");
  expect((await body(await call("GET", "/api/sources/claude-signin/signin/fresh"))).status).toBe("waiting");
  const saved = await call("POST", "/api/sources/claude-signin/signin/link-1/code", { code: "the-code-1" });
  expect([saved.status, Array.isArray((await body(saved)).keys)]).toEqual([201, true]);
  await call("POST", "/api/sources/claude-signin/signin", { key: "fresh" });
  expect((await call("POST", "/api/sources/claude-signin/keys/fresh/code", { code: "the-code-2" })).status).toBe(201);
  expect(await body(await call("POST", "/api/sources/claude-signin/keys/fresh/code", { code: "the-code-3" }))).toEqual({ error: "no sign-in of key 'fresh' waits for a code (they last 10 minutes): start one with house key signin claude-signin fresh --link" });
  await call("POST", "/api/sources/claude-signin/signin", { key: "fresh" });
  expect((await call("DELETE", "/api/sources/claude-signin/signin/fresh?id=link-3")).status).toBe(200);
  expect((await body(await call("GET", "/api/sources/claude-signin/signin/fresh"))).status).toBe("none");
  // What a code sign-in takes no part of, and names that are no key's, are refused before its flow hears of them.
  expect((await call("POST", "/api/sources/claude-signin/signin", { key: "fresh", note: "mine" })).status).toBe(400);
  for (const bad of ["../x", "Upper", "a".repeat(40)]) expect((await call("POST", "/api/sources/claude-signin/signin", { key: bad })).status).toBe(400);
  expect((await call("GET", `/api/sources/claude-signin/signin/${encodeURIComponent("../x")}`)).status).toBe(400);
  expect((await call("POST", "/api/sources/nope/signin", { key: "fresh" })).status).toBe(404);
  expect((await call("POST", "/api/sources/codex-chatgpt/keys/fresh/code", { code: "x" })).status).toBe(400);
  // The old code routes, under their word: the same flow.
  const old = await body(await call("POST", "/api/keys/claude/signin", { name: "again" }));
  expect(old).toEqual({ id: "link-4", url: "https://signin.example/oauth?state=s" });
  expect(await body(await call("GET", "/api/keys/again/claude-signin"))).toEqual({ progress: null, waiting: true });
  expect((await call("POST", "/api/keys/claude/signin/link-4", { code: "the-code-4" })).status).toBe(201);
  await call("POST", "/api/keys/claude/signin", { name: "again" });
  expect((await call("POST", "/api/keys/again/claude-signin/code", { code: "the-code-5" })).status).toBe(201);
  await call("POST", "/api/keys/claude/signin", { name: "again" });
  expect((await call("DELETE", "/api/keys/claude/signin/link-6")).status).toBe(200);
  await call("POST", "/api/keys/claude/signin", { name: "again" });
  expect((await call("DELETE", "/api/keys/again/claude-signin")).status).toBe(200);
  // A word no old route had is no route; an old code route's word for a device source is refused.
  expect((await call("POST", "/api/keys/other/signin", { name: "again" })).status).toBe(404);
  expect((await call("POST", "/api/keys/codex/signin", { name: "again" })).status).toBe(400);
  expect(fake.asked).toEqual([
    "code start fresh", "code finish link-1 the-code-1", "code start fresh", "code finish link-2 the-code-2", "code start fresh", "code cancel link-3",
    "code start again", "code finish link-4 the-code-4", "code start again", "code finish link-5 the-code-5", "code start again", "code cancel link-6", "code start again", "code cancelKey again",
  ]);
  fake.asked.length = 0;

  // Device: started with its note, followed by key; the old routes by the sign-in's id.
  const device = await body(await call("POST", "/api/sources/codex-chatgpt/signin", { key: "chatgpt", note: "family plan" }));
  expect(device).toMatchObject({ key: "chatgpt", flow: "device", url: "https://auth.example/device", code: "ABCD-12345" });
  expect(await body(await call("GET", "/api/sources/codex-chatgpt/signin/chatgpt"))).toEqual({ flow: "device", id: device.id, status: "waiting", progress: null });
  // A DELETE naming another sign-in leaves this one waiting.
  expect((await call("DELETE", "/api/sources/codex-chatgpt/signin/chatgpt?id=someone-else")).status).toBe(200);
  expect(await body(await call("GET", "/api/sources/codex-chatgpt/signin/chatgpt"))).toEqual({ flow: "device", id: device.id, status: "waiting", progress: null });
  expect((await call("POST", "/api/sources/codex-chatgpt/signin", { key: "chatgpt", note: 7 })).status).toBe(400);
  // Started again: the one waiting is replaced; the old route reads the new one by its id.
  const again = await body(await call("POST", "/api/onboarding/codex/login", { name: "chatgpt" }));
  expect(Object.keys(again).sort()).toEqual(["code", "id", "url"]);
  expect(await body(await call("GET", `/api/onboarding/codex/login/${again.id}`))).toEqual({ status: "waiting" });
  expect((await call("GET", `/api/onboarding/codex/login/${device.id}`)).status).toBe(404);
  fake.finish();
  const state = async () => await body(await call("GET", "/api/sources/codex-chatgpt/signin/chatgpt"));
  for (const end = Date.now() + 2_000; (await state()).status === "waiting" && Date.now() < end;) await Bun.sleep(10);
  expect(await state()).toEqual({ flow: "device", id: again.id, status: "done", progress: null });
  expect(await body(await call("GET", `/api/onboarding/codex/login/${again.id}`))).toEqual({ status: "done", key: "chatgpt" });
  const third = await body(await call("POST", "/api/onboarding/codex/login", { name: "chatgpt" }));
  expect((await call("DELETE", `/api/onboarding/codex/login/${third.id}`)).status).toBe(200);
  const fourth = await body(await call("POST", "/api/sources/codex-chatgpt/signin", { key: "chatgpt" }));
  expect((await call("DELETE", `/api/sources/codex-chatgpt/signin/chatgpt?id=${fourth.id}`)).status).toBe(200);
  expect(fake.asked).toEqual(["device start chatgpt family plan", "device cancel chatgpt", "device start chatgpt -", "device start chatgpt -", "device cancel chatgpt", "device start chatgpt -", "device cancel chatgpt"]);
  expect((await call("POST", "/api/onboarding/codex/import", { name: "codex" })).status).toBe(404); // copying this machine's Codex login is gone

  // No sign-ins here at all: refused, saying so.
  const bare = setup();
  await bare.signIn();
  expect((await bare.call("POST", "/api/onboarding/codex/login", { name: "chatgpt" })).status).toBe(400);
  expect((await bare.call("POST", "/api/sources/codex-chatgpt/signin", { key: "chatgpt" })).status).toBe(400);
});

/** What the setup page sends for a new workspace `lab`: the claude key and `channel`. */
const setupOf = (channel: unknown, more: Record<string, unknown> = {}) => ({
  key: "claude",
  workspace: { name: "lab", cpus: 2, memoryMiB: 2048 },
  channel,
  ...more,
});

test("setup: the steps only check: the owner (first to write privately) and the group (found by itself, checked) come from watching the bot; one request makes it all", async () => {
  const { call, signIn, store, telegram, applied } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  expect((await call("POST", "/api/onboarding/telegram", { house: "lab", kind: "slack-private", token: OTHER_BOT })).status).toBe(400);
  // The bot was added to the group before its token was pasted, not yet an admin.
  Object.assign(telegram.botMember, { status: "member" });
  Object.assign(telegram.chatInfo, { title: "Home" });
  telegram.push({ my_chat_member: { chat: { id: -1009876543210, type: "supergroup", title: "Home" }, new_chat_member: { status: "member" } } } as never, OTHER_BOT);
  const started = await call("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-group", token: ` ${OTHER_BOT} ` });
  expect(started.status).toBe(201);
  // The path it had before Telegram was a plugin answers as the plugin's setup (its answer: the wait and the bot's name).
  const listen = await started.json() as { id: string; bot: string };
  expect(listen).toMatchObject({ bot: "@fake_bot" });
  expect(JSON.stringify(listen)).not.toContain(OTHER_BOT); // the token stays in the daemon
  const status = async () => await (await call("GET", `/api/onboarding/telegram/${listen.id}`)).json() as { status: string; contact?: unknown; group?: { problems: string[] } };
  for (let i = 0; i < 100 && !(await status()).group; i++) await Bun.sleep(20);
  expect(await status()).toMatchObject({ status: "waiting", needsGroup: true, group: { id: "-1009876543210", title: "Home", problems: ["make the bot an administrator of the group, with Manage topics and Delete messages"] } });
  // Ann writes once it watches (its backlog read past: what waited before is no one's first message).
  for (let i = 0; i < 100 && !telegram.calls.some((call) => call.method === "getUpdates" && call.bot === OTHER_BOT.split(":")[0] && call.params.timeout > 0); i++) await Bun.sleep(20);
  telegram.push({ message: { message_id: 1, chat: { id: 555, type: "private" }, from: { id: 555, first_name: "Ann", username: "ann" }, text: "/start" } } as never, OTHER_BOT);
  for (let i = 0; i < 100 && !(await status()).contact; i++) await Bun.sleep(20);
  expect(await status()).toMatchObject({ status: "waiting", contact: { id: "555", name: "Ann", username: "ann" } });
  // The group is not ready: refused, nothing made.
  expect(await (await call("POST", "/api/onboarding/setup", setupOf({ telegram: { listen: listen.id, owner: "555" } }))).json()).toMatchObject({ error: expect.stringContaining("the group Home is not ready") });
  expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);
  // The owner makes the bot an admin; Check again finds it ready.
  Object.assign(telegram.botMember, { status: "administrator" });
  expect(await (await call("POST", `/api/onboarding/telegram/${listen.id}/check`)).json()).toMatchObject({ status: "ready", group: { problems: [] } });
  expect(applied).toEqual([]);

  // Wrong answers are refused before anything is written.
  for (const bad of [setupOf({ telegram: { listen: listen.id, owner: "ann" } }), setupOf(null, { workspace: { name: "work", cpus: 2, memoryMiB: 2048 } }), setupOf(null, { key: "missing" })]) {
    expect((await call("POST", "/api/onboarding/setup", bad)).status).toBeGreaterThanOrEqual(400);
  }
  // A pasted key of a provider setup offers no harness for: refused in the providers' own names.
  expect(await (await call("POST", "/api/onboarding/setup", setupOf(null, { key: { name: "gem", provider: "gemini", value: "g-123456789" } }))).json()).toEqual({ error: "Setup adds keys for Claude or ChatGPT / OpenAI only, not gemini" });
  expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);

  // Another group's id sent (the asker missed the group found, its poll lost, and checked another): refused before
  // anything is written, the wait kept for a retry; the bot goes only to the group the owner confirmed.
  const other = await call("POST", "/api/onboarding/setup", setupOf({ telegram: { listen: listen.id, owner: "555", chat: "-1000000000001" } }));
  expect([other.status, ((await other.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("Household found the bot in the group Home, not in the one chosen (-1000000000001)")]);
  expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);
  expect((await call("GET", `/api/onboarding/telegram/${listen.id}`)).status).toBe(200);
  const made = await call("POST", "/api/onboarding/setup", setupOf({ telegram: { listen: listen.id, owner: "555", chat: "-1009876543210" } })); // the group found, as the admin sends it
  expect(made.status).toBe(201);
  const view = await made.json() as WriteView;
  expect(view.house).toMatchObject({ name: "lab", owners: [{ platform: "telegram", id: "555" }], channels: [{ kind: "telegram-group", chat: "-1009876543210", pets: ["assistant"] }], pets: [{ name: "assistant", title: "Assistant", key: "claude" }] });
  expect(applied).toEqual(["reload"]); // one reload for all of it
  const lab = (await store.load()).houses.find((house) => house.name === "lab")!;
  expect(lab).toMatchObject({ resources: { cpus: 2, memoryMiB: 2048 }, channels: [{ token: OTHER_BOT }], pets: [{ cpus: 2, memoryMiB: 1024 }] });
  // Setup turns no helper on: no scouts (nor their General scout), the workspace's features as a new one has them.
  expect(lab.features?.scouts).not.toBe(true);
  expect(lab.legacyScouts).toBeUndefined();
  expect((await call("GET", `/api/onboarding/telegram/${listen.id}`)).status).toBe(404); // the watch is over
  expect((await store.load()).houses.find((house) => house.name === "lab")!.features?.sideworkers).toBe(false); // made by createHouse: written out off
});

test("setup: a webhook on the new bot is named by the messenger's setup (host only), removed only when asked; kept, the wait is made without reading it (ids typed)", async () => {
  const { call, signIn, telegram } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  const ask = async () => ((await (await call("POST", "/api/plugins/telegram/setup/bot-problem", { house: "lab", kind: "telegram-dm", token: OTHER_BOT })).json()) as { problem: { id: string; says: string } | null }).problem;
  expect(await ask()).toBeNull();
  telegram.webhook.url = "https://hooks.example.com/s3cr3t?token=abc";
  const problem = await ask();
  const id = problem!.id;
  expect(id).toMatch(/^webhook-[0-9a-f]{16}$/);
  expect(problem!.says).toContain("a webhook (hooks.example.com)");
  expect(JSON.stringify(problem)).not.toContain("s3cr3t");
  // Kept: the wait setup hands the bot over by, made without reading the bot: its owner's id typed.
  const kept = await (await call("POST", "/api/plugins/telegram/setup/watch", { house: "lab", kind: "telegram-dm", token: OTHER_BOT, watch: false })).json() as { id: string };
  expect(await (await call("GET", `/api/plugins/telegram/setup/watch/${kept.id}`)).json()).toMatchObject({ status: "manual" });
  expect(telegram.sent("deleteWebhook")).toEqual([]);
  // Removed on a yes to that check, its waiting messages discarded.
  const fixed = await call("POST", "/api/plugins/telegram/setup/fix-bot-problem", { house: "lab", kind: "telegram-dm", token: OTHER_BOT, problem: id });
  expect([fixed.status, await fixed.text()]).toEqual([200, "{}"]);
  expect(telegram.sent("deleteWebhook")).toEqual([{ drop_pending_updates: true }]);
  expect(await ask()).toBeNull();
  // A bot a channel runs already: no problem offered (its fix would be refused), and a fix asked for anyway refused.
  telegram.webhook.url = "https://hooks.example.com/again";
  const used = await (await call("POST", "/api/plugins/telegram/setup/bot-problem", { house: "work", kind: "telegram-private", token: BOT })).json();
  expect(used).toEqual({ problem: null });
  const running = await call("POST", "/api/plugins/telegram/setup/fix-bot-problem", { house: "work", kind: "telegram-private", token: BOT, problem: "webhook-0000000000000000" });
  expect([running.status, ((await running.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("uses this bot: setup changes nothing on it")]);
  expect(telegram.sent("deleteWebhook")).toHaveLength(1);
});

test("setup: core's onboarding routes reach only waits of core's onboarding kinds; a plugin's wait is its own routes'", async () => {
  let made: Onboarding | undefined;
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (store: ConfigStore, api: string) => (made = onboardingOf()(store, api)));
  await signIn();
  expect((await call("GET", "/api/onboarding/telegram/nothing")).status).toBe(404);
  const plugin = made!.listen("room-token-aaaa-1111", "lab", "rooms-chat", "@rooms_bot", false);
  for (const [method, path] of [["GET", ""], ["POST", "/again"], ["POST", "/check"], ["DELETE", ""]] as const) {
    const answer = await call(method, `/api/onboarding/telegram/${plugin}${path}`);
    expect([method, path, answer.status, (await answer.json() as { error: string }).error]).toEqual([method, path, 404, "no such wait for a bot (it ended, or Household restarted): enter the token again"]);
  }
  // Still there: none of those reached it.
  expect(made!.bot(plugin).kind).toBe("rooms-chat");
});

test("setup makes a bot only on a harness that runs bots now: a key of one whose plugin is off is refused at creation, nothing written", async () => {
  // Claude Code on, Codex off (as the registry has it while its plugin is off): setup reads that, and checks it again.
  const claudeOnly = withClaudeCode(knownAgents() as never) as unknown as Agents;
  const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf(), undefined, () => ({ agents: claudeOnly, setup: () => setupCatalogOf(claudeOnly) }));
  await signIn();
  await store.addKey("openai", { provider: "openai", value: "sk-proj-saved-0123456789" });
  const refused = await call("POST", "/api/onboarding/setup", setupOf(null, { key: "openai" }));
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: "Codex does not run bots now: turn it on in Settings → Plugins (`house plugin enable codex`), then set up the bot." });
  expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);
  // The same with a key pasted for it: neither the key nor the workspace is written.
  const pasted = await call("POST", "/api/onboarding/setup", setupOf(null, { key: { name: "fresh", provider: "openai", value: "sk-proj-fresh-0123456789" } }));
  expect(pasted.status).toBe(400);
  expect((await store.load()).keys.map((key) => key.name)).toEqual(["claude", "openai"]);
  // A key of the harness that runs: made.
  expect((await call("POST", "/api/onboarding/setup", setupOf(null))).status).toBe(201);
});

test("setup asks again whether the harness runs: Codex going off during the messenger's checks, or while the workspace is written, makes no bot and leaves nothing", async () => {
  for (const when of ["messenger", "writes"] as const) {
    const agents = withClaudeCode() as unknown as Agents & Map<string, unknown>;
    let storeRef: ConfigStore | undefined;
    const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf(), undefined, (_api, made) => {
      storeRef = made;
      return { agents, setup: () => setupCatalogOf(agents), ...(when === "messenger" ? { kindRefusal: () => { agents.delete("codex-app-server"); return undefined; } } : {}) };
    });
    await signIn();
    await store.addKey("openai", { provider: "openai", value: "sk-proj-saved-0123456789" });
    if (when === "writes") {
      // As setup's one edit sets the budget (called on that edit's store: `this`), Codex goes off.
      const write = ConfigStore.prototype.setWorkspaceResources;
      storeRef!.setWorkspaceResources = async function (this: ConfigStore, ...args: Parameters<ConfigStore["setWorkspaceResources"]>) { agents.delete("codex-app-server"); return write.apply(this, args); };
    }
    const listen = await (await call("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-dm", token: OTHER_BOT })).json() as { id: string };
    const refused = await call("POST", "/api/onboarding/setup", setupOf({ telegram: { listen: listen.id, owner: "555" } }, { key: "openai" }));
    expect({ when, status: refused.status, body: await refused.json() }).toEqual({ when, status: 400, body: { error: "Codex does not run bots now: turn it on in Settings → Plugins (`house plugin enable codex`), then set up the bot." } });
    // Nothing of it stays: no workspace (setup's rollback after a write), no bot, the saved key as it was.
    const after = await store.load();
    expect({ when, houses: after.houses.map((house) => house.name), keys: after.keys.map((key) => key.name) }).toEqual({ when, houses: ["work"], keys: ["claude", "openai"] });
  }
});

test("setup is one edit of the config: another editor's change (a disable, from a second store on the file) waits for it, never landing between its pieces; the bot is checked against the config it is written into", async () => {
  const agents = withClaudeCode() as unknown as Agents & Map<string, unknown>;
  const { call, signIn, store, configFile } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf(), undefined, () => ({ agents, setup: () => setupCatalogOf(agents) }));
  await signIn();
  await store.addKey("openai", { provider: "openai", value: "sk-proj-saved-0123456789" });
  // Another editor (the CLI, say) on the same file asks to disable Codex just as setup writes the bot.
  const other = new ConfigStore(configFile, withHttpKinds, []);
  let disabling: Promise<unknown> | undefined;
  const addPet = ConfigStore.prototype.addPet;
  store.addPet = async function (this: ConfigStore, ...args: Parameters<ConfigStore["addPet"]>) { disabling = other.setPlugin("codex", { enabled: false }); return addPet.apply(this, args); };
  const made = await call("POST", "/api/onboarding/setup", setupOf(null, { key: "openai" }));
  expect(made.status).toBe(201);
  await disabling;
  // Setup's edit first, whole (its workspace and bot); the disable after it.
  const after = await store.load();
  expect(after.houses.find((house) => house.name === "lab")?.pets.map((pet) => pet.name)).toEqual(["assistant"]);
  expect(after.plugins?.codex).toEqual({ enabled: false });
});

test("setup's bot: a model and effort of what its harness declares are written with it; one it does not declare is refused, nothing written", async () => {
  const agents = withClaudeCode() as unknown as Agents & Map<string, unknown>;
  const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf(), undefined, () => ({ agents, setup: () => setupCatalogOf(agents) }));
  await signIn();
  for (const [bot, error] of [
    [{ model: "gpt-0-imaginary" }, "Claude Code has no model 'gpt-0-imaginary': choose one of opus, sonnet, haiku, fable"],
    [{ model: "sonnet", reasoningEffort: "ludicrous" }, "model 'sonnet' of Claude Code takes no reasoning effort 'ludicrous': choose one of low, medium, high, xhigh, max"],
  ] as const) {
    const refused = await call("POST", "/api/onboarding/setup", setupOf(null, { bot }));
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, error]);
    expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);
  }
  // What `house onboard --cli` asks to tell an older release's setup: today's refuses `{ bot: {} }` for what is missing, not for `bot`.
  const probe = await call("POST", "/api/onboarding/setup", { bot: {} });
  expect(setupRefusesBot(probe.status, await probe.json())).toBe(false);
  // The defaults written as nothing (the bot follows its harness's); another model and effort as chosen.
  expect((await call("POST", "/api/onboarding/setup", setupOf(null, { bot: { model: "opus", reasoningEffort: "medium" } }))).status).toBe(201);
  expect((await store.load()).houses.find((house) => house.name === "lab")!.pets[0]).not.toHaveProperty("model");
  expect((await call("POST", "/api/onboarding/setup", setupOf(null, { workspace: { name: "lab2", cpus: 2, memoryMiB: 2048 }, bot: { model: "sonnet", reasoningEffort: "high" } }))).status).toBe(201);
  expect((await store.load()).houses.find((house) => house.name === "lab2")!.pets).toMatchObject([{ name: "assistant", model: "sonnet", reasoningEffort: "high" }]);
});

test("setup is bound to the key the owner chose (its provider and kind): one replaced under its name since is refused, nothing written; as chosen, made", async () => {
  const { call, signIn, store, text, configFile } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  const saw = { provider: "anthropic", kind: keyKind(claudeAgents(), (await store.load()).keys.find((key) => key.name === "claude")!) ?? null };
  // Replaced under its name by another provider's between the owner's choice and setup.
  const before = await text();
  writeFileSync(configFile, before.replace(`claude: {provider: anthropic, value: ${KEY}}`, "claude: {provider: openai, value: sk-proj-replaced-0123456789}"));
  const refused = await call("POST", "/api/onboarding/setup", setupOf(null, { key: { name: "claude", saw } }));
  expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("key 'claude' changed since it was chosen")]);
  expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);
  // Back as it was chosen: made.
  writeFileSync(configFile, before);
  // Replaced by the same provider's other kind (an API key for a subscription) right as setup's one edit begins, after
  // every check before it: refused within the edit, nothing written.
  const original = store.inOneEdit.bind(store);
  let swapped = false;
  store.inOneEdit = async (work) => {
    if (!swapped) {
      swapped = true;
      writeFileSync(configFile, before.replace(`claude: {provider: anthropic, value: ${KEY}}`, "claude: {provider: anthropic, value: sk-ant-api03-replaced-0123456789}"));
    }
    return original(work);
  };
  const late = await call("POST", "/api/onboarding/setup", setupOf(null, { key: { name: "claude", saw } }));
  expect([late.status, ((await late.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("key 'claude' changed since it was chosen")]);
  expect([swapped, (await store.load()).houses.map((house) => house.name)]).toEqual([true, ["work"]]);
  // Back as it was chosen: made.
  writeFileSync(configFile, before);
  const made = await call("POST", "/api/onboarding/setup", setupOf(null, { key: { name: "claude", saw } }));
  expect([made.status, await made.text()]).toEqual([201, expect.anything()]);
});

test("setup with a key a sign-in saved, bound as the admin binds it (its provider and kind as the keys list said once signed in): replaced since by an API key of the same provider, refused, nothing written", async () => {
  const { call, signIn, store, text, configFile } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  const before = await text();
  writeFileSync(configFile, before.replace(`claude: {provider: anthropic, value: ${KEY}}`, `claude: {provider: anthropic, value: ${KEY}}\n  claude-2: {provider: anthropic, value: "claude-signin:org-1"}`));
  const listed = await (await call("GET", "/api/keys")).json() as KeyView[];
  const signedIn = listed.find((key) => key.name === "claude-2")!;
  expect(signedIn.source).not.toBeNull();
  const saw = { provider: signedIn.provider, kind: signedIn.kind };
  writeFileSync(configFile, (await text()).replace(`claude-2: {provider: anthropic, value: "claude-signin:org-1"}`, "claude-2: {provider: anthropic, value: sk-ant-api03-replaced-0123456789}"));
  const refused = await call("POST", "/api/onboarding/setup", setupOf(null, { key: { name: "claude-2", saw } }));
  expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("key 'claude-2' changed since it was chosen")]);
  expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);
});

test("setup: a pasted Codex placeholder (a ChatGPT sign-in's, made for its account) is refused as typed, and nothing is written", async () => {
  const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  const refused = await call("POST", "/api/onboarding/setup", setupOf(null, { key: { name: "openai", provider: "openai", value: createPlaceholderJwt("acct-1") } }));
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself" });
  const after = await store.load();
  expect(after.houses.map((house) => house.name)).toEqual(["work"]);
  expect(after.keys.map((key) => key.name)).toEqual(["claude"]);
});

test("setup: a pasted key is saved with the rest; a write that fails takes back the workspace and the key", async () => {
  const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  const pasted = { name: "anthropic", provider: "anthropic", value: "sk-ant-api03-pasted" };
  // The channel's write fails, after the key and the workspace were written.
  const listen = await (await call("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-dm", token: OTHER_BOT })).json() as { id: string };
  const addChannel = store.addChannel.bind(store);
  store.addChannel = async () => { throw new HouseholdError("the config refused the channel"); };
  const failing = await call("POST", "/api/onboarding/setup", setupOf({ telegram: { listen: listen.id, owner: "555" } }, { key: pasted }));
  store.addChannel = addChannel;
  expect(failing.status).toBe(400);
  const after = await store.load();
  expect(after.houses.map((house) => house.name)).toEqual(["work"]);
  expect(after.keys.map((key) => key.name)).toEqual(["claude"]);
  const made = await call("POST", "/api/onboarding/setup", setupOf(null, { key: pasted }));
  expect(made.status).toBe(201);
  expect((await made.json() as WriteView).house).toMatchObject({ channels: [], pets: [{ name: "assistant", key: "anthropic", agent: "claude-code-tmux" }] });
  expect((await store.load()).keys.map((key) => key.name)).toEqual(["claude", "anthropic"]);
});

test("setup (G2 v4.1): refused for a name with orphaned credential source accounts; a failure takes back only the workspace it made, never one made again under its name meanwhile", async () => {
  const sources = new SourceAccounts({ sources: () => [], mark: () => {}, unmark: () => {}, trouble: () => {}, redact: (text) => text, log: () => {} });
  const { call, signIn, store, configFile } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf(), undefined, () => ({ sources }));
  await signIn();
  const houses = async () => (await store.load()).houses.map((house) => house.name);
  // A workspace "lab" deleted keeping its accounts: setup can't make it again.
  const records = (sources as unknown as { store: { track(owner: string, source: string, house: string, at: number): void; untrack(owner: string, source: string, house: string): void } }).store;
  records.track("github-app", "github-app", "lab", 1);
  const refused = await call("POST", "/api/onboarding/setup", setupOf(null));
  expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("a workspace named lab was deleted keeping its accounts of github-app: prune them first")]);
  expect(await houses()).toEqual(["work"]);
  records.untrack("github-app", "github-app", "lab");
  // H4: a guarded delete-and-recreate of the name tried as setup sets the workspace's budget: it can't land between
  // setup's pieces (setup is one edit, under the config's lock), so it waits, gives up, and setup is refused whole: nothing
  // written, no replacement given anything.
  const resources = ConfigStore.prototype.setWorkspaceResources;
  let tried = false;
  store.setWorkspaceResources = async function (this: ConfigStore, ...args: Parameters<ConfigStore["setWorkspaceResources"]>) {
    tried = true;
    const outside = new ConfigStore(configFile, withHttpKinds, []);
    await outside.createHouse("lab", { beforeWrite: sources.createGuard("lab").beforeWrite });
    return resources.apply(this, args);
  };
  const failing = await call("POST", "/api/onboarding/setup", setupOf(null));
  store.setWorkspaceResources = resources;
  expect(tried).toBe(true);
  expect(failing.status).toBe(400);
  expect(await houses()).toEqual(["work"]);
  // A failure with nothing in between: nothing of it written.
  const addPet = store.addPet;
  store.addPet = async () => { throw new HouseholdError("the config refused the bot"); };
  expect((await call("POST", "/api/onboarding/setup", setupOf(null))).status).toBe(400);
  store.addPet = addPet;
  expect(await houses()).toEqual(["work"]);
  // The write itself failing after every piece (its count exhausted): the revision the creation took is taken back too.
  const revision = sources.revision("lab");
  writeFileSync(countFileOf(configFile), `${Number.MAX_SAFE_INTEGER}`);
  const exhausted = await call("POST", "/api/onboarding/setup", setupOf(null));
  expect(exhausted.status).toBe(400);
  expect([await houses(), sources.revision("lab")]).toEqual([["work"], revision]);
}, 20_000);

test("H14: a workspace's view pairs it with its own revision, read with the config before its bots' states: a status that stalls across a deletion and a creation of its name never hands out the successor's revision", async () => {
  const sources = new SourceAccounts({ sources: () => [], mark: () => {}, unmark: () => {}, trouble: () => {}, redact: (text) => text, log: () => {} });
  let stall: Promise<void> | undefined;
  const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ sources, petStates: async () => { if (stall) await stall; return []; } }));
  await signIn();
  const before = sources.revision("work");
  for (const path of ["/api/houses", "/api/houses/work"]) {
    let release!: () => void;
    stall = new Promise<void>((resolve) => { release = resolve; });
    const reading = call("GET", path);
    await Bun.sleep(20);
    // Meanwhile: deleted and made again under its name (both guarded, as the routes do).
    await store.deleteHouse("work", { beforeWrite: sources.deleteGuard("work", sources.revision("work"), true).beforeWrite });
    await store.createHouse("work", { beforeWrite: sources.createGuard("work").beforeWrite });
    release();
    stall = undefined;
    const body = await (await reading).json() as { revision?: string } | { name: string; revision?: string }[];
    const view = Array.isArray(body) ? body.find((each) => each.name === "work")! : body;
    // The earlier workspace's revision (its deletion refused now), never the successor's.
    expect(view.revision).not.toBe(sources.revision("work"));
  }
  expect(before).not.toBe(sources.revision("work"));
});

test("M13: a workspace deletion whose first account's removal outlives its deadline answers the whole outcome (uncertain, what is left), never \"none removed\", and deletes nothing", async () => {
  const service = new VaultService();
  const plugin = vaultPlugin(service);
  const described = plugin.describe!({} as PluginLib).credentialSources![0] as DescribedCredentialSource;
  const contribution = (plugin.activate!({} as PluginContext) as { credentialSources: CredentialSourceContribution[] }).credentialSources[0]!;
  const provider: SourceProvider = {
    plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: "Vault", hosts: VAULT_HOSTS, state: "active", active: true, described, contribution, generation: 1,
    run: <T,>(_what: string, fn: () => T, ms?: number): T => {
      const result = fn();
      if (!ms || !(result instanceof Promise)) return result;
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([result, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new HouseholdError("did not finish in time")), ms); })]).finally(() => clearTimeout(timer)) as T;
    },
  };
  const sources = new SourceAccounts({ sources: () => [provider], mark: () => {}, unmark: () => {}, trouble: () => {}, redact: (text) => text, log: () => {}, deadlineMs: 20 });
  const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ sources }));
  await signIn();
  const view = await (await call("GET", "/api/houses/work/source-accounts")).json() as { revision: string; consent: string };
  let release!: () => void;
  service.disconnectHold = new Promise<void>((resolve) => { release = resolve; });
  const answer = await call("DELETE", `/api/houses/work?files=keep&accounts=remove&revision=${encodeURIComponent(view.revision)}&consent=${encodeURIComponent(view.consent)}`);
  const body = await answer.json() as { error: string; outcome: AccountsOutcome };
  expect(answer.status).toBe(409);
  expect(body.outcome).toMatchObject({ removed: [], uncertain: [{ source: "vault", account: "acct-1", why: expect.stringContaining("did not answer in time") }] });
  expect(body.error).toStartWith("no removal was confirmed; vault acct-1 may or may not have been removed: ");
  expect(body.error).toEndWith("workspace work was not deleted");
  expect(body.error.match(/may or may not have been removed/g)).toHaveLength(1);
  expect(outcomeLines(body.outcome)[0]).toBe("no removal was confirmed");
  expect((await store.load()).houses.map((house) => house.name)).toContain("work");
  release();
});

test("setup: a bot Household runs already is not listened to (its updates are the daemon's)", async () => {
  const { call, signIn, telegram, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  const started = await call("POST", "/api/onboarding/telegram", { house: "work", kind: "telegram-dm", token: BOT });
  expect(started.status).toBe(201);
  const { id } = await started.json() as { id: string };
  expect(await (await call("GET", `/api/onboarding/telegram/${id}`)).json()).toMatchObject({ status: "manual" });
  expect(telegram.sent("getUpdates")).toHaveLength(0);
  // ...and a new workspace cannot take it (a bot serves one workspace): refused, and nothing is left half made.
  const other = await (await call("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-dm", token: BOT })).json() as { id: string };
  expect((await call("POST", "/api/onboarding/setup", setupOf({ telegram: { listen: other.id, owner: "777" } }))).status).toBe(400);
  expect((await store.load()).houses.map((house) => house.name)).toEqual(["work"]);
});

/** The chat lists over the routes: the bot `running` names (`telegram:<id>`) is one work's DM channel runs (its channels see `seen`). */
function chatWatchesOf(running: string, seen: SeenChat[] = []) {
  // As the daemon has them: the lock asks what the written config gives a channel or an inbox, followed write by write,
  // its bots told apart by the live registry (Telegram's plugin on).
  const written = new WrittenBots(bundledRegistry());
  const reservations = new BotReservations(undefined, (bot) => written.usedBy(bot));
  /** The bots work's channels run, as applied. */
  const applied = new Set([running]);
  const more = (telegramApi: string, store: ConfigStore): Partial<WebRoutesDeps> => {
    void followWrittenConfig(store, written, reservations);
    const watches = new ChatWatches({ reservations, live: (house, bot) => (house === "work" && applied.has(bot) ? { chats: seen, running: true } : undefined), taken: () => ["-77"], owners: () => ["100200300"] });
    servers.push({ stop: () => watches.stopAll() });
    return { chatWatches: watches, chatWatchers: telegramSetupDeps(telegramApi).chatWatchers };
  };
  return { more, reservations, applied };
}

test("an echoing plugin's token never comes back from a list of its bot's chats (review m2): its words of the token dropped, the kind's label instead", async () => {
  const { more } = chatWatchesOf("telegram:4242");
  const echoing = { accept: async (value: string) => ({ value: value.trim(), identity: value.split(":")[0]!, shown: value }), identityOf: (value: string) => value.split(":")[0], describe: (value: string) => `bot ${value}` };
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (api, store) => ({ ...more(api, store), checks: new Map([["telegram-plain-group", new Map([["token", echoing]])]]) }));
  await signIn();
  const started = await call("POST", "/api/houses/work/chat-watches", { kind: "telegram-plain-group", token: OTHER_BOT });
  const body = await started.text();
  expect(started.status).toBe(201);
  expect(body).not.toContain(OTHER_BOT.split(":")[1]!);
  expect((JSON.parse(body) as { bot: string }).bot).toBe("Telegram Bot Group");
  await call("DELETE", `/api/houses/work/chat-watches/${(JSON.parse(body) as { id: string }).id}`);
});

test("the groups a new bot sees: its token checked as a channel's and kept in the daemon, a short watch of its updates, ended by the form, or right at the write when a channel on its bot is saved, none of the group's messages after the save taken", async () => {
  const { more, reservations } = chatWatchesOf("telegram:4242");
  const { call, signIn, telegram, logged, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, more);
  await signIn();
  telegram.push({ message: { message_id: 1, date: 100, chat: { id: -42, type: "group", title: "<b>Family</b>\u202e" } as { id: number }, from: { id: 100200300, first_name: "Oleg" }, text: "hi" } }, OTHER_BOT);
  telegram.push({ message: { message_id: 2, date: 101, chat: { id: -77, type: "group", title: "In use" } as { id: number }, from: { id: 100200300, first_name: "Oleg" }, text: "hi" } }, OTHER_BOT);
  telegram.push({ message: { message_id: 3, date: 102, chat: { id: -666, type: "group", title: "Family" } as { id: number }, from: { id: 666, first_name: "Stranger" }, text: "hi" } }, OTHER_BOT);
  const started = await call("POST", "/api/houses/work/chat-watches", { kind: "telegram-plain-group", token: ` ${OTHER_BOT} ` });
  expect(started.status).toBe(201);
  const body = await started.text();
  expect(body).not.toContain(OTHER_BOT.split(":")[1]!);
  const { id, bot } = JSON.parse(body) as { id: string; bot: string };
  expect(bot).toBe("@fake_bot");
  const read = async () => await (await call("GET", `/api/houses/work/chat-watches/${id}`)).json() as ChatWatchView;
  for (let tries = 0; (await read()).chats.length < 2 && tries < 100; tries++) await Bun.sleep(20);
  // A title is its members' words: one line, hidden characters marked; the owner's group first, a stranger's of the
  // same name after and marked; the group the workspace is in already left out.
  expect(await read()).toEqual({ status: "watching", chats: [
    { id: "-42", title: "<b>Family</b>⟨U+202E⟩", type: "group", at: 100_000, byOwner: true },
    { id: "-666", title: "Family", type: "group", at: 102_000, byOwner: false },
  ] });
  expect(telegram.sent("getUpdates").every((params) => !params.allowed_updates?.includes("callback_query"))).toBe(true); // the watch's reads, no channel's
  expect((await call("GET", `/api/houses/lab/chat-watches/${id}`)).status).toBe(404);
  // The channel is saved: the watch stops right at the write, before any reload gets to it, its reads confirmed.
  const added = await call("POST", "/api/houses/work/channels", { kind: "telegram-plain-group", chat: "-42", token: OTHER_BOT, pets: ["sibling"] });
  expect(added.status).toBe(201);
  expect(await read()).toMatchObject({ status: "ended", note: "a channel or inbox of this bot was saved" });
  await waitFor(() => reservations.holderOf("telegram:4343") === undefined);
  // What the group says from now is the channel's: the list takes none of it.
  const said = telegram.push({ message: { message_id: 4, date: 103, chat: { id: -42, type: "group", title: "Family" } as { id: number }, from: { id: 100200300, first_name: "Oleg" }, text: "for the channel" } }, OTHER_BOT);
  await Bun.sleep(100);
  expect(Math.max(...telegram.sent("getUpdates").map((params) => params.offset ?? 0))).toBeLessThanOrEqual(said); // never confirmed
  const reads = telegram.sent("getUpdates");
  expect(reads.at(-1)).toMatchObject({ timeout: 0 });
  await Bun.sleep(50);
  expect(telegram.sent("getUpdates")).toHaveLength(reads.length); // nothing reads it here any more
  expect((await store.load()).houses[0]!.channels.map((channel) => channel.chat)).toEqual(["100200300", "-42"]);
  // The form closed: the list goes.
  expect((await call("DELETE", `/api/houses/work/chat-watches/${id}`)).status).toBe(200);
  expect((await call("GET", `/api/houses/work/chat-watches/${id}`)).status).toBe(404);
  expect(logged.join("\n")).not.toContain(OTHER_BOT.split(":")[1]!);
  expect(telegram.conflicts).toEqual([]);
});

test("the groups a running bot sees come from its channels: by a token of it or by its channel, never read a second time; other kinds and other workspaces' bots are refused", async () => {
  const { more } = chatWatchesOf("telegram:4242", [{ id: "-1001", title: "Work", type: "group with topics", at: 5, by: "100200300" }]);
  const { call, signIn, telegram } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, more);
  await signIn();
  for (const of of [{ kind: "telegram-group", token: BOT }, { kind: "telegram-group", token: BOT_NEW }, { channel: "100200300" }]) {
    const started = await call("POST", "/api/houses/work/chat-watches", of);
    expect(started.status).toBe(201);
    const { id } = await started.json() as { id: string };
    expect(await (await call("GET", `/api/houses/work/chat-watches/${id}`)).json()).toEqual({ status: "live", chats: [{ id: "-1001", title: "Work", type: "group with topics", at: 5, byOwner: true }] });
  }
  expect(telegram.sent("getUpdates")).toHaveLength(0);
  const refused = async (path: string, of: unknown) => {
    const answer = await call("POST", path, of);
    return { status: answer.status, error: (await answer.json() as { error: string }).error };
  };
  expect(await refused("/api/houses/work/chat-watches", { kind: "telegram-dm", token: OTHER_BOT })).toEqual({ status: 400, error: "Telegram Bot DM has no list of the chats its bot sees: type the chat's id" });
  expect((await refused("/api/houses/work/chat-watches", { kind: "nope", token: OTHER_BOT })).status).toBe(400);
  expect((await refused("/api/houses/work/chat-watches", { kind: "telegram-group", token: "not a token" })).status).toBe(400);
  expect((await refused("/api/houses/work/chat-watches", { channel: "555" })).status).toBe(404);
  expect((await refused("/api/houses/nope/chat-watches", { channel: "555" })).status).toBe(404);
  // Another workspace's bot, whatever kind of channel runs it, is refused by the one check every form shares.
  expect((await call("POST", "/api/houses", { name: "lab" })).status).toBe(201);
  expect(await refused("/api/houses/lab/chat-watches", { kind: "telegram-group", token: BOT })).toEqual({ status: 400, error: "@fake_bot is workspace work's bot, and a bot serves one workspace" });
  expect(await refused("/api/houses/lab/channels", { kind: "telegram-group", chat: "-1001234567890", token: BOT_NEW })).toEqual({ status: 400, error: "@fake_bot is workspace work's bot, and a bot serves one workspace" });
  expect(telegram.sent("getUpdates")).toHaveLength(0);
});

test("a channel the config has but Household does not run yet is listed only once it runs; a bot an inbox reads is refused for a list and for a channel", async () => {
  const inbox = `    inboxes:\n      - {name: updates, title: Updates, enabled: true, intervalSeconds: 60, channel: "100200300", pets: [sibling], source: {kind: telegram-bot, token: "${OTHER_BOT}"}}\n`;
  const { more, applied } = chatWatchesOf("telegram:9999");
  const { call, signIn, telegram, store } = setup(CONFIG + inbox, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, more);
  await signIn();
  expect((await store.load()).houses[0]!.inboxes).toHaveLength(1);
  const refused = async (path: string, of: unknown) => {
    const answer = await call("POST", path, of);
    return { status: answer.status, error: (await answer.json() as { error: string }).error };
  };
  // work's DM is in the config, not (yet) run: its bot is never watched meanwhile.
  expect(await refused("/api/houses/work/chat-watches", { channel: "100200300" })).toEqual({ status: 400, error: "this bot's channel is not running yet (Household has not applied it): wait for it to run, then ask again" });
  expect(await refused("/api/houses/work/chat-watches", { kind: "telegram-group", token: BOT })).toMatchObject({ status: 400 });
  applied.add("telegram:4242"); // applied now
  expect((await call("POST", "/api/houses/work/chat-watches", { channel: "100200300" })).status).toBe(201);
  // The inbox's bot: no list, no channel.
  expect(await refused("/api/houses/work/chat-watches", { kind: "telegram-plain-group", token: OTHER_BOT })).toEqual({ status: 400, error: "@fake_bot is the bot workspace work's inbox updates reads, and an inbox's bot serves only it: use another bot" });
  expect(await refused("/api/houses/work/channels", { kind: "telegram-plain-group", chat: "-42", token: OTHER_BOT, pets: [] })).toMatchObject({ status: 400, error: expect.stringContaining("inbox updates reads") });
  expect(telegram.sent("getUpdates")).toHaveLength(0);
});

test("a channel's bot an inbox reads too (typed in by hand): its groups are not listed, whatever the inbox's token of it", async () => {
  // The inbox on another token of the channel's own bot (the config check pauses the workspace; the file still holds it).
  const inbox = `    inboxes:\n      - {name: updates, title: Updates, enabled: true, intervalSeconds: 60, channel: "100200300", pets: [sibling], source: {kind: telegram-bot, token: "4242:${"Z".repeat(35)}"}}\n`;
  const { more, applied } = chatWatchesOf("telegram:4242");
  const { call, signIn, telegram } = setup(CONFIG + inbox, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, more);
  await signIn();
  applied.add("telegram:4242");
  const answer = await call("POST", "/api/houses/work/chat-watches", { channel: "100200300" });
  expect({ status: answer.status, error: (await answer.json() as { error: string }).error }).toEqual({ status: 400, error: "workspace work's inbox updates reads this bot, and a bot has one reader: its groups are not listed here" });
  expect(telegram.sent("getUpdates")).toHaveLength(0);
});

test("one bot, one token: a new channel on another token of a bot the workspace runs, of any kind, gives its other channels that token too", async () => {
  const { call, signIn, store } = setup();
  await signIn();
  const added = await call("POST", "/api/houses/work/channels", { kind: "telegram-plain-group", chat: "-42", token: BOT_NEW, pets: [] });
  expect(added.status).toBe(201);
  expect((await store.load()).houses[0]!.channels.map((channel) => [channel.kind, channel.token])).toEqual([["telegram-private", BOT_NEW], ["telegram-plain-group", BOT_NEW]]);
});

test("a channel saved while a list's route checks the token (after it read the config, before the lock): the list never reads the bot", async () => {
  const { more } = chatWatchesOf("telegram:4242");
  const { call, signIn, telegram, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, more);
  await signIn();
  telegram.slow("getMe", 1_000); // the token's check with Telegram takes a while: long enough for the save below
  const checks = () => telegram.calls.filter((each) => each.method === "getMe" && each.bot === "4343").length;
  const checked = checks();
  const asked = call("POST", "/api/houses/work/chat-watches", { kind: "telegram-plain-group", token: OTHER_BOT });
  await waitFor(() => checks() > checked); // the route has read the config, and is checking the token
  await store.addChannel("work", { kind: "telegram-plain-group", token: OTHER_BOT, chat: "-42", pets: [] });
  const answer = await asked;
  expect(answer.status).toBe(400);
  expect(((await answer.json()) as { error: string }).error).toBe("workspace work's channel Telegram Bot Group uses this bot now: its groups are not listed here");
  await Bun.sleep(50);
  expect(telegram.calls.filter((each) => each.method === "getUpdates" && each.bot === "4343")).toEqual([]);
});

test("the setup's wait for a bot is not started again (/again) once the written config gives the bot a channel, its reload failed or not", async () => {
  const { call, signIn, store } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onboardingOf());
  await signIn();
  const started = await call("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-dm", token: OTHER_BOT });
  expect(started.status).toBe(201);
  const { id } = await started.json() as { id: string };
  expect((await call("POST", `/api/onboarding/telegram/${id}/again`)).status).toBe(200); // nothing uses the bot yet
  // A channel on the bot is written by hand into household.yaml; no reload has applied it (here: none runs at all).
  await store.addChannel("work", { kind: "telegram-plain-group", chat: "-42", token: OTHER_BOT, pets: [] });
  const again = await call("POST", `/api/onboarding/telegram/${id}/again`);
  expect(again.status).toBe(400);
  expect(((await again.json()) as { error: string }).error).toBe("workspace work's channel Telegram Bot Group uses this bot now: the setup cannot watch it");
});

test("a write answers once its reload is done, or after a short wait that it is still applying (a bot starting holds reloads)", async () => {
  const env = setup();
  await env.signIn();
  expect(await (await env.call("POST", "/api/houses", { name: "quick" })).json()).not.toHaveProperty("applying");
  let release!: () => void;
  env.holdApply(new Promise<void>((resolve) => { release = resolve; }));
  const answer = await env.call("POST", "/api/houses", { name: "slow" });
  expect(answer.status).toBe(201);
  expect(await answer.json()).toMatchObject({ applying: true, house: { name: "slow" } });
  release();
});

test("a features save answers how many of the workspace's previews the reload applying it closed, as that reload counted them; while still applying, nothing", async () => {
  // The reload's own count, per workspace (`Previews.reconcile`, as the daemon's job adds it up); its bots' status slow.
  let counts = new Map([["work", 1], ["home", 3]]);
  let gate: Promise<void> = Promise.resolve();
  let statusGate: Promise<void> = Promise.resolve();
  let applies = 0, statusAsked = 0;
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({
    apply: async () => { await gate; applies++; return { previewsClosed: counts }; },
    petStates: async () => { statusAsked++; await statusGate; return []; },
  }));
  await env.signIn();
  const save = async (preview = { bindAddress: "127.0.0.1", publicHost: "localhost" }) => (await env.call("PUT", "/api/houses/work/features", { features: {}, preview })).json() as Promise<Record<string, unknown>>;
  expect(await save()).toMatchObject({ previews: { closed: 1 } }); // this workspace's, never another's
  // A slow status lookup after the reload changes nothing of what the reload counted.
  let releaseStatus!: () => void;
  statusGate = new Promise<void>((resolve) => { releaseStatus = resolve; });
  const [appliedBefore, askedBefore] = [applies, statusAsked];
  const slow = save();
  while (applies === appliedBefore || statusAsked === askedBefore) await Bun.sleep(1); // its reload done, its view's status asked
  counts = new Map(); // a later reload's count is not this one's
  releaseStatus();
  expect(await slow).toMatchObject({ previews: { closed: 1 } });
  expect(await save()).toMatchObject({ previews: { closed: 0 } });
  // Still applying (a bot starting holds the reload): nothing said of previews, a repeated save while the first waits likewise.
  let release!: () => void;
  gate = new Promise<void>((resolve) => { release = resolve; });
  const first = await save({ bindAddress: "127.0.0.1", publicHost: "mac-mini.local" });
  expect(first).toMatchObject({ applying: true });
  expect(first).not.toHaveProperty("previews");
  const second = await save({ bindAddress: "127.0.0.1", publicHost: "mac-mini.local" });
  expect(second).toMatchObject({ applying: true });
  expect(second).not.toHaveProperty("previews");
  release();
});

test("an HTTP endpoint is added only with its beta on; its caller is an owner when the owner says so; its token is never sent back, and an edit without one keeps it", async () => {
  const { call, signIn, store } = setup();
  await signIn();
  const TOKEN_VALUE = "endpoint-token-0123456789";
  const fields = { kind: "http-endpoint", chat: "homepod", name: "HomePod", token: TOKEN_VALUE, port: "8790", bindAddress: "127.0.0.1", authHeader: "Authorization", replyText: "Got it.", waitSeconds: "20", pets: ["sibling"], owner: true };
  const off = await call("POST", "/api/houses/work/channels", fields);
  expect(off.status).toBe(400);
  expect(((await off.json()) as { error: string }).error).toBe("HTTP endpoint channels are off in this workspace: turn on HTTP channels (beta) under Settings → Features.");
  expect((await call("PUT", "/api/houses/work/features", { features: { httpChannels: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } })).status).toBe(200);
  expect(((await (await call("POST", "/api/houses/work/channels", { ...fields, token: "short" })).json()) as { error: string }).error).toContain("16 or more");
  const added = await call("POST", "/api/houses/work/channels", fields);
  expect(added.status).toBe(201);
  const text = JSON.stringify(await added.json());
  expect(text).not.toContain(TOKEN_VALUE);
  const work = (await store.load()).houses[0]!;
  expect(work.people.owners).toContainEqual({ platform: "http", id: "homepod" });
  expect(work.channels.at(-1)).toMatchObject({ kind: "http-endpoint", chat: "homepod", token: TOKEN_VALUE, fields: { port: 8790, waitSeconds: 20, replyText: "Got it." } });
  const view = ((await (await call("GET", "/api/houses/work")).json()) as HouseView).channels.find((channel) => channel.kind === "http-endpoint")!;
  // A plugin kind's secret field shows nothing of its check (P3.4): that it is set is its `secrets` entry's to say.
  expect(view).toMatchObject({ platform: "http", fields: { token: "", port: "8790", bindAddress: "127.0.0.1", authHeader: "Authorization", replyText: "Got it.", waitSeconds: "20" }, shown: { token: null }, secrets: { token: expect.any(Object) } });
  expect((await call("PATCH", "/api/houses/work/channels/homepod", { token: "", replyText: "On it.", waitSeconds: "0" })).status).toBe(200);
  expect((await store.load()).houses[0]!.channels.at(-1)).toMatchObject({ token: TOKEN_VALUE, fields: { replyText: "On it.", waitSeconds: 0 } });
  expect(((await (await call("PATCH", "/api/houses/work/channels/homepod", { waitSeconds: "121" })).json()) as { error: string }).error).toContain("waiting is 0 to 120");
});

test("a channel whose settings its kind refuses (B11's fixtures) shows what is wrong by field and none of the values; an edit by its id that fixes them goes through, one that doesn't names the field in the form's words", async () => {
  const PASTED = "sk-pasted-into-the-wrong-field-0123";
  const config = CONFIG.replace("    pets:\n", "    features: {httpChannels: true}\n    pets:\n") +
    `      - {kind: http-endpoint, name: HomePod, token: "a-token-of-twenty-chars", chat: hp, port: 99999, bindAddress: 127.0.0.1, replyText: ok, pets: [sibling]}\n` +
    `      - {kind: telegram-dm, token: "${OTHER_BOT}", chat: -5, pets: [sibling]}\n` +
    `      - {kind: slack-private, token: "${SLACK_BOT}", appToken: "${PASTED} x", chat: "TTEST:DONE", pets: []}\n` +
    `      - {kind: telegram-group, token: "${PASTED} y", chat: -1001234567890, pets: []}\n` +
    `      - {kind: telegram-private, token: "${PASTED} z", chat: 555, forwardGeneral: true, pets: []}\n`;
  const { call, signIn, store, text } = setup(config);
  await signIn();
  const view = async () => ((await (await call("GET", "/api/houses/work")).json()) as HouseView).channels;
  const [, endpoint, dm, slackDm, group] = await view();
  // What the kind took and is no secret, for the form; the refused field empty, its issue by field; no value refused, no token.
  expect(endpoint).toMatchObject({ unavailable: "fields", chat: "hp", fields: { token: "", port: "", bindAddress: "127.0.0.1", authHeader: "", waitSeconds: "", replyText: "ok" }, secrets: {}, shown: {}, issues: [{ field: "port", message: "a port is 1 to 65535" }] });
  expect(dm).toMatchObject({ unavailable: "fields", chat: "", fields: { token: "" }, issues: [{ field: "chat", message: "must be a Telegram chat id (a private chat's: your user id, digits)" }] });
  expect(slackDm).toMatchObject({ unavailable: "fields", chat: "TTEST:DONE", fields: { token: "", appToken: "" }, issues: [{ field: "appToken", message: "a Socket Mode app token is printable ASCII without spaces" }] });
  expect(group).toMatchObject({ unavailable: "fields", chat: "-1001234567890", fields: { token: "" }, issues: [{ field: "token", message: "a bot token is printable ASCII without spaces" }] });
  const said = JSON.stringify(await view());
  for (const value of ["99999", "a-token-of-twenty-chars", OTHER_BOT, SLACK_BOT, PASTED, "-5"]) expect(said).not.toContain(value);
  // The form as it opens: the refused field left empty, or given wrong, is named by its label; nothing is written.
  const before = await text();
  const form = { token: "", port: "", bindAddress: "127.0.0.1", authHeader: "", waitSeconds: "", replyText: "ok", name: "HomePod", note: null, pets: ["sibling"], default: null };
  const patch = async (id: string, body: object) => { const answer = await call("PATCH", `/api/houses/work/channels/${encodeURIComponent(id)}`, body); return [answer.status, ((await answer.json()) as { error?: string }).error ?? null]; };
  expect(await patch(endpoint!.id, form)).toEqual([400, "Port is required"]);
  expect(await patch(endpoint!.id, { ...form, port: "8790", replyText: "", waitSeconds: "121" })).toEqual([400, "Reply text is required\nWait for the bot, seconds: waiting is 0 to 120"]);
  expect(await text()).toBe(before);
  // Fixed: written, its token kept; the channel reads.
  expect(await patch(endpoint!.id, { ...form, port: "8790" })).toEqual([200, null]);
  expect((await store.load()).houses[0]!.channels[1]).toMatchObject({ kind: "http-endpoint", chat: "hp", fields: { port: 8790, replyText: "ok" }, token: "a-token-of-twenty-chars" });
  const fixed = (await view())[1]!;
  expect(fixed.unavailable).toBeUndefined();
  expect(fixed.issues).toBeUndefined();
  // Slack's refused app token: given again, by its id as read now.
  expect(await patch((await view())[3]!.id, { token: "", appToken: "xapp-short" })).toEqual([400, "Expected a Slack app-level token (xapp-…) with connections:write."]);
  expect(await patch((await view())[3]!.id, { token: "", appToken: SLACK_APP })).toEqual([200, null]);
  expect((await store.load()).houses[0]!.channels[3]).toMatchObject({ kind: "slack-private", token: SLACK_BOT, fields: { appToken: SLACK_APP } });
  // Telegram's refused token, likewise; its chat (refused in the DM) names the channel and is never changed by an edit.
  expect(await patch((await view())[4]!.id, { token: OTHER_BOT })).toEqual([200, null]);
  expect((await store.load()).houses[0]!.channels[4]).toMatchObject({ kind: "telegram-group", token: OTHER_BOT, chat: "-1001234567890" });
  // A threaded DM's Forward General switch, taken though its token is refused: shown as it is, and kept by an edit that
  // fixes the token without touching it.
  expect((await view())[5]).toMatchObject({ unavailable: "fields", forwardGeneral: true, issues: [{ field: "token" }] });
  expect(await patch((await view())[5]!.id, { token: OTHER_BOT, name: null, note: null, pets: [], default: null })).toEqual([200, null]);
  expect((await store.load()).houses[0]!.channels[5]).toMatchObject({ kind: "telegram-private", token: OTHER_BOT, chat: "555", forwardGeneral: true });
  expect(await text()).toContain("forwardGeneral: true");
  expect(await text()).not.toContain(PASTED);
  expect((await view())[2]).toMatchObject({ unavailable: "fields", chat: "" });
});

test("a refusal of a channel's settings by its kind: each field by its label; of the channel as a whole, 'remove it in household.yaml' only for a field its kind doesn't have", () => {
  const at = (...rest: PropertyKey[]) => ["houses", "work", "channels", 1, ...rest];
  const refused = (...list: { path: PropertyKey[]; message: string }[]) => (fieldRefusal(httpEndpoint, "work", new ConfigInvalid("household.yaml", "raw", list, "edit")) as Error).message;
  expect(refused({ path: at("port"), message: "required" }, { path: at("waitSeconds"), message: "waiting is 0 to 120" })).toBe("Port is required\nWait for the bot, seconds: waiting is 0 to 120");
  expect(refused({ path: at(), message: 'Unrecognized key: "secret-pasted-here"' })).toBe("The channel has a field its kind doesn't have: remove it in household.yaml");
  expect(refused({ path: at(), message: "an HTTP endpoint answers for one bot" })).toBe("an HTTP endpoint answers for one bot");
  // Not all of the channel's: left as it is.
  const other = new ConfigInvalid("household.yaml", "raw", [{ path: [], message: "something else" }], "edit");
  expect(fieldRefusal(httpEndpoint, "work", other)).toBe(other);
});

test("an HTTP endpoint's owner is explicit and goes with it: asked for when it is added, never given unasked, removed with the endpoint", async () => {
  const { call, signIn, store } = setup();
  await signIn();
  expect((await call("PUT", "/api/houses/work/features", { features: { httpChannels: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } })).status).toBe(200);
  const fields = { kind: "http-endpoint", chat: "homepod", token: "endpoint-token-0123456789", port: "8790", bindAddress: "127.0.0.1", authHeader: "Authorization", replyText: "Got it.", waitSeconds: "20", pets: ["sibling"] };
  const owners = async () => (await store.load()).houses[0]!.people.owners.filter((owner) => owner.platform === "http");
  // Not said: refused, nothing added.
  const unsaid = await call("POST", "/api/houses/work/channels", fields);
  expect(unsaid.status).toBe(400);
  expect(((await unsaid.json()) as { error: string }).error).toContain("speaks as an owner (owner: true) or as a guest (owner: false)");
  // A guest's endpoint: no owner.
  expect((await call("POST", "/api/houses/work/channels", { ...fields, owner: false })).status).toBe(201);
  expect(await owners()).toEqual([]);
  expect((await call("DELETE", "/api/houses/work/channels/homepod")).status).toBe(200);
  // An owner's: the owner is added with it, and removed with it.
  expect((await call("POST", "/api/houses/work/channels", { ...fields, owner: true })).status).toBe(201);
  expect(await owners()).toEqual([{ platform: "http", id: "homepod" }]);
  expect((await call("DELETE", "/api/houses/work/channels/homepod")).status).toBe(200);
  expect(await owners()).toEqual([]);
  // A guest endpoint at a path an owner entry was left for (by an older Household): it does not inherit it.
  await store.addOwner("work", "http", "homepod");
  expect((await call("POST", "/api/houses/work/channels", { ...fields, owner: false })).status).toBe(201);
  expect(await owners()).toEqual([]);
  // `owner` is an endpoint's only.
  expect(((await (await call("POST", "/api/houses/work/channels", { kind: "telegram-private", chat: "5", token: "1:x", owner: true })).json()) as { error: string }).error).toContain("owner is only for an HTTP endpoint");
});

test("a refusal names the schema's fields in the owner's words, and a key someone gave (a header's name) as they wrote it", () => {
  const parsed = houseInboxSchema.safeParse({ name: "feed", title: "Feed", channel: "100", source: { kind: "http", url: "https://example.org/events", headers: { pet: 5, constructor: 6 } } });
  expect(parsed.success).toBe(false);
  const said = fieldErrors(parsed.error!, houseInboxSchema);
  expect(said).toContain("→ at bots");
  expect(said).toContain("→ at source.headers.pet");
  expect(said).toContain("→ at source.headers.constructor");
  expect(said).not.toContain("[undefined]");
  expect(said).not.toMatch(/\bpets\b|headers\.bot\b/);
});

test("a bot's home: web, or the chat of a two-way channel it is in; an HTTP endpoint, a channel without it or none at all is refused; null is the default again", async () => {
  const config = CONFIG +
    `      - {kind: telegram-plain-group, token: "${BOT}", chat: -5560911573, pets: [sibling]}\n` +
    `      - {kind: telegram-group, token: "${BOT}", chat: -1001234567890, pets: []}\n` +
    `      - {kind: http-endpoint, token: endpoint-token-0123456789, chat: homepod, pets: [sibling], port: 8790, replyText: Got it.}\n`;
  const { call, signIn, configFile } = setup(config);
  await signIn();
  const home = async (value: string | null) => call("PATCH", "/api/houses/work/pets/sibling", { home: value });
  expect((await (await home("web")).json()).house.pets[0].home).toBe("web");
  const group = await home("-5560911573");
  expect(group.status).toBe(200);
  expect((await group.json()).house.pets[0].home).toBe("-5560911573");
  expect(readFileSync(configFile, "utf8")).toContain('home: "-5560911573"');
  const refused = async (value: string, message: string) => {
    const answer = await home(value);
    expect([answer.status, (await answer.json()).error]).toEqual([400, message]);
  };
  await refused("homepod", "HTTP endpoint only answers its requests: it cannot be a home");
  await refused("-1001234567890", "sibling is not in Telegram Bot Group (topics): add it there first, or choose another home");
  await refused("999", "home must be web or the chat of one of sibling's channels: workspace work has no channel of chat '999'");
  await refused(" ", "✖ home is empty: send null for the default\n  → at home");
  const unset = await home(null);
  expect((await unset.json()).house.pets[0].home).toBeUndefined();
  expect(readFileSync(configFile, "utf8")).not.toContain("home:");
  expect((await call("PATCH", "/api/houses/work/pets/nobody", { home: "web" })).status).toBe(404);
});

test("a home is accepted exactly as it resolves: of two channels sharing a chat, the one the bot is in", async () => {
  const config = `keys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network:\n      allow: []\n    pets:\n      sibling:\n        key: claude\n` +
    `    people: {owners: {telegram: [100200300]}}\n    channels:\n      - {kind: telegram-dm, token: "${OTHER_BOT}", chat: 100200300, pets: []}\n      - {kind: telegram-private, name: DM, token: "${BOT}", chat: 100200300, pets: [sibling]}\n`;
  const { call, signIn } = setup(config);
  await signIn();
  const answer = await call("PATCH", "/api/houses/work/pets/sibling", { home: "100200300" });
  expect(answer.status).toBe(200);
  expect((await answer.json()).house.pets[0].home).toBe("100200300");
});

test("a channel's new token checked while the owner saves another one meanwhile is refused, never written over it (Sol's case)", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let asked = () => {};
  const waiting = new Promise<void>((resolve) => { asked = resolve; });
  // The token's check waits on its service (Telegram, here held back) until the other save is in.
  const slow: FieldCheck = {
    async accept(value) { asked(); await gate; return { value: value.trim(), identity: value.split(":")[0]!, shown: "@bot" }; },
    identityOf: (value) => value.split(":")[0],
    describe: () => null,
  };
  const { call, signIn, store, text } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ checks: new Map([["telegram-private", new Map([["token", slow]])]]) }));
  await signIn();
  const pending = call("PATCH", "/api/houses/work/channels/100200300", { token: BOT_NEW });
  await waiting;
  await store.updateChannel("work", "100200300", { token: `4242:${"D".repeat(35)}` });
  release();
  const refused = await pending;
  expect(refused.status).toBe(404);
  expect(((await refused.json()) as { error: string }).error).toBe("the page is out of date (Household restarted, or its config changed since): look again");
  expect(await text()).toContain(`4242:${"D".repeat(35)}`);
  expect(await text()).not.toContain(BOT_NEW);
});

test("editing a channel of a kind that is no plain name is refused without showing the kind, as GET shows it", async () => {
  const odd = "matrix room\\nwith a line";
  const { call, signIn, store } = setup(CONFIG.replace("    channels:\n", `    channels:\n      - {kind: "${odd}", chat: r}\n`));
  await signIn();
  const id = store.channelRef(await store.load(), "work", 0);
  const view = await (await call("GET", "/api/houses/work")).json() as HouseView;
  expect(view.channels[0]!.kind).toBe("(a kind that is not a plain name)");
  const refused = await call("PATCH", `/api/houses/work/channels/${encodeURIComponent(id)}`, { name: "x" });
  const { error } = (await refused.json()) as { error: string };
  expect(error).toStartWith("unknown channel kind '(a kind that is not a plain name)' (known:");
  expect(error).not.toContain("matrix room");
});

test("the Approvals over the web: signed in only, a decision from this origin only, a refusal a 409 with why; the CLI's control socket decides as the CLI", async () => {
  const records = new SqliteStore(":memory:");
  const service = new ApprovalService({ store: records.approvals });
  const router = approvalRoutes({ store: records.approvals, service, preview: () => undefined, label: () => "Email", title: (_h, agent) => agent, setAside: () => 0 });
  const surfaces: string[] = [];
  const { call, signIn } = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({
    approvalRoutes: (request, surface) => { surfaces.push(surface); return router(request, surface); },
  }));
  const at = Date.now();
  service.create({ id: "appr-web-1", provider: "connector:mail", operation: "messages.send", operationVersion: 1, house: "work", agent: "sibling", accountId: "", account: "me", policy: "approval", durable: false, keyNamespace: "writes", idempotencyKey: "k", requestHash: "h", params: {}, fingerprint: "", state: "preparing", cards: [], run: records.approvals.run, createdAt: at, updatedAt: at, expiresAt: at + 600_000, data: {} }, { authorize: () => {}, execute: async () => ({}) });
  service.ask("appr-web-1");
  expect((await call("GET", "/api/approvals")).status).toBe(401);
  expect((await call("POST", "/api/approvals/appr-web-1/decision", { decision: "approve", fingerprint: "" })).status).toBe(401);
  await signIn();
  expect(((await (await call("GET", "/api/approvals")).json()) as ApprovalsView).approvals.map(({ id }) => id)).toEqual(["appr-web-1"]);
  expect((await call("POST", "/api/approvals/appr-web-1/decision", { decision: "approve", fingerprint: "" }, { origin: "http://evil.example" })).status).toBe(403);
  const refused = await call("POST", "/api/approvals/appr-web-1/decision", { decision: "approve", fingerprint: "f".repeat(64) });
  expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([409, "It changed since you saw it: look at it again"]);
  expect((await call("POST", "/api/approvals/appr-web-1/decision", { decision: "deny", fingerprint: "" })).status).toBe(200);
  expect(records.approvals.get("appr-web-1")).toMatchObject({ state: "denied", decidedBy: { via: "admin" } });
  expect(surfaces.every((each) => each === "admin")).toBe(true);
});

test("an inbox's destination is kept only with the inbox written: a refused edit or a duplicate create leaves the record and the page as they were (P5.5 review)", async () => {
  const { InboxDestinations } = await import("../../src/app/inbox-destinations");
  const { OwnerDestinations, householdPorts } = await import("../../src/app/owner-destinations");
  const { PortBook } = await import("../../src/app/plugin-host");
  const { knownInboxKind } = await import("../../src/core/inbox-kinds");
  const kv = new SqliteStore(":memory:");
  const table: Record<string, string[]> = { "feeds.example.com": ["93.184.215.14"], "other.example.com": ["93.184.215.15"] };
  const owner = new OwnerDestinations({ kv, resolve: async (host) => { const found = table[host]; if (!found) throw new Error("ENOTFOUND"); return found; }, own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: { now: () => 0, after: () => () => {} } as never });
  const inboxDestinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: { fetch: async () => new Response("ok"), socket: () => { throw new Error("no"); } } });
  const s = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ inboxDestinations }));
  await s.signIn();
  const path = "/api/houses/work/inboxes";
  const body = { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/rss" } };
  const created = await s.call("POST", path, body);
  expect(created.status).toBe(201);
  expect((await created.json()).destination).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.14"] });
  const record = kv.get("destinations.v1.inbox:work/feed");
  expect(JSON.parse(record!)).toMatchObject({ host: "feeds.example.com" });
  // A duplicate create pointing elsewhere: refused, the record as it was.
  expect((await s.call("POST", path, { ...body, source: { kind: "rss", url: "https://other.example.com/rss" } })).status).toBe(400);
  expect(kv.get("destinations.v1.inbox:work/feed")).toBe(record);
  // An edit moving the host, refused under the config's lock (a bot that is none): the record and the page unchanged.
  expect((await s.call("PUT", `${path}/feed`, { ...body, pets: ["missing"], source: { kind: "rss", url: "https://other.example.com/rss" } })).status).toBe(400);
  expect(kv.get("destinations.v1.inbox:work/feed")).toBe(record);
  s.houseInboxes.setHouses((await s.store.load()).houses);
  expect((await (await s.call("GET", path)).json())[0].destination).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.14"] });
  // An edit that is written: its new class kept with it.
  expect((await s.call("PUT", `${path}/feed`, { ...body, source: { kind: "rss", url: "https://other.example.com/rss" } })).status).toBe(200);
  expect(JSON.parse(kv.get("destinations.v1.inbox:work/feed")!)).toMatchObject({ host: "other.example.com", addresses: ["93.184.215.15"] });
});

test("pausing an inbox changes only that and asks nothing of its address: it works while its name does not resolve; resuming checks it again (P5.5 review)", async () => {
  const { InboxDestinations } = await import("../../src/app/inbox-destinations");
  const { OwnerDestinations, householdPorts } = await import("../../src/app/owner-destinations");
  const { PortBook } = await import("../../src/app/plugin-host");
  const { knownInboxKind } = await import("../../src/core/inbox-kinds");
  const kv = new SqliteStore(":memory:");
  const table: Record<string, string[]> = { "feeds.example.com": ["93.184.215.14"] };
  const owner = new OwnerDestinations({ kv, resolve: async (host) => { const found = table[host]; if (!found) throw new Error("ENOTFOUND"); return found; }, own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: { now: () => 0, after: () => () => {} } as never });
  const inboxDestinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: { fetch: async () => new Response("ok"), socket: () => { throw new Error("no"); } } });
  const s = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ inboxDestinations }));
  await s.signIn();
  const path = "/api/houses/work/inboxes";
  const body = { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], intervalSeconds: 600, source: { kind: "rss", url: "https://feeds.example.com/rss", headers: { Authorization: "Bearer keep-me" } } };
  expect((await s.call("POST", path, body)).status).toBe(201);
  const record = kv.get("destinations.v1.inbox:work/feed");
  delete table["feeds.example.com"]; // the outage: its name resolves no more
  // A full save would be refused now (it classifies again); the pause goes through, nothing else changed.
  expect((await s.call("PUT", `${path}/feed`, { ...body, enabled: false })).status).toBe(400);
  expect((await s.call("PUT", `${path}/feed/enabled`, { enabled: false })).status).toBe(200);
  const paused = (await s.store.load()).houses.find((house) => house.name === "work")!.inboxes![0]!;
  expect(paused).toMatchObject({ enabled: false, intervalSeconds: 600, pets: ["sibling"], source: { url: "https://feeds.example.com/rss", headers: { Authorization: "Bearer keep-me" } } });
  expect(kv.get("destinations.v1.inbox:work/feed")).toBe(record);
  // Resuming checks the address first: refused while it does not resolve, the inbox still paused.
  expect((await s.call("PUT", `${path}/feed/enabled`, { enabled: true })).status).toBe(400);
  expect((await s.store.load()).houses.find((house) => house.name === "work")!.inboxes![0]!.enabled).toBe(false);
  table["feeds.example.com"] = ["93.184.215.14"];
  const resumed = await s.call("PUT", `${path}/feed/enabled`, { enabled: true });
  expect(resumed.status).toBe(200);
  expect((await resumed.json()).destination).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.14"] });
  expect((await s.store.load()).houses.find((house) => house.name === "work")!.inboxes![0]!.enabled).toBe(true);
});


test("a pause answered while its reload waits behind another says so (still applying); it takes effect once applied (P5.5)", async () => {
  const s = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ applyWaitMs: 50 }));
  await s.signIn();
  const path = "/api/houses/work/inboxes";
  expect((await s.call("POST", path, { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/rss" } })).status).toBe(201);
  let release!: () => void;
  s.holdApply(new Promise<void>((resolve) => { release = resolve; }));
  const paused = await s.call("PUT", `${path}/feed/enabled`, { enabled: false });
  expect(paused.status).toBe(200);
  expect((await paused.json() as WriteView).applying).toBe(true);
  expect((await s.store.load()).houses.find((house) => house.name === "work")!.inboxes![0]!.enabled).toBe(false);
  release();
});

test("an inbox's destination record is written inside the config's locked edit, just before the file: a record that can't be written refuses the save with nothing changed; a file write failing after leaves it safe, across a restart (P5.5)", async () => {
  const { InboxDestinations } = await import("../../src/app/inbox-destinations");
  const { OwnerDestinations, householdPorts } = await import("../../src/app/owner-destinations");
  const { PortBook } = await import("../../src/app/plugin-host");
  const { knownInboxKind } = await import("../../src/core/inbox-kinds");
  const store = new SqliteStore(":memory:");
  let failing = false;
  const kv = { get: (key: string) => store.get(key), keysWithPrefix: (prefix: string) => store.keysWithPrefix(prefix), set: (key: string, value: string) => { if (failing) throw new Error("disk full"); store.set(key, value); }, delete: (key: string) => store.delete(key) };
  const table: Record<string, string[]> = { "grafana.lan": ["192.168.1.20"], "grafana2.lan": ["192.168.1.30"] };
  const owned = () => {
    const owner = new OwnerDestinations({ kv, resolve: async (host) => { const found = table[host]; if (!found) throw new Error("ENOTFOUND"); return found; }, own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: { now: () => 0, after: () => () => {} } as never });
    return new InboxDestinations({ owner, kind: knownInboxKind, dialer: { fetch: async () => new Response("ok"), socket: () => { throw new Error("no"); } } });
  };
  const inboxDestinations = owned();
  const s = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ inboxDestinations }));
  await s.signIn();
  const path = "/api/houses/work/inboxes";
  const body = { name: "graf", title: "Graf", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "http://grafana.lan:3000/feed" } };
  expect((await s.call("POST", path, body)).status).toBe(201);
  const record = store.get("destinations.v1.inbox:work/graf");
  const inboxNow = async () => (await s.store.load()).houses.find((house) => house.name === "work")!.inboxes![0]!;
  // The record can't be written: the save refused, the config and the record as they were.
  table["grafana.lan"] = ["192.168.1.21"];
  failing = true;
  const refused = await s.call("PUT", `${path}/graf`, { ...body, intervalSeconds: 600 });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: string }).error).toContain("nothing was saved");
  expect((await inboxNow()).intervalSeconds).toBe(300);
  expect(store.get("destinations.v1.inbox:work/graf")).toBe(record);
  failing = false;
  // The config's file write failing after the record (inside the locked edit, every check passed): the same host, the
  // record holds the address just classified.
  const failingWrite = (async (_house: string, _input: unknown, _create?: boolean, options?: { beforeWrite?(evidence: { before: string; after: string }): void }) => {
    options?.beforeWrite?.({ before: "", after: "" });
    throw new Error("disk full");
  }) as typeof s.store.putInbox;
  const putInbox = spyOn(s.store, "putInbox").mockImplementationOnce(failingWrite);
  expect((await s.call("PUT", `${path}/graf`, { ...body, intervalSeconds: 600 })).status).toBe(500);
  expect((await inboxNow()).intervalSeconds).toBe(300);
  expect(JSON.parse(store.get("destinations.v1.inbox:work/graf")!)).toMatchObject({ host: "grafana.lan", addresses: ["192.168.1.21"] });
  // A changed host the same way: the record no longer matches the config, so the inbox waits; across a restart too.
  putInbox.mockImplementationOnce(failingWrite);
  expect((await s.call("PUT", `${path}/graf`, { ...body, source: { kind: "rss", url: "http://grafana2.lan:3000/feed" } })).status).toBe(500);
  expect((await inboxNow()).source).toMatchObject({ url: "http://grafana.lan:3000/feed" });
  expect(inboxDestinations.view("work", await inboxNow())).toEqual({ state: "waiting" });
  expect(owned().view("work", await inboxNow())).toEqual({ state: "waiting" });
  putInbox.mockRestore();
});

test("a write's apply is asked whatever its log line does: a log that refuses it never leaves the change unapplied (GPT re-check 4)", async () => {
  const s = setup();
  await s.signIn();
  expect((await s.call("POST", "/api/houses/work/inboxes", { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/rss" } })).status).toBe(201);
  const before = s.applied.length;
  const info = EventLog.prototype.info;
  const refusing = spyOn(EventLog.prototype, "info").mockImplementation(function (this: EventLog, line: string) {
    if (line.startsWith("web: workspace")) throw new Error("disk full");
    return info.call(this, line);
  });
  try {
    expect((await s.call("PUT", "/api/houses/work/inboxes/feed/enabled", { enabled: false })).status).toBe(200);
    expect(s.applied.length).toBe(before + 1);
  } finally { refusing.mockRestore(); }
});

/**
 * A workspace's inboxes as the daemon has them (their retirement forgets their destination's record, a cleanup re-reads
 * the config under its lock), its reloads one at a time (`reload`: the read point taken, the config read, then, once its
 * gate opens, applied and its destinations adopted), and a resolver answering `table`.
 */
async function inboxRig() {
  const { InboxDestinations } = await import("../../src/app/inbox-destinations");
  const { OwnerDestinations, householdPorts } = await import("../../src/app/owner-destinations");
  const { PortBook } = await import("../../src/app/plugin-host");
  const { knownInboxKind } = await import("../../src/core/inbox-kinds");
  const kv = new SqliteStore(":memory:");
  const table: Record<string, string[]> = { "grafana.lan": ["192.168.1.30"] };
  const owner = new OwnerDestinations({ kv, resolve: async (host) => table[host] ?? [], own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: { now: () => 0, after: () => () => {} } as never });
  let config!: ConfigStore;
  const current = <T,>(work: (houses: readonly House[]) => T) => config.withCurrent((household) => work(household.houses));
  const inboxDestinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: { fetch: async () => new Response("ok"), socket: () => { throw new Error("no"); } }, current });
  const inboxes = inboxesFor(kv, { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), Date.now, undefined, new Uint8Array(), undefined, undefined, { destinations: inboxDestinations, current });
  let queue: Promise<void> = Promise.resolve();
  const reload = (gate: Promise<void> = Promise.resolve()) => (queue = queue.then(async () => {
    const read = inboxes.readPoint();
    const { houses } = await config.load();
    await gate;
    await inboxes.applied(houses, houses, read);
    await inboxDestinations.adopt(houses);
  }));
  const s = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (_api, store) => {
    config = store;
    return { inboxDestinations, houseInboxes: inboxes, applyWaitMs: 50, apply: () => reload() };
  });
  await s.signIn();
  /** A reload held after its read, until `release`. */
  const held = async () => {
    let release!: () => void;
    const done = reload(new Promise<void>((resolve) => { release = resolve; }));
    await Bun.sleep(20);
    return { release: async () => { release(); await done; } };
  };
  const pin = () => JSON.parse(kv.get("destinations.v1.inbox:work/graf") ?? "null") as { addresses: string[]; adopted?: true } | null;
  return { s, kv, table, inboxes, reload, held, pin, config: () => config, settled: () => queue, path: "/api/houses/work/inboxes", body: { name: "graf", title: "Graf", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "http://grafana.lan:3000/feed" } } };
}

test("a reload that read a hand deletion and applies after the same id was made again through Household leaves the new inbox's saved address alone, through adoption (GPT round 7)", async () => {
  const { s, kv, table, inboxes, reload, held, config, settled, path, body } = await inboxRig();
  expect((await s.call("POST", path, body)).status).toBe(201);
  await settled();
  // Deleted by hand; a reload reads that and is held before it applies it.
  await config().removeInbox("work", "graf");
  const stale = await held();
  // Made again through Household meanwhile, at .30; then the name moves to .31 and the held reload goes on.
  const made = await s.call("POST", path, body);
  expect([made.status, ((await made.json()) as { destination?: unknown }).destination]).toEqual([201, { state: "classified", class: "local", addresses: ["192.168.1.30"] }]);
  table["grafana.lan"] = ["192.168.1.31"];
  await stale.release();
  await reload();
  // The address its save classified stands: never forgotten by the reload that could not see it, never adopted anew.
  expect(JSON.parse(kv.get("destinations.v1.inbox:work/graf")!)).toMatchObject({ class: "local", addresses: ["192.168.1.30"] });
  expect(JSON.parse(kv.get("destinations.v1.inbox:work/graf")!).adopted).toBeUndefined();
  const view = (await (await s.call("GET", path)).json())[0];
  expect([view.status.failures, view.destination]).toEqual([0, { state: "classified", class: "local", addresses: ["192.168.1.30"] }]);
  await inboxes.stop();
});

test("an inbox added by hand, disabled, and resumed through Household before any reload gave it a generation keeps the address its resume pinned through a reload that read the config before it (GPT round 8)", async () => {
  const { s, kv, table, inboxes, reload, held, pin, config, path, body } = await inboxRig();
  const stale = await held();
  // Added by hand, paused, after that reload read the config; resumed through Household before any reload applied it.
  await config().putInbox("work", houseInboxSchema.parse({ ...body, enabled: false }), true);
  expect(kv.inboxGeneration("work", "graf")).toBeUndefined();
  const resumed = await s.call("PUT", `${path}/graf/enabled`, { enabled: true });
  expect([resumed.status, ((await resumed.json()) as { destination?: unknown }).destination]).toEqual([200, { state: "classified", class: "local", addresses: ["192.168.1.30"] }]);
  // Its incarnation given inside the resume's locked edit.
  expect(kv.inboxGeneration("work", "graf")).toBeDefined();
  table["grafana.lan"] = ["192.168.1.31"];
  await stale.release();
  await reload();
  expect(pin()).toMatchObject({ addresses: ["192.168.1.30"] });
  expect(pin()!.adopted).toBeUndefined();
  await inboxes.stop();
});

test("an inbox deleted by hand, put back by hand and saved through Household keeps its new pin through the reload that read the deletion, its old generation under that reload's mark (GPT round 8)", async () => {
  const { s, kv, table, inboxes, reload, held, pin, config, settled, path, body } = await inboxRig();
  expect((await s.call("POST", path, body)).status).toBe(201);
  await settled();
  const generation = kv.inboxGeneration("work", "graf")!;
  await config().removeInbox("work", "graf");
  const stale = await held();
  // Put back by hand, then saved through Household (its address pinned again, now at .30 still).
  await config().putInbox("work", houseInboxSchema.parse(body), true);
  table["grafana.lan"] = ["192.168.1.30"];
  expect((await s.call("PUT", `${path}/graf`, { ...body, title: "Graf again" })).status).toBe(200);
  expect(kv.inboxGeneration("work", "graf")).toBe(generation);
  table["grafana.lan"] = ["192.168.1.31"];
  await stale.release();
  await reload();
  // The config as written has it again: nothing of it was retired, its pin stands.
  expect(kv.inboxGeneration("work", "graf")).toBe(generation);
  expect(pin()).toMatchObject({ addresses: ["192.168.1.30"] });
  expect(pin()!.adopted).toBeUndefined();
  await inboxes.stop();
});

test("an inbox edited through Household with no live generation (one a cleanup just ended) has one from that save, given before its pin (GPT round 8)", async () => {
  const { s, kv, inboxes, reload, held, config, path, body } = await inboxRig();
  await config().putInbox("work", houseInboxSchema.parse(body), true);
  await reload();
  kv.retireInbox("work", "graf", Number.MAX_SAFE_INTEGER);
  expect(kv.inboxGeneration("work", "graf")).toBeUndefined();
  // Reloads held: what gives it one is the save itself, not a reload after it.
  const holding = await held();
  expect((await s.call("PUT", `${path}/graf`, { ...body, title: "Graf edited" })).status).toBe(200);
  expect(kv.inboxGeneration("work", "graf")).toBeDefined();
  await holding.release();
  await inboxes.stop();
});

test("removing a key answers at once: its sign-in's deletion is never waited for (p6-design.md §4.11)", async () => {
  const asked: string[] = [];
  const removeSignin = async <T,>(key: string, edit: (options: EditOptions) => Promise<T>) => {
    asked.push(key);
    return { value: await edit({}), done: new Promise<void>(() => {}) };
  };
  const env = setup(CONFIG, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ removeSignin }));
  await env.store.addKey("gone", { provider: "anthropic", value: "sk-ant-api03-removed-key-of-the-test" });
  await env.signIn();
  const started = Date.now();
  const answer = await env.call("DELETE", "/api/keys/gone");
  expect(answer.status).toBe(200);
  expect(Date.now() - started).toBeLessThan(1500);
  expect(((await answer.json()) as KeysView).keys.map(({ name }) => name)).not.toContain("gone");
  expect(asked).toEqual(["gone"]);
});

test("a sign-in key is never changed into a pasted key in place (refused under the config's lock, in plain words); removed first, the pasted key is added", async () => {
  const env = setup();
  await env.store.addKey("claude-login", { provider: "anthropic", value: "claude-signin:org-1" });
  await env.store.addKey("chatgpt-login", { provider: "openai", value: "codex-chatgpt:account-1" });
  await env.signIn();
  for (const [name, provider, value] of [["claude-login", "anthropic", "sk-ant-api03-pasted-over-a-sign-in"], ["chatgpt-login", "openai", "sk-proj-pasted-over-a-sign-in-key"]] as const) {
    const refused = await env.call("PATCH", `/api/keys/${name}`, { value });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(`key '${name}' is a sign-in, so remove it first (house key rm ${name}) and then add the pasted key`);
    expect((await env.store.load()).keys.find((key) => key.name === name)!.value).not.toBe(value);
    // Its note may still change (no new value).
    expect((await env.call("PATCH", `/api/keys/${name}`, { note: "kept" })).status).toBe(200);
    expect((await env.call("DELETE", `/api/keys/${name}`)).status).toBe(200);
    expect((await env.call("POST", "/api/keys", { name, provider, value })).status).toBe(201);
    expect((await env.store.load()).keys.find((key) => key.name === name)!.value).toBe(value);
  }
});

test("QA m7 (GPT 4): a secret's change that turns Scouts may use off says so beside a paused workspace's warning, and in a saved-but-not-applied answer too", async () => {
  const access = new ScoutSecretAccess(new SqliteStore(":memory:"));
  const { call, signIn, failApply } = setup(`version: ${CONFIG_VERSION}\n${CONFIG}`, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => ({ scoutAccess: access, pausedBy: () => "over its budget" }));
  await signIn();
  const added = await call("POST", "/api/houses/work/secrets", { name: "token", value: "synthetic-token-value", hosts: ["api.example.com"], env: "EXAMPLE_TOKEN", scouts: true });
  expect([added.status, added.status === 201 ? "" : await added.text()]).toEqual([201, ""]);
  // A header written otherwise binds it as before: nothing said of it.
  const same = await call("PATCH", "/api/houses/work/secrets/token", { header: "Authorization" });
  expect(((await same.json()) as { scoutsOff?: true }).scoutsOff).toBeUndefined();
  const changed = await call("PATCH", "/api/houses/work/secrets/token", { header: "x-other" });
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ scoutsOff: true, paused: "over its budget" });
  // Allowed again, then a change that is saved but not applied: its answer still says what it turned off.
  expect((await call("PUT", "/api/houses/work/secrets/token/scouts", { on: true })).status).toBe(200);
  failApply(new Error("reload failed"));
  const notApplied = await call("PATCH", "/api/houses/work/secrets/token", { env: "OTHER_TOKEN" });
  expect(notApplied.status).toBe(500);
  expect(await notApplied.json()).toEqual({ error: `saved in household.yaml, but the daemon could not apply it: see its log; ${SCOUTS_OFF_WORDS}` });
});
