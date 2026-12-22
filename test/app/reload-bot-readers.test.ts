import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { knownAgents } from "../../src/app/agents";
import { BotReservations } from "../../src/app/bot-reservations";
import { openChannels } from "../../src/app/channels";
import { startDaemon, type ApiAnswer, type ApiCall } from "../../src/app/daemon";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { EventLog } from "../../src/infra/event-log";
import type { Poller } from "../../src/infra/inbox-pollers";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeTelegram } from "../fake-telegram";
import { tempDir, waitFor } from "../helpers";
import { FakeRuntime } from "./fake-runtime";
import { testServices } from "./test-services";

const KEY = "sk-ant-oat01-reload-readers-test-key";
/** The bots: the DM the inboxes post to, the group's bot (X) and another inbox bot (Y). */
const DM = `111:${"D".repeat(35)}`;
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
  `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    features: {inboxes: true}\n` +
  `    channels:\n      - {kind: telegram-dm, token: "${DM}", chat: 1, pets: []}\n${group ? `      - {kind: telegram-plain-group, token: "${X}", chat: -42, pets: []}\n` : ""}` +
  (inbox ? `    inboxes:\n      - {name: ${inboxName}, title: Updates, enabled: true, intervalSeconds: 60, channel: "1", pets: [], source: {kind: telegram-bot, token: "${inbox}"}}\n` : "") +
  (home ? `  home:\n    network: {allow: []}\n    features: {inboxes: true}\n    channels:\n      - {kind: telegram-dm, token: "${HOME}", chat: 2, pets: []}\n    inboxes:\n      - {name: feed, title: Feed, enabled: true, intervalSeconds: 60, initial: latest, channel: "2", pets: [], source: {kind: rss, url: "https://feeds.example.com/news"}}\n` : "");

/**
 * A daemon over the fake Bot API, its inboxes reading their bots there too, with one lock per bot that waits `waitMs`.
 * An inbox read of a bot goes on, past being stopped, for `slow()` ms, then until `hang` (when given) resolves.
 * Every read is checked as it begins: the lock is its reader's, and no other read of that bot is under way.
 */
