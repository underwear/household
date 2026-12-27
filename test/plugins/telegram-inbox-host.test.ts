import { afterEach, expect, test } from "bun:test";
import { BotReservations } from "../../src/app/bot-reservations";
import type { BundledPlugin } from "../../src/app/plugins";
import type { House } from "../../src/core/household";
import { houseInboxSchema, type HouseInbox } from "../../src/core/house-inboxes";
import type { Contributions, PluginContext } from "../../src/core/plugin";
import type { OutboundDialer } from "../../src/infra/outbound";
import telegramManifest from "../../src/plugins/telegram/package.json" with { type: "json" };
import { fakeTelegram } from "../fake-telegram";
import { tempDir, waitFor } from "../helpers";
import { join } from "node:path";
import { BOT_UPDATES_SOURCE } from "../../src/core/inbox-kinds/telegram";
import { createTelegramBotReader } from "../fixtures/inbox-pollers-p56/telegram";
import type { SourceProvider } from "../../src/app/inbox-seam";
import { inboxHostKit } from "./inbox-host-kit";

/*
 * The Telegram plugin's inbox source in a plugin host beside plugin Inboxes, over core's `HouseInboxes` (P5.7): its
 * `lease` takes the bot's one lock through `ctx.messenger.holdBot`, as an inbox's reader in core's words, so an inbox
 * and a channel on one bot never read it at once; the lock is the activation's (Telegram off lets it go at its drain's
 * end, on again asks anew); a lease takes its own inbox's bot and nothing else; P5.6's guarantees hold through it (a
 * read only within a check, stopped by a source change); and the inboxes' plugin never receives the bot's token.
 */

const TOKEN = `4242:${"Q".repeat(30)}`;
const BOT = "telegram:4242";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

const updates = houseInboxSchema.parse({ name: "updates", title: "Updates", channel: "1", pets: ["alice"], intervalSeconds: 60, initial: "latest", source: { kind: "telegram-bot", token: TOKEN } });
const mail = houseInboxSchema.parse({ name: "mail", title: "Mail", channel: "1", pets: ["alice"], intervalSeconds: 60, initial: "latest", source: { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: "imap-password-77" } });
const work = (inboxes: HouseInbox[]): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes });

function setup(options: { inboxes?: HouseInbox[]; reservations?: BotReservations; plugin?: BundledPlugin; spy?: (value: unknown) => void; inFlight?: number; dialer?: OutboundDialer } = {}) {
  const api = fakeTelegram(`1:${"D".repeat(30)}`, TOKEN);
  stops.push(api.stop);
  const reservations = options.reservations ?? new BotReservations(50);
  const mailReads: string[] = [];
  const kit = inboxHostKit({
    houses: [work(options.inboxes ?? [updates])],
    // Core's own kind (a mailbox): read by a stand-in.
    poll: async (source) => { mailReads.push(source.kind); return { items: [{ id: `m${mailReads.length}`, title: "Mail", text: "hello" }] }; },
    telegram: { api: api.url, reservations, ...(options.plugin ? { plugin: options.plugin } : {}), ...(options.dialer ? { dialer: options.dialer } : {}) },
    ...(options.spy ? { spy: options.spy } : {}),
    ...(options.inFlight ? { timeouts: { inFlight: options.inFlight } } : {}),
  });
  return { api, kit, reservations, mailReads };
}

/**
 * A dialer below `ctx.net.fetch` whose cancellation is slow: told to stop, a request goes on `lagMs` more before its
 * transport lets it go (as a connection slow to close). It counts the `getUpdates` under way for each bot, and the most
 * at once, and when each one's transport let it go.
 */
function slowCancelDialer(lagMs: number) {
  const active = new Map<string, number>();
  const peak = new Map<string, number>();
  const settled: number[] = [];
  const dialer: OutboundDialer = {
    fetch: async (target, request) => {
      const bot = /^\/bot(\d+):[^/]*\/getUpdates/.exec(request.path)?.[1];
      if (bot) { active.set(bot, (active.get(bot) ?? 0) + 1); peak.set(bot, Math.max(peak.get(bot) ?? 0, active.get(bot)!)); }
      const own = new AbortController();
      request.signal.addEventListener("abort", () => { setTimeout(() => own.abort(), lagMs); }, { once: true });
      try {
        return await fetch(`${target.scheme}://${target.address}:${target.port}${request.path}`, { method: request.method, headers: request.headers, signal: own.signal });
      } finally {
        if (bot) { active.set(bot, active.get(bot)! - 1); settled.push(Date.now()); }
      }
    },
    socket: () => { throw new Error("no sockets here"); },
  };
  return { dialer, active: (bot: string) => active.get(bot) ?? 0, peak: (bot: string) => peak.get(bot) ?? 0, settled };
}

