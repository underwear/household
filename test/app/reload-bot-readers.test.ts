import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { knownAgents } from "../../src/app/agents";
import { BotReservations, WrittenBots } from "../../src/app/bot-reservations";
import { startDaemon, type ApiAnswer, type ApiCall, type StatusReport } from "../../src/app/daemon";
import { channelProblemFindings } from "../../src/app/doctor";
import { channelProblemLines } from "../../src/cli/status";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { EventLog } from "../../src/infra/event-log";
import type { Poller } from "../../src/infra/inbox-pollers";
import type { OutboundDialer } from "../../src/infra/outbound";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeTelegram } from "../fake-telegram";
import { telegramDaemonDeps } from "../plugins/telegram-kit";
import { withBundledKinds } from "../plugins/http-channel-kit";
import { publicResolve, tempDir, waitFor, PYTHON } from "../helpers";
import { FakeRuntime } from "./fake-runtime";
import { testServices } from "./test-services";

const KEY = "sk-ant-oat01-reload-readers-test-key";
/** The bots: the DM the inboxes post to, the group's bot (X) and another inbox bot (Y). */
const DM = `111:${"D".repeat(35)}`;
/** Another token of the DM's bot (a rotation). */
const DM_ROTATED = `111:${"R".repeat(35)}`;
/**
 * How long a half-read answer's connection takes to close once told to stop: far longer than a reload takes on a busy
 * machine, so a reload that waited on it is told apart by order alone.
 */
const SLOW_CLOSE_MS = 4_000;
const X = `222:${"X".repeat(35)}`;
const Y = `333:${"Y".repeat(35)}`;
/** Workspace home's DM bot, where its feed inbox posts. */
const HOME = `444:${"H".repeat(35)}`;
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/**
 * A config: work's DM (bot DM) and, given, its plain group on bot X; its inbox `inboxName` on bot `inbox` (none: no
 * inbox); and, given, workspace home with its DM and a feed inbox posting there.
 */
const yaml = ({ group, inbox, inboxName = "updates", home = false }: { group: boolean; inbox?: string; inboxName?: string; home?: boolean }) =>
  `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  lab:\n    network: {allow: []}\n  work:\n    network: {allow: []}\n    features: {inboxes: true}\n` +
  `    channels:\n      - {kind: telegram-dm, token: "${DM}", chat: 1, pets: []}\n${group ? `      - {kind: telegram-plain-group, token: "${X}", chat: -42, pets: []}\n` : ""}` +
  (inbox ? `    inboxes:\n      - {name: ${inboxName}, title: Updates, enabled: true, intervalSeconds: 60, channel: "1", pets: [], source: {kind: telegram-bot, token: "${inbox}"}}\n` : "") +
  (home ? `  home:\n    network: {allow: []}\n    features: {inboxes: true}\n    channels:\n      - {kind: telegram-dm, token: "${HOME}", chat: 2, pets: []}\n    inboxes:\n      - {name: feed, title: Feed, enabled: true, intervalSeconds: 60, initial: latest, channel: "2", pets: [], source: {kind: rss, url: "https://feeds.example.com/news"}}\n` : "");

/**
 * A daemon over the fake Bot API, its inboxes reading their bots there too, with one lock per bot that waits `waitMs`.
 * An inbox read of a bot goes on, past being stopped, for `slow()` ms, then until `hang` (when given) resolves.
 * Every read is checked on its reader's side as it begins (any but an inbox's also as it settles there): the lock is its
 * reader's, and no other read of that bot is under way.
 */
