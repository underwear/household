import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { knownAgents } from "../../src/app/agents";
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
/** The bots: the DM the inbox posts to, the group's bot (X) and the inbox's own bot (Y). */
const DM = `111:${"D".repeat(35)}`;
const X = `222:${"X".repeat(35)}`;
const Y = `333:${"Y".repeat(35)}`;
/** Workspace home's DM bot, where its feed inbox posts. */
const HOME = `444:${"H".repeat(35)}`;
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A config: work's DM (bot DM) and, given, its plain group on bot X; its inbox on bot `inbox` (none: no inbox). */
const yaml = ({ group, inbox, home = false }: { group: boolean; inbox?: string; home?: boolean }) =>
  `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    features: {inboxes: true}\n` +
  `    channels:\n      - {kind: telegram-dm, token: "${DM}", chat: 1, pets: []}\n${group ? `      - {kind: telegram-plain-group, token: "${X}", chat: -42, pets: []}\n` : ""}` +
  (inbox ? `    inboxes:\n      - {name: updates, title: Updates, enabled: true, intervalSeconds: 60, channel: "1", pets: [], source: {kind: telegram-bot, token: "${inbox}"}}\n` : "") +
  // Workspace home: its DM, and a feed inbox posting there (its posts as slow as the test makes them).
  (home ? `  home:\n    network: {allow: []}\n    features: {inboxes: true}\n    channels:\n      - {kind: telegram-dm, token: "${HOME}", chat: 2, pets: []}\n    inboxes:\n      - {name: feed, title: Feed, enabled: true, intervalSeconds: 60, initial: latest, channel: "2", pets: [], source: {kind: rss, url: "https://feeds.example.com/news"}}\n` : "");

