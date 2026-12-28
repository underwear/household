import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { parseDocument } from "yaml";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { houseInboxSchema, type HouseInbox } from "../../src/core/house-inboxes";
import type { InboxSourceContribution, PluginContext, PluginInboxes } from "../../src/core/plugin";
import { pinnedDialer, type OutboundDialer, type PinnedTarget } from "../../src/infra/outbound";
import type { Resolve } from "../../src/infra/public-resolve";
import type { InboxScheduler } from "../../src/plugins/inbox/scheduler";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";
import { telegramOrigins } from "../plugins/telegram-kit";
import type { AgentEvent } from "../../src/core/agent-events";
import { FAKE_HARNESS, FIXTURE, FIXTURE_CHANNEL, fakeHarness, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";
import { bundledBut, freePort } from "./plugins-gate-fixture";
import { A, B, C, W1, W2, p5Gate, type P5Gate } from "./plugins-gate-p5-fixture";

/*
 * The step-5 gate's seed (p5-design.md §9), the part P5.12b's rows need (inboxes, the Telegram inbox source, owner
 * requests and previews), on P5.12a's (plugins-gate-p5-fixture.ts: workspace W1 with bots A and B, A's sideworker S,
 * scouts; workspace W2 with bot C; Scheduled tasks on the gate's clock). Added here:
 * - B placed in the fixture's Telegram chat beside A (an inbox posts there and reaches its subscribers in it);
 * - W1's inboxes, written into household.yaml as an owner's hand edit would (classified by Household as it applies them):
 *   - `feed`, an RSS feed on a fixture server at `127.0.0.1:<free port>` (class `loopback`), a token in its URL's query,
 *     subscribers A and B, B quiet;
 *   - `health`, a health check of `nas.lan` (the gate's resolver: `192.168.1.20`, class `local`, pinned), an
 *     Authorization header its credential; the gate's dialer reaches that address on a fixture server;
 *   - `updates`, a Telegram bot's updates (`telegram-bot`) over a fake Bot API (Telegram's host overridden), A subscribed;
 *   - `mail`, an IMAP mailbox (paused: its reads are plugin Mail's since P5.9a, over `ctx.process`, and P5.12c's rows), A subscribed;
 * - this machine's addresses as the gate says them (loopback, a LAN address, a VM bridge and its subnet), never the
 *   host's; a resolver that answers from the gate's table only (never the network); a dialer that records every dial
 *   (the "dial spy") and reaches the pinned local address on its fixture server;
 * - Inboxes as Household ships it (its manifest, its module), its loop ticked by the row on a clock of its own
 *   (`activateWith`, src/plugins/inbox/daemon.ts: no timer of each second) and wrapped so a row sees every value
 *   Household hands it (its consumer's `ctx.inbox`, its kv, and each source a provider of its is called with), and can
 *   park its check between a post and the deliveries that follow it (`InboxHooks`);
 * - the VM side of a preview's dial (`msb exec … CONNECT <port>`), faked: it answers one HTTP response naming the port.
 */

export const RSS_TOKEN = "rT8kQ2vXb9LmZ4wPq7Nc";
export const HEALTH_SECRET = "Bearer health-header-secret-9f3a";
export const INBOX_TOKEN = "555:gateInboxBotTokenAbCdEf0123456789";
export const IMAP_PASSWORD = "imap-password-W9xK2mQ7";
/** This machine, as the gate says it: loopback, its LAN address, a VM bridge with its subnet. */
export const OWN = ["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.1.5", "192.168.64.1", "192.168.64.1/24"];
/** Where the health check's name points (a LAN address: class `local`, pinned at save). */
export const NAS = "192.168.1.20";
/** What every name the gate knows resolves to (changed by rows); anything else does not resolve. */
export const DNS = (): Record<string, string[]> => ({ "nas.lan": [NAS], "feeds.example.com": ["93.184.215.14"], "alerts.example.com": ["93.184.215.15"], "tail.example.ts.net": ["100.101.102.103"], "mail.example.com": ["93.184.215.16"] });

/** An entry of the gate's feed. */
export interface Entry { id: string; title: string; text: string; at: number }

/**
 * The gate's RSS feeds on 127.0.0.1: `entries` the one at `/feed.xml` as served now, `feeds` each path's (another
 * workspace's feed at `/w2.xml`, say); every request kept (`requests`: path and query).
 */
function feedServer() {
  const feeds = new Map<string, Entry[]>([["/feed.xml", []]]);
  const entries = feeds.get("/feed.xml")!;
  const requests: string[] = [];
  let status = 200;
  let park: Promise<void> | undefined;
  const xml = (served: Entry[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Gate feed</title><link>https://feed.example.org/</link>${served.map((entry) => `<item><guid>${entry.id}</guid><title>${entry.title}</title><description>${entry.text}</description><pubDate>${new Date(entry.at).toUTCString()}</pubDate></item>`).join("")}</channel></rss>`;
  const server: Bun.Server<undefined> = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request): Promise<Response> {
      const url = new URL(request.url);
      requests.push(`${url.pathname}${url.search}`);
      if (park) await park;
      if (url.pathname === "/redirect") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${server.port}/feed.xml` } });
      const served = feeds.get(url.pathname);
      if (!served) return new Response("no such feed", { status: 404 });
      return new Response(status === 200 ? xml(served) : "no", { status, headers: { "content-type": "application/rss+xml" } });
    },
  });
  let at = Date.parse("2027-01-01T00:00:00Z");
  const published = (into: Entry[], made: { id: string; title: string; text?: string; at?: number }[]) => { for (const each of made) into.push({ text: `About ${each.title}.`, ...each, at: each.at ?? (at += 60_000) }); };
  return {
    port: server.port!, entries, feeds, requests,
    /** The feed answers `code` from now on. */
    status: (code: number) => { status = code; },
    /** Requests wait until the promise settles (undefined: they answer at once). */
    park: (until: Promise<void> | undefined) => { park = until; },
    /** Entries published now at `/feed.xml`, in order (each a minute after the last, unless it says when). */
    add: (...made: { id: string; title: string; text?: string; at?: number }[]) => published(entries, made),
    /** Entries published now at `path`. */
    addTo: (path: string, ...made: { id: string; title: string; text?: string; at?: number }[]) => published(feeds.get(path) ?? feeds.set(path, []).get(path)!, made),
    stop: () => server.stop(true),
  };
}

/** The gate's health check's server: what it answers, every request kept with its headers. */
function healthServer() {
  const requests: { path: string; authorization: string | null; host: string | null }[] = [];
  let status = 200;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      requests.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), host: request.headers.get("host") });
      return new Response(status === 200 ? "ok" : "down", { status });
    },
  });
  return { port: server.port!, requests, status: (code: number) => { status = code; }, stop: () => server.stop(true) };
}

/** One activation of Inboxes, as a row sees it. */
export interface InboxActivation {
  ctx: PluginContext;
  scheduler?: InboxScheduler;
  tick?: () => void;
}

/** What a row sees of Inboxes' activations, kept across them (as module state would be). */
export interface InboxHooks {
  activations: InboxActivation[];
  /** Every value Household handed its consumer side (`ctx.inbox` answers and checks, its kv's reads), as JSON. */
  given: string[];
  /** Every argument Household called its providers with, and what they answered (their own reads: raw), as JSON. */
  providerGiven: string[];
  /** Each source a provider of its was called with: its provider's kind, the source's kind. */
  providerCalls: { provider: string; kind: string }[];
  /** Each check object Household handed it, its keys (sorted, joined): what a check carries. */
  checkKeys: string[];
  /** What a call across the consumer's or a provider's boundary failed with (its words), in order. */
  failures: string[];
  /** Run after each post through `ctx.inbox.post` has returned, before the check goes on (a check parked before its deliveries), with what was posted. */
  afterPost?: (ctx: PluginContext, posted: { house: string; name: string; item: Parameters<PluginInboxes["post"]>[2]; options: Parameters<PluginInboxes["post"]>[3] }) => void | Promise<void>;
  /** What each delivery through `ctx.inbox.deliver` gave or threw (in order). */
  delivered: { bot: string; outcome: string }[];
  /** Checks under way (their promises), so a row can wait for them. */
  checks: Set<Promise<unknown>>;
}

const record = (hooks: InboxHooks, value: unknown, into: string[] = hooks.given) => { try { into.push(JSON.stringify(value) ?? "undefined"); } catch { into.push(String(value)); } return value; };
/** `work`'s answer, recorded (into `into`); its failure's words recorded too, then thrown on. */
async function recorded<T>(hooks: InboxHooks, work: () => Promise<T>, into: string[] = hooks.given): Promise<T> {
  try { return record(hooks, await work(), into) as T; } catch (error) { hooks.failures.push(error instanceof Error ? error.message : String(error)); throw error; }
}

/** Household's `ctx.inbox`, every answer recorded (`InboxHooks.given`), its posts and deliveries seen. */
function spiedInbox(inbox: PluginInboxes, hooks: InboxHooks, ctx: () => PluginContext): PluginInboxes {
  return {
    houses: () => record(hooks, inbox.houses()) as string[],
    list: (house) => record(hooks, inbox.list(house)) as ReturnType<PluginInboxes["list"]>,
    audience: (house, name) => record(hooks, inbox.audience(house, name)) as string[],
    poll: (house, name, cursor, signal) => recorded(hooks, () => inbox.poll(house, name, cursor, signal)),
    lease: (house, name, signal, waiting) => inbox.lease(house, name, signal, waiting),
    check: (house, name, work) => {
      // The check object as Household gave it, whole (every field it carries, whatever it is), and its keys.
      const running = inbox.check(house, name, (check) => { record(hooks, check); hooks.checkKeys.push(Object.keys(check).sort().join(",")); return work(check); });
      hooks.checks.add(running);
      void running.then(() => hooks.checks.delete(running), () => hooks.checks.delete(running));
      return running;
    },
    save: (house, name, generation, state) => inbox.save(house, name, generation, state),
    post: async (house, name, item, options) => {
      await inbox.post(house, name, item, options);
      await hooks.afterPost?.(ctx(), { house, name, item, options });
    },
    deliver: (house, name, bot, item, receivedAt, options) => {
      try {
        inbox.deliver(house, name, bot, item, receivedAt, options);
        hooks.delivered.push({ bot, outcome: "delivered" });
      } catch (error) {
        hooks.delivered.push({ bot, outcome: (error as Error).message });
        throw error;
      }
    },
  };
}

/** Inboxes as Household ships it (manifest, module), on `clock`, seen through `hooks`. */
export function clockedInbox(clock: { skew: number }, hooks: InboxHooks): BundledPlugin {
  const own = bundledPlugins().find((plugin) => (plugin.manifest as { household: { id: string } }).household.id === "inbox")!;
  return {
    ...own,
    load: async () => {
      const module = await import("../../src/plugins/inbox/daemon.ts");
      return {
        migrations: module.migrations,
        describe: module.describe,
        activate: (given: PluginContext) => {
          const activation: InboxActivation = { ctx: given };
          hooks.activations.push(activation);
          const kv = given.kv!;
          const spied: PluginContext = {
            ...given,
            inbox: spiedInbox(given.inbox!, hooks, () => given),
            kv: { ...kv, get: (key) => record(hooks, kv.get(key)) as string | undefined, list: (prefix) => record(hooks, kv.list(prefix)) as ReturnType<typeof kv.list> },
          };
          const made = module.activateWith(spied, {
            now: () => Date.now() + clock.skew,
            every: (tick) => { activation.tick = tick; },
            started: (scheduler) => { activation.scheduler = scheduler; },
          });
          // Every argument its providers are called with (the signal apart), recorded as given; what they answer or fail with too.
          const sources = (made.inboxSources ?? []).map((provider): InboxSourceContribution => ({
            ...provider,
            poll: (source, cursor, initial, signal, name, scope) => {
              record(hooks, { source, cursor, initial, name, scope }, hooks.providerGiven);
              hooks.providerCalls.push({ provider: provider.kind, kind: String((source as { kind?: unknown }).kind) });
              return recorded(hooks, () => provider.poll(source, cursor, initial, signal, name, scope), hooks.providerGiven);
            },
            ...(provider.test ? { test: (source: unknown, signal: AbortSignal, name?: string) => {
              record(hooks, { source, name }, hooks.providerGiven);
              hooks.providerCalls.push({ provider: provider.kind, kind: String((source as { kind?: unknown }).kind) });
              return recorded(hooks, () => provider.test!(source, signal, name), hooks.providerGiven);
            } } : {}),
          }));
          return { ...made, inboxSources: sources };
        },
      };
    },
  };
}

/** What a row does inside each call of an HTTP previews tool, before the call goes on (a call parked). */
export interface PreviewHooks { during?: (name: string) => void | Promise<void>; /** Each activation's ctx as Household gave it. */ activations?: PluginContext[] }

/** HTTP previews as Household ships it (manifest, module, skill), each tool call going through `hooks.during` first. */
export function spiedPreview(hooks: PreviewHooks): BundledPlugin {
  const own = bundledPlugins().find((plugin) => (plugin.manifest as { household: { id: string } }).household.id === "preview")!;
  return {
    ...own,
    load: async () => {
      const module = await import("../../src/plugins/preview/daemon.ts");
      return {
        describe: module.describe,
        activate: (given: PluginContext) => {
          (hooks.activations ??= []).push(given);
          const made = module.activate(given);
          const tools = made.tools!;
          return { ...made, tools: { tools: () => tools.tools().map((tool) => ({ ...tool, call: async (caller: Parameters<typeof tool.call>[0], args: Record<string, unknown>) => { await hooks.during?.(tool.name); return tool.call(caller, args); } })) } };
        },
      };
    },
  };
}

/**
 * The gate's dialer: every dial recorded (`dials`: address, port, the host it is for); the pinned local address of the
 * health check reached on its fixture server; loopback dialed as Household dials it (a fixture server's, the fake Bot
 * API's through Telegram's overridden host); any other address never dialed (an error, as an unreachable host's).
 */
function spyDialer(routes: Map<string, number>) {
  const dials: { address: string; port: number; host: string; path: string }[] = [];
  let real = pinnedDialer();
  // Never the network: loopback as it is (the fixture servers, the fake Bot API), a routed address on its fixture server,
  // anything else refused here, as an unreachable host would be.
  const routed = (target: PinnedTarget): PinnedTarget => {
    const port = routes.get(target.address);
    if (port !== undefined) return { ...target, address: "127.0.0.1", port };
    if (target.address === "127.0.0.1" || target.address === "::1" || target.address === "0:0:0:0:0:0:0:1") return target;
    throw new Error(`the gate's dialer reaches no network (${target.address})`);
  };
  const dialer: OutboundDialer = {
    fetch: async (target, request) => { dials.push({ address: target.address, port: target.port, host: target.serverName, path: request.path }); return real.fetch(routed(target), request); },
    socket: (target, path, protocols) => { dials.push({ address: target.address, port: target.port, host: target.serverName, path }); return real.socket(routed(target), path, protocols); },
  };
  /** Trusts the test CA `ca` from now on (a TLS fixture's), as the production dialer trusts the system's roots. */
  const trust = (ca: string) => { real = pinnedDialer({ ca }); };
  return { dials, dialer, trust };
}

/**
 * The VM's side of a preview's dial (`msb exec … python3 -c CONNECT <port>`), faked: it says it connected, then answers
 * whatever it is sent with one HTTP response naming the port it was asked for. Each dial kept in `dialed` (`vm:port`).
 */
export function fakePreviewDial(g: P5Gate, dialed: string[]) {
  Object.assign(g.runtime, {
    spawnStream: (args: string[]) => {
      const child = new EventEmitter() as ChildProcessWithoutNullStreams;
      const stdout = new PassThrough(), stdin = new PassThrough();
      const port = args.at(-1)!;
      dialed.push(`${args[5]}:${port}`);
      Object.assign(child, { stdout, stdin, stderr: new PassThrough(), kill: () => { stdout.end(); child.emit("exit", 0); return true; } });
      stdin.once("data", () => { stdout.write(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${8 + port.length}\r\nconnection: close\r\n\r\napp on ${port}\n`); });
      setTimeout(() => stdout.write(Buffer.from([0])), 1);
      return child;
    },
  });
}

/** An inbox of W1 as household.yaml holds it. */
const inboxOf = (raw: Record<string, unknown>): HouseInbox => houseInboxSchema.parse(raw);

/** The seed's inboxes (their URLs and ports filled in once the fixture servers listen). */
export function seededInboxes(feedPort: number) {
  return {
    feed: inboxOf({ name: "feed", title: "Gate feed", channel: FIXTURE.chat, pets: [A, B], quiet: [B], intervalSeconds: 60, initial: "new", source: { kind: "rss", url: `http://127.0.0.1:${feedPort}/feed.xml?token=${RSS_TOKEN}` } }),
    health: inboxOf({ name: "health", title: "NAS health", channel: FIXTURE.chat, pets: [A], intervalSeconds: 60, initial: "new", source: { kind: "health", url: "http://nas.lan:8080/health", headers: { Authorization: HEALTH_SECRET } } }),
    updates: inboxOf({ name: "updates", title: "Bot updates", channel: FIXTURE.chat, pets: [A], intervalSeconds: 3600, initial: "new", source: { kind: "telegram-bot", token: INBOX_TOKEN } }),
    mail: inboxOf({ name: "mail", title: "Mailbox", channel: FIXTURE.chat, pets: [A], enabled: false, intervalSeconds: 300, initial: "new", source: { kind: "imap", host: "mail.example.com", port: 993, username: "owner@example.com", password: IMAP_PASSWORD } }),
  };
}

export interface InboxMessage { id: number; house: string; pet: string; status: string; ref: string; text: string; meta: string | null }

/** What a row does to A's harness's next look at whether it is idle: parks it until `answer` settles (`parkIdle`). */
export interface IdleHooks { next?: Promise<boolean>; reached: boolean }

/**
 * P5.12a's seed with P5.12b's (above), its daemon stopped: `start()` starts it with the gate's inboxes, resolver and
 * dialer. `dispose` is told how to stop each fixture server the moment it is made (a setup that fails after it leaks none).
 */
export async function p5InboxGate(dispose: (stop: () => void) => void) {
  const g = await p5Gate();
  const feed = feedServer();
  dispose(feed.stop);
  const health = healthServer();
  dispose(health.stop);
  const telegram = fakeTelegram(FIXTURE.token, INBOX_TOKEN);
  dispose(telegram.stop);
  const table = DNS();
  const asked: string[] = [];
  const resolve: Resolve = async (host) => {
    asked.push(host);
    const answer = table[host];
    if (!answer) throw new Error(`queryA ENOTFOUND ${host}`);
    return answer;
  };
  const routes = new Map([[NAS, health.port]]);
  const { dials, dialer, trust } = spyDialer(routes);
  const own = [...OWN];
  const outbound = { origins: telegramOrigins(telegram.url), resolve, dialer, ownAddresses: () => own };
  const clock = { skew: 0 };
  const hooks: InboxHooks = { activations: [], given: [], providerGiven: [], providerCalls: [], delivered: [], checks: new Set(), checkKeys: [], failures: [] };
  const inbox = () => clockedInbox(clock, hooks);
  const previewHooks: PreviewHooks = {};
  // The fixture harness's look at whether a bot is idle, parked once when a row says so (`parkIdle`).
  const idle: IdleHooks = { reached: false };
  const harness = g.agents.get(FAKE_HARNESS)!;
  const ownIdle = harness.isIdle!;
  harness.isIdle = async (exec) => {
    const parked = idle.next;
    if (parked === undefined) return ownIdle(exec);
    idle.next = undefined;
    idle.reached = true;
    return parked;
  };
  // B beside A in the fixture's Telegram chat (a thread each): the chat the inboxes post to.
  const doc = parseDocument(readFileSync(g.paths.configFile, "utf8"));
  const channels = doc.getIn(["houses", W1, "channels"]) as { items: { get(key: string): unknown; set(key: string, value: unknown): void }[] };
  const chat = channels.items.find((each) => String(each.get("chat")) === FIXTURE.chat && String(each.get("kind")).startsWith("telegram"));
  if (!chat) throw new Error(`no Telegram chat in household.yaml: ${doc.toString()}`);
  chat.set("pets", doc.createNode([A, B]));
  chat.set("default", A);
  writeFileSync(g.paths.configFile, doc.toString());
  const inboxes = seededInboxes(feed.port);
  for (const each of Object.values(inboxes)) await g.config.putInbox(W1, each, true);
  const preview: string[] = [];
  fakePreviewDial(g, preview);

  const startP5 = g.start;
  const ig = Object.assign(g, {
    feed, health, telegram, dns: table, asked, dials, trust, routes, own, outbound, inboxClock: clock, inboxHooks: hooks, previewHooks, inboxes, previewDials: preview, idleLook: idle,
    /**
     * Parks the harness's next look at whether a bot is idle (a flush of an inbox event asks it after picking the
     * event): resolves with the release, which answers `idle`.
     */
    parkIdle: () => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      idle.reached = false;
      idle.next = promise;
      return resolve;
    },
    /** Inboxes on its own clock (`clockedInbox`), for a start's bundled list. */
    inbox,
    /** The bundled plugins, Scheduled tasks and Inboxes on the gate's clocks, HTTP previews spied on. */
    bundled: () => [...bundledBut("cron", "inbox", "preview"), g.cron(), inbox(), spiedPreview(previewHooks)],
    /** Starts the daemon with the gate's outbound (resolver, dialer, this machine's addresses, Telegram's fake). */
    start: (extra: Parameters<P5Gate["start"]>[0] = {}) => startP5({ outbound, ...extra }),
    /** The last activation of Inboxes as Household gave it. */
    inboxCtx: () => hooks.activations.at(-1)!.ctx,
    /**
     * One run of Inboxes' loop, as its interval would run it (through the plugin's own timers), its clock moved on by
     * `ms` first; resolves once every check it started has settled.
     */
    inboxTick: async (ms = 0) => {
      clock.skew += ms;
      const activation = hooks.activations.at(-1);
      if (!activation?.tick) throw new Error("Inboxes' loop has not started");
      const tick = activation.tick;
      await new Promise<void>((resolve, reject) => {
        try { activation.ctx.timers.timeout(() => { try { tick(); resolve(); } catch (error) { reject(error); } }, 0); } catch (error) { reject(error); }
      });
      await ig.checksSettled();
    },
    /** Waits for every check of Inboxes under way to settle. */
    checksSettled: async () => { while (hooks.checks.size) await Promise.allSettled([...hooks.checks]); },
    /** The owner's "Check now" of inbox `name` (core's path): its answer's status and body. */
    checkNow: async (name: string, house = W1) => (await g.api("POST", `/api/houses/${house}/inboxes/${name}/poll`))!,
    /** The inboxes as the owner's API lists them (W1's). */
    inboxList: async (house = W1) => (await g.api("GET", `/api/houses/${house}/inboxes`))!.body as { inbox: { name: string; enabled: boolean; pets: string[]; quiet: string[] }; status: Record<string, unknown> & { off?: string; unavailable?: string; error?: string }; destination?: Record<string, unknown> }[],
    /** The inbox events queued for bots (messages of origin `inbox`), oldest first. */
    inboxMessages: (pet?: string, house: string = W1) => g.query<InboxMessage>(`SELECT id, house, pet, status, ref, text, meta FROM messages WHERE origin = 'inbox' AND house = ?${pet ? " AND pet = ?" : ""} ORDER BY id`, house, ...(pet ? [pet] : [])),
    /** The inbox's polling state as Household keeps it. */
    inboxState: (name: string, house = W1) => {
      const raw = g.query<{ value: string }>("SELECT value FROM state WHERE key = ?", `house.inboxes.v1.${house}/${name}`)[0]?.value;
      return raw === undefined ? undefined : JSON.parse(raw) as { fingerprint: string; initialized: boolean; failures: number; lastSuccess?: string; seen: string[]; pending: { item: { id: string; title: string }; pets: string[]; delivered: string[] }[]; cursor?: string; error?: string };
    },
    /** The journal's rows of W1 (or `house`): each event's inbox, title and text, and its audience. */
    journalRows: (house = W1) => g.query<{ inbox: string; title: string; text: string; pets: string | null }>("SELECT e.inbox AS inbox, e.title AS title, e.text AS text, (SELECT group_concat(pet) FROM inbox_event_pets p WHERE p.event = e.id) AS pets FROM inbox_events e WHERE e.house = ? ORDER BY e.id", house),
    /** Posts in the fixture's Telegram chat (the fake channel's calls) with `words`. */
    posted: (words: string) => (g.channel?.calls ?? []).filter((call) => call.includes(words)),
    /** A free port on loopback. */
    freePort,
    /**
     * Workspace W2 with inboxes on, a bot of A's name beside C in a Telegram chat of its own (chat `2`), and an inbox
     * `news` reading the feed's `/w2.xml`, subscribers that A and C: written before a start.
     */
    addW2Inbox: async () => {
      feed.addTo("/w2.xml");
      await g.config.setHouseFeatures(W2, { features: { inboxes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
      await g.config.addPet(W2, A, { title: "Sibling of W2", agent: FAKE_HARNESS, key: "fake" });
      // Its owner and chat written as YAML (the chat's kind is the Telegram plugin's: known to the config once it runs).
      const edit = parseDocument(readFileSync(g.paths.configFile, "utf8"));
      edit.setIn(["houses", W2, "people", "owners", "telegram"], edit.createNode(["2"]));
      edit.setIn(["houses", W2, "channels"], edit.createNode([{ kind: "telegram-private", chat: "2", token: "888:token-of-the-w2-bot", pets: [A, C], default: A }]));
      edit.setIn(["houses", W2, "inboxes"], edit.createNode([inboxOf({ name: "news", title: "W2 news", channel: "2", pets: [A, C], intervalSeconds: 60, initial: "new", source: { kind: "rss", url: `http://127.0.0.1:${feed.port}/w2.xml` } })]));
      writeFileSync(g.paths.configFile, edit.toString());
    },
  });
  return ig;
}
export type P5InboxGate = Awaited<ReturnType<typeof p5InboxGate>>;

/**
 * The database v0.24.0's own daemon left (its consumer, chat and RSS reader; generated once at the v0.24.0 tag, the
 * generator in the P5.12b handoff): workspace `work` with bots sibling and other; inbox `feed`, an RSS feed at
 * `http://feeds.example.com/feed.xml`, subscribers sibling and other, `initial: latest`; its first check brought "Old one"
 * and "Old two": "Old one" posted into chat `1` (its chat record kept), queued for sibling, not delivered to other (a hand
 * edit had taken other out of the chat), "Old two" pending; both in v0.24.0's journal, with their audience.
 */
export const V024_SEED = join(import.meta.dir, "..", "fixtures", "inbox-upgrade", "v0.24.0-gate.db");
/** The entries the v0.24.0 feed served, as it served them (their ids and dates make the items' ids and the cursor). */
export const V024_ENTRIES = [{ id: "old-1", title: "Old one", at: Date.parse("2027-01-01T00:01:00Z") }, { id: "old-2", title: "Old two", at: Date.parse("2027-01-01T00:02:00Z") }];
/** The inbox as v0.24.0 had it (its fingerprint is of this source). */
export const V024_FEED = { name: "feed", title: "Gate feed", channel: FIXTURE.chat, pets: [FIXTURE.bot, B], intervalSeconds: 60, initial: "latest", source: { kind: "rss", url: "http://feeds.example.com/feed.xml" } };

/**
 * A daemon fixture over v0.24.0's database (`V024_SEED`, copied: this version's first open migrates the copy), the feed
 * as v0.24.0 read it served by a fixture server behind `feeds.example.com` (the gate's resolver and dialer), other placed
 * in the chat again, Inboxes on its own clock. Nothing started.
 */
export async function v024InboxGate(dispose: (stop: () => void) => void) {
  const f = await householdFixture({ database: V024_SEED });
  const feed = feedServer();
  dispose(feed.stop);
  feed.add(...V024_ENTRIES);
  const table: Record<string, string[]> = { "feeds.example.com": ["93.184.215.14"] };
  const resolve: Resolve = async (host) => { const answer = table[host]; if (!answer) throw new Error(`queryA ENOTFOUND ${host}`); return answer; };
  const { dials, dialer } = spyDialer(new Map([["93.184.215.14", feed.port]]));
  const outbound = { origins: telegramOrigins("http://127.0.0.1:1"), resolve, dialer, ownAddresses: () => [...OWN] };
  const clock = { skew: 0 };
  const hooks: InboxHooks = { activations: [], given: [], providerGiven: [], providerCalls: [], delivered: [], checks: new Set(), checkKeys: [], failures: [] };
  await f.config.addPet(FIXTURE.house, B, { title: "Other", agent: FAKE_HARNESS, key: "fake" });
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  const chat = (doc.getIn(["houses", FIXTURE.house, "channels"]) as { items: { get(key: string): unknown; set(key: string, value: unknown): void }[] }).items.find((each) => String(each.get("chat")) === FIXTURE.chat)!;
  chat.set("pets", doc.createNode([FIXTURE.bot, B]));
  chat.set("default", FIXTURE.bot);
  writeFileSync(f.paths.configFile, doc.toString());
  await f.config.putInbox(FIXTURE.house, inboxOf(V024_FEED), true);
  f.runtime.output = () => "READY";
  // Its harness says what its agent does as the row tells it, and that it is idle (an inbox event goes to an idle bot).
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), translate: (payload) => (payload as { events?: AgentEvent[] }).events ?? [], isIdle: async () => true });
  // What reached an agent: a `fake-send` into a VM that was there (the runtime records every attempt, one into a VM not
  // made yet included, which the mailbox then retries).
  const sends: { vm: string; text: string }[] = [];
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, ...rest) => {
    const result = await exec(container, command, ...rest);
    if (result.ok && command[0] === "fake-send") sends.push({ vm: container, text: command[1]! });
    return result;
  };
  const typed = (pet: string) => sends.filter((each) => each.vm === `household.${FIXTURE.house}.${pet}`).map((each) => each.text);
  const finished = new Map<string, number>();
  const events = async (pet: string, list: unknown[]) => {
    const secret = readFileSync(`${f.paths.gatewaySecretsDir}/household-agent-api`, "utf8");
    const token = f.gateway.policy.tokens.find((entry) => entry.house === FIXTURE.house && entry.pet === pet)!;
    const headers = { "x-household-secret": secret, "x-household-house": FIXTURE.house, "x-household-pet": pet, ...(token.placement === undefined ? {} : { "x-household-placement": token.placement }), "x-household-generation": token.sha256, "content-type": "application/json" };
    const answer = await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify({ events: list }) });
    if (!answer.ok) throw new Error(`events answered ${answer.status}`);
  };
  const startFixture = f.start;
  const query = <T>(sql: string, ...params: unknown[]): T[] => { const db = new Database(fixtureDatabase(f.paths.stateDir), { readonly: true }); try { return db.query(sql).all(...(params as never[])) as T[]; } finally { db.close(); } };
  const feedState = () => { const raw = query<{ value: string }>("SELECT value FROM state WHERE key = 'house.inboxes.v1.work/feed'")[0]?.value; return raw === undefined ? undefined : JSON.parse(raw) as { fingerprint: string; cursor?: string; seen: string[]; pending: unknown[]; nextCheck: number }; };
  const v = Object.assign(f, {
    feed, dials, outbound, inboxHooks: hooks, inboxClock: clock,
    start: (extra: Parameters<HouseholdFixture["start"]>[0] = {}) => startFixture({ outbound, plugins: { bundled: [...bundledBut("inbox"), clockedInbox(clock, hooks)] }, ...extra }),
    inboxTick: async (ms = 0) => {
      clock.skew += ms;
      const activation = hooks.activations.at(-1)!;
      await new Promise<void>((done, fail) => { try { activation.ctx.timers.timeout(() => { try { activation.tick!(); done(); } catch (error) { fail(error); } }, 0); } catch (error) { fail(error); } });
      while (hooks.checks.size) await Promise.allSettled([...hooks.checks]);
    },
    /** What was typed into `pet`'s VM, in order. */
    typed,
    /** `pet`'s agent says what it does (agent events, as the relay posts them). */
    eventsAs: (pet: string, list: AgentEvent[]) => events(pet, list),
    /** The feed inbox's state as kept (none: not kept). */
    feedState,
    /** Moves Inboxes' clock to the feed's saved due time (a seed made at another time is due at once all the same). */
    dueNow: () => { const due = feedState()?.nextCheck ?? 0; clock.skew = Math.max(clock.skew, due - Date.now() + 1_000); },
    /** Each call of its RSS provider (its arguments) and each answer, in order, as recorded. */
    providerCalls: () => hooks.providerGiven.map((each) => JSON.parse(each) as { source?: { kind: string }; cursor?: string; items?: { id: string; title: string }[] }).filter((each) => each.source?.kind === "rss"),
    providerAnswers: () => hooks.providerGiven.map((each) => JSON.parse(each) as { source?: unknown; items?: { id: string; title: string }[]; cursor?: string }).filter((each) => each.source === undefined && Array.isArray(each.items)),
    /** How many things typed into `pet`'s VM carry `words`. */
    given: (pet: string, words: string) => typed(pet).filter((text) => text.includes(words)).length,
    /**
     * `pet` takes each turn typed to it and ends it, as they come (agent events, as the relay posts them), until every
     * one of `words` has been typed to it; resolves to how many typed texts carry each.
     */
    answerUntil: async (pet: string, words: readonly string[], ms = 20_000) => {
      for (const deadline = Date.now() + ms; ;) {
        const all = typed(pet);
        for (let index = finished.get(pet) ?? 0; index < all.length; index++) {
          await events(pet, [{ kind: "prompt-accepted", text: all[index]!, turn: `t${index}` }]);
          await events(pet, [{ kind: "turn-finished", text: "Done.", turn: `t${index}` }]);
          finished.set(pet, index + 1);
        }
        if (words.every((word) => all.some((text) => text.includes(word)))) return Object.fromEntries(words.map((word) => [word, typed(pet).filter((text) => text.includes(word)).length]));
        if (Date.now() > deadline) throw new Error(`${pet} was never given ${words.filter((word) => !all.some((text) => text.includes(word))).join(", ")}`);
        await Bun.sleep(25);
      }
    },
    /** A tool call as `pet`: its answer's JSON; an error fails the row. */
    callOk: async (pet: string, name: string, args: Record<string, unknown> = {}) => {
      const answer = await f.mcp(pet, { method: "tools/call", params: { name, arguments: args } });
      if (answer.error || answer.result?.isError) throw new Error(`${name} as ${pet}: ${JSON.stringify(answer.error ?? answer.result)}`);
      return JSON.parse(answer.result.content[0].text) as Record<string, unknown>;
    },
    query,
  });
  return v;
}

/** Waits for `check` to hold, as the gate's other waits do (`waitFor`), a little longer: a check of an inbox goes through the daemon. */
export const until = (check: () => boolean, ms = 15_000) => waitFor(check, ms);

export { FIXTURE_CHANNEL };