/** The inbox's lock held, its letting go handed back to core through the plugin host (a few turns after it is taken). */
const leased = async (reservations: BotReservations) => { await waitFor(() => reservations.holderOf(BOT)?.kind === "inbox", 10_000); await Bun.sleep(30); };

const viewOf = (kit: ReturnType<typeof setup>["kit"], name: string) => kit.inboxes.list("work").find((each) => each.inbox.name === name)!;

test("lock vs channel: the inbox holds its bot through the Telegram plugin, as an inbox in core's words; a channel waits for it, a reader for a while is refused, and it reads only under the lock", async () => {
  const { kit, reservations, api } = setup();
  await kit.start();
  expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "active"], ["telegram", "active"]]);
  await leased(reservations);
  const holder = reservations.holderOf(BOT)!;
  expect(holder.kind).toBe("inbox");
  expect((holder as { words(): string }).words()).toBe("workspace work's inbox updates");
  // A setup's watch is refused; a channel on the bot waits, told who reads it.
  await expect(reservations.take(BOT, { kind: "setup", stop: () => {} })).rejects.toThrow("workspace work's inbox updates reads this bot");
  const channel = new AbortController();
  let told: string | undefined;
  const waiting = reservations.hold(BOT, { kind: "channel", words: () => "workspace work's channel DM" }, channel.signal, (who) => { told = who; });
  await waitFor(() => told !== undefined, 2_000);
  expect(told).toBe("workspace work's inbox updates");
  // A check reads under that lock, through the plugin's reader on the fake Bot API.
  api.push({ message: { message_id: 1, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "A" }, date: 1794225600, text: "hi" } } as never, TOKEN);
  await kit.tick(3600_000);
  await waitFor(() => kit.posted.length === 1, 2_000);
  expect(kit.posted[0]!.item.title).toBe("message · chat 9");
  // The inbox gone (a reload): its lock goes once its read settled, and the channel reads.
  kit.setHouses([work([])]);
  const release = await waiting;
  expect(typeof release).toBe("function");
  expect(reservations.holderOf(BOT)?.kind).toBe("channel");
  release!();
});

test("lock vs channel, the other way round: a channel holds the bot; the inbox waits (said, a check refused, nothing read) and reads once the channel let go", async () => {
  const reservations = new BotReservations(50);
  const channel = await reservations.hold(BOT, { kind: "channel", words: () => "workspace work's channel DM" }, new AbortController().signal);
  const { kit, api } = setup({ reservations });
  await kit.start();
  await waitFor(() => JSON.stringify(viewOf(kit, "updates").status).includes("waiting for workspace work's channel DM to stop reading this bot"), 2_000);
  const before = api.calls.filter((call) => call.bot === "4242").length;
  await expect(kit.inboxes.run("work", "updates")).rejects.toThrow("waiting for workspace work's channel DM to stop reading this bot");
  await kit.tick(3600_000);
  expect(api.calls.filter((call) => call.bot === "4242").length).toBe(before); // never read beside the channel
  channel!();
  await leased(reservations);
  await kit.tick(3600_000);
  await waitFor(() => api.calls.some((call) => call.bot === "4242" && call.method === "getUpdates"), 2_000);
});

test("leases per activation: Telegram off lets the inbox's lock go at its drain's end, its inbox unavailable with words and the others checked; on again, a lock of the new activation", async () => {
  const { kit, reservations, mailReads } = setup({ inboxes: [updates, mail] });
  await kit.start();
  await waitFor(() => reservations.holderOf(BOT)?.kind === "inbox", 2_000);
  const first = reservations.holderOf(BOT);
  await kit.setPlugin("telegram", false);
  expect(kit.host.list().find((each) => each.id === "telegram")?.state).toBe("disabled");
  await waitFor(() => reservations.holderOf(BOT) === undefined, 2_000);
  expect(viewOf(kit, "updates").status).toMatchObject({ unavailable: expect.stringContaining("it needs plugin Telegram, which is off (Settings → Plugins, or `house plugin enable telegram`); its settings and events are kept") });
  await expect(kit.inboxes.run("work", "updates")).rejects.toThrow("unavailable now");
  // The other inbox is checked as ever.
  await kit.tick(3600_000);
  await waitFor(() => mailReads.length === 1, 2_000);
  expect(kit.posted.map((each) => each.inbox)).toEqual(["mail"]);
  await kit.setPlugin("telegram", true);
  await waitFor(() => reservations.holderOf(BOT)?.kind === "inbox", 2_000);
  expect(reservations.holderOf(BOT)).not.toBe(first);
});