async function daemon(first: string, { slow = () => 0, hang, waitMs = 5_000, dialer }: { slow?: () => number; hang?: () => Promise<void> | undefined; waitMs?: number; dialer?: OutboundDialer } = {}) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, first);
  const api = fakeTelegram(DM, X, Y, HOME, DM_ROTATED);
  stops.push(api.stop);
  const runtime = new FakeRuntime();
  const services = testServices(paths, runtime);
  const store = new SqliteStore(":memory:");
  const events = new EventLog(paths.eventLog, () => {});
  // Telegram's channels open through its plugin (the daemon's host), over the fake Bot API.
  const telegram = telegramDaemonDeps(api.url, { state: store, events });
  const writtenBots = new WrittenBots(telegram.channels);
  const reservations = new BotReservations(waitMs, (bot) => writtenBots.usedBy(bot));
  /** Each inbox read of a bot, by its id, as it began; where in the calls each ended; the inbox reads under way, by bot. */
  const inboxReads: string[] = [];
  const inboxEnds: number[] = [];
  const inboxReading = new Map<string, number>();
  /** Every time two reads of one bot were under way at once, or a read went on without its bot's lock. */
  const violations: string[] = [];
  const feedReads: number[] = [];
  const lockOf = (bot: string) => reservations.holderOf(`telegram:${bot}`)?.kind;
  // A channel's poll asks for presses; an inbox's read (checked as it begins, below) asks for []; the rest is a reader
  // for a while's (a list of the bot's groups, the setup's wait), its last confirmation asking for nothing.
  const check = (bot: string, params: { allowed_updates?: string[] }, when: string) => {
    const kinds = params.allowed_updates?.includes("callback_query") ? ["channel"] : Array.isArray(params.allowed_updates) && params.allowed_updates.length === 0 ? undefined : ["watch", "setup"];
    if (!kinds) return;
    if ((inboxReading.get(bot) ?? 0) > 0) violations.push(`a ${kinds[0]} read bot ${bot} while an inbox read it (${when})`);
    if (!kinds.includes(lockOf(bot) ?? "")) violations.push(`a ${kinds[0]} read bot ${bot} without its lock (${lockOf(bot)}, ${when})`);
  };
  // Every other read is checked on the reader's side, as it is sent and as it settles there, not as the fake Bot API
  // gets it: a poll its reader has given up on (stopped) may still get there after the lock moved on, as on any network;
  // the next reader's own poll cuts it short, as Telegram does (`api.conflicts` counts only cuts of a reader still waiting).
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const bot = url.startsWith(`${api.url}/bot`) && url.endsWith("/getUpdates") ? url.slice(api.url.length + 4).split(":")[0]! : undefined;
    const params = bot && typeof init?.body === "string" ? (JSON.parse(init.body) as { allowed_updates?: string[] }) : undefined;
    if (!bot || !params) return realFetch(input, init);
    check(bot, params, "sent");
    const answer = realFetch(input, init);
    void answer.then(() => check(bot, params, "answered"), () => check(bot, params, "given up"));
    return answer;
  }, { preconnect: realFetch.preconnect });
  stops.push(() => { globalThis.fetch = realFetch; });
  const inboxPoller: Poller = async (source, _cursor, _initial, signal) => {
    if (source.kind === "rss") {
      feedReads.push(Date.now());
      return { items: [{ id: `news-${feedReads.length}`, title: "News", text: "Something happened" }] };
    }
    if (source.kind !== "telegram-bot") return { items: [] };
    const bot = source.token.split(":")[0]!;
    if ((inboxReading.get(bot) ?? 0) > 0) violations.push(`two inbox reads of bot ${bot}`);
    if (lockOf(bot) !== "inbox") violations.push(`an inbox read bot ${bot} without its lock (${lockOf(bot)})`);
    inboxReading.set(bot, (inboxReading.get(bot) ?? 0) + 1);
    inboxReads.push(bot);
    try {
      const late = slow();
      const pending = hang?.();
      // One that is slow, or hangs, does not hear that it was stopped.
      const answer = await fetch(`${api.url}/bot${source.token}/getUpdates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeout: 1, allowed_updates: [] }), ...(late || pending ? {} : { signal }) });
      await answer.text();
      if (late) await Bun.sleep(late);
      if (pending) await pending;
      inboxEnds.push(api.calls.length);
      return { items: [] };
    } finally {
      inboxReading.set(bot, inboxReading.get(bot)! - 1);
    }
  };
  // The daemon's own config store; a reload can be held between its read of the config and its apply (`holdReloads`).
  const config = new ConfigStore(paths.configFile, telegram.channels.kinds, []);
  let gate: Promise<void> | undefined;
  let held = 0;
  const loadWithDigest = config.loadWithDigest.bind(config);
  config.loadWithDigest = async () => {
    const read = await loadWithDigest();
    held++;
    if (gate) await gate;
    return read;
  };
  const running = await startDaemon({
    paths, config, agents: knownAgents(), host: { cpus: 8, memoryMiB: 16384 }, network: services.network(), revocations: services.revocations, pets: services.pets, events,
    messages: store, records: store, history: { search: async () => ({ records: [], more: false }) },
    ...telegram, channelChecks: new Map(), sessions: store, inboxPoller, reservations, writtenBots,
    // Inboxes are checked by their plugin (P5.6): it keeps its journal in the database, through the host's storage.
    plugins: { records: store.plugins, storage: store.pluginStorage(() => "aside"), ...PYTHON },
    // The feed inbox's name, classified as an owner destination (p5-design.md §3.6): never by the network here.
    outbound: { ...telegram.outbound, resolve: publicResolve, ...(dialer ? { dialer } : {}) },
    webAssets: async () => new Map([["/index.html", { body: new TextEncoder().encode("<!doctype html>"), type: "text/html;charset=utf-8" }]]),
  });
  stops.push(() => running.stop());
  const call = async (method: ApiCall["method"], path: string, body?: unknown) => (await callControl<ApiAnswer>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) }))!;
  /** A list of the groups of the bot of `token` for a new plain group of work's, or why it is refused. */
  const listToken = async (token: string) => {
    const answer = await call("POST", "/api/houses/work/chat-watches", { kind: "telegram-plain-group", token });
    return answer.status === 201 ? "listed" : (answer.body as { error: string }).error;
  };
  /** work's inbox `name` checked now (as its Check button does): "polled", or why not. */
  const pollInbox = async (name: string) => {
    const answer = await call("POST", `/api/houses/work/inboxes/${name}/poll`);
    return answer.status < 300 ? "polled" : (answer.body as { error: string }).error;
  };
  /** How work's inbox `name` is now: what last went wrong, how many checks failed, what it waits for. */
  const inboxStatus = async (name: string) => ((await call("GET", "/api/houses/work/inboxes")).body as { inbox: { name: string }; status: { error?: string; failures: number; waiting?: string } }[]).find((each) => each.inbox.name === name)?.status;
  /** Why workspace `house`'s channel of chat `chat` does not receive now; null: it does. */
  const channelProblem = async (house: string, chat: string) => ((await call("GET", `/api/houses/${house}`)).body as { channels: { chat: string; problem: string | null }[] }).channels.find((each) => each.chat === chat)?.problem;
  let warnings: string[] = [];
  /** A reload of `next` that fails on the way (reading the VMs, after the channels changed); or that goes through. */
  const reload = async (next: string, fail = false) => {
    writeFileSync(paths.configFile, next);
    const listed = runtime.listContainers;
    if (fail) runtime.listContainers = async () => { throw new Error("docker went away"); };
    const answer = await callControl<{ warnings: string[] }>(paths.socket, "/reload").then((report) => { warnings = report?.warnings ?? []; return "applied"; }, () => "failed");
    runtime.listContainers = listed;
    return answer;
  };
  /** Getting the bot's updates, by bot id: the channels' polls and the inboxes' reads. */
  const reads = (bot: string) => api.calls.filter((each) => each.method === "getUpdates" && each.bot === bot).length;
  /** Where in the calls the channels' reads of `bot` are. */
  const channelReads = (bot: string) => api.calls.flatMap((each, at) => (each.method === "getUpdates" && each.bot === bot && each.params.allowed_updates?.includes("callback_query") ? [at] : []));
  /** Reloads from now wait, after reading the config, until the returned function lets them on; `reached`: how many got there. */
  const holdReloads = () => {
    let open!: () => void;
    gate = new Promise<void>((resolve) => { open = resolve; });
    const before = held;
    return { reached: () => held > before, open: () => { gate = undefined; open(); } };
  };
  /** A reload asked for over the control socket, not waited for: its answer. */
  const askReload = () => callControl(paths.socket, "/reload").then(() => "applied", () => "failed");
  return { api, call, config, paths, holdReloads, askReload, reservations, inboxStatus, channelProblem, inboxReads, inboxEnds, inboxReading, violations, feedReads, listToken, pollInbox, reload, reads, channelReads, warnings: () => warnings };
}

/** A read held up until released: `wait` for the read to take, `release` to let it end. */
function held() {
  let release!: () => void;
  let gate: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
  return { take: () => { const mine = gate; gate = undefined; return mine; }, release: () => release() };
}

test("a channel removed and its bot given to an existing inbox: the inbox reads it only once the channel stopped; a reload failing on the way leaves nobody reading it beside", async () => {
  const { api, inboxReads, reload, reads, listToken, violations } = await daemon(yaml({ group: true, inbox: Y }));
  await waitFor(() => reads("222") > 0 && inboxReads.includes("333"), 5000);
  // The reload fails on the way, after its channels changed: the group's channel has stopped; the bot is the inbox's
  // in this config, so no list takes it either.
  expect(await reload(yaml({ group: false, inbox: X }), true)).toBe("failed");
  // Refused by the token's check (Telegram's, the plugin's: an inbox's bot serves only it), before any lock is asked.
  expect(await listToken(X)).toContain("inbox updates reads");
  // Applied: the inbox takes the bot, the channel having stopped.
  expect(await reload(yaml({ group: false, inbox: X }))).toBe("applied");
  await waitFor(() => inboxReads.includes("222"), 5000);
  expect(await listToken(Y)).toBe("listed"); // its old bot is free now
  await Bun.sleep(300);
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("an inbox removed while a list of its bot's groups waits: the bot is free only once the inbox's config goes", async () => {
  const { api, inboxReads, reload, listToken, violations } = await daemon(yaml({ group: false, inbox: Y }));
  await waitFor(() => inboxReads.includes("333"), 5000);
  expect(await listToken(Y)).toContain("inbox updates reads");
  expect(await reload(yaml({ group: false }))).toBe("applied");
  expect(await listToken(Y)).toBe("listed");
  await waitFor(() => api.calls.some((each) => each.method === "getUpdates" && each.bot === "333" && each.params.allowed_updates?.includes("my_chat_member")));
  await Bun.sleep(300);
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("an inbox's bot given to a channel: the channel reads it only once the inbox's poll, slow to cancel, has ended", async () => {
  const { api, inboxReads, inboxEnds, reload, channelReads, violations } = await daemon(yaml({ group: false, inbox: X }), { slow: () => 1500 });
  await waitFor(() => inboxReads.includes("222"), 5000);
  const ended = inboxEnds.length;
  expect(await reload(yaml({ group: true }))).toBe("applied");
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(inboxEnds.length).toBe(ended + 1); // the poll under way ended...
  expect(channelReads("222")[0]!).toBeGreaterThanOrEqual(inboxEnds[ended]!); // ...before the channel's first read
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("a slow delivery in another workspace's inbox, stopped by the same reload, never holds up a channel taking an inbox's bot", async () => {
  const { api, inboxReads, feedReads, reload, channelReads, violations } = await daemon(yaml({ group: false, inbox: X, home: true }));
  try {
    // Home's DM takes half a minute per post: well past what the channel below takes to read, however slow the machine.
    api.slow("sendMessage", 30_000, "444");
    await waitFor(() => inboxReads.includes("222") && feedReads.length > 0, 5000);
    await Bun.sleep(200); // the feed's run is posting its news now
    const at = Date.now();
    // Work's inbox goes, its group on the inbox's bot comes; home's feed goes too, mid-delivery.
    expect(await reload(yaml({ group: true }) + `  home:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-dm, token: "${HOME}", chat: 2, pets: []}\n`)).toBe("applied");
    await waitFor(() => channelReads("222").length > 0, 10_000);
    expect(Date.now() - at).toBeLessThan(10_000); // not after the half-minute post
    expect(api.conflicts).toEqual([]);
    expect(violations).toEqual([]);
  } finally {
    await api.stop(); // the post still under way ends with the fake's server (the daemon's stop waits for it)
  }
}, 15_000);

test("a channel whose bot's old reader is slow to stop waits for it in the background: after the wait it says so and is not running, then reads by itself, no reload, the problem gone", async () => {
  const read = held();
  const { api, inboxReads, reload, channelReads, channelProblem, warnings, violations, paths } = await daemon(yaml({ group: false, inbox: X }), { hang: read.take, waitMs: 300 });
  stops.push(() => read.release()); // before the daemon stops: its inbox read ends then
  const statusProblems = async () => (await callControl<StatusReport>(paths.socket, "/status"))?.channelProblems;
  await waitFor(() => inboxReads.includes("222"), 5000);
  // The reload waits on no lock: the old read never ends until released below, so one that waited would never return.
  expect(await reload(yaml({ group: true }))).toBe("applied");
  expect(warnings()).toEqual([]);
  await Bun.sleep(500); // past the wait
  const waiting = "waiting for workspace work's inbox updates to stop reading this bot";
  expect(await channelProblem("work", "-42")).toBe(waiting);
  // `house status` and `house doctor` say it too, in the same words.
  const problems = await statusProblems();
  expect(problems).toMatchObject([{ house: "work", problem: waiting }]);
  expect(channelProblemFindings({ channelProblems: problems })).toEqual([{ ok: true, warning: true, text: `channel ${problems![0]!.channel} of workspace work (${problems![0]!.kind}): not receiving: ${waiting}` }]);
  expect(channelProblemLines({ channelProblems: problems })).toEqual([channelProblemFindings({ channelProblems: problems })[0]!.text]);
  expect(channelReads("222")).toEqual([]); // the group's channel does not read the bot
  expect(channelReads("111").length).toBeGreaterThan(0); // the rest of the reload went on
  // Another reload meanwhile says the same, truthfully, and changes nothing.
  expect(await reload(yaml({ group: true }))).toBe("applied");
  expect(warnings()).toEqual([`workspace work, channel Telegram Bot Group: ${waiting}`]);
  // The old read settles: the channel reads by itself, no reload, and its problem is gone.
  read.release();
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(await channelProblem("work", "-42")).toBeNull();
  expect(await statusProblems()).toBeUndefined();
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("a failed apply, then a reload, while the old inbox read of the bot is still pending: the channel never reads beside it, and reads once it settles", async () => {
  const read = held();
  const { api, inboxReads, reload, channelReads, violations } = await daemon(yaml({ group: false, inbox: X }), { hang: read.take, waitMs: 300 });
  stops.push(() => read.release());
  await waitFor(() => inboxReads.includes("222"), 5000);
  // The apply fails after the channels changed: the channel opened, and waits for its bot.
  expect(await reload(yaml({ group: true }), true)).toBe("failed");
  await Bun.sleep(400);
  expect(channelReads("222")).toEqual([]);
  // A reload that goes through, the old read still pending: the channel still waits.
  expect(await reload(yaml({ group: true }))).toBe("applied");
  await Bun.sleep(400);
  expect(channelReads("222")).toEqual([]);
  read.release();
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("an inbox's bot given to another inbox, the old read still pending: the new inbox waits (no error counted, no backoff), is refused a check meanwhile, and reads once the old one settles", async () => {
  const read = held();
  const { api, inboxReads, inboxReading, reload, pollInbox, inboxStatus, violations } = await daemon(yaml({ group: false, inbox: X }), { hang: read.take, waitMs: 300 });
  stops.push(() => read.release());
  await waitFor(() => inboxReads.includes("222"), 5000);
  expect(await reload(yaml({ group: false, inbox: X, inboxName: "other" }))).toBe("applied");
  await Bun.sleep(500); // past the wait
  const waiting = "waiting for workspace work's inbox updates to stop reading this bot";
  expect(await inboxStatus("other")).toMatchObject({ failures: 0, waiting });
  expect((await inboxStatus("other"))!.error).toBeUndefined();
  // Checked now (its Check button) while the old read is still pending: refused, at once, nothing counted.
  for (let retry = 0; retry < 2; retry++) {
    const at = Date.now();
    expect(await pollInbox("other")).toBe(`This inbox is ${waiting}`);
    expect(Date.now() - at).toBeLessThan(1000);
    expect(inboxReading.get("222")).toBe(1); // only the old read, still
  }
  expect(await inboxStatus("other")).toMatchObject({ failures: 0 });
  read.release();
  await waitFor(() => inboxReads.filter((bot) => bot === "222").length === 2, 5000); // by itself, at its next tick
  expect((await inboxStatus("other"))!.waiting).toBeUndefined();
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("an inbox switched to the bot a channel's poller still holds: it waits (no error, no backoff), says so, then reads", async () => {
  const { api, reservations, inboxReads, reload, inboxStatus, violations } = await daemon(yaml({ group: false, inbox: Y }), { waitMs: 300 });
  await waitFor(() => inboxReads.includes("333"), 5000);
  // A channel's poller of bot X, slow to let go of it (its last read not settled yet).
  const poller = new AbortController();
  const release = await reservations.hold("telegram:222", { kind: "channel", words: () => "workspace work's channel Telegram Bot Group" }, poller.signal);
  expect(await reload(yaml({ group: false, inbox: X }))).toBe("applied");
  await Bun.sleep(500);
  expect(await inboxStatus("updates")).toMatchObject({ failures: 0, waiting: "waiting for workspace work's channel Telegram Bot Group to stop reading this bot" });
  expect(inboxReads).not.toContain("222");
  release!();
  await waitFor(() => inboxReads.includes("222"), 5000);
  expect(await inboxStatus("updates")).toMatchObject({ failures: 0 });
  expect((await inboxStatus("updates"))!.waiting).toBeUndefined();
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("an inbox holds its bot between its checks too: no reader for a while takes it then", async () => {
  const { reservations, inboxReads, inboxReading } = await daemon(yaml({ group: false, inbox: X }), { waitMs: 300 });
  await waitFor(() => inboxReads.includes("222"), 5000);
  await waitFor(() => inboxReading.get("222") === 0); // between its checks (every minute)
  expect(reservations.holderOf("telegram:222")?.kind).toBe("inbox");
  for (const kind of ["watch", "setup"] as const) {
    await expect(reservations.take("telegram:222", { kind, stop: () => {} })).rejects.toThrow("workspace work's inbox updates reads this bot, and a bot has one reader");
  }
}, 15_000);

test("a setup wait holding a bot, then a reload gives the bot to a channel: the reload returns at once, the setup's lookups are cut short, the channel reads once they settled", async () => {
  const { api, call, inboxReads, reload, channelReads, violations } = await daemon(yaml({ group: false, inbox: Y }));
  await waitFor(() => inboxReads.includes("333"), 5000);
  // The setup watches bot X for its owner and its group; the group's lookup is slow (a slow Telegram): half a minute, well
  // past what the reload and the channel below take, however slow the machine.
  api.slow("getChat", 30_000, "222");
  api.push({ my_chat_member: { chat: { id: -1001234567890, type: "supergroup", title: "Family" } as { id: number }, date: 100, new_chat_member: { status: "administrator" } } }, X);
  const started = await call("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-group", token: X });
  expect(started.status).toBe(201);
  const { id } = started.body as { id: string };
  await waitFor(() => api.calls.some((each) => each.method === "getChat" && each.bot === "222"), 5000);
  const at = Date.now();
  expect(await reload(yaml({ group: true, inbox: Y }))).toBe("applied");
  expect(Date.now() - at).toBeLessThan(10_000); // never waits on the setup
  await waitFor(() => channelReads("222").length > 0, 10_000);
  expect(Date.now() - at).toBeLessThan(10_000); // its lookup cut short, not waited out (half a minute)
  // Stopped at the reload's start (the config gives the bot a channel now), never waited for.
  expect((await call("GET", `/api/onboarding/telegram/${id}`)).body).toMatchObject({ status: "failed", error: "Household stopped watching the bot: a channel or inbox of this bot is in the config now" });
  await Bun.sleep(200);
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("a channel's bot moved to another workspace is named as it is now, by whoever waits for it", async () => {
  const { reservations, reload, channelReads } = await daemon(yaml({ group: true }));
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(reservations.holderOf("telegram:222")).toMatchObject({ kind: "channel" });
  const named = () => (reservations.holderOf("telegram:222") as { words: () => string } | undefined)?.words();
  expect(named()).toBe("workspace work's channel Telegram Bot Group");
  // The group moves to workspace home, its bot and token the same.
  const moved = yaml({ group: false }) + `  home:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-plain-group, name: Kitchen, token: "${X}", chat: -42, pets: []}\n`;
  expect(await reload(moved)).toBe("applied");
  await waitFor(() => named() === "workspace home's channel Kitchen", 5000);
}, 15_000);

test("a channel's poll that the fake Bot API gets late, after a reload gave its bot to an inbox, is no second reader", async () => {
  const { api, reload, channelReads, violations, reservations } = await daemon(yaml({ group: true }));
  await waitFor(() => channelReads("222").length > 0, 5000);
  api.slow("getUpdates", 400, "222"); // the next poll reaches the fake now, and its answer waits
  const before = channelReads("222").length;
  await waitFor(() => channelReads("222").length > before, 5000);
  expect(await reload(yaml({ group: false, inbox: X }))).toBe("applied");
  await waitFor(() => reservations.holderOf("telegram:222")?.kind === "inbox", 2000);
  await Bun.sleep(600); // the stopped poll's request is past the fake's wait
  expect(violations).toEqual([]);
  expect(api.conflicts).toEqual([]);
}, 15_000);

test("a list of a bot's groups closed while its poll is on the way to the fake Bot API: the late poll is no read without the lock", async () => {
  const { api, call, violations, reservations } = await daemon(yaml({ group: false }));
  const started = await call("POST", "/api/houses/lab/chat-watches", { kind: "telegram-plain-group", token: X });
  expect(started.status).toBe(201);
  const watched = () => api.calls.filter((each) => each.method === "getUpdates" && each.bot === "222").length;
  await waitFor(() => watched() > 0, 5000);
  api.slow("getUpdates", 400, "222"); // the next poll reaches the fake now, and its answer waits
  const before = watched();
  await waitFor(() => watched() > before, 5000);
  await call("DELETE", `/api/houses/lab/chat-watches/${(started.body as { id: string }).id}`);
  // The list lets its bot go once its stopped poll has been let go by its transport (in the background, after the close
  // returned): waited for, not assumed done by the time the close answers.
  await waitFor(() => reservations.holderOf("telegram:222") === undefined, 10_000);
  await Bun.sleep(600); // the stopped poll's request is past the fake's wait
  expect(violations).toEqual([]);
  expect(api.conflicts).toEqual([]);
}, 15_000);

/** A small seeded random: the same sequence every run. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

test("whatever sequence of reloads, failed applies, checks, lists, aborts and slow reads comes, at most one read of a bot is under way at once", async () => {
  const random = seeded(42);
  const configs = [yaml({ group: true }), yaml({ group: false, inbox: X }), yaml({ group: false, inbox: X, inboxName: "other" }), yaml({ group: false }), yaml({ group: true, inbox: Y })];
  const { api, call, reload, pollInbox, violations, inboxReads } = await daemon(configs[1]!, { slow: () => (random() < 0.7 ? Math.floor(random() * 1000) : 0), waitMs: 300 });
  await waitFor(() => inboxReads.length > 0, 5000);
  const pending: Promise<unknown>[] = [];
  const lists: string[] = [];
  for (let step = 0; step < 24; step++) {
    // A check of an inbox under way (not waited for), a list of X's groups started or closed (a reader for a while),
    // then a reload, failing now and then, in between reads.
    if (random() < 0.5) pending.push(pollInbox(random() < 0.5 ? "updates" : "other").catch(() => undefined));
    if (random() < 0.4) {
      const answer = await call("POST", "/api/houses/lab/chat-watches", { kind: "telegram-plain-group", token: X });
      if (answer.status === 201) lists.push((answer.body as { id: string }).id);
    }
    if (lists.length && random() < 0.4) pending.push(call("DELETE", `/api/houses/lab/chat-watches/${lists.shift()}`));
    await Bun.sleep(Math.floor(random() * 80));
    await reload(configs[Math.floor(random() * configs.length)]!, random() < 0.3);
    await Bun.sleep(Math.floor(random() * 200));
  }
  await Promise.all(pending);
  await Bun.sleep(1200);
  expect(violations).toEqual([]);
  expect(api.conflicts).toEqual([]);
}, 60_000);

test("a save landing while a reload is between its read of the config and its apply: the lock still refuses the bot it gives away", async () => {
  const { config, holdReloads, askReload, reservations } = await daemon(yaml({ group: false }));
  const hold = holdReloads();
  const reloading = askReload();
  await waitFor(hold.reached, 5000); // it has read the config (no group yet), and waits
  await config.addChannel("work", { kind: "telegram-plain-group", token: X, chat: "-42", pets: [] }); // saved meanwhile
  hold.open();
  await reloading;
  // The reload's older read never takes back what the save gave away.
  await expect(reservations.take("telegram:222", { kind: "watch", stop: () => {} })).rejects.toThrow("workspace work's channel Telegram Bot Group uses this bot now");
}, 15_000);

test("a CLI-style write through its own config store, then a reload asked for while another runs: a running list of that bot stops at the request", async () => {
  const { api, call, paths, holdReloads, askReload, violations } = await daemon(yaml({ group: false }));
  const started = await call("POST", "/api/houses/lab/chat-watches", { kind: "telegram-plain-group", token: X });
  expect(started.status).toBe(201);
  const list = `/api/houses/lab/chat-watches/${(started.body as { id: string }).id}`;
  await waitFor(() => api.calls.some((each) => each.method === "getUpdates" && each.bot === "222"));
  const hold = holdReloads();
  const first = askReload();
  await waitFor(hold.reached, 5000); // a reload under way
  // `house channel add` writes the config itself, then asks for a reload, which queues behind the one under way.
  await new ConfigStore(paths.configFile, withBundledKinds, []).addChannel("work", { kind: "telegram-plain-group", token: X, chat: "-42", pets: [] });
  const second = askReload();
  // Stopped at the request, not when the queued reload gets to run (the one under way still waits): waited for, as the
  // request crosses the control socket and reads the config first.
  const status = async () => (await call("GET", list)).body as { status: string };
  for (const deadline = Date.now() + 5_000; (await status()).status !== "ended" && Date.now() < deadline;) await Bun.sleep(20);
  expect((await call("GET", list)).body).toMatchObject({ status: "ended", note: "a channel or inbox of this bot is in the config now" });
  const reads = api.calls.filter((each) => each.method === "getUpdates" && each.bot === "222").length;
  await Bun.sleep(200);
  expect(api.calls.filter((each) => each.method === "getUpdates" && each.bot === "222")).toHaveLength(reads); // it reads no more
  hold.open();
  expect(await first).toBe("applied");
  expect(await second).toBe("applied");
  expect(violations).toEqual([]);
}, 15_000);

test("a queued request for a bot a CLI-style write gives away, asked for while a reload runs: refused as the lock would grant it", async () => {
  const { api, paths, holdReloads, askReload, listToken, reservations } = await daemon(yaml({ group: false }));
  api.push({ message: { message_id: 1, date: 100, chat: { id: -42, type: "group", title: "Family" } as { id: number }, from: { id: 1, first_name: "Oleg" }, text: "hi" } }, X);
  expect(await listToken(X)).toBe("listed");
  // It has read (and has something to confirm), and its last confirmation is slow: a request after it waits (queued).
  await waitFor(() => api.calls.some((each) => each.method === "getUpdates" && each.bot === "222" && (each.params.offset ?? 0) > 0));
  api.slow("getUpdates", 500, "222");
  const queued = reservations.take("telegram:222", { kind: "setup", stop: () => {} }).then(() => "granted", (error: Error) => error.message);
  await Bun.sleep(50);
  const hold = holdReloads();
  const first = askReload();
  await waitFor(hold.reached, 5000);
  await new ConfigStore(paths.configFile, withBundledKinds, []).addChannel("work", { kind: "telegram-plain-group", token: X, chat: "-42", pets: [] });
  const second = askReload();
  expect(await queued).toBe("workspace work's channel Telegram Bot Group uses this bot now: the setup cannot watch it");
  hold.open();
  await first;
  await second;
}, 15_000);

test("a token rotation stopping the channel while its poll's answer is half read: the reload is quick, and the replacement reads once the old answer's read has been let go, never beside it (tg-release review M2)", async () => {
  // Below ctx.net: the DM's bot's next poll answers its headers and half its body, then stalls; told to stop, its body
  // read fails only 900 ms later (a connection slow to close).
  let half = false;
  const reads: { at: number; settledAt?: number; partial: boolean }[] = [];
  const dialer: OutboundDialer = {
    fetch: async (target, request) => {
      const polls = /^\/bot111:[^/]*\/getUpdates/.test(request.path);
      if (polls && half) {
        half = false;
        const read = { at: Date.now(), partial: true } as (typeof reads)[number];
        reads.push(read);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"ok":true,"result":['));
            request.signal.addEventListener("abort", () => { setTimeout(() => { read.settledAt = Date.now(); controller.error(new Error("connection closed")); }, SLOW_CLOSE_MS); }, { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }
      const read = polls ? { at: Date.now(), partial: false } as (typeof reads)[number] : undefined;
      if (read) reads.push(read);
      try { return await fetch(`${target.scheme}://${target.address}:${target.port}${request.path}`, { method: request.method, headers: request.headers, body: request.body, signal: request.signal }); }
      finally { if (read) read.settledAt = Date.now(); }
    },
    socket: () => { throw new Error("no sockets here"); },
  };
  const d = await daemon(yaml({ group: false }), { dialer });
  await waitFor(() => reads.length >= 1, 5_000);
  half = true;
  await waitFor(() => reads.some((each) => each.partial), 5_000);
  await Bun.sleep(50);
  // The token rotated: the channel on the old token stops, one on the new token replaces it.
  const started = Date.now();
  expect(await d.reload(yaml({ group: false }).replace(DM, DM_ROTATED))).toBe("applied");
  const partial = reads.find((each) => each.partial)!;
  // Applied before the half-read answer was let go (SLOW_CLOSE_MS after the stop): the reload waited on none of it.
  expect(partial.settledAt).toBeUndefined();
  await waitFor(() => reads.some((each) => !each.partial && each.at > started), 30_000);
  const next = reads.find((each) => !each.partial && each.at > started)!;
  // The replacement read once the half-read answer was let go, promptly after that (long before any cap).
  expect(partial.settledAt).toBeDefined();
  expect(next.at).toBeGreaterThanOrEqual(partial.settledAt!);
  expect(next.at - partial.settledAt!).toBeLessThan(15_000);
  expect(d.violations).toEqual([]);
}, 60_000);

