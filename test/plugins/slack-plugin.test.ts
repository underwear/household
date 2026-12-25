import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openChannels } from "../../src/app/channels";
import { Chat } from "../../src/app/chat";
import { Dialogs } from "../../src/app/dialogs";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import type { InboundMessage } from "../../src/core/channel";
import { channelKey, petPlaceKey, type ChannelConfig } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import type { MessageDraft } from "../../src/core/message";
import { validateManifest } from "../../src/core/plugin-manifest";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import slackManifest from "../../src/plugins/slack/package.json" with { type: "json" };
import { tempDir, waitFor } from "../helpers";
import { fakeSlack, parse } from "./slack-fake";
import { slackHost } from "./slack-kit";
import { pluginLib } from "../../src/app/plugin-host";
import type { PluginFetchInit, PluginSocket, PluginSocketOptions } from "../../src/core/plugin";
import { staticBotTokenCheck } from "../../src/plugins/slack/kind.ts";
import { netTransport, SOCKET_HOSTS } from "../../src/plugins/slack/transport.ts";

/*
 * Slack's messenger as a bundled plugin (p4-design.md §4.11, P4.3b), through its host and core's openChannels as a daemon
 * runs it, over a fake Slack (its Web API, files and Socket Mode: Household's outbound overrides send every host the
 * plugin declares there; nothing reaches the real Slack): its rules of one app and one token pair, an upgrade from main's
 * records, off and on again, its exact hosts, and what it keeps out of Household's lines.
 */

const BOT = "xoxb-slack-plugin-test-synthetic-00000";
const APP = "xapp-1-ATEST-slack-plugin-test-synthetic-0";
/** The Socket Mode URL the fake Slack hands out: a host the plugin declares, its ticket one Household must redact. */
const TICKET = "slack-plugin-test-ticket-0123456789";
const SOCKET = `wss://wss-primary.slack.com/link/?ticket=${TICKET}&app_id=ATEST`;
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

const dm: ChannelConfig = { kind: "slack-private", chat: "TTEST:DTEST", token: BOT, fields: { appToken: APP }, pets: ["sibling", "owl"], default: "sibling" };
const workspace = (channels: ChannelConfig[] = [dm]): House =>
  ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }, { name: "owl", title: "Owl" }], people: { owners: [{ platform: "slack", id: "TTEST:UOWNER" }] }, channels } as unknown as House);
/** What Slack's messenger keeps in Household's key-value records (`slack.*`), by key. */
const slackRecords = (kv: SqliteStore) => Object.fromEntries(kv.entriesWithPrefix("slack.", 10_000, 1_000_000).rows.map(({ key, value }) => [key, value]));
const message = (eventId: string, ts: string, text: string, thread?: string) => ({ type: "events_api", envelope_id: `env-${eventId}`, accepts_response_payload: false, payload: { team_id: "TTEST", event_id: eventId, event: { type: "message", channel: "DTEST", user: "UOWNER", ts, text, ...(thread ? { thread_ts: thread } : {}) } } });

/** A fake Slack, and the plugin on over it in a host of its own, its records in `kv`; core's opener through its registry. */
async function plugin(kv = new SqliteStore(":memory:")) {
  const fake = fakeSlack({ socketUrl: () => SOCKET });
  stops.push(() => fake.stop());
  const lines: string[] = [];
  const events = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
  // A plugin turned off may be turned on again at once here.
  const sk = await slackHost(fake.port, { kv, events, timeouts: { refreshWindow: 0 } });
  stops.push(() => sk.stop());
  const open = openChannels({ events, messengers: sk.registry.messengers, needs: sk.registry.needs, kinds: sk.registry.kinds });
  return { fake, kv, sk, open, lines, events };
}

test("one app, one token pair: the same connection is the same channel; a competing token pair of one app, or a missing app token, is refused in words", async () => {
  const { open } = await plugin();
  const first = open([workspace()]).get("work")!.get(channelKey(dm))!;
  const again = open([workspace()]).get("work")!.get(channelKey(dm))!;
  expect(first.channel).toBe(again.channel);
  const competing: ChannelConfig = { ...dm, chat: "TOTHER:DTWO", token: "xoxb-other-synthetic-0000000000", fields: { appToken: "xapp-1-ATEST-rotated-0000000000" } };
  const result = open([workspace([dm, competing])]);
  expect(result.get("work")!.get(channelKey(competing))!.problem).toBe("plugin Slack: this Slack app already uses another token pair; use one workspace installation and one token pair per app");
  const bad = open([workspace([{ ...dm, fields: {} }])]);
  expect(bad.get("work")!.get(channelKey(dm))!.problem).toBe("plugin Slack: Slack requires a bot token (xoxb-…) and Socket Mode app token (xapp-…)");
});