test("a lease waiting for its bot holds no disable up: Telegram turned off at once, the wait let go, the channel's lock untouched", async () => {
  const reservations = new BotReservations(50);
  const channel = await reservations.hold(BOT, { kind: "channel", words: () => "workspace work's channel DM" }, new AbortController().signal);
  // Its drain may take 20 s: a disable that waited on the lease would take that long, whatever the machine's load.
  const { kit } = setup({ reservations, inFlight: 20_000 });
  await kit.start();
  await waitFor(() => JSON.stringify(viewOf(kit, "updates").status).includes("waiting for workspace work's channel DM"), 10_000);
  const started = Date.now();
  await kit.setPlugin("telegram", false);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(kit.host.list().find((each) => each.id === "telegram")?.state).toBe("disabled");
  expect(reservations.holderOf(BOT)?.kind).toBe("channel");
  channel!();
  await Bun.sleep(50);
  expect(reservations.holderOf(BOT)).toBeUndefined(); // the wait was let go: nothing takes the bot for the inbox
}, 30_000);

test("a lease takes its own inbox's bot alone: another bot from it, or its bot once the lease's call settled, is refused; outside a lease no inbox's bot is held for good", async () => {
  const outcomes: string[] = [];
  const captured: { ctx?: PluginContext } = {};
  const plugin: BundledPlugin = {
    manifest: telegramManifest,
    load: async () => {
      const module = await import("../../src/plugins/telegram/daemon.ts");
      return {
        describe: module.describe,
        activate: (ctx: PluginContext): Contributions => {
          captured.ctx = ctx;
          const given = module.activate(ctx);
          const real = given.inboxSources![0]!;
          return { ...given, inboxSources: [{ ...real, lease: (source, signal, waiting) => {
            const word = (promise: Promise<unknown>) => promise.then(() => "held", (error: Error) => error.message);
            // Another bot of Telegram's: refused from a lease.
            void word(ctx.messenger!.holdBot("9999", { words: () => "x" }, signal)).then((outcome) => outcomes.push(`other: ${outcome}`));
            // Its own bot, after its call settled (a timer): refused.
            setTimeout(() => { void word(ctx.messenger!.holdBot("4242", { words: () => "x" }, signal)).then((outcome) => outcomes.push(`late: ${outcome}`)); }, 30);
            return real.lease!(source, signal, waiting);
          } }] };
        },
      };
    },
  };
  const { kit, reservations } = setup({ plugin });
  await kit.start();
  await waitFor(() => outcomes.length === 2, 2_000);
  expect(outcomes.sort()).toEqual(["late: an inbox's lease takes its bot while its call runs", "other: an inbox's lease holds the bot its inbox reads, and no other"]);
  expect(reservations.holderOf(BOT)?.kind).toBe("inbox");
  // Outside any lease, the inbox's bot is no channel's of the plugin: never held for good under its name.
  await expect(captured.ctx!.messenger!.holdBot("4242", { words: () => "x" }, new AbortController().signal)).rejects.toThrow("only for a channel the plugin was asked to open");
});

test("P5.6 through the Telegram provider: a poll only within its check, stopped when the inbox's token changes; nothing of it delivered or kept", async () => {
  const { kit, api, reservations } = setup();
  await kit.start();
  await waitFor(() => kit.ctx !== undefined, 2_000);
  await leased(reservations);
  // Outside a check, the consumer reads nothing.
  await expect(kit.ctx!.inbox!.poll("work", "updates", undefined, AbortSignal.timeout(2000))).rejects.toThrow("within its check");
  // A check under way when the owner gives the inbox another token: its read is stopped, nothing posted, nothing kept.
  api.slow("getUpdates", 400, "4242");
  api.push({ message: { message_id: 1, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "A" }, date: 1794225600, text: "hi" } } as never, TOKEN);
  await kit.tick(3600_000);
  await waitFor(() => api.calls.some((call) => call.method === "getUpdates" && call.bot === "4242"), 2_000);
  kit.setHouses([work([{ ...updates, source: { kind: "telegram-bot", token: `4343:${"R".repeat(30)}` } }])]);
  await Bun.sleep(600);
  expect(kit.posted).toEqual([]);
  // What the stopped read brought is nowhere: no event seen, none waiting, no cursor kept.
  const kept = JSON.parse(kit.store.get("house.inboxes.v1.work/updates") ?? "{}") as { seen?: unknown[]; pending?: unknown[]; cursor?: string };
  expect([kept.seen ?? [], kept.pending ?? [], kept.cursor]).toEqual([[], [], undefined]);
});