/**
 * Below ctx.net: the next getUpdates of bot `id` (once `arm` is called) answers its headers and half its body, then
 * stalls; told to stop, its body read fails `lagMs` later. Every getUpdates of the bot is recorded: when it began, when
 * it was let go, whether it was the half answer, and whether it was a channel's (it asks for presses).
 */
function halfAnswering(id: string, lagMs: number) {
  let armed = false;
  const reads: { at: number; settledAt?: number; partial: boolean; channel: boolean }[] = [];
  const dialer: OutboundDialer = {
    fetch: async (target, request) => {
      const polls = new RegExp(`^/bot${id}:[^/]*/getUpdates`).test(request.path);
      const sent = request.body instanceof Uint8Array ? new TextDecoder().decode(request.body) : "";
      const channel = sent.includes("callback_query");
      if (polls && armed) {
        armed = false;
        const read = { at: Date.now(), partial: true, channel } as (typeof reads)[number];
        reads.push(read);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"ok":true,"result":['));
            request.signal.addEventListener("abort", () => { setTimeout(() => { read.settledAt = Date.now(); controller.error(new Error("connection closed")); }, lagMs); }, { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }
      const read = polls ? { at: Date.now(), partial: false, channel } as (typeof reads)[number] : undefined;
      if (read) reads.push(read);
      try { return await fetch(`${target.scheme}://${target.address}:${target.port}${request.path}`, { method: request.method, headers: request.headers, body: request.body, signal: request.signal }); }
      finally { if (read) read.settledAt = Date.now(); }
    },
    socket: () => { throw new Error("no sockets here"); },
  };
  return { dialer, reads, arm: () => { armed = true; } };
}

test("a list of a bot's groups half-read when a reload gives the bot to a channel: the reload is quick, and the channel reads only once the list's answer has been let go (tg-release review, round 3)", async () => {
  const half = halfAnswering("222", SLOW_CLOSE_MS);
  const d = await daemon(yaml({ group: false }), { dialer: half.dialer });
  half.arm();
  expect(await d.listToken(X)).toBe("listed");
  await waitFor(() => half.reads.some((each) => each.partial), 5_000);
  await Bun.sleep(50);
  expect(await d.reload(yaml({ group: true }))).toBe("applied");
  const partial = half.reads.find((each) => each.partial)!;
  // Applied before the half-read answer was let go (SLOW_CLOSE_MS after the stop): the reload waited on none of it.
  expect(partial.settledAt).toBeUndefined();
  await waitFor(() => half.reads.some((each) => each.channel), 30_000);
  const first = half.reads.find((each) => each.channel)!;
  // The channel read once that answer was let go, promptly after that (long before any cap).
  expect(partial.settledAt).toBeDefined();
  expect(first.at).toBeGreaterThanOrEqual(partial.settledAt!);
  expect(first.at - partial.settledAt!).toBeLessThan(15_000);
  expect(d.api.conflicts).toEqual([]);
  expect(d.violations).toEqual([]);
}, 60_000);

test("the setup's wait half-reading an answer when a reload gives its bot to a channel: the reload is quick, and the channel reads only once the setup's answer has been let go (tg-release review, round 3)", async () => {
  const half = halfAnswering("222", SLOW_CLOSE_MS);
  const d = await daemon(yaml({ group: false }), { dialer: half.dialer });
  half.arm();
  const started0 = await d.call("POST", "/api/onboarding/telegram", { house: "lab", kind: "telegram-group", token: X });
  expect(started0.status).toBe(201);
  await waitFor(() => half.reads.some((each) => each.partial), 5_000);
  await Bun.sleep(50);
  expect(await d.reload(yaml({ group: true }))).toBe("applied");
  const partial = half.reads.find((each) => each.partial)!;
  // Applied before the half-read answer was let go (SLOW_CLOSE_MS after the stop): the reload waited on none of it.
  expect(partial.settledAt).toBeUndefined();
  await waitFor(() => half.reads.some((each) => each.channel), 30_000);
  const first = half.reads.find((each) => each.channel)!;
  // The channel read once that answer was let go, promptly after that (long before any cap).
  expect(partial.settledAt).toBeDefined();
  expect(first.at).toBeGreaterThanOrEqual(partial.settledAt!);
  expect(first.at - partial.settledAt!).toBeLessThan(15_000);
  expect(d.api.conflicts).toEqual([]);
  expect(d.violations).toEqual([]);
}, 60_000);