test("an upgrade from main's data: no event seen before comes again, a bot's thread keeps its mapping (no new root post), and a card posted before the move answers once when pressed", async () => {
  const path = join(tempDir(), "household.db");
  // What main (3f6a143f) left: Slack's own records, as its core channel wrote them in Household's key-value records
  // (`slack.<team>.<chat>.thread|place|title|card…`, `slack.<team>.<bot>.seen`), and Household's own record of the chat
  // (its card, one of Household's posts with buttons, under its channel: core's store, unchanged by the move).
  const owl = petPlaceKey("owl", channelKey(dm));
  const root = "1690000000.000100";
  const cardTs = "1690000000.000200";
  const card = `slack.TTEST.DTEST.${cardTs}`;
  const main = new SqliteStore(path);
  main.set(`slack.TTEST.DTEST.thread.${owl}`, root);
  main.set(`slack.TTEST.DTEST.place.${root}`, owl);
  main.set(`slack.TTEST.DTEST.title.${owl}`, "Owl");
  main.set(`slack.TTEST.DTEST.card.${cardTs}`, JSON.stringify({ text: "🏠 *Household*\nSend the email?", notice: true }));
  main.set("slack.TTEST.DTEST.cards.index", JSON.stringify([cardTs]));
  main.set("slack.TTEST.BBOT.seen", JSON.stringify(["EvOld"]));
  main.remember("work", { refs: [card], place: owl, pet: "owl", journals: [], sender: { kind: "household" }, text: "Send the email?", excerpt: "Send the email?", outgoing: { format: "regular", parts: 1, buttons: [["Send", "Don't send"]] } });
  const before = slackRecords(main);
  main.close();

  // v0.22: the same database, Slack a plugin now (on by default), its records adopted in place.
  const records = new SqliteStore(path);
  stops.push(() => records.close());
  expect(slackRecords(records)).toEqual(before);
  const { fake, sk, events } = await plugin(records);
  const drafts: MessageDraft[] = [];
  const delivery = { send: (_house: string, _pet: string, draft: MessageDraft) => { drafts.push(draft); return { activity: "idle" as const, queued: 1 }; }, answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  // The card's record is no longer waiting (the start cancelled it, or it was decided): what a press on it is told.
  const ended = (_house: string, _channel: string, post: string) => (post === card ? "Cancelled: Household restarted before you answered" : undefined);
  const chat = new Chat(delivery, openChannels({ events, messengers: sk.registry.messengers, needs: sk.registry.needs, kinds: sk.registry.kinds }), events, new Dialogs(events), records, undefined, { known: sk.registry, endedCard: ended });
  stops.push(() => chat.stop());
  await chat.setHouses([workspace()]);
  await waitFor(() => fake.sockets.length === 1 && fake.sockets[0]!.ws !== undefined);

  // An event main delivered already (Slack retries it): never again. A new one in the owl's thread: once, in its place.
  fake.send(message("EvOld", "1690000001.000001", "read by main"));
  fake.send(message("EvNew", "1690000002.000001", "after the upgrade", root));
  await waitFor(() => drafts.length === 1);
  await Bun.sleep(100);
  expect(drafts.map((draft) => [draft.text, draft.place])).toEqual([["after the upgrade", owl]]);
  // Its place's thread is the one main made: a reply goes there, and no root post is made again.
  await chat.reply("work", "owl", "hello again");
  const posts = () => fake.http.filter((call) => call.path === "/api/chat.postMessage").map(parse);
  await waitFor(() => posts().length === 1);
  expect(posts()[0]).toMatchObject({ channel: "DTEST", thread_ts: root });
  expect(JSON.parse(records.get("slack.TTEST.BBOT.seen")!)).toEqual(["EvOld", "EvNew"]);

  // The owner presses the card main posted: answered once, with what its record says now; nothing goes to a bot.
  const press = { type: "interactive", envelope_id: "env-press", accepts_response_payload: false, payload: { type: "block_actions", team: { id: "TTEST" }, channel: { id: "DTEST" }, user: { id: "UOWNER", name: "owner" }, container: { message_ts: cardTs, channel_id: "DTEST", thread_ts: root }, message: { ts: cardTs, thread_ts: root }, actions: [{ action_id: "household_choice_0", value: "0", action_ts: "1690000003.000001", text: { text: "Send" } }] } };
  fake.send(press);
  fake.send(press); // Slack's retry of the same press
  const answers = () => fake.http.filter((call) => call.path === "/api/chat.postEphemeral").map(parse);
  await waitFor(() => answers().length === 1);
  await Bun.sleep(150);
  expect(answers()).toEqual([expect.objectContaining({ channel: "DTEST", user: "UOWNER", text: "Cancelled: Household restarted before you answered" })]);
  expect(drafts).toHaveLength(1);
});

test("turned off: its channel is unavailable, said with its plugin; its socket closed; its records kept. On again: the same records, nothing seen twice", async () => {
  const { fake, kv, sk, open } = await plugin();
  const received: InboundMessage[] = [];
  const first = open([workspace()]).get("work")!.get(channelKey(dm))!.channel!;
  first.start(async (message) => void received.push(message));
  await waitFor(() => fake.sockets.length === 1 && fake.sockets[0]!.ws !== undefined);
  fake.send(message("Ev1", "1700000001.000001", "before"));
  await waitFor(() => received.length === 1 && kv.get("slack.TTEST.BBOT.seen") === JSON.stringify(["Ev1"]));
  const records = slackRecords(kv);

  await sk.host.reconcile({ slack: { enabled: false } });
  expect(open([workspace()]).get("work")!.get(channelKey(dm))!.problem).toBe("unavailable: it needs plugin Slack, which is off (Settings → Plugins, or `house plugin enable slack`); it stays in the config as it is, its history kept, and opens once the plugin is on");
  await first.stop();
  await waitFor(() => fake.sockets[0]!.closedBy !== undefined || fake.sockets[0]!.ws.readyState === 3);
  expect(slackRecords(kv)).toEqual(records);

  await sk.host.reconcile({ slack: { enabled: true } });
  const again = open([workspace()]).get("work")!.get(channelKey(dm))!.channel!;
  expect(again).not.toBe(first);
  again.start(async (message) => void received.push(message));
  await waitFor(() => fake.sockets.length === 2 && fake.sockets[1]!.ws !== undefined);
  // Slack sends what it had not had acknowledged again, and the new one: the one seen before is not delivered twice.
  fake.send(message("Ev1", "1700000001.000001", "before"));
  fake.send(message("Ev2", "1700000002.000001", "after"));
  await waitFor(() => received.length === 2);
  await Bun.sleep(100);
  expect(received.map((each) => each.kind === "text" ? each.text : each.kind)).toEqual(["before", "after"]);
  await again.stop();
});

test("its manifest connects to exactly Slack's four hosts, port 443: the Web API, files, and the two Socket Mode hosts Slack hands out", () => {
  const manifest = slackManifest as { household: { grants: string[]; outbound: { hosts: string[] } } };
  expect(manifest.household.outbound.hosts).toEqual(["slack.com", "files.slack.com", "wss-primary.slack.com", "wss-backup.slack.com"]);
  const validated = validateManifest(slackManifest, { version: VERSION, reservedIds: new Set(), bundled: true });
  expect(validated.outbound).toEqual(["slack.com", "files.slack.com", "wss-primary.slack.com", "wss-backup.slack.com"].map((host) => ({ host, port: 443, wildcard: false })));
  // The Socket Mode hosts its client takes are the manifest's, exactly.
  expect([...SOCKET_HOSTS]).toEqual(manifest.household.outbound.hosts.filter((host) => host.startsWith("wss-")));
  // Its records are Slack's messenger's alone: the Slack connector's list (`house.connectors.slack.v1`) is never its.
  expect(LEGACY_GRANTS.slack).toEqual({ kv: { prefixes: ["slack."] } });
  expect("house.connectors.slack.v1".startsWith("slack.")).toBe(false);
});

test("a Socket Mode host Slack hands out that the manifest does not name is refused before anything is dialed: logged once by its host alone, and the channel says Household needs an update, not that Slack is down", async () => {
  const fake = fakeSlack({ socketUrl: () => `wss://wss-tertiary.slack.com/link/?ticket=${TICKET}` });
  stops.push(() => fake.stop());
  const lines: string[] = [];
  const sk = await slackHost(fake.port, { log: lines });
  stops.push(() => sk.stop());
  const channel = sk.host.messengers()[0]!.reconcile([{ id: `work/${channelKey(dm)}`, house: workspace() as never, key: channelKey(dm), config: dm }], new Set()).get(`work/${channelKey(dm)}`)!.channel!;
  channel.start(async () => {});
  stops.push(() => channel.stop());
  // Slack is asked again (it may hand out a host the plugin takes): the host is said once, however often it comes.
  await waitFor(() => fake.http.filter((call) => call.path === "/api/apps.connections.open").length >= 2, 15_000);
  await waitFor(() => channel.readerProblem?.() !== undefined, 5_000);
  const said = "Slack handed out Socket Mode host wss-tertiary.slack.com, which this Household's Slack plugin doesn't connect to";
  expect(channel.readerProblem!()).toBe(`${said}: Household needs an update to connect (Slack itself answers); it keeps trying`);
  expect(lines.filter((line) => line.includes("wss-tertiary"))).toEqual([`ERROR plugin slack: ${said}`]);
  expect(lines.join("\n")).not.toContain(TICKET);
  expect(lines.join("\n")).not.toContain("can't be reached");
  // Nothing was dialed: no socket opened, and ctx.net was never asked for that host.
  expect(fake.sockets).toEqual([]);
  expect(sk.host.outboundLedger("slack").refused).toBe(0);
}, 20_000);

test("its tokens and the Socket Mode ticket are marked for redaction: Household's lines never show them", async () => {
  const { fake, sk, open } = await plugin();
  expect(sk.host.redactMarked(`failed ${BOT} ${APP}`)).toContain(BOT);
  const channel = open([workspace()]).get("work")!.get(channelKey(dm))!.channel!;
  // Its bot is made with the channel: both tokens marked.
  const said = sk.host.redactMarked(`failed ${BOT} ${APP}`);
  expect(said).not.toContain(BOT);
  expect(said).not.toContain(APP);
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => fake.sockets.length === 1);
  // The ticket Slack handed out, and its whole URL.
  expect(sk.host.redactMarked(`socket ${SOCKET} ${TICKET}`)).not.toContain(TICKET);
});