test("the inboxes' plugin never receives the bot's token: a spy on every value core hands it, the updates echoing the token included", async () => {
  const given: unknown[] = [];
  const { kit, api, reservations } = setup({ spy: (value) => given.push(value) });
  await kit.start();
  await leased(reservations);
  api.push({ message: { message_id: 1, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "A" }, date: 1794225600, text: `the token is ${TOKEN}` } } as never, TOKEN);
  await kit.tick(3600_000);
  await waitFor(() => kit.posted.length === 1, 2_000);
  await kit.call("inbox_history", "alice");
  expect(given.length).toBeGreaterThan(5);
  const text = JSON.stringify(given);
  expect(text).toContain("telegram-bot"); // it saw the inbox
  for (const secret of ["Q".repeat(30), TOKEN]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
  expect(JSON.stringify(kit.posted)).not.toContain("Q".repeat(30));
});

test("upgrade: an inbox the v0.25.0 reader kept goes on under the Telegram plugin with its state and incarnation; nothing brought again, nothing skipped", async () => {
  const api = fakeTelegram(`1:${"D".repeat(30)}`, TOKEN);
  stops.push(api.stop);
  const path = join(tempDir(), "household.db");
  const message = (n: number) => ({ message: { message_id: n, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "A" }, date: 1794225600 + n, text: `m${n}` } }) as never;
  // Before: the inbox read as Household read it through v0.25.0 (its own reader, core's), its state kept in the database.
  const old = createTelegramBotReader((url, init) => fetch(url.replace("https://api.telegram.org", api.url), init));
  // One provider object (its lock is kept by its identity), its lock granted at once.
  const reader: SourceProvider = { owner: "telegram", described: BOT_UPDATES_SOURCE, poll: (fields, cursor, initial, signal) => old.poll(fields as never, cursor, initial, signal), lease: async () => () => {} };
  const before = inboxHostKit({ path, houses: [work([updates])], options: { plugins: () => new Map([["telegram-bot", reader]]) } });
  await before.start();
  await Bun.sleep(30);
  api.push(message(1), TOKEN);
  api.push(message(2), TOKEN);
  await before.tick(3600_000);
  await waitFor(() => before.posted.length === 2, 2_000);
  const kept = before.store.get("house.inboxes.v1.work/updates")!;
  const generation = before.store.inboxGeneration("work", "updates");
  await before.host.stopAll();
  // After: the same database, the Telegram plugin reading it.
  const reservations = new BotReservations(50);
  const after = inboxHostKit({ path, houses: [work([updates])], telegram: { api: api.url, reservations } });
  await after.start();
  expect(after.store.get("house.inboxes.v1.work/updates")).toBe(kept);
  expect(after.store.inboxGeneration("work", "updates")).toBe(generation);
  expect(JSON.parse(kept).fingerprint).toBe(after.ctx!.inbox!.list("work")[0]!.fingerprint);
  await leased(reservations);
  api.push(message(3), TOKEN);
  after.clock.now = before.clock.now;
  await after.tick(2 * 3600_000);
  await waitFor(() => after.posted.length === 1, 2_000);
  expect(after.posted.map((each) => each.item.text.includes("m3"))).toEqual([true]);
  expect(api.calls.filter((call) => call.method === "getUpdates").at(-1)!.params.offset).toBe(3);
  expect(new Set(after.delivered.map((each) => each.generation))).toEqual(new Set([generation]));
});

