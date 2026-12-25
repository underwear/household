import { channelKey, type ChannelConfig } from "../../src/core/channels";
import type { FileRef } from "../../src/core/attachment";
import type { InboundMessage, PostRef } from "../../src/core/channel";
import type { House } from "../../src/core/household";
import { keyboard } from "../../src/plugins/telegram/keyboard.ts";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";
import { withBundledKinds } from "./http-channel-kit";
import type { ContractRig, ContractSubject, Person } from "./messenger-contract";
import { fakeSlack, rawSocketServer } from "./slack-fake";
import { slackHost } from "./slack-kit";
import { telegramHost } from "./telegram-kit";

/*
 * The messenger contract suite's subjects for the messengers Household ships as bundled plugins (Telegram, Slack), each
 * opened through its plugin in a plugin host (its channel the host's guarded one) over a fake of its platform:
 * test/channel-adapters/messenger-contract.test.ts runs the suite on every one of `BUNDLED_MESSENGER_SUBJECTS`, and the
 * step-4 gate (test/app/plugins-gate-p4-messengers.test.ts) holds the list to no known gaps.
 */

export const workHouse = (channels: ChannelConfig[]): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels } as unknown as House);

// ---- Telegram: a forum group (two people in it) against the fake Bot API, through its plugin's host ------------------

const TG_TOKEN = "123456:AAH4xContractSuiteTokenOnly0000000";
const TG_GROUP = -1001234567890;
const TG_PEOPLE: Record<Person, { id: number; is_bot: false; first_name: string }> = { a: { id: 1001, is_bot: false, first_name: "Ann" }, b: { id: 1002, is_bot: false, first_name: "Bob" } };

export const telegramSubject: ContractSubject = {
  name: "Telegram (a bundled plugin)",
  noticeMarker: "🏠 Household:",
  configured: async () => ({ kinds: withBundledKinds, channel: { kind: "telegram-group", token: TG_TOKEN, chat: String(TG_GROUP), pets: ["sibling"] } }),
  async open(): Promise<ContractRig> {
    const api = fakeTelegram(TG_TOKEN);
    // The plugin on in a host, as a daemon has it: its channel is the host's guarded one, its Bot API reached through
    // ctx.net (the outbound override sending Telegram's host to the fake).
    const tg = await telegramHost(api.url);
    const messenger = tg.host.messengers()[0]!;
    const config: ChannelConfig = { kind: "telegram-group", token: TG_TOKEN, chat: String(TG_GROUP), pets: [] };
    const id = `work/${channelKey(config)}`;
    const opened = messenger.reconcile([{ id, house: workHouse([config]), key: channelKey(config), config }], new Set());
    const channel = opened.get(id)!.channel!;
    const received: InboundMessage[] = [];
    channel.start(async (message) => void received.push(message));
    let next = 1;
    const idOf = (post: PostRef) => Number(post.split(".").at(-1));
    return {
      channel, received, ids: { a: "1001", b: "1002" },
      place: { id: "inbox:telegram-group:-1001234567890", kind: "house-inbox", title: "General" },
      write: async (person, text) => { api.push({ message: { message_id: next++, chat: { id: TG_GROUP, type: "supergroup" }, from: TG_PEOPLE[person], text } } as never); },
      forward: async (person, text) => { api.push({ message: { message_id: next++, chat: { id: TG_GROUP, type: "supergroup" }, from: TG_PEOPLE[person], text, forward_origin: { type: "user", date: 1, sender_user: { id: 4242, is_bot: false, first_name: "Someone" } } } } as never); },
      press: async (person, post, index) => {
        const sent = api.messages.find((message) => message.message_id === idOf(post))!;
        api.push({ callback_query: { id: `q${next++}`, from: TG_PEOPLE[person], message: { message_id: sent.message_id, chat: { id: TG_GROUP }, text: sent.text, reply_markup: sent.reply_markup }, data: String(index) } } as never);
      },
      pressForged: async (person, post, data) => {
        const sent = api.messages.find((message) => message.message_id === idOf(post))!;
        api.push({ callback_query: { id: `q${next++}`, from: TG_PEOPLE[person], message: { message_id: sent.message_id, chat: { id: TG_GROUP }, text: sent.text, reply_markup: keyboard([["Pasta", "Soup"]]) }, data } } as never);
      },
      shown: (post) => String(api.messages.find((message) => message.message_id === idOf(post))?.text ?? ""),
      rateLimit: (seconds) => api.fail("sendMessage", 429, `Too Many Requests: retry after ${seconds}`, 1, seconds),
      bigFile: () => ({ kind: "document", file: "BIGFILE" as FileRef, name: "big.bin", size: 21 * 1024 * 1024 }),
      // Its long poll hangs: Telegram answers nothing for a minute.
      stall: async () => { await waitFor(() => api.sent("getUpdates").length > 0); api.slow("getUpdates", 60_000); await Bun.sleep(1_200); },
      uploaded: async () => new Uint8Array(await (api.messages.findLast((message) => message.document)!.document as Blob).arrayBuffer()),
      extraField: () => {
        const extra: ChannelConfig = { kind: "telegram-group", token: TG_TOKEN, chat: String(TG_GROUP), pets: [], fields: { futureSetting: "on" } };
        return messenger.reconcile([{ id, house: workHouse([extra]), key: channelKey(extra), config: extra }], new Set()).get(id);
      },
      close: async () => { await channel.stop(); await tg.stop(); api.stop(); },
    };
  },
};

// ---- Slack: a bot DM against the fake Web API and Socket Mode, through its plugin's host ----------------------------