async function daemon(first: string, { slow = () => 0, hang, waitMs = 5_000 }: { slow?: () => number; hang?: () => Promise<void> | undefined; waitMs?: number } = {}) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, first);
  const api = fakeTelegram(DM, X, Y, HOME);
  stops.push(api.stop);
  const runtime = new FakeRuntime();
  const services = testServices(paths, runtime);
  const store = new SqliteStore(":memory:");
  const events = new EventLog(paths.eventLog, () => {});
  const reservations = new BotReservations(waitMs);
  /** Each inbox read of a bot, by its id, as it began; where in the calls each ended; the inbox reads under way, by bot. */
  const inboxReads: string[] = [];
  const inboxEnds: number[] = [];
  const inboxReading = new Map<string, number>();
  /** Every time two reads of one bot were under way at once, or a read went on without its bot's lock. */
  const violations: string[] = [];
  const feedReads: number[] = [];
  const lockOf = (bot: string) => reservations.holderOf(`telegram:${bot}`)?.kind;
  api.hooks.getUpdates = (bot, params) => {
    // A channel's poll asks for presses; an inbox's read does not.
    if (!params.allowed_updates?.includes("callback_query")) return;
    if ((inboxReading.get(bot) ?? 0) > 0) violations.push(`a channel read bot ${bot} while an inbox read it`);
    if (lockOf(bot) !== "channel") violations.push(`a channel read bot ${bot} without its lock (${lockOf(bot)})`);
  };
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
  const running = await startDaemon({
    paths, config: new ConfigStore(paths.configFile), agents: knownAgents(), host: { cpus: 8, memoryMiB: 16384 }, network: services.network(), pets: services.pets, events,
    messages: store, records: store, history: { search: async () => ({ records: [], more: false }) },
    openChannels: openChannels({ state: store, events, telegramApi: api.url, reservations }), channelChecks: new Map(), telegramApi: api.url, sessions: store, inboxPoller, reservations,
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
  /** What work's inbox `name` last said went wrong; undefined when nothing did. */
  const inboxError = async (name: string) => ((await call("GET", "/api/houses/work/inboxes")).body as { inbox: { name: string }; status: { error?: string } }[]).find((each) => each.inbox.name === name)?.status.error;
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
  return { api, reservations, inboxError, inboxReads, inboxEnds, inboxReading, violations, feedReads, listToken, pollInbox, reload, reads, channelReads, warnings: () => warnings };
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
  expect(await listToken(X)).toContain("reads this bot");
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
  expect(await listToken(Y)).toContain("inbox updates reads this bot");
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
  api.slow("sendMessage", 3000, "444"); // home's DM takes three seconds per post
  await waitFor(() => inboxReads.includes("222") && feedReads.length > 0, 5000);
  await Bun.sleep(200); // the feed's run is posting its news now
  const at = Date.now();
  // Work's inbox goes, its group on the inbox's bot comes; home's feed goes too, mid-delivery.
  expect(await reload(yaml({ group: true }) + `  home:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-dm, token: "${HOME}", chat: 2, pets: []}\n`)).toBe("applied");
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(Date.now() - at).toBeLessThan(2000); // not after the three-second post
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("an inbox read that never stops: the channel taking its bot does not start within the wait, the reload goes on and says so, and the next reload tries again", async () => {
  const read = held();
  const { api, inboxReads, reload, channelReads, warnings, violations } = await daemon(yaml({ group: false, inbox: X }), { hang: read.take, waitMs: 300 });
  stops.push(() => read.release()); // before the daemon stops: its inbox read ends then
  await waitFor(() => inboxReads.includes("222"), 5000);
  const at = Date.now();
  expect(await reload(yaml({ group: true }))).toBe("applied");
  expect(Date.now() - at).toBeLessThan(2000);
  const told = "workspace work's channel Telegram Bot Group: workspace work's inbox updates still reads its bot, so it does not start yet; the next reload tries again";
  expect(warnings()).toEqual([told]);
  await Bun.sleep(300);
  expect(channelReads("222")).toEqual([]); // the group's channel did not read the bot
  expect(channelReads("111").length).toBeGreaterThan(0); // the rest of the reload went on
  // Tried again while the read is still under way: still not.
  expect(await reload(yaml({ group: true }))).toBe("applied");
  expect(warnings()).toEqual([told]);
  expect(channelReads("222")).toEqual([]);
  // The read ends at last: the next reload starts the channel.
  read.release();
  expect(await reload(yaml({ group: true }))).toBe("applied");
  expect(warnings()).toEqual([]);
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("a failed apply, then a reload, while the old inbox read of the bot is still pending: the channel never reads beside it", async () => {
  const read = held();
  const { api, inboxReads, reload, channelReads, violations } = await daemon(yaml({ group: false, inbox: X }), { hang: read.take, waitMs: 300 });
  stops.push(() => read.release());
  await waitFor(() => inboxReads.includes("222"), 5000);
  // The apply fails after the channels changed: the channel opened, asked for its bot, and waited in vain.
  expect(await reload(yaml({ group: true }), true)).toBe("failed");
  await Bun.sleep(400);
  expect(channelReads("222")).toEqual([]);
  // A reload that goes through, the old read still pending: the channel is now the configured owner, and still waits.
  expect(await reload(yaml({ group: true }))).toBe("applied");
  await Bun.sleep(400);
  expect(channelReads("222")).toEqual([]);
  read.release();
  expect(await reload(yaml({ group: true }))).toBe("applied");
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

test("an inbox's bot given to another inbox, the old read still pending: the new inbox's reads wait, refused in time, retried, never beside it", async () => {
  const read = held();
  const { api, inboxReads, inboxReading, reload, pollInbox, inboxError, violations } = await daemon(yaml({ group: false, inbox: X }), { hang: read.take, waitMs: 300 });
  stops.push(() => read.release());
  await waitFor(() => inboxReads.includes("222"), 5000);
  expect(await reload(yaml({ group: false, inbox: X, inboxName: "other" }))).toBe("applied");
  await Bun.sleep(400); // the new inbox's first check: its bot's lock not to be had
  // Checked again (retried) while the old read is still pending: refused again, in time.
  for (let retry = 0; retry < 2; retry++) {
    const at = Date.now();
    expect(await pollInbox("other")).toBe("polled");
    expect(await inboxError("other")).toContain("Its bot is still being read by another part of this Household");
    expect(Date.now() - at).toBeLessThan(2000);
    expect(inboxReading.get("222")).toBe(1); // only the old read, still
  }
  expect(inboxReads.filter((bot) => bot === "222")).toHaveLength(1);
  read.release();
  await waitFor(() => inboxReading.get("222") === 0);
  expect(await pollInbox("other")).toBe("polled");
  expect(await inboxError("other")).toBeUndefined();
  expect(inboxReads.filter((bot) => bot === "222")).toHaveLength(2);
  expect(api.conflicts).toEqual([]);
  expect(violations).toEqual([]);
}, 15_000);

/** A small seeded random: the same sequence every run. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

test("whatever sequence of reloads, failed applies, checks and slow reads comes, at most one read of a bot is under way at once", async () => {
  const random = seeded(42);
  const configs = [yaml({ group: true }), yaml({ group: false, inbox: X }), yaml({ group: false, inbox: X, inboxName: "other" }), yaml({ group: false }), yaml({ group: true, inbox: Y })];
  const { api, reload, pollInbox, violations, inboxReads } = await daemon(configs[1]!, { slow: () => (random() < 0.7 ? Math.floor(random() * 1000) : 0), waitMs: 300 });
  await waitFor(() => inboxReads.length > 0, 5000);
  const checks: Promise<unknown>[] = [];
  for (let step = 0; step < 20; step++) {
    // A check of an inbox under way (not waited for), then a reload, failing now and then, in between reads.
    if (random() < 0.6) checks.push(pollInbox(random() < 0.5 ? "updates" : "other").catch(() => undefined));
    await Bun.sleep(Math.floor(random() * 80));
    await reload(configs[Math.floor(random() * configs.length)]!, random() < 0.3);
    await Bun.sleep(Math.floor(random() * 200));
  }
  await Promise.all(checks);
  await Bun.sleep(1200);
  expect(violations).toEqual([]);
  expect(api.conflicts).toEqual([]);
}, 60_000);