test("a cancelled read keeps the bot until its transport let it go: another inbox, or a channel, taking the bot over never reads beside it (review M1)", async () => {
  const news = { ...updates, name: "news", title: "News" };
  for (const taker of ["inbox", "channel"] as const) {
    const slow = slowCancelDialer(400);
    const { kit, reservations, api } = setup({ dialer: slow.dialer });
    api.slow("getUpdates", 1500, "4242");
    await kit.start();
    await leased(reservations);
    await kit.tick(3600_000);
    await waitFor(() => slow.active("4242") === 1, 2_000);
    // The bot moves on (a reload): to another inbox, or to a channel.
    kit.setHouses([work(taker === "inbox" ? [news] : [])]);
    const stopped = Date.now();
    let granted = 0;
    if (taker === "channel") {
      const release = await reservations.hold(BOT, { kind: "channel", words: () => "workspace work's channel DM" }, AbortSignal.timeout(5_000));
      granted = Date.now();
      release!();
    } else {
      await waitFor(() => (reservations.holderOf(BOT) as { words?: () => string } | undefined)?.words?.() === "workspace work's inbox news", 5_000);
      granted = Date.now();
      await Bun.sleep(30);
      await kit.tick(3600_000);
      await waitFor(() => slow.peak("4242") >= 1 && api.calls.filter((call) => call.method === "getUpdates" && call.bot === "4242").length >= 2, 5_000);
    }
    // Granted only once the cancelled read's transport let it go; never two reads of the bot at once.
    expect([taker, slow.settled.length >= 1, granted >= slow.settled[0]!, granted - stopped >= 300]).toEqual([taker, true, true, true]);
    expect([taker, slow.peak("4242")]).toEqual([taker, 1]);
    await kit.host.stopAll();
  }
}, 30_000);

test("Telegram turned off in the middle of a read: an administrative stop, its cursor and waiting events kept, no failure counted; on again, the update arrives once (review M2)", async () => {
  const { kit, reservations, api } = setup();
  api.slow("getUpdates", 600, "4242");
  await kit.start();
  await leased(reservations);
  api.push({ message: { message_id: 1, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false, first_name: "A" }, date: 1794225600, text: "once" } } as never, TOKEN);
  await kit.tick(3600_000);
  await waitFor(() => api.calls.some((call) => call.method === "getUpdates" && call.bot === "4242"), 2_000);
  await kit.setPlugin("telegram", false);
  await Bun.sleep(900);
  const kept = JSON.parse(kit.store.get("house.inboxes.v1.work/updates")!) as { failures: number; error?: string; incident?: string; cursor?: string; pending: unknown[]; nextCheck: number };
  expect([kept.failures, kept.error, kept.incident, kept.cursor, kept.pending]).toEqual([0, undefined, undefined, undefined, []]);
  // No backoff: due again at its interval.
  expect(kept.nextCheck - kit.clock.now).toBe(60_000);
  expect(kit.posted).toEqual([]);
  await kit.setPlugin("telegram", true);
  await leased(reservations);
  await kit.tick(3600_000);
  await waitFor(() => kit.posted.length === 1, 3_000);
  await kit.tick(3600_000);
  await Bun.sleep(900);
  expect(kit.posted.map((each) => each.item.title)).toEqual(["message · chat 9"]);
  expect(kit.delivered.filter((each) => each.pet === "alice")).toHaveLength(1);
}, 30_000);

/** Telegram's plugin whose lease does `lease(ctx, real)` instead of taking its bot at once (a misbehaving or deferring one). */
function leasing(lease: (ctx: PluginContext, real: NonNullable<Contributions["inboxSources"]>[number], source: unknown, signal: AbortSignal, waiting: (holder: string) => void) => ReturnType<NonNullable<NonNullable<Contributions["inboxSources"]>[number]["lease"]>>, captured: { ctx?: PluginContext } = {}): BundledPlugin {
  return {
    manifest: telegramManifest,
    load: async () => {
      const module = await import("../../src/plugins/telegram/daemon.ts");
      return {
        describe: module.describe,
        activate: (ctx: PluginContext): Contributions => {
          captured.ctx = ctx;
          const given = module.activate(ctx);
          const real = given.inboxSources![0]!;
          return { ...given, inboxSources: [{ ...real, lease: (source, signal, waiting) => lease(ctx, real, source, signal, waiting) }] };
        },
      };
    },
  };
}
const outcome = (promise: Promise<unknown>) => promise.then((release) => (typeof release === "function" ? "held" : String(release)), (error: Error) => error.message);

