import { afterEach, expect, test } from "bun:test";
import { BotReservations } from "../../src/app/bot-reservations";
import type { TelegramRuntime } from "../../src/plugins/telegram/runtime.ts";
import { TelegramBot } from "../../src/plugins/telegram/bot.ts";
import { watchChats } from "../../src/plugins/telegram/chats.ts";
import { telegramSetup } from "../../src/plugins/telegram/setup.ts";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";
import { testRuntime } from "./telegram-kit";

/*
 * A live Telegram poller stopped while its getUpdates is on the way (its bot moving to another reader, the plugin on):
 * its bot's lock goes once that request has been let go by its transport, so the next reader never reads beside it;
 * and, should the transport never let it go, at the cap (the same bound a finishing run has), so no bot is stranded.
 * Stopping it never waits on either (no reload does).
 */

const TOKEN = `4242:${"C".repeat(35)}`;
const KEY = "telegram:4242";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/**
 * The runtime's `ctx.net.fetch` over the fake Bot API, its cancellation slow by `lagMs` (`Infinity`: a transport that
 * never lets a cancelled request go). It counts each bot's getUpdates under way, and the most at once.
 */
function slowFetch(api: string, reservations: BotReservations, lagMs: number) {
  const base = testRuntime(api, { reservations });
  const active = { now: 0, peak: 0, settled: [] as number[] };
  const fetch: TelegramRuntime["fetch"] = async (url, init) => {
    const polling = String(url).endsWith("/getUpdates");
    if (polling) { active.now++; active.peak = Math.max(active.peak, active.now); }
    const own = new AbortController();
    init?.signal?.addEventListener("abort", () => { if (Number.isFinite(lagMs)) setTimeout(() => own.abort(), lagMs); }, { once: true });
    try {
      return await base.fetch(url, { ...init, signal: own.signal });
    } finally {
      if (polling) { active.now--; active.settled.push(Date.now()); }
    }
  };
  return { runtime: { ...base, fetch }, active };
}

/** How long the fake Bot API keeps a poll waiting: far past every cap and lag here, so only a cancellation settles one. */
const ANSWER_MS = 60_000;

async function polling(lagMs: number, releaseCapMs: number) {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.slow("getUpdates", ANSWER_MS);
  const reservations = new BotReservations(50);
  const { runtime, active } = slowFetch(api.url, reservations, lagMs);
  const bot = new TelegramBot({ name: "workspace work", token: TOKEN, runtime, pollSeconds: 1, releaseCapMs });
  const chat = { take: async () => {} };
  bot.add(1, chat);
  bot.listen(chat);
  await waitFor(() => reservations.holderOf(KEY)?.kind === "channel" && active.now === 1, 10_000);
  return { bot, chat, reservations, active };
}

/*
 * Timing, load-proof: what must not wait is checked by order (stopping is over before the slow cancellation or the cap
 * could have let the request or the bot go), what must wait by lower bounds no load can break (a timer never fires
 * early), and every upper bound is generous (a busy CI machine) yet still short of what it tells apart.
 */

test("a live poller stopped mid-poll lets its bot go once the cancelled request settled: the next reader waits for it, never beside it (tg-release review M1 a)", async () => {
  const LAG = 2_000;
  const { bot, chat, reservations, active } = await polling(LAG, 60_000);
  const started = Date.now();
  await bot.leave(chat);
  // Stopped before its cancelled poll was let go: stopping waits on no slow cancellation.
  expect(active.settled).toEqual([]);
  expect(reservations.holderOf(KEY)?.kind).toBe("channel");
  // The inbox taking the bot over: granted only once the cancelled poll has been let go by its transport.
  const release = await reservations.hold(KEY, { kind: "inbox", words: () => "workspace work's inbox updates" }, AbortSignal.timeout(30_000));
  const granted = Date.now();
  expect(active.settled.length).toBe(1);
  expect(granted).toBeGreaterThanOrEqual(active.settled[0]!);
  expect(granted - started).toBeGreaterThanOrEqual(LAG - 50);
  // Its settling, not the cap (a minute), let it go.
  expect(granted - started).toBeLessThan(30_000);
  expect(active.peak).toBe(1);
  release!();
}, 60_000);

test("a live poller whose cancelled request is never let go keeps its bot only until the cap: then the next reader gets it (tg-release review M1 b)", async () => {
  const CAP = 2_000;
  const { bot, chat, reservations, active } = await polling(Number.POSITIVE_INFINITY, CAP);
  const started = Date.now();
  await bot.leave(chat);
  expect(reservations.holderOf(KEY)?.kind).toBe("channel"); // stopping is over before the cap
  const release = await reservations.hold(KEY, { kind: "inbox", words: () => "workspace work's inbox updates" }, AbortSignal.timeout(30_000));
  const granted = Date.now() - started;
  // Not before the cap (no 409 for the next reader), and by it: its request still never let go (the fake answers only
  // after a minute), so the cap, not the request, freed the bot.
  expect(granted).toBeGreaterThanOrEqual(CAP - 50);
  expect(granted).toBeLessThan(ANSWER_MS / 2);
  expect(active.settled).toEqual([]);
  release!();
}, 60_000);