const SLACK_BOT = "xoxb-contract-suite-synthetic-000000";
const SLACK_APP = "xapp-1-ATEST-contract-suite-synthetic-0000";
const SLACK_PEOPLE: Record<Person, string> = { a: "UANN", b: "UBOB" };
/** The Socket Mode URL Slack hands out, its host one the plugin declares (the outbound overrides send it to a local server). */
const SLACK_SOCKET = "wss://wss-primary.slack.com/link/?ticket=contract-suite-ticket&app_id=ATEST";
const slackHello = (connection: { text(text: string): void }) => connection.text(JSON.stringify({ type: "hello", num_connections: 1, debug_info: { host: "applink-raw" }, connection_info: { app_id: "ATEST" } }));
const slackConfig = (fields: Record<string, unknown> = {}): ChannelConfig => ({ kind: "slack-private", token: SLACK_BOT, chat: "TTEST:DTEST", pets: [], fields: { appToken: SLACK_APP, ...fields } });

/**
 * The Slack plugin on in a host, as a daemon has it: its channel is the host's guarded one, Slack reached through ctx.net
 * (the outbound overrides sending its Web API and files to the fake, its Socket Mode hosts to a bare server that answers
 * no close frame and no ping: a stalled peer).
 */
export async function slackRig() {
  const raw = rawSocketServer({ onOpen: slackHello });
  const fake = fakeSlack({ socketUrl: () => SLACK_SOCKET });
  const sk = await slackHost(fake.port, { socketPort: raw.port });
  const messenger = sk.host.messengers()[0]!;
  const config = slackConfig();
  const id = `work/${channelKey(config)}`;
  const opened = messenger.reconcile([{ id, house: workHouse([config]), key: channelKey(config), config }], new Set());
  const channel = opened.get(id)!.channel!;
  const received: InboundMessage[] = [];
  channel.start(async (message) => void received.push(message));
  await waitFor(() => raw.connections.length === 1, 5_000);
  return { raw, fake, sk, messenger, id, channel, received, close: async () => { raw.stop(); await channel.stop(); await sk.stop(); fake.stop(); } };
}

export const slackSubject: ContractSubject = {
  name: "Slack (a bundled plugin)",
  noticeMarker: "🏠 *Household*",
  configured: async () => ({ kinds: withBundledKinds, channel: { kind: "slack-private", token: SLACK_BOT, appToken: SLACK_APP, chat: "TTEST:DTEST", pets: ["sibling"] } }),
  // Per the review (p4-design.md §4.6): parseInbound drops what a message shares, so nothing relayed reaches a bot.
  notApplicable: { O4: "a shared message's content never reaches a bot (the typed text alone does): there is no relayed content to mark" },
  async open(): Promise<ContractRig> {
    const { raw, fake, messenger, id, channel, received, close } = await slackRig();
    let serial = 0;
    const tsOf = (post: PostRef) => post.slice("slack.TTEST.DTEST.".length);
    const envelope = (type: string, payload: object) => raw.connections[0]!.text(JSON.stringify({ type, envelope_id: `env-${++serial}`, payload, accepts_response_payload: false }));
    const press = (person: Person, post: PostRef, value: string, label: string) => envelope("interactive", {
      type: "block_actions", team: { id: "TTEST" }, channel: { id: "DTEST" }, container: { message_ts: tsOf(post), channel_id: "DTEST" }, user: { id: SLACK_PEOPLE[person], name: person },
      actions: [{ action_id: `household_choice_${value}`, value, action_ts: `1700000100.${String(++serial).padStart(6, "0")}`, text: { text: label } }],
    });
    const texts = new Map<string, string>();
    fake.on("chat.postMessage", (params) => {
      const ts = `1700000000.${String(++serial).padStart(6, "0")}`;
      texts.set(ts, String(params.text));
      return { ok: true, channel: params.channel, ts };
    });
    return {
      channel, received, ids: { a: `TTEST:${SLACK_PEOPLE.a}`, b: `TTEST:${SLACK_PEOPLE.b}` },
      place: { id: "inbox:slack-private:TTEST:DTEST", kind: "house-inbox", title: "Inbox" },
      write: async (person, text) => { envelope("events_api", { team_id: "TTEST", event_id: `Ev${++serial}`, event: { type: "message", channel: "DTEST", user: SLACK_PEOPLE[person], ts: `1700000010.${String(serial).padStart(6, "0")}`, text } }); },
      press: async (person, post, index) => { press(person, post, String(index), ["Pasta", "Soup"][index]!); },
      pressForged: async (person, post, data) => { press(person, post, data, "Approve"); },
      shown: (post) => texts.get(tsOf(post)) ?? "",
      rateLimit: (seconds) => fake.once("chat.postMessage", new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": String(seconds), "content-type": "application/json" } })),
      bigFile: () => ({ kind: "document", file: "slack.TTEST.DTEST.file.FBIG1" as FileRef, name: "big.bin", size: 21 * 1024 * 1024 }),
      // Its socket's peer answers no close frame: stop() waits at most ctx.net's close wait, then the connection is cut.
      stall: async () => {},
      uploaded: async () => Uint8Array.from(Buffer.from(fake.http.findLast((call) => call.path.startsWith("/upload/"))!.body.replace(/^bytes:/, ""), "hex")),
      extraField: () => {
        const extra = slackConfig({ futureSetting: "on" });
        return messenger.reconcile([{ id, house: workHouse([extra]), key: channelKey(extra), config: extra }], new Set()).get(id);
      },
      close,
    };
  },
};

/** The subjects of Household's bundled messenger plugins, as the suite runs them. */
export const BUNDLED_MESSENGER_SUBJECTS: readonly ContractSubject[] = [telegramSubject, slackSubject];
