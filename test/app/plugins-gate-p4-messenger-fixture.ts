import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import type { StatusReport } from "../../src/app/daemon";
import { ChannelRegistry } from "../../src/app/kinds";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { TIMING } from "../../src/app/mailbox";
import type { AgentEvent } from "../../src/core/agent-events";
import type { InboundMessage } from "../../src/core/channel";
import { channelKey, petPlaceKey } from "../../src/core/channels";
import type { OutboundOrigin } from "../../src/core/outbound";
import type { PluginWantedChannel } from "../../src/core/messenger";
import type { Contributions, HouseholdPlugin, PluginContext } from "../../src/core/plugin";
import { callControl } from "../../src/infra/control-socket";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";
import { roomsManifest, roomsPlugin, type RoomsPlatform } from "../plugins/fixture-messenger";
import { fakeSlack, type FakeSlack } from "../plugins/slack-fake";
import { slackOrigins } from "../plugins/slack-kit";
import { telegramOrigins } from "../plugins/telegram-kit";
import { FAKE_HARNESS, FIXTURE, FIXTURE_CHANNEL, fakeHarness, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The step-4 gate's messenger seed (p4-design.md §11), on the B0 fixture (household-fixture.ts) as the P3 gate seeds it,
 * with Telegram and Slack as Household ships them (bundled plugins) over fakes of their platforms, reached through the
 * outbound overrides (`DaemonDeps.outbound`): a workspace with bots A (`sibling`) and B (`other`) and A's sideworker S;
 * Telegram for A (the fixture's private chat with the owner O, topics per bot, and a forum group of a second bot where
 * the guest G writes); a Slack DM for B (the fake Web API and its Socket Mode); Telegram's and Slack's records as main
 * left them (Telegram's offset and A's topic, Slack's events seen), messages queued for A and B, their last places. Nothing reaches Telegram or
 * Slack.
 */

/** How long a message may take to reach a bot's agent (or its queue): see plugins-gate-fixture.ts. */
export const DELIVERED_MS = TIMING.batchMs + 15_000;
export const A = FIXTURE.bot, S = FIXTURE.worker, B = "other";
export const VM_A = `household.${FIXTURE.house}.${A}`, VM_B = `household.${FIXTURE.house}.${B}`, VM_S = `household.${FIXTURE.house}.${S}`;

/** Telegram: the fixture's bot (A's private chat with the owner, chat 1; its token one of a bot's shape) and the group's bot. */
export const TG_TOKEN = "777:AAH4xGateFixtureBotToken000000000000";
export const TG_BOT = "777";
export const TG_OWNER = Number(FIXTURE.chat);
export const TG_GROUP_TOKEN = "888:AAH4xGateGroupBotToken0000000000000";
export const TG_GROUP = -1001234567890;
export const TG_GUEST = 99;
/** A's place in the private chat, and its topic there as main made it. */
export const A_PLACE = petPlaceKey(A, FIXTURE_CHANNEL);
export const A_THREAD = 100;
/** The offset main confirmed last. */
export const TG_OFFSET = 3;

/** Slack: B's DM with the owner (team TTEST), its tokens, the owner's member id. */
export const SLACK_BOT = "xoxb-gate-synthetic-token-000000000000";
export const SLACK_APP = "xapp-1-ATEST-gate-synthetic-token-0000000";
export const SLACK_CHAT = "TTEST:DTEST";
export const SLACK_OWNER = "UOWNER";
export const SLACK_CHANNEL = channelKey({ kind: "slack-private", chat: SLACK_CHAT });
export const B_PLACE = petPlaceKey(B, SLACK_CHANNEL);
/** An event main delivered (B is the DM's only bot, so its default one: its place is the main conversation, no thread). */
export const SLACK_SEEN = "EvMain";
/** The Socket Mode URL Slack hands out: a host the plugin declares, sent to the fake by the overrides. */
export const slackSocketUrl = (index: number) => `wss://wss-primary.slack.com/link/?ticket=gate-ticket-${index}&app_id=ATEST`;

export const QUEUED_A = "queued before the start";
export const QUEUED_B = "queued for B before the start";

/** What the gate's spy saw of Telegram's activations: each one's ctx, and what core gave each channel it opened. */
export interface TelegramSpied { ctx: PluginContext; onMessage: ((message: InboundMessage) => Promise<string | void>)[] }

/**
 * The bundled plugins, Telegram's activations spied on (`spied`): each one's ctx, and what core handed its channels to
 * pass messages on (the host's wrapper, bound to that activation); Slack's ctx of each activation (`slack`). `more`:
 * bundled plugins added (fixtures).
 */
export function spiedBundled(more: BundledPlugin[] = []): { bundled: BundledPlugin[]; spied: TelegramSpied[]; slack: PluginContext[] } {
  const spied: TelegramSpied[] = [];
  const slack: PluginContext[] = [];
  const bundled = bundledPlugins().map((plugin): BundledPlugin => {
    const id = (plugin.manifest as { household: { id: string } }).household.id;
    if (id === "slack") {
      return { manifest: plugin.manifest, load: async () => { const module = await plugin.load() as HouseholdPlugin; return { ...module, activate: (ctx: PluginContext) => { slack.push(ctx); return module.activate!(ctx); } }; } };
    }
    if (id !== "telegram") return plugin;
    return {
      manifest: plugin.manifest,
      load: async () => {
        const module = await plugin.load() as HouseholdPlugin;
        return {
          ...module,
          activate: async (ctx: PluginContext) => {
            const contributions = await module.activate!(ctx) as Contributions;
            const generation: TelegramSpied = { ctx, onMessage: [] };
            spied.push(generation);
            const messenger = contributions.messenger!;
            const patched = new WeakSet<object>();
            const reconcile = messenger.reconcile.bind(messenger);
            return {
              ...contributions,
              messenger: {
                ...messenger,
                reconcile: (wanted: readonly PluginWantedChannel[], reserved: ReadonlySet<number>) => {
                  const opened = reconcile(wanted, reserved);
                  for (const result of opened.values()) {
                    const channel = (result as { channel?: { start(onMessage: (message: InboundMessage) => Promise<string | void>): void } }).channel;
                    if (!channel || patched.has(channel)) continue;
                    patched.add(channel);
                    const start = channel.start.bind(channel);
                    channel.start = (onMessage) => { generation.onMessage.push(onMessage); start(onMessage); };
                  }
                  return opened;
                },
              },
            };
          },
        };
      },
    };
  });
  return { bundled: [...bundled, ...more], spied, slack };
}

/** Rooms' bot's token (A's room there, `r1`), its id, and the owner's id on it. */
export const ROOMS_TOKEN = "room-token-aaaa-1111";
export const ROOMS_BOT = "1111";
export const ROOMS_OWNER = "u1";
/** Its group kind's room (`g1`), A's and B's (a bot of its own: one reader per bot), A the first: its default bot. */
export const ROOMS_GROUP_TOKEN = "room-token-bbbb-2222";
export const ROOMS_GROUP_BOT = "2222";
/**
 * Rooms (the fixture messenger, test/plugins/fixture-messenger.ts) as a bundled plugin over `platform`, with its group
 * kind; its platform knows the group's bot too.
 */
export const roomsBundled = (platform: RoomsPlatform): BundledPlugin => {
  platform.bots.set(ROOMS_GROUP_TOKEN, { id: ROOMS_GROUP_BOT, name: "@rooms_group_bot" });
  return { manifest: roomsManifest({ group: true }), load: async () => roomsPlugin(platform, { group: true }) };
};

export type MessengerGate = Awaited<ReturnType<typeof messengerGate>>;

/**
 * The seeded fixture, its daemon stopped; `start()` starts it over the fakes. `rooms`: A is in a room of Rooms as well
 * (a messenger plugin of another platform, its owner `u1`): its plugin must be among those `start` is given.
 */
export async function messengerGate(options: { rooms?: true } = {}) {
  const registry = new ChannelRegistry();
  const f = await householdFixture({ channels: registry, realTelegram: true });
  f.runtime.output = () => "READY";
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), translate: (payload) => (payload as { events?: AgentEvent[] }).events ?? [] });
  await f.config.addPet(FIXTURE.house, B, { title: "Other", agent: FAKE_HARNESS, key: "fake" });
  // The group of a second bot (A in it, the guest writing there) and B's Slack DM with its owner, as YAML (their kinds are
  // the plugins': known to the config once the daemon's host described them).
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  doc.setIn(["houses", FIXTURE.house, "channels", 0, "token"], TG_TOKEN);
  doc.addIn(["houses", FIXTURE.house, "channels"], doc.createNode({ kind: "telegram-group", token: TG_GROUP_TOKEN, chat: String(TG_GROUP), pets: [A] }));
  doc.addIn(["houses", FIXTURE.house, "channels"], doc.createNode({ kind: "slack-private", token: SLACK_BOT, appToken: SLACK_APP, chat: SLACK_CHAT, pets: [B] }));
  doc.setIn(["houses", FIXTURE.house, "people", "owners", "slack"], doc.createNode([`TTEST:${SLACK_OWNER}`]));
  if (options.rooms) {
    doc.addIn(["houses", FIXTURE.house, "channels"], doc.createNode({ kind: "rooms-chat", token: ROOMS_TOKEN, chat: "r1", pets: [A] }));
    doc.addIn(["houses", FIXTURE.house, "channels"], doc.createNode({ kind: "rooms-group", token: ROOMS_GROUP_TOKEN, chat: "g1", pets: [A, B], default: A }));
    doc.setIn(["houses", FIXTURE.house, "people", "owners", "rooms"], doc.createNode([ROOMS_OWNER]));
  }
  writeFileSync(f.paths.configFile, doc.toString());

  // What main left of Telegram's and Slack's own records (Household's key-value records, `telegram.*` and `slack.*`),
  // and of its own: B's last place on Slack, a message queued for B.
  f.read((store) => {
    store.set(`telegram.${TG_BOT}.offset`, String(TG_OFFSET));
    store.set(`telegram.${TG_BOT}.${TG_OWNER}.thread.${A_PLACE}`, String(A_THREAD));
    store.set(`telegram.${TG_BOT}.${TG_OWNER}.title.${A_PLACE}`, "🤖 Sibling");
    store.set(`telegram.${TG_BOT}.${TG_OWNER}.place.${A_THREAD}`, A_PLACE);
    store.set("slack.TTEST.BBOT.seen", JSON.stringify([SLACK_SEEN]));
    store.set(`chat.last-place.${FIXTURE.house}/${B}`, B_PLACE);
    store.add(FIXTURE.house, B, { origin: "cli", text: QUEUED_B });
  });

  const telegram = fakeTelegram(TG_TOKEN, TG_GROUP_TOKEN);
  const slack: FakeSlack = fakeSlack({ socketUrl: (_port, index) => slackSocketUrl(index) });
  // Telegram's updates main read and confirmed already (Telegram keeps them until the next offset says so).
  telegram.push({ message: { message_id: 1, chat: { id: TG_OWNER, type: "private" }, from: person(TG_OWNER), text: "read by main" } } as never);
  telegram.push({ message: { message_id: 2, chat: { id: TG_OWNER, type: "private" }, from: person(TG_OWNER), text: "read by main too" } } as never);
  /** Household's outbound overrides: Telegram's host to its fake, Slack's four to theirs. */
  const origins = new Map<string, OutboundOrigin>([...telegramOrigins(telegram.url), ...slackOrigins(slack.port)]);
  const fixtureStart = f.start;
  let nextMessage = 10;
  const g = Object.assign(f, {
    registry, telegram, slack, origins,
    database: fixtureDatabase(f.paths.stateDir),
    /** Starts the daemon over the fakes (an `outbound` in `extra` replaces theirs); waits for A, B and S's tokens (stopping it if they never come). */
    start: async (extra: Parameters<HouseholdFixture["start"]>[0] = {}) => {
      // No name resolves unless the caller's resolver says so: a misused override never reaches the real network.
      const daemon = await fixtureStart({ ...extra, outbound: { resolve: refuseEveryHost, ...(extra.outbound ?? { origins }) } });
      try {
        await waitFor(() => [A, B, S].every((pet) => f.gateway.policy.tokens.some((entry) => entry.pet === pet)), 10_000);
      } catch (error) {
        await daemon.stop();
        throw error;
      }
      return daemon;
    },
    /** Whether Telegram polls the fixture's bot, and Slack's socket is open, now. */
    polling: () => telegram.calls.some((call) => call.method === "getUpdates" && call.bot === TG_BOT),
    slackOpen: () => slack.sockets.some((socket) => socket.ws !== undefined && socket.ws.readyState === 1),
    /** The owner (or `from`) writes in A's private chat (in A's topic unless `thread` is null), its message's id. */
    ownerWrites: (text: string, options: { from?: number; thread?: number | null; extra?: Record<string, unknown> } = {}) => {
      const id = nextMessage++;
      const thread = options.thread === undefined ? A_THREAD : options.thread;
      telegram.push({ message: { message_id: id, chat: { id: TG_OWNER, type: "private" }, from: person(options.from ?? TG_OWNER), text, ...(thread === null ? {} : { message_thread_id: thread, is_topic_message: true }), ...options.extra } } as never);
      return id;
    },
    /** Someone writes in A's topic of the group (made at the start), its message's id. */
    groupWrites: (from: number, text: string) => {
      const id = nextMessage++;
      const topic = [...telegram.topics.keys()].find((key) => key.startsWith(`${TG_GROUP}/`));
      if (!topic) throw new Error("A's topic in the group is not made yet");
      const thread = Number(topic.split("/")[1]);
      telegram.push({ message: { message_id: id, chat: { id: TG_GROUP, type: "supergroup", is_forum: true }, from: person(from), text, message_thread_id: thread, is_topic_message: true } } as never, TG_GROUP_TOKEN);
      return id;
    },
    /** Whether A's topic in the group is made. */
    groupReady: () => [...telegram.topics.keys()].some((key) => key.startsWith(`${TG_GROUP}/`)),
    /** The owner (or `user`) writes in B's DM on Slack (its main conversation), as event `event`: the message's ts. */
    slackWrites: (event: string, text: string, options: { user?: string; extra?: Record<string, unknown> } = {}) => {
      const ts = `1700000${String(nextMessage++).padStart(3, "0")}.000001`;
      slack.send({ type: "events_api", envelope_id: `env-${event}`, accepts_response_payload: false, payload: { team_id: "TTEST", event_id: event, event: { type: "message", channel: "DTEST", user: options.user ?? SLACK_OWNER, ts, text, ...options.extra } } });
      return ts;
    },
    /** What went to `vm`'s agent (each `fake-send`), in order. */
    sentTo: (vm: string) => f.runtime.execs.filter((exec) => exec.startsWith(`${vm}: fake-send `)),
    /** The words `vm`'s agent was last given with `words` in them. */
    given: (vm: string, words: string) => f.runtime.execs.filter((exec) => exec.startsWith(`${vm}: fake-send `)).findLast((exec) => exec.includes(words)),
    /** What `pet`'s agent says it does (the agent API's `/events`, as the relay posts them). */
    events: async (pet: string, events: AgentEvent[]) => {
      const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
      const token = f.gateway.policy.tokens.find((entry) => entry.house === FIXTURE.house && entry.pet === pet);
      const headers = { "x-household-secret": secret, "x-household-house": FIXTURE.house, "x-household-pet": pet, ...(token?.placement === undefined ? {} : { "x-household-placement": token.placement }), ...(token ? { "x-household-generation": token.sha256 } : {}), "content-type": "application/json" };
      const answer = await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify({ events }) });
      if (!answer.ok) throw new Error(`events answered ${answer.status}`);
    },
    /** A tool call as `pet`: its answer's JSON, or the error's words. */
    call: async (pet: string, name: string, args: Record<string, unknown>) => {
      const answer = await f.mcp(pet, { method: "tools/call", params: { name, arguments: args } });
      if (answer.error) return { error: answer.error.message };
      const words = answer.result?.content?.[0]?.text ?? "";
      if (answer.result?.isError) return { error: words };
      try { return JSON.parse(words); } catch { return words; }
    },
    /**
     * `pet` takes what it was last given with `words` in it, as an agent does (the prompt accepted): its turn under way,
     * its place (where a reply goes) returned. `finish` ends the turn with `reply` said there.
     */
    take: async (pet: string, words: string) => {
      const vm = `household.${FIXTURE.house}.${pet}`;
      await waitFor(() => g.sentTo(vm).some((exec) => exec.includes(words)), DELIVERED_MS);
      const typed = g.sentTo(vm).findLast((exec) => exec.includes(words))!.slice(`${vm}: fake-send `.length);
      await g.events(pet, [{ kind: "prompt-accepted", text: typed, turn: words }]);
      return { typed, place: /"place":\{"id":"([^"]+)"/.exec(typed.slice(typed.lastIndexOf("<household-message")))?.[1] };
    },
    /** `pet` answers what it was last given with `words` in it, in its place, and ends the turn: what `reply` answered. */
    answer: async (pet: string, words: string, reply: string) => {
      const { place } = await g.take(pet, words);
      const said = await g.call(pet, "reply", { text: reply, ...(place ? { place } : {}) });
      await g.events(pet, [{ kind: "turn-finished", text: reply, turn: words }]);
      return said;
    },
    /** The trust the header of the latest message with `words` has, once it is kept (waits for it). */
    trustOf: async (words: string) => {
      await waitFor(() => header(g.database, words) !== undefined, DELIVERED_MS);
      return header(g.database, words)!.trust;
    },
    /** The header of the latest message with `words` (undefined: none kept yet). */
    header: (words: string) => header(g.database, words),
    /** The plugins as the API lists them: id → state (and why, when not working), and each one's outbound ledger. */
    plugins: async () => (((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string; outbound?: { dispatched: number; refused: number }; ports: number[] }[] }).plugins),
    status: async () => (await callControl<StatusReport>(f.paths.socket, "/status"))!,
    /** Why a channel of the workspace is not open, as the admin shows it (null: it is), by its kind. */
    problem: async (kind: string) => (((await f.api("GET", `/api/houses/${FIXTURE.house}`))!.body as { channels: { kind: string; problem: string | null }[] }).channels.find((channel) => channel.kind === kind))?.problem ?? null,
  });
  return g;
}