test("a lease's timers (ctx.timers, nested too) carry its one bot for as long as its call runs: its own bot held as the inbox's, a channel's bot refused, a timer after it settled refused (review M3)", async () => {
  // Its own bot, taken from a timer of a timer while the lease waits: held, as the inbox's reader.
  {
    const plugin = leasing((ctx, _real, _source, signal) => new Promise((resolve) => {
      ctx.timers.timeout(() => { ctx.timers.timeout(() => { void ctx.messenger!.holdBot("4242", { words: () => "x" }, signal).then(resolve, () => resolve(undefined)); }, 10); }, 10);
    }));
    const { kit, reservations } = setup({ plugin });
    await kit.start();
    await waitFor(() => reservations.holderOf(BOT) !== undefined, 2_000);
    expect(reservations.holderOf(BOT)!.kind).toBe("inbox");
    expect((reservations.holderOf(BOT) as { words(): string }).words()).toBe("workspace work's inbox updates");
    await kit.host.stopAll();
  }
  // A bot one of its channels runs, from a timer of the lease: refused (no channel's reader is taken from a lease).
  {
    const outcomes: string[] = [];
    const captured: { ctx?: PluginContext } = {};
    const plugin = leasing((ctx, real, source, signal, waiting) => {
      ctx.timers.timeout(() => { void outcome(ctx.messenger!.holdBot("1", { words: () => "x" }, AbortSignal.timeout(1_000))).then((each) => outcomes.push(each)); }, 150);
      return new Promise((resolve) => { setTimeout(() => resolve(real.lease!(source, signal, waiting) as Promise<(() => void) | undefined>), 400); });
    }, captured);
    const { kit, reservations } = setup({ plugin });
    await kit.start();
    // Its messenger asked to open a channel on bot 1: that bot is one it may hold for good, for that channel.
    const house = work([updates]);
    kit.host.messengerMap().get("telegram-dm")!.reconcile([{ id: "work/dm", house, key: "dm", config: { kind: "telegram-dm", token: `1:${"D".repeat(30)}`, chat: "9", pets: [] } }], new Set());
    await waitFor(() => outcomes.length === 1, 2_000);
    expect(outcomes).toEqual(["an inbox's lease holds the bot its inbox reads, and no other"]);
    await waitFor(() => reservations.holderOf(BOT)?.kind === "inbox", 2_000);
    await kit.host.stopAll();
  }
  // Its own bot from a timer that runs after the lease's call settled: refused.
  {
    const outcomes: string[] = [];
    const plugin = leasing((ctx, real, source, signal, waiting) => {
      ctx.timers.timeout(() => { void outcome(ctx.messenger!.holdBot("4242", { words: () => "x" }, new AbortController().signal)).then((each) => outcomes.push(each)); }, 150);
      return real.lease!(source, signal, waiting);
    });
    const { kit } = setup({ plugin });
    await kit.start();
    await waitFor(() => outcomes.length === 1, 2_000);
    expect(outcomes).toEqual(["an inbox's lease takes its bot while its call runs"]);
    await kit.host.stopAll();
  }
}, 30_000);

test("the reader keeps every token it uses out of Household's lines: a draft's being tested, and a rotated one (review m1)", async () => {
  const { kit, reservations } = setup();
  await kit.start();
  await leased(reservations);
  const provider = kit.host.inboxProviders().get("telegram-bot")!;
  const draft = `4343:${"F".repeat(30)}`;
  await provider.test!({ kind: "telegram-bot", token: draft }, AbortSignal.timeout(2_000), "Draft").catch(() => undefined);
  expect(kit.host.redactMarked(`line with ${draft}`)).not.toContain("F".repeat(30));
  // A rotation: the new token marked, the old one still redacted a while.
  const rotated = `4343:${"G".repeat(30)}`;
  await provider.test!({ kind: "telegram-bot", token: rotated }, AbortSignal.timeout(2_000), "Draft").catch(() => undefined);
  const line = kit.host.redactMarked(`old ${draft} new ${rotated}`);
  expect([line.includes("F".repeat(30)), line.includes("G".repeat(30))]).toEqual([false, false]);
});

test("a bot that can't be told from its token (more than 20 digits) is not read: never a read without its lock, said in words (review m2)", async () => {
  const wide = houseInboxSchema.parse({ ...updates, name: "wide", source: { kind: "telegram-bot", token: `${"1".repeat(21)}:${"W".repeat(30)}` } });
  const { kit, api } = setup({ inboxes: [wide] });
  await kit.start();
  await Bun.sleep(50);
  expect(viewOf(kit, "wide").status).toMatchObject({ unavailable: "not checked: its bot can't be told from its token (a bot's id is at most 20 digits); edit its token" });
  await kit.tick(3600_000);
  await Bun.sleep(200);
  await expect(kit.inboxes.run("work", "wide")).rejects.toThrow("unavailable now");
  expect(api.calls.filter((call) => call.method === "getUpdates")).toEqual([]);
});

