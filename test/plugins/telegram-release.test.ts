import { afterEach, expect, test } from "bun:test";
import { BotReservations } from "../../src/app/bot-reservations";
import type { TelegramRuntime } from "../../src/plugins/telegram/runtime.ts";
import { TelegramBot } from "../../src/plugins/telegram/bot.ts";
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

async function polling(lagMs: number, releaseCapMs: number) {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.slow("getUpdates", 3_000);
  const reservations = new BotReservations(50);
  const { runtime, active } = slowFetch(api.url, reservations, lagMs);
  const bot = new TelegramBot({ name: "workspace work", token: TOKEN, runtime, pollSeconds: 1, releaseCapMs });
  const chat = { take: async () => {} };
  bot.add(1, chat);
  bot.listen(chat);
  await waitFor(() => reservations.holderOf(KEY)?.kind === "channel" && active.now === 1, 3_000);
  return { bot, chat, reservations, active };
}

test("a live poller stopped mid-poll lets its bot go once the cancelled request settled: the next reader waits for it, never beside it (tg-release review M1 a)", async () => {
  const { bot, chat, reservations, active } = await polling(300, 60_000);
  const started = Date.now();
  await bot.leave(chat);
  expect(Date.now() - started).toBeLessThan(100); // stopping waits on no slow cancellation
  // The inbox taking the bot over: granted only once the cancelled poll has been let go by its transport.
  const release = await reservations.hold(KEY, { kind: "inbox", words: () => "workspace work's inbox updates" }, AbortSignal.timeout(5_000));
  const granted = Date.now();
  expect(active.settled.length).toBe(1);
  expect(granted).toBeGreaterThanOrEqual(active.settled[0]!);
  expect(granted - started).toBeGreaterThanOrEqual(250);
  expect(active.peak).toBe(1);
  release!();
});

test("a live poller whose cancelled request is never let go keeps its bot only until the cap: then the next reader gets it (tg-release review M1 b)", async () => {
  const { bot, chat, reservations, active } = await polling(Number.POSITIVE_INFINITY, 400);
  const started = Date.now();
  await bot.leave(chat);
  expect(Date.now() - started).toBeLessThan(100);
  // Not before the cap (no 409 for the next reader), and at it.
  await Bun.sleep(250);
  expect(reservations.holderOf(KEY)?.kind).toBe("channel");
  const release = await reservations.hold(KEY, { kind: "inbox", words: () => "workspace work's inbox updates" }, AbortSignal.timeout(5_000));
  const granted = Date.now() - started;
  expect(granted).toBeGreaterThanOrEqual(380);
  expect(granted).toBeLessThan(1_500);
  expect(active.settled).toEqual([]); // still never let go: the cap, not the request, freed the bot
  release!();
});

test("the setup's wait stopped while its request is never let go: it ends at once, and its bot goes at the cap, not before (tg-release review, round 3)", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.slow("getUpdates", 3_000);
  const reservations = new BotReservations(50);
  const { runtime, active } = slowFetch(api.url, reservations, Number.POSITIVE_INFINITY);
  const setup = telegramSetup(runtime, { releaseCapMs: 400 });
  const stop = new AbortController();
  const watching = setup.watch!(TOKEN, { kind: "telegram-dm", group: false, signal: stop.signal, timeoutMs: 60_000, onContact: () => {}, onGroup: () => {} });
  await waitFor(() => reservations.holderOf(KEY)?.kind === "setup" && active.now === 1, 3_000);
  const started = Date.now();
  stop.abort();
  await watching.catch(() => undefined);
  expect(Date.now() - started).toBeLessThan(100);
  await Bun.sleep(250);
  expect(reservations.holderOf(KEY)?.kind).toBe("setup");
  const release = await reservations.hold(KEY, { kind: "channel", words: () => "workspace work's channel DM" }, AbortSignal.timeout(5_000));
  const granted = Date.now() - started;
  expect(granted).toBeGreaterThanOrEqual(380);
  expect(granted).toBeLessThan(1_500);
  release!();
});
