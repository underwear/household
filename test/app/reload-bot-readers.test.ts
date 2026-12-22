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
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A config: work's DM (bot DM) and, given, its plain group on bot X; its inbox on bot `inbox` (none: no inbox). */
const yaml = ({ group, inbox }: { group: boolean; inbox?: string }) =>
  `daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    features: {inboxes: true}\n` +
  `    channels:\n      - {kind: telegram-dm, token: "${DM}", chat: 1, pets: []}\n${group ? `      - {kind: telegram-plain-group, token: "${X}", chat: -42, pets: []}\n` : ""}` +
  (inbox ? `    inboxes:\n      - {name: updates, title: Updates, enabled: true, intervalSeconds: 60, channel: "1", pets: [], source: {kind: telegram-bot, token: "${inbox}"}}\n` : "");

/** A daemon over the fake Bot API, its inbox reading its bot there too: two readers of one bot at once are the fake's 409s. */
async function daemon(first: string) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, first);
  const api = fakeTelegram(DM, X, Y);
  stops.push(api.stop);
  const runtime = new FakeRuntime();
  const services = testServices(paths, runtime);
  const store = new SqliteStore(":memory:");
  const events = new EventLog(paths.eventLog, () => {});
  /** Each inbox read of a bot, by its id, as it began. */
  const inboxReads: string[] = [];
  const inboxPoller: Poller = async (source, _cursor, _initial, signal) => {
    if (source.kind !== "telegram-bot") return { items: [] };
    inboxReads.push(source.token.split(":")[0]!);
    const answer = await fetch(`${api.url}/bot${source.token}/getUpdates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeout: 1, allowed_updates: [] }), signal });
    await answer.text();
    return { items: [] };
  };
  const running = await startDaemon({
    paths, config: new ConfigStore(paths.configFile), agents: knownAgents(), host: { cpus: 8, memoryMiB: 16384 }, network: services.network(), pets: services.pets, events,
    messages: store, records: store, history: { search: async () => ({ records: [], more: false }) },
    openChannels: openChannels({ state: store, events, telegramApi: api.url }), channelChecks: new Map(), telegramApi: api.url, sessions: store, inboxPoller,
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
  const reload = async (next: string, fail = false) => {
    writeFileSync(paths.configFile, next);
    const listed = runtime.listContainers;
    if (fail) runtime.listContainers = async () => { throw new Error("docker went away"); };
    const answer = await callControl(paths.socket, "/reload").then(() => "applied", () => "failed");
    runtime.listContainers = listed;
    return answer;
  };
  /** Getting the bot's updates, by bot id: the channels' polls and the inbox's reads. */
  const reads = (bot: string) => api.calls.filter((each) => each.method === "getUpdates" && each.bot === bot).length;
  return { api, inboxReads, listToken, reload, reads };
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