test("its transport is ctx.net's, as the client asks it: a redirect never followed (follow 0), each bound passed on, sockets with ping frames", async () => {
  const asked: { url: string; init: PluginFetchInit | undefined }[] = [];
  const opened: { url: string; options: PluginSocketOptions | undefined }[] = [];
  const pings: (string | Uint8Array | undefined)[] = [];
  const socket = { protocol: "", send() {}, close() {}, terminate() {}, ping: (data?: string | Uint8Array) => void pings.push(data), onMessage() {}, onClose() {}, onPing() {}, onPong() {} } satisfies PluginSocket;
  const transport = netTransport({
    fetch: async (url, init) => { asked.push({ url: String(url), init }); return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }); },
    socket: async (url, options) => { opened.push({ url: String(url), options }); return socket; },
  });
  const response = await transport.fetch("https://files.slack.com/files-pri/T-F/a.txt", { headers: { Authorization: "Bearer x" }, timeoutMs: 30_000, maxBytes: 1024 });
  expect(response.status).toBe(302);
  expect(asked).toEqual([{ url: "https://files.slack.com/files-pri/T-F/a.txt", init: { method: "GET", follow: 0, headers: { Authorization: "Bearer x" }, timeoutMs: 30_000, maxBytes: 1024 } }]);
  const open = await transport.socket(SOCKET, { timeoutMs: 5_000 });
  expect(opened).toEqual([{ url: SOCKET, options: { timeoutMs: 5_000 } }]);
  open.ping!("Ping from client (1)");
  expect(pings).toEqual(["Ping from client (1)"]);
});

test("a bot token's check as it is described (no daemon to ask Slack): its shape only, and whose it is never the token itself", async () => {
  const check = staticBotTokenCheck(pluginLib());
  const accepted = await check.accept(` ${BOT} `);
  expect(accepted.value).toBe(BOT);
  expect(accepted.identity).not.toContain(BOT.slice(5));
  expect(check.identityOf(BOT)).toBe(accepted.identity);
  expect(check.identityOf("xoxb-other-synthetic-token-000000")).not.toBe(accepted.identity);
  await expect(check.accept("xoxp-a-user-token-not-a-bots-000000")).rejects.toThrow("Expected a Slack bot token");
});