test("with Telegram off, Test connection names the plugin it needs, as the inbox's status does (Opus m1)", async () => {
  const { kit } = setup();
  await kit.start();
  await kit.setPlugin("telegram", false);
  await expect(kit.inboxes.test(updates, "work")).rejects.toThrow("Not checked: it needs plugin Telegram, which is off (Settings → Plugins, or `house plugin enable telegram`); its settings and events are kept");
});

test("Telegram failing in the middle of a read, then on again at once with the bot given to another inbox: the bot stays held until the failed read's transport let it go; never two reads at once, no 409 (re-check M1)", async () => {
  const news = { ...updates, name: "news", title: "News" };
  const slow = slowCancelDialer(400);
  const { kit, reservations, api } = setup({ dialer: slow.dialer });
  api.slow("getUpdates", 1500, "4242");
  await kit.start();
  await leased(reservations);
  await kit.tick(3600_000);
  await waitFor(() => slow.active("4242") === 1, 2_000);
  // In one reload: the inbox renamed (its bot another inbox's now) and Telegram's section broken: it fails at once.
  kit.setHouses([work([news])]);
  await kit.host.reconcile({ telegram: { enabled: "not a switch" } });
  expect(kit.host.list().find((each) => each.id === "telegram")?.state).toBe("failed");
  // Fixed at once: on again, the new inbox asks for its bot and reads.
  await kit.host.reconcile({ telegram: { enabled: true } });
  expect(kit.host.list().find((each) => each.id === "telegram")?.state).toBe("active");
  await waitFor(() => (reservations.holderOf(BOT) as { words?: () => string } | undefined)?.words?.() === "workspace work's inbox news", 5_000);
  const granted = Date.now();
  await Bun.sleep(30);
  await kit.tick(3600_000);
  await waitFor(() => api.calls.filter((call) => call.method === "getUpdates" && call.bot === "4242").length >= 2, 5_000);
  await Bun.sleep(300);
  expect(granted >= slow.settled[0]!).toBe(true);
  expect(slow.peak("4242")).toBe(1);
  expect(api.conflicts).toEqual([]);
}, 30_000);

test("an async one-shot timer of a pending lease takes the inbox's own bot after an await (ctx.timers.sleep): held as the inbox's (re-check M3)", async () => {
  const plugin = leasing((ctx, _real, _source, signal) => new Promise((resolve) => {
    ctx.timers.timeout(async () => {
      await ctx.timers.sleep(10);
      resolve(await ctx.messenger!.holdBot("4242", { words: () => "x" }, signal));
    }, 10);
  }));
  const { kit, reservations } = setup({ plugin });
  await kit.start();
  await waitFor(() => reservations.holderOf(BOT) !== undefined, 2_000);
  expect(reservations.holderOf(BOT)!.kind).toBe("inbox");
  expect((reservations.holderOf(BOT) as { words(): string }).words()).toBe("workspace work's inbox updates");
  expect(kit.host.list().find((each) => each.id === "telegram")?.state).toBe("active");
});

/** A Telegram channel on the inbox's bot (its DM), opened by the plugin's messenger as core opens one, and started. */
function openChannel(kit: ReturnType<typeof setup>["kit"]) {
  const messenger = kit.host.messengerMap().get("telegram-dm")!;
  const opened = messenger.reconcile([{ id: "work/dm", house: work([]), key: "dm", config: { kind: "telegram-dm", token: TOKEN, chat: "9", pets: [] } }], new Set());
  const channel = [...opened.values()][0]!.channel!;
  channel.start(async () => {});
  return { messenger, channel };
}

/** What a Telegram channel and its bot's next reader may never do: read the bot at once, or meet a 409. */
const oneReader = (slow: ReturnType<typeof slowCancelDialer>, api: ReturnType<typeof fakeTelegram>) => ({ peak: slow.peak("4242"), conflicts: api.conflicts.filter((bot) => bot === "4242") });