/** A daemon over the fake Bot API, its inbox reading its bot there too: two readers of one bot at once are the fake's 409s. */
async function daemon(first: string, { slowMs = 0, hang, handoffMs }: { slowMs?: number; hang?: Promise<void>; handoffMs?: number } = {}) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, first);
  const api = fakeTelegram(DM, X, Y, HOME);
  stops.push(api.stop);
  const runtime = new FakeRuntime();
  const services = testServices(paths, runtime);
  const store = new SqliteStore(":memory:");
  const events = new EventLog(paths.eventLog, () => {});
  /** Each inbox read of a bot, by its id, as it began. */
  const inboxReads: string[] = [];
  /** Where in the Bot API's calls each inbox read ended (a slow one well after it was told to stop). */
  const inboxEnds: number[] = [];
  /** When each feed read ended. */
  const feedReads: number[] = [];
  const inboxPoller: Poller = async (source, _cursor, _initial, signal) => {
    if (source.kind === "rss") {
      feedReads.push(Date.now());
      return { items: [{ id: `news-${feedReads.length}`, title: "News", text: "Something happened" }] };
    }
    if (source.kind !== "telegram-bot") return { items: [] };
    inboxReads.push(source.token.split(":")[0]!);
    const answer = await fetch(`${api.url}/bot${source.token}/getUpdates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeout: 1, allowed_updates: [] }), ...(slowMs || hang ? {} : { signal }) }); // a slow one, or one that hangs, does not hear it
    await answer.text();
    if (slowMs) await Bun.sleep(slowMs); // slow to cancel: it goes on past its signal
    if (hang) await hang; // never stops on its own
    inboxEnds.push(api.calls.length);
    return { items: [] };
  };
  const running = await startDaemon({
    paths, config: new ConfigStore(paths.configFile), agents: knownAgents(), host: { cpus: 8, memoryMiB: 16384 }, network: services.network(), pets: services.pets, events,
    messages: store, records: store, history: { search: async () => ({ records: [], more: false }) },
    openChannels: openChannels({ state: store, events, telegramApi: api.url }), channelChecks: new Map(), telegramApi: api.url, sessions: store, inboxPoller, ...(handoffMs === undefined ? {} : { handoffMs }),
    webAssets: async () => new Map([["/index.html", { body: new TextEncoder().encode("<!doctype html>"), type: "text/html;charset=utf-8" }]]),
  });
  stops.push(() => running.stop());
  const call = async (method: ApiCall["method"], path: string, body?: unknown) => (await callControl<ApiAnswer>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) }))!;
  /** A list of the groups of the bot of `token` for a new plain group of work's, or why it is refused. */
  const listToken = async (token: string) => {
    const answer = await call("POST", "/api/houses/work/chat-watches", { kind: "telegram-plain-group", token });
    return answer.status === 201 ? "listed" : (answer.body as { error: string }).error;
  };
  /** A reload of `next` that fails on the way (reading the VMs), after the readers started to change; or that goes through. */
  let warnings: string[] = [];
  const reload = async (next: string, fail = false) => {
    writeFileSync(paths.configFile, next);
    const listed = runtime.listContainers;
    if (fail) runtime.listContainers = async () => { throw new Error("docker went away"); };
    const answer = await callControl<{ warnings: string[] }>(paths.socket, "/reload").then((report) => { warnings = report?.warnings ?? []; return "applied"; }, () => "failed");
    runtime.listContainers = listed;
    return answer;
  };
  /** Getting the bot's updates, by bot id: the channels' polls and the inbox's reads. */
  const reads = (bot: string) => api.calls.filter((each) => each.method === "getUpdates" && each.bot === bot).length;
  /** Where in the calls the channels' reads of `bot` are (they ask for presses; an inbox does not). */
  const channelReads = (bot: string) => api.calls.flatMap((each, at) => (each.method === "getUpdates" && each.bot === bot && each.params.allowed_updates?.includes("callback_query") ? [at] : []));
  return { api, inboxReads, inboxEnds, feedReads, listToken, reload, reads, channelReads, warnings: () => warnings };
}

test("a channel removed and its bot given to an existing inbox: the inbox reads it only once the channel stopped; a reload failing on the way leaves it owned", async () => {
  const { api, inboxReads, reload, reads, listToken } = await daemon(yaml({ group: true, inbox: Y }));
  await waitFor(() => reads("222") > 0 && inboxReads.includes("333"), 5000);
  // The reload fails on the way, after its channels changed (reading the VMs): the group's channel has stopped, the
  // inbox is not let onto its bot yet, and the bot stays owned, so nothing else may read it either.
  expect(await reload(yaml({ group: false, inbox: X }), true)).toBe("failed");
  const polled = reads("222");
  await Bun.sleep(1500); // the inbox's next tick
  expect(inboxReads.filter((bot) => bot === "222")).toEqual([]);
  expect(reads("222")).toBe(polled);
  expect(await listToken(X)).toContain("reads this bot");
  expect(await listToken(Y)).toContain("inbox updates reads this bot"); // the inbox's old bot too, until it is settled
  // Applied: the inbox takes the bot, the channel having stopped.
  expect(await reload(yaml({ group: false, inbox: X }))).toBe("applied");
  await waitFor(() => inboxReads.includes("222"), 5000);
  expect(await listToken(Y)).toBe("listed"); // its old bot is free now
  await Bun.sleep(300);
  expect(api.conflicts).toEqual([]); // never two readers at once
}, 15_000);

test("an inbox removed while a list of its bot's groups waits: the bot is free only once the inbox stopped, a failed reload keeping it owned", async () => {
  const { api, inboxReads, reload, listToken } = await daemon(yaml({ group: false, inbox: Y }));
  await waitFor(() => inboxReads.includes("333"), 5000);
  // A list of the inbox's bot is refused while the inbox reads it.
  expect(await listToken(Y)).toContain("inbox updates reads this bot");
  // The reload removing the inbox fails on the way: the bot stays owned (its old reader may still be stopping).
  expect(await reload(yaml({ group: false }), true)).toBe("failed");
  expect(await listToken(Y)).toContain("inbox updates reads this bot");
  // Applied: the inbox is gone and has stopped; the bot is free for a list now.
  expect(await reload(yaml({ group: false }))).toBe("applied");
  expect(await listToken(Y)).toBe("listed");
  await waitFor(() => api.calls.some((each) => each.method === "getUpdates" && each.bot === "333" && each.params.allowed_updates?.includes("my_chat_member")));
  await Bun.sleep(300);
  expect(api.conflicts).toEqual([]);
}, 15_000);

test("an inbox's bot given to a channel: the channel reads it only once the inbox's poll, slow to cancel, has ended", async () => {
  const { api, inboxReads, inboxEnds, reload, channelReads } = await daemon(yaml({ group: false, inbox: X }), { slowMs: 1500 });
  await waitFor(() => inboxReads.includes("222"), 5000);
  const ended = inboxEnds.length;
  // The inbox goes and work's group on its bot comes, while the inbox's poll is under way and ignores being stopped.
  const swap = yaml({ group: true }).replace("    channels:", "    channels:");
  expect(await reload(swap)).toBe("applied");
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(inboxEnds.length).toBe(ended + 1); // the poll under way ended...
  expect(channelReads("222")[0]!).toBeGreaterThanOrEqual(inboxEnds[ended]!); // ...before the channel's first read
  expect(api.conflicts).toEqual([]);
}, 15_000);

test("a slow delivery in another workspace's inbox, stopped by the same reload, never holds up a channel taking an inbox's bot", async () => {
  const { api, inboxReads, feedReads, reload, channelReads } = await daemon(yaml({ group: false, inbox: X, home: true }));
  api.slow("sendMessage", 3000, "444"); // home's DM takes three seconds per post
  await waitFor(() => inboxReads.includes("222") && feedReads.length > 0, 5000);
  await Bun.sleep(200); // the feed's run is posting its news now
  const at = Date.now();
  // Work's inbox goes, its group on the inbox's bot comes; home's feed goes too, mid-delivery.
  expect(await reload(yaml({ group: true }) + "  home:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-dm, token: \"" + HOME + "\", chat: 2, pets: []}\n")).toBe("applied");
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(Date.now() - at).toBeLessThan(2000); // not after the three-second post
  expect(api.conflicts).toEqual([]);
}, 15_000);

test("an inbox read that never stops: its bot's handoff fails within the deadline, the inbox keeps the bot, the reload goes on, never two readers", async () => {
  let release!: () => void;
  const hang = new Promise<void>((resolve) => { release = resolve; });
  const { api, inboxReads, reload, channelReads, listToken, warnings } = await daemon(yaml({ group: false, inbox: X }), { hang, handoffMs: 300 });
  stops.push(() => release()); // before the daemon stops: its inbox poll ends then
  await waitFor(() => inboxReads.includes("222"), 5000);
  const at = Date.now();
  expect(await reload(yaml({ group: true }))).toBe("applied");
  expect(Date.now() - at).toBeLessThan(2000);
  expect(warnings()).toEqual(["workspace work's inbox updates: its read of its bot did not stop in time, so the bot stays its own; what takes the bot over waits for the next reload"]);
  await Bun.sleep(300);
  expect(channelReads("222")).toEqual([]); // the group's channel did not open on the bot
  expect(channelReads("111").length).toBeGreaterThan(0); // the rest of the reload went on
  expect(await listToken(X)).toContain("this bot's channel is not running yet"); // no watch takes it either
  // The read ends at last: the next reload hands the bot over.
  release();
  expect(await reload(yaml({ group: true }))).toBe("applied");
  expect(warnings()).toEqual([]);
  await waitFor(() => channelReads("222").length > 0, 5000);
  expect(api.conflicts).toEqual([]);
}, 15_000);
