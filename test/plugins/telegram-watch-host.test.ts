import { afterEach, expect, test } from "bun:test";
import { BotReservations } from "../../src/app/bot-reservations";
import { ChatWatches } from "../../src/app/chat-watches";
import type { DialRequest, OutboundDialer } from "../../src/infra/outbound";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";
import { telegramHost } from "./telegram-kit";

/*
 * A list of a Telegram bot's groups through the plugin's host, the real `ctx.net` and core's `ChatWatches`, over the
 * fake Bot API: names resolved asynchronously (as a real lookup always is, no outbound override), the dialer forwarding
 * to the fake unless a test holds a request. What the list read is confirmed to Telegram before the plugin stops, and
 * its bot is handed on only once every request the plugin made of it has been let go by its transport, whatever the
 * order of the host's cleanup: a late answer to a dial the plugin's failure gave up on, and a body still open then.
 */

const TOKEN = `4242:${"C".repeat(35)}`;
const BOT = "telegram:4242";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** A request's JSON body, as the plugin sent it (none: {}). */
function params(request: DialRequest): { offset?: number; timeout?: number; limit?: number } {
  const body = request.body;
  if (!(body instanceof Uint8Array)) return {};
  try { return JSON.parse(new TextDecoder().decode(body)) as { offset?: number; timeout?: number }; } catch { return {}; }
}

/**
 * The plugin in its host over the fake Bot API, with one group message waiting; `confirm`: how its last confirmation
 * (getUpdates with timeout 0) is answered (undefined: as the fake answers it). Core's lists over the same bot lock.
 */
async function listing(options: { confirm?: (request: DialRequest, forward: () => Promise<Response>) => Promise<Response>; stopSettleMs?: number } = {}) {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.push({ message: { message_id: 1, date: 1, chat: { id: -1001, type: "supergroup", title: "Team" }, from: { id: 7, is_bot: false, first_name: "A" }, text: "hi" } } as never);
  const forward = (request: DialRequest) => {
    const headers = new Headers(request.headers);
    headers.delete("host");
    return fetch(`${api.url}${request.path}`, { method: request.method, headers, body: request.body as BodyInit | null, signal: request.signal });
  };
  const dialer: OutboundDialer = {
    fetch: (_target, request) => (options.confirm && request.path.endsWith("/getUpdates") && params(request).timeout === 0 ? options.confirm(request, () => forward(request)) : forward(request)),
    socket: () => { throw new Error("no sockets here"); },
  };
  const reservations = new BotReservations(20);
  const tg = await telegramHost(api.url, { reservations, outbound: { origins: new Map(), resolve: async () => { await Bun.sleep(20); return ["149.154.167.220"]; }, ownAddresses: () => [], dialer } });
  stops.push(() => tg.stop());
  const watches = new ChatWatches({ reservations, live: () => undefined, taken: () => [], owners: () => [], ...(options.stopSettleMs === undefined ? {} : { stopSettleMs: options.stopSettleMs }) });
  stops.push(() => watches.stopAll());
  const watcher = tg.host.chatWatchers().get("telegram-plain-group") ?? [...tg.host.chatWatchers().values()][0]!;
  const id = await watches.start("work", { token: TOKEN, bot: BOT, platform: "telegram", watcher });
  await waitFor(() => watches.status("work", id).chats.length > 0, 10_000);
  /** Whether a channel could take the bot now (it waits `ms` for it). */
  const free = async (ms = 100) => {
    const release = await reservations.hold(BOT, { kind: "channel", words: () => "workspace work's channel" }, AbortSignal.timeout(ms)).catch(() => undefined);
    release?.();
    return release !== undefined;
  };
  return { api, tg, watches, id, free };
}

/** Whether `free` says yes within `ms` (asked again and again). */
async function freeWithin(free: () => Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) if (await free()) return true;
  return false;
}

const confirmations = (api: ReturnType<typeof fakeTelegram>) => (api.sent("getUpdates") as { offset?: number; timeout?: number }[]).filter((read) => read.timeout === 0);

test("a stop right after a list: its last read is confirmed to Telegram before the plugin stops, though the name resolves late (review M1)", async () => {
  const { api, tg, watches } = await listing();
  // As the daemon stops: the lists, then the plugins.
  await watches.stopAll();
  await tg.host.stopAll();
  expect(confirmations(api)).toEqual([expect.objectContaining({ offset: 2, timeout: 0 })]);
}, 30_000);

test("a form's close under way as the stop begins: the stop still waits for that list's last confirmation (review r2, 1a)", async () => {
  const { api, tg, watches, id } = await listing();
  const closing = watches.stop("work", id); // not awaited: the stop begins while it closes
  await watches.stopAll();
  await tg.host.stopAll();
  await closing;
  expect(confirmations(api)).toEqual([expect.objectContaining({ offset: 2, timeout: 0 })]);
}, 30_000);