test("the setup's wait stopped while its request is never let go: it ends at once, and its bot goes at the cap, not before (tg-release review, round 3)", async () => {
  const CAP = 2_000;
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.slow("getUpdates", ANSWER_MS);
  const reservations = new BotReservations(50);
  const { runtime, active } = slowFetch(api.url, reservations, Number.POSITIVE_INFINITY);
  const setup = telegramSetup(runtime, { releaseCapMs: CAP });
  const stop = new AbortController();
  const watching = setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: stop.signal, timeoutMs: 60_000, onContact: () => {}, onGroup: () => {} });
  await waitFor(() => reservations.holderOf(KEY)?.kind === "setup" && active.now === 1, 10_000);
  const started = Date.now();
  stop.abort();
  await watching.catch(() => undefined);
  expect(reservations.holderOf(KEY)?.kind).toBe("setup"); // it ended before the cap: never waited on
  const release = await reservations.hold(KEY, { kind: "channel", words: () => "workspace work's channel DM" }, AbortSignal.timeout(30_000));
  const granted = Date.now() - started;
  expect(granted).toBeGreaterThanOrEqual(CAP - 50);
  expect(granted).toBeLessThan(ANSWER_MS / 2);
  expect(active.settled).toEqual([]);
  release!();
}, 60_000);

/**
 * A list of a bot's groups stopped once it read something: its last read is confirmed to Telegram once more (a getUpdates
 * with the offset), and `confirm` holds that confirmation's answer halfway (its head come, its body not: a transport that
 * ignores its abort and its time): `gate` resolving lets the body come, never: it is never let go.
 */
async function listing(releaseCapMs: number) {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.push({ message: { message_id: 1, date: 1, chat: { id: -1001, type: "supergroup", title: "Team" }, from: { id: 7, is_bot: false, first_name: "A" }, text: "hi" } } as never);
  const base = testRuntime(api.url);
  const gate = Promise.withResolvers<void>();
  const confirm = { started: 0, settled: 0 };
  const fetch: TelegramRuntime["fetch"] = async (url, init) => {
    const params = typeof init?.body === "string" ? JSON.parse(init.body) as { offset?: number; timeout?: number } : {};
    if (!String(url).endsWith("/getUpdates") || params.timeout !== 0) return base.fetch(url, init);
    confirm.started++;
    // Its head at once, its body only once `gate` resolves: its abort and its time ignored.
    const answer = await base.fetch(url, { ...init, signal: undefined });
    const bytes = new Uint8Array(await answer.arrayBuffer());
    const body = new ReadableStream<Uint8Array>({ async pull(controller) { await gate.promise; controller.enqueue(bytes); controller.close(); confirm.settled++; } });
    return new Response(body, { status: answer.status, headers: answer.headers });
  };
  const stop = new AbortController();
  const chats: unknown[][] = [];
  let settling: Promise<unknown> | undefined;
  const watching = watchChats({ ...base, fetch }, TOKEN, { signal: stop.signal, timeoutMs: 60_000, maxUpdates: 100, seen: (seen) => chats.push(seen), settled: (given) => { settling = given; }, releaseCapMs });
  await waitFor(() => chats.length > 0, 10_000);
  return { api, gate, confirm, stop, watching, settling: () => settling };
}

test("a list of a bot's groups stopped while its last confirmation hangs ends at once; its bot goes once the confirmation settled (tg-release review, round 3 follow-up)", async () => {
  const { api, gate, confirm, stop, watching, settling } = await listing(60_000);
  stop.abort();
  // Over before the confirmation could answer: the form's close and a stop wait on none of it.
  expect(await Promise.race([watching, Bun.sleep(3_000).then(() => "still waiting")])).toBe("stopped");
  await waitFor(() => confirm.started === 1, 5_000);
  expect(confirm.settled).toBe(0);
  let released = false;
  void settling()!.then(() => { released = true; });
  await Bun.sleep(200);
  expect(released).toBe(false); // the bot is still held for the confirmation on its way
  gate.resolve();
  await waitFor(() => released, 10_000);
  expect(confirm.settled).toBe(1);
  // It was sent: what the list read is confirmed to Telegram, so a channel made afterwards never gets it.
  expect(api.sent("getUpdates").at(-1)).toMatchObject({ offset: 2, timeout: 0 });
}, 30_000);

test("a list of a bot's groups whose last confirmation is never let go keeps its bot only until the cap, counted from its end", async () => {
  const CAP = 1_500;
  const { gate, confirm, stop, watching, settling } = await listing(CAP);
  const started = Date.now();
  stop.abort();
  expect(await Promise.race([watching, Bun.sleep(3_000).then(() => "still waiting")])).toBe("stopped");
  await settling();
  const released = Date.now() - started;
  expect(released).toBeGreaterThanOrEqual(CAP - 50);
  expect(released).toBeLessThan(CAP + 20_000);
  expect(confirm.settled).toBe(0); // the cap, not the confirmation, let it go
  gate.resolve();
}, 30_000);