/** The gate's default resolver: no host resolves (a host the overrides do not send to a fake is never dialed). */
const refuseEveryHost = async (host: string): Promise<string[]> => { throw new Error(`the gate resolves no host (${host})`); };

/** A Telegram user. */
export const person = (id: number) => ({ id, is_bot: false, first_name: id === TG_OWNER ? "Oleg" : "Guest" });

/** Of the latest message with `words`: its sender's trust, whether it is relayed, and its whole header. */
function header(path: string, words: string): { trust?: string; relayed?: true; meta: unknown } | undefined {
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.query("SELECT meta FROM messages WHERE text LIKE ? ORDER BY id DESC LIMIT 1").all(`%${words}%`) as { meta: string | null }[];
    if (!rows[0]?.meta) return undefined;
    const meta = JSON.parse(rows[0].meta) as { from?: { trust?: string }; event?: { relayed?: true } };
    return { ...(meta.from?.trust ? { trust: meta.from.trust } : {}), ...(meta.event?.relayed ? { relayed: meta.event.relayed } : {}), meta };
  } finally { db.close(); }
}

/**
 * What the gate compares (p4-design.md §11, snapshots), on a connection of its own: household.yaml as written (its
 * plugins' section and the config version a first start stamps apart); Telegram's and Slack's key-value records; the messages kept (none lost) and those not
 * finished (the queue); the last places.
 */
export function messengerSnapshot(g: MessengerGate) {
  const doc = parseDocument(readFileSync(g.paths.configFile, "utf8"));
  doc.delete("plugins");
  doc.delete("version");
  const db = new Database(g.database, { readonly: true });
  try {
    const all = <T>(sql: string) => db.query(sql).all() as T[];
    return {
      config: doc.toString(),
      kv: Object.fromEntries(all<{ key: string; value: string }>("SELECT key, value FROM state WHERE key LIKE 'telegram.%' OR key LIKE 'slack.%' ORDER BY key").map(({ key, value }) => [key, value])),
      messages: all<{ id: number; pet: string; text: string }>("SELECT id, pet, text FROM messages ORDER BY id"),
      lastPlaces: Object.fromEntries(all<{ key: string; value: string }>("SELECT key, value FROM state WHERE key LIKE 'chat.last-place.%' ORDER BY key").map(({ key, value }) => [key, value])),
    };
  } finally { db.close(); }
}