test("a list waiting for its bot as the stop begins never starts reading it (review r2, 1b)", async () => {
  const OTHER = `4343:${"D".repeat(35)}`;
  const api = fakeTelegram(OTHER);
  stops.push(api.stop);
  const reservations = new BotReservations(20);
  const tg = await telegramHost(api.url, { reservations });
  stops.push(() => tg.stop());
  const watches = new ChatWatches({ reservations, live: () => undefined, taken: () => [], owners: () => [] });
  stops.push(() => watches.stopAll());
  // A setup's wait holds the bot; the list asks for it, and waits for the setup to let go.
  const stopped = Promise.withResolvers<void>();
  const letGo = await reservations.take("telegram:4343", { kind: "setup", stop: () => stopped.resolve() });
  const watcher = tg.host.chatWatchers().get("telegram-plain-group")!;
  const starting = watches.start("work", { token: OTHER, bot: "telegram:4343", platform: "telegram", watcher }).then(() => "started", (error: Error) => error.message);
  await stopped.promise; // the list is waiting for the bot now
  const stopping = watches.stopAll();
  letGo(); // the bot comes free during the stop
  expect(await starting).toBe("Household is stopping: ask for the list again once it has started");
  await stopping;
  await Bun.sleep(100);
  expect(api.sent("getUpdates")).toEqual([]); // nothing read, nothing left to confirm
  expect(reservations.holderOf("telegram:4343")).toBeUndefined();
}, 30_000);

test("a stop whose last confirmation is never let go waits for it only its short bound", async () => {
  const { tg, watches } = await listing({ confirm: () => new Promise<Response>(() => {}), stopSettleMs: 500 });
  const started = Date.now();
  await watches.stopAll();
  const waited = Date.now() - started;
  expect(waited).toBeGreaterThanOrEqual(450);
  expect(waited).toBeLessThan(5_000);
  await tg.host.stopAll();
}, 30_000);

test("a late answer to the last confirmation, after the plugin failed: the bot goes only once that answer's body has been let go (review M2)", async () => {
  const head = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const asked = { dialed: 0, cancels: 0 };
  const { tg, watches, id, free } = await listing({
    confirm: async () => {
      asked.dialed++;
      await head.promise; // its abort ignored
      return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}), cancel: () => { asked.cancels++; return cancelled.promise; } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await watches.stop("work", id); // the form closed: the confirmation goes out in the background
  await waitFor(() => asked.dialed === 1, 10_000);
  await tg.host.reconcile({ telegram: { enabled: "not a switch" } }); // the plugin fails, its generation finished
  head.resolve(); // its answer comes now, though its dial was given up
  await waitFor(() => asked.cancels === 1, 5_000);
  expect(await free()).toBe(false); // held: the late answer's body is still being let go
  cancelled.resolve();
  expect(await freeWithin(free, 10_000)).toBe(true);
}, 30_000);

test("a body still open as the plugin fails: the bot goes only once its cancellation is done, whatever order the host's cleanup runs in", async () => {
  const cancelled = Promise.withResolvers<void>();
  const asked = { dialed: 0, cancels: 0 };
  const { tg, watches, id, free } = await listing({
    confirm: async () => {
      asked.dialed++;
      return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}), cancel: () => { asked.cancels++; return cancelled.promise; } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await watches.stop("work", id);
  await waitFor(() => asked.dialed === 1, 10_000);
  await Bun.sleep(50); // its head came; its body never does
  await tg.host.reconcile({ telegram: { enabled: "not a switch" } });
  await waitFor(() => asked.cancels === 1, 5_000);
  expect(await free()).toBe(false);
  cancelled.resolve();
  expect(await freeWithin(free, 10_000)).toBe(true);
}, 30_000);

test("a lock the plugin holds (its setup's wait) with a body still open as it fails: the bot goes only once the body's cancellation is done (review m1: the host's cleanup order)", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const cancelled = Promise.withResolvers<void>();
  const asked = { dialed: 0, cancels: 0 };
  const dialer: OutboundDialer = {
    // The setup's first read: its head comes, its body never does, its cancellation is slow.
    fetch: async (_target, request) => {
      if (!request.path.endsWith("/getUpdates")) throw new Error(`unexpected ${request.path}`);
      asked.dialed++;
      return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}), cancel: () => { asked.cancels++; return cancelled.promise; } }), { status: 200, headers: { "content-type": "application/json" } });
    },
    socket: () => { throw new Error("no sockets here"); },
  };
  const reservations = new BotReservations(20);
  const tg = await telegramHost(api.url, { reservations, outbound: { origins: new Map(), resolve: async () => { await Bun.sleep(5); return ["149.154.167.220"]; }, ownAddresses: () => [], dialer } });
  stops.push(() => tg.stop());
  const setup = tg.host.messengerSetup("telegram");
  if (typeof setup !== "object" || !setup.watch) throw new Error("no setup");
  const stop = new AbortController();
  const watching = setup.watch(TOKEN, { kind: "telegram-dm", group: false, signal: stop.signal, timeoutMs: 60_000, onContact: () => {}, onGroup: () => {} }).catch(() => undefined);
  await waitFor(() => asked.dialed === 1 && reservations.holderOf(BOT)?.kind === "setup", 10_000);
  await Bun.sleep(50);
  await tg.host.reconcile({ telegram: { enabled: "not a switch" } });
  await watching;
  await waitFor(() => asked.cancels === 1, 5_000);
  await Bun.sleep(100);
  expect(reservations.holderOf(BOT)?.kind).toBe("setup"); // held: the body is still being let go
  cancelled.resolve();
  await waitFor(() => reservations.holderOf(BOT) === undefined, 10_000);
}, 30_000);