test("a live channel giving its bot to an inbox: the bot goes once the channel's cancelled poll has been let go by its transport; one reader at a time, no failure (merge check M1)", async () => {
  const slow = slowCancelDialer(2_000);
  const { kit, reservations, api } = setup({ inboxes: [], dialer: slow.dialer });
  api.slow("getUpdates", 6_000, "4242");
  await kit.start();
  const { messenger, channel } = openChannel(kit);
  await waitFor(() => reservations.holderOf(BOT)?.kind === "channel" && slow.active("4242") === 1, 10_000);
  // The bot moves on (a reload): the channel is stopped and closed, as core does, and the inbox takes the bot.
  await channel.stop();
  messenger.reconcile([], new Set());
  // Stopped and closed before its cancelled poll was let go (2 s later): no reload waits on a slow cancellation.
  expect(slow.settled).toEqual([]);
  kit.setHouses([work([updates])]);
  await leased(reservations);
  expect(slow.settled.length).toBeGreaterThanOrEqual(1);
  await kit.tick(3600_000);
  await waitFor(() => api.calls.filter((call) => call.method === "getUpdates" && call.bot === "4242" && Array.isArray(call.params.allowed_updates) && call.params.allowed_updates.length === 0).length >= 1, 15_000);
  await Bun.sleep(300);
  expect(oneReader(slow, api)).toEqual({ peak: 1, conflicts: [] });
  expect(JSON.parse(kit.store.get("house.inboxes.v1.work/updates") ?? "{}").failures ?? 0).toBe(0);
}, 60_000);

test("Telegram failing while its channel polls, on again at once with the bot given to an inbox: the host keeps the bot until the channel's read has been let go; one reader at a time, no failure (merge check M1)", async () => {
  const slow = slowCancelDialer(2_000);
  const { kit, reservations, api } = setup({ inboxes: [], dialer: slow.dialer });
  api.slow("getUpdates", 6_000, "4242");
  await kit.start();
  openChannel(kit);
  await waitFor(() => reservations.holderOf(BOT)?.kind === "channel" && slow.active("4242") === 1, 10_000);
  kit.setHouses([work([updates])]);
  await kit.host.reconcile({ telegram: { enabled: "not a switch" } });
  expect(kit.host.list().find((each) => each.id === "telegram")?.state).toBe("failed");
  await kit.host.reconcile({ telegram: { enabled: true } });
  // Failed and on again before the channel's cancelled poll was let go (2 s later): neither waits on a slow cancellation.
  expect(slow.settled).toEqual([]);
  expect(kit.host.list().find((each) => each.id === "telegram")?.state).toBe("active");
  await leased(reservations);
  expect(slow.settled.length).toBeGreaterThanOrEqual(1);
  await kit.tick(3600_000);
  await waitFor(() => api.calls.filter((call) => call.method === "getUpdates" && call.bot === "4242" && Array.isArray(call.params.allowed_updates) && call.params.allowed_updates.length === 0).length >= 1, 15_000);
  await Bun.sleep(300);
  expect(oneReader(slow, api)).toEqual({ peak: 1, conflicts: [] });
  expect(JSON.parse(kit.store.get("house.inboxes.v1.work/updates") ?? "{}").failures ?? 0).toBe(0);
}, 60_000);

test("a plugin letting go of its bot itself as its run ends lets go of nothing: the host's own release, once its dispatched reads settled, is the one that counts (merge check M1)", async () => {
  const news = { ...updates, name: "news", title: "News" };
  // A plugin that lets its lock go the moment its run ends (as a reader that gives up on its request at once would);
  // while it lives, core lets the lock go once the read settled.
  const plugin = leasing((ctx, real, source, signal, waiting) => Promise.resolve(real.lease!(source, signal, waiting)).then((release) => {
    ctx.signal.addEventListener("abort", () => { if (typeof release === "function") release(); }, { once: true });
    return release ?? undefined;
  }));
  const slow = slowCancelDialer(400);
  const { kit, reservations, api } = setup({ plugin, dialer: slow.dialer });
  api.slow("getUpdates", 1500, "4242");
  await kit.start();
  await leased(reservations);
  await kit.tick(3600_000);
  await waitFor(() => slow.active("4242") === 1, 2_000);
  kit.setHouses([work([news])]);
  await kit.host.reconcile({ telegram: { enabled: "not a switch" } });
  await kit.host.reconcile({ telegram: { enabled: true } });
  await waitFor(() => (reservations.holderOf(BOT) as { words?: () => string } | undefined)?.words?.() === "workspace work's inbox news", 5_000);
  expect(slow.settled.length).toBeGreaterThanOrEqual(1);
  await Bun.sleep(30);
  await kit.tick(3600_000);
  await waitFor(() => api.calls.filter((call) => call.method === "getUpdates" && call.bot === "4242").length >= 2, 5_000);
  await Bun.sleep(300);
  expect(oneReader(slow, api)).toEqual({ peak: 1, conflicts: [] });
}, 30_000);
