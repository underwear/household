import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { openChannels } from "../../src/app/channels";
import { Generation, outboundOriginsText, pluginLib } from "../../src/app/plugin-host";
import { pluginNet, type NetScope, type OutboundIO } from "../../src/app/plugin-net";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { channelKey, type ChannelConfig } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { parseOutboundEntry, parseOutboundOrigins } from "../../src/core/outbound";
import { EventLog } from "../../src/infra/event-log";
import { DialFailure, pinnedDialer, type OutboundDialer } from "../../src/infra/outbound";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { BotApi, telegramError, type TelegramError } from "../../src/plugins/telegram/bot-api.ts";
import { postFailureKind } from "../../src/core/channel";
import { botUpdatesSource } from "../../src/plugins/telegram/inbox.ts";
import { BOT_API, type TelegramRuntime } from "../../src/plugins/telegram/runtime.ts";
import { telegramBotToken } from "../../src/plugins/telegram/token.ts";
import { tempDir, waitFor } from "../helpers";
import { telegramHost, testBot, testRuntime } from "./telegram-kit";

/*
 * A Telegram call that gets no answer says why, in `ctx.net`'s own words (the host and at most an error code, never the
 * URL with the token in it), and how long it ran: a reset mid-poll, a name that does not resolve and a timeout can be
 * told apart in the log. Through the plugin's host and the real `ctx.net` (its dialer the production one), over a raw
 * Bot API on 127.0.0.1 (what `HOUSEHOLD_TELEGRAM_API` names) that can reset a connection.
 *
 * A call that only reads (getUpdates among them) is tried again once by `ctx.net` when its connection fails before any
 * answer, so one failure of a poll is two resets in a row; any call is tried again so when nothing of it was sent.
 */

const TOKEN = "5151:AAH4xNetErrorsTestToken00000000000000";
const SECRET = TOKEN.slice(TOKEN.indexOf(":") + 1);
const OWNER = 1001;
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/**
 * A raw Bot API: each request's path recorded (the token is in it); getUpdates as `poll` says for its nth call (reset
 * after `ms`, answered with no updates, or held unanswered until the server stops); getMe answered with a bot,
 * getWebhookInfo with none set; any other method with `true`.
 */
async function rawTelegram(poll: (nth: number) => { resetAfterMs: number } | "empty" | "hold", send: (nth: number) => "reset" | "ok" = () => "ok") {
  const paths: string[] = [];
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let polls = 0;
  let sends = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let head = Buffer.alloc(0);
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      if (answered) return;
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const text = head.subarray(0, end).toString("latin1");
      const length = Number(/content-length: *(\d+)/i.exec(text)?.[1] ?? 0);
      if (head.length < end + 4 + length) return;
      answered = true;
      const path = text.split(" ")[1] ?? "";
      paths.push(path);
      const method = path.split("?")[0]!.split("/").at(-1);
      const answer = (result: unknown) => {
        const body = JSON.stringify({ ok: true, result });
        socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      };
      if (method === "getUpdates") {
        const what = poll(++polls);
        if (what === "hold") return;
        if (what === "empty") return answer([]);
        const timer = setTimeout(() => { timers.delete(timer); socket.resetAndDestroy(); }, what.resetAfterMs);
        timers.add(timer);
        return;
      }
      // A sendMessage reset once its request was read: it may have been posted.
      if (method === "sendMessage" && send(++sends) === "reset") return socket.resetAndDestroy();
      answer(method === "sendMessage" ? { message_id: 40 + sends } : method === "getMe" ? { id: 5151, is_bot: true, first_name: "Net", username: "net_errors_bot" } : method === "getWebhookInfo" ? { url: "", pending_update_count: 0 } : true);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const stop = () => {
    for (const timer of timers) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  stops.push(stop);
  return { url, paths, polls: () => polls, sends: () => sends };
}

const dm: ChannelConfig = { kind: "telegram-dm", token: TOKEN, chat: String(OWNER), pets: ["sibling"] };
const workspace: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [{ platform: "telegram", id: String(OWNER) }] }, channels: [dm] } as unknown as House;

/** The plugin on in its host, `api` its Bot API (`outbound` in place of its connection's parts), its channel polling. */
async function polling(api: string, outbound?: Partial<OutboundIO>) {
  const eventLog = join(tempDir(), "events.jsonl");
  const printed: string[] = [];
  const events = new EventLog(eventLog, (line) => printed.push(line));
  const lines: string[] = [];
  const tg = await telegramHost(api, { kv: new SqliteStore(":memory:"), events, log: lines, ...(outbound ? { outbound } : {}) });
  stops.push(() => tg.stop());
  const open = openChannels({ events, messengers: tg.registry.messengers, needs: tg.registry.needs, kinds: tg.registry.kinds });
  open([workspace]).get("work")!.get(channelKey(dm))!.channel!.start(async () => {});
  return { lines, printed, eventLog: () => readFileSync(eventLog, "utf8") };
}

/** Whether `text` shows the token, as is or its secret part alone. */
const showsToken = (text: string) => text.includes(TOKEN) || text.includes(SECRET);

test("a reset 1.5 s into a long poll, again on its one retry, then a poll that works: an info line says the connection was lost, the reset's code and how long the poll ran; no ERROR; the token is nowhere", async () => {
  const api = await rawTelegram((nth) => (nth <= 2 ? { resetAfterMs: 1_500 } : nth === 3 ? "empty" : "hold"));
  // The address is what HOUSEHOLD_TELEGRAM_API names: the override of Telegram's host the host is given here.
  expect(parseOutboundOrigins(outboundOriginsText({ HOUSEHOLD_TELEGRAM_API: api.url }, LEGACY_GRANTS).text).origins).toEqual(parseOutboundOrigins(`api.telegram.org=${api.url}`).origins);
  const { lines, printed, eventLog } = await polling(api.url);
  await waitFor(() => lines.some((line) => line.includes("polling failed")), 10_000);
  const failed = lines.filter((line) => line.includes("polling failed"));
  expect(failed).toHaveLength(1);
  // An info line (no ERROR): a single failure is no problem.
  const shape = /^plugin telegram: telegram workspace work: polling failed \(Telegram getUpdates failed: connection lost \(could not reach api\.telegram\.org \(ECONNRESET\), after (\d+\.\d) s\)\); retrying$/;
  expect(failed[0]).toMatch(shape);
  const seconds = Number(shape.exec(failed[0]!)![1]);
  // Both tries: the poll's time is theirs together.
  expect(seconds).toBeGreaterThanOrEqual(2.9);
  expect(seconds).toBeLessThan(6);
  // Polling again: the second poll worked and the third is under way (held), from the same bot.
  await waitFor(() => api.polls() >= 4, 10_000);
  // Nothing of it is an ERROR, before or after the poll that worked; no line says it polls again (it never said a problem).
  expect(lines.filter((line) => line.startsWith("ERROR"))).toEqual([]);
  expect(lines.filter((line) => line.includes("polling again"))).toEqual([]);
  // As the terminal shows it (Household's own event log): one line, no ERROR in it.
  const shown = printed.filter((line) => line.includes("polling failed"));
  expect(shown).toHaveLength(1);
  expect(shown[0]).not.toContain("ERROR");

  // The token was on the wire (the positive control: it could have leaked), and shows in none of what was written.
  expect(api.paths.filter((path) => path.startsWith(`/bot${TOKEN}/getUpdates`)).length).toBeGreaterThanOrEqual(2);
  expect(showsToken(`x${api.paths.join(" ")}`)).toBe(true);
  const log = eventLog();
  expect(log).toContain("could not reach api.telegram.org (ECONNRESET), after ");
  for (const text of [log, ...lines, ...printed]) expect(showsToken(text)).toBe(false);
}, 20_000);

test("a name that does not resolve is said so, once while it lasts; the resolver's words (the token among them) are never used", async () => {
  const api = await rawTelegram(() => "hold");
  let resolves = 0;
  const { lines, printed, eventLog } = await polling(api.url, {
    origins: new Map(),
    resolve: async (host) => { resolves++; throw new Error(`ENOTFOUND ${host} https://${host}/bot${TOKEN}/getUpdates`); },
  });
  // Three polls (1 s, then 2 s apart), each failing to resolve: the first quiet, the second an ERROR, the third not said
  // again, though each ran its own time.
  await waitFor(() => resolves >= 3, 10_000);
  const failed = lines.filter((line) => line.includes("polling failed"));
  expect(failed).toHaveLength(2);
  const words = "plugin telegram: telegram workspace work: polling failed \\(Telegram getUpdates failed: unreachable \\(could not reach api\\.telegram\\.org: its name does not resolve, after \\d+\\.\\d s\\)\\); retrying$";
  expect(failed[0]).toMatch(new RegExp(`^${words}`));
  expect(failed[1]).toMatch(new RegExp(`^ERROR ${words}`));
  expect(api.paths).toEqual([]);
  for (const text of [eventLog(), ...lines, ...printed]) {
    expect(text).not.toContain("ENOTFOUND");
    expect(showsToken(text)).toBe(false);
  }
}, 20_000);

test("two polls failing in a row (each reset, and again on its retry), then a poll that works: the first an info line, the second an ERROR, then one line that it polls again", async () => {
  const api = await rawTelegram((nth) => (nth <= 4 ? { resetAfterMs: 100 } : nth === 5 ? "empty" : "hold"));
  const { lines, printed, eventLog } = await polling(api.url);
  // The third poll worked and the fourth is under way: what the first three said is all written by then.
  await waitFor(() => api.polls() >= 6, 15_000);
  const words = "plugin telegram: telegram workspace work: polling failed \\(Telegram getUpdates failed: connection lost \\(could not reach api\\.telegram\\.org \\(ECONNRESET\\), after \\d+\\.\\d s\\)\\); retrying$";
  const said = lines.filter((line) => line.includes("polling"));
  expect(said).toHaveLength(3);
  expect(said[0]).toMatch(new RegExp(`^${words}`));
  expect(said[1]).toMatch(new RegExp(`^ERROR ${words}`));
  expect(said[2]).toBe("plugin telegram: telegram workspace work: polling again after 2 failures");
  for (const text of [eventLog(), ...lines, ...printed]) expect(showsToken(text)).toBe(false);
}, 30_000);

/**
 * A dialer that fails the first `resets` dials of `only` (any method unless said) as a connection reset: before anything
 * of the request was written (`DialFailure.unsent`), or, `unsent: false`, after it may have gone out; every other dial
 * the production one's. `dials`: each dial's Bot API method, in order.
 */
function resetting(resets: number, options: { unsent?: boolean; only?: string } = {}) {
  const real = pinnedDialer();
  const dials: string[] = [];
  let left = resets;
  const dialer: OutboundDialer = {
    fetch: async (target, request) => {
      const method = request.path.split("?")[0]!.split("/").at(-1)!;
      dials.push(method);
      if ((options.only === undefined || options.only === method) && left > 0) { left--; throw new DialFailure("ECONNRESET", options.unsent ?? true); }
      return real.fetch(target, request);
    },
    socket: (target, path, protocols) => real.socket(target, path, protocols),
  };
  return { dialer, dials };
}

test("a poll whose connection resets while it opens is tried again at once and works: no line says polling failed, nothing is an ERROR", async () => {
  const api = await rawTelegram((nth) => (nth === 1 ? "empty" : "hold"));
  const { dialer, dials } = resetting(1, { only: "getUpdates" });
  const { lines, printed } = await polling(api.url, { dialer });
  await waitFor(() => api.polls() >= 2, 10_000);
  // The reset, its retry (answered), the next poll (held): one getUpdates the server never saw.
  expect(dials.filter((method) => method === "getUpdates")).toHaveLength(3);
  expect(lines.filter((line) => line.includes("polling") || line.startsWith("ERROR"))).toEqual([]);
  expect(printed.filter((line) => line.includes("polling"))).toEqual([]);
}, 20_000);

test("a poll reset after its request went out is tried again too (getUpdates only reads): no line says polling failed", async () => {
  const api = await rawTelegram((nth) => (nth === 1 ? { resetAfterMs: 100 } : nth === 2 ? "empty" : "hold"));
  const { lines, printed } = await polling(api.url);
  await waitFor(() => api.polls() >= 3, 10_000);
  expect(lines.filter((line) => line.includes("polling") || line.startsWith("ERROR"))).toEqual([]);
  expect(printed.filter((line) => line.includes("polling"))).toEqual([]);
}, 20_000);

test("a long poll reset well into its wait (over half its time gone) is not tried again: it fails at once, the connection lost, and the poller polls again", async () => {
  const api = await rawTelegram((nth) => (nth === 1 ? { resetAfterMs: 1_300 } : "empty"));
  const bot = new BotApi(netRuntime(api.url), TOKEN);
  const lost = await failure(bot.call("getUpdates", { timeout: 1 }, { timeoutMs: 2_000 }));
  expect(lost.message).toMatch(/^Telegram getUpdates failed: connection lost \(could not reach api\.telegram\.org \(ECONNRESET\), after 1\.\d s\)$/);
  expect(postFailureKind(lost)).toBe("uncertain");
  expect(api.polls()).toBe(1);
});

test("a sendMessage whose connection failed before anything of it was written is tried again once: posted once, the caller none the wiser", async () => {
  const api = await rawTelegram(() => "hold");
  const { dialer, dials } = resetting(1, { only: "sendMessage" });
  const bot = new BotApi(netRuntime(api.url, undefined, dialer), TOKEN);
  expect(await bot.call<{ message_id: number }>("sendMessage", { chat_id: OWNER, text: "hello" })).toEqual({ message_id: 41 });
  expect(dials).toEqual(["sendMessage", "sendMessage"]);
  expect(api.sends()).toBe(1);
});

test("a sendMessage that went nowhere twice is not tried a third time: unreachable, so Household may post it again (#165)", async () => {
  const api = await rawTelegram(() => "hold");
  const { dialer, dials } = resetting(5, { only: "sendMessage" });
  const failed = await failure(new BotApi(netRuntime(api.url, undefined, dialer), TOKEN).call("sendMessage", { chat_id: OWNER, text: "hello" }));
  expect(failed.message).toMatch(/^Telegram sendMessage failed: unreachable \(could not reach api\.telegram\.org \(ECONNRESET\), after 0\.\d s\)$/);
  expect(postFailureKind(failed)).toBe("unreachable");
  expect(dials).toEqual(["sendMessage", "sendMessage"]);
  expect(api.sends()).toBe(0);
});

test("a sendMessage whose connection failed after it may have gone out is never tried again: uncertain, so it is never posted twice", async () => {
  // Said so by the dialer: a reset once the request may have been written.
  const quiet = await rawTelegram(() => "hold");
  const { dialer, dials } = resetting(1, { only: "sendMessage", unsent: false });
  const ambiguous = await failure(new BotApi(netRuntime(quiet.url, undefined, dialer), TOKEN).call("sendMessage", { chat_id: OWNER, text: "hello" }));
  expect(ambiguous.message).toMatch(/^Telegram sendMessage failed: connection lost \(could not reach api\.telegram\.org \(ECONNRESET\), after 0\.\d s\)$/);
  expect(postFailureKind(ambiguous)).toBe("uncertain");
  expect(dials).toEqual(["sendMessage"]);
  // Over the production dialer: the server read the request, then reset the connection. It reached Telegram once.
  const api = await rawTelegram(() => "hold", (nth) => (nth === 1 ? "reset" : "ok"));
  const reset = await failure(new BotApi(netRuntime(api.url), TOKEN).call("sendMessage", { chat_id: OWNER, text: "hello" }));
  expect(reset.code).toBe(0);
  expect(postFailureKind(reset)).toBe("uncertain");
  expect(api.sends()).toBe(1);
});

/**
 * A runtime whose fetch is a real `ctx.net.fetch` for Telegram's manifest (label "Telegram", its one host), Telegram's
 * host sent to `api`, the production dialer under it; the host's own redaction off, so the plugin's is what is seen.
 */
function netRuntime(api: string, log?: TelegramRuntime["log"], dialer: OutboundDialer = pinnedDialer()) {
  const gen = new Generation(1);
  const entry = parseOutboundEntry("api.telegram.org", { wildcards: false });
  if ("refused" in entry) throw new Error(entry.refused);
  const scope: NetScope = {
    label: "Telegram", entries: [entry], alive: () => gen.alive, admit: () => gen.alive, park: (error) => Promise.reject(error), onEnd: (fn) => gen.onFinish(fn),
    offWords: () => "plugin Telegram is turned off", redact: (text) => text, enter: (_what, fn) => fn(), ledger: { dispatched: 0, refused: 0 },
  };
  const net = pluginNet(scope, { resolve: async () => { throw new Error("no resolving here"); }, ownAddresses: () => [], dialer, origins: parseOutboundOrigins(`api.telegram.org=${api}`).origins });
  return testRuntime(api, { fetch: (url, init) => net.fetch(url, init), ...(log ? { log } : {}) });
}

const failure = (promise: Promise<unknown>): Promise<TelegramError> => promise.then(() => { throw new Error("it did not fail"); }, (error: unknown) => error as TelegramError);

test("a failed post says its class for Household's card delivery (#165): no answer in time, or a connection that failed after it may have gone out, may have posted it; one ctx.net says went nowhere did not; any code is a refusal", () => {
  const lib = pluginLib();
  expect(postFailureKind(telegramError(lib, "sendMessage", 0, "no answer in time", undefined, { elapsedMs: 30_000 }))).toBe("uncertain");
  expect(postFailureKind(telegramError(lib, "sendMessage", 0, "unreachable", undefined, { elapsedMs: 10 }))).toBe("uncertain");
  expect(postFailureKind(telegramError(lib, "sendMessage", 0, "unreachable", undefined, { elapsedMs: 10, unsent: true }))).toBe("unreachable");
  expect(postFailureKind(telegramError(lib, "sendMessage", 400, "Bad Request: chat not found"))).toBe("refused");
  expect(postFailureKind(new Error("anything else"))).toBeUndefined();
  // Telegram's own trouble (5xx) may have posted it too.
  expect(postFailureKind(telegramError(lib, "sendMessage", 502, "Bad Gateway"))).toBe("uncertain");
});

test("a sendMessage answered 200 with an answer that can't be read may have posted the card: uncertain, so it is never repeated by itself (#165)", async () => {
  const bot = new BotApi(testRuntime(BOT_API, { fetch: async () => new Response('{"ok":true,"result":{"message_id":4', { status: 200 }) }), TOKEN);
  const failed = await failure(bot.call("sendMessage", { chat_id: 1, text: "card" }));
  expect(failed.message).toContain("unreadable answer");
  expect(postFailureKind(failed)).toBe("uncertain");
});

test("a timeout, or the caller's abort, is still no answer in time; with how long it ran", async () => {
  const api = await rawTelegram(() => "hold");
  const bot = new BotApi(netRuntime(api.url), TOKEN);
  const timedOut = await failure(bot.call("getUpdates", { timeout: 25 }, { timeoutMs: 300 }));
  expect(timedOut.message).toMatch(/^Telegram getUpdates failed: no answer in time \(could not reach api\.telegram\.org: the request took longer than 0\.3 s, after 0\.\d s\)$/);
  expect([timedOut.code, timedOut.description, timedOut.reason]).toEqual([0, "no answer in time", "could not reach api.telegram.org: the request took longer than 0.3 s"]);
  expect(timedOut.elapsedMs).toBeGreaterThanOrEqual(250);
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error(`stopped ${TOKEN}`)), 100);
  const aborted = await failure(bot.call("getUpdates", { timeout: 25 }, { signal: stop.signal }));
  expect(aborted.message).toMatch(/^Telegram getUpdates failed: no answer in time \(after 0\.\d s\)$/);
  expect(api.paths.length).toBe(2);
});

test("why a call got no answer is rebuilt from known parts only: ctx.net's forms, Telegram's host, a transport code; anything else says nothing but the time", async () => {
  const lib = pluginLib();
  // A token whose secret part fits a host's letters: words in ctx.net's shape could carry it, in any case or encoding.
  const token = "6161:abcdefghijklmnopqrstuvwxyz0123456789", secret = token.slice(token.indexOf(":") + 1);
  let thrown: unknown;
  const runtime = testRuntime("http://127.0.0.1:1", { fetch: async () => { throw thrown; } });
  const call = async (error: unknown) => { thrown = error; return failure(new BotApi(runtime, token).call("getMe", {})); };

  // ctx.net's forms, told as they are, naming Telegram's host whatever host the words say.
  const told = async (message: string) => (await call(lib.userError(message))).reason;
  expect((await call(lib.userError("plugin Telegram could not reach api.telegram.org (ECONNRESET)"))).message).toMatch(/^Telegram getMe failed: connection lost \(could not reach api\.telegram\.org \(ECONNRESET\), after 0\.\d s\)$/);
  expect(await told(`plugin Telegram could not reach ${secret}.example.org (ECONNRESET)`)).toBe("could not reach api.telegram.org (ECONNRESET)");
  expect(await told("plugin Telegram could not reach api.telegram.org: its name does not resolve")).toBe("could not reach api.telegram.org: its name does not resolve");
  expect(await told("plugin Telegram could not reach api.telegram.org: the request took longer than 35 s")).toBe("could not reach api.telegram.org: the request took longer than 35 s");
  expect(await told("plugin Telegram may not reach api.telegram.org: it resolves to an address that is not public")).toBe("may not reach api.telegram.org: it resolves to an address that is not public");
  expect(await told("plugin Telegram could not read api.telegram.org: its answer is larger than 1048576 bytes")).toBe("could not read api.telegram.org: its answer is larger than 1048576 bytes");
  // In ctx.net's shape but not one of its forms, a code that is no transport's, a number out of bounds: nothing.
  const hex = Buffer.from(secret).toString("hex");
  for (const message of [
    `plugin Telegram could not reach api.telegram.org: ${secret}`, `plugin Telegram could not reach api.telegram.org: ${hex}`, `plugin Telegram could not reach api.telegram.org (${secret.toUpperCase()})`,
    "plugin Telegram could not reach api.telegram.org (ECONNRESET): more", "plugin Telegram could not reach api.telegram.org: the request took longer than 123456789 s",
    "plugin Telegram could not reach api.telegram.org", `plugin Telegram could not reach ${BOT_API}/bot${token}/getMe`,
  ]) expect(await told(message)).toBeUndefined();
  // Not ctx.net's: a raw error in its shape, a fetch error carrying the URL (Bun's `path`), a string, nothing.
  const raw = Object.assign(new TypeError(`ECONNRESET: The socket connection was closed unexpectedly`), { code: "ECONNRESET", path: `${BOT_API}/bot${token}/getMe` });
  for (const error of [new Error("plugin Telegram could not reach api.telegram.org (ECONNRESET)"), raw, "a string", undefined]) {
    const failed = await call(error);
    expect(failed.message).toMatch(/^Telegram getMe failed: connection lost \(after 0\.\d s\)$/);
    expect(failed.reason).toBeUndefined();
  }
});

/** `text` with the secret in none of its forms: as is, upper or lower case, hex. */
const showsSecret = (text: string, secret: string) => [secret, secret.toUpperCase(), secret.toLowerCase(), Buffer.from(secret).toString("hex"), Buffer.from(secret).toString("hex").toUpperCase()].some((form) => text.includes(form));

test("a connection error whose code is the token's secret upper-cased (through the host and the real ctx.net): neither the log nor the event file shows it", async () => {
  const upper = SECRET.toUpperCase();
  expect(upper).toMatch(/^[A-Z0-9_]{1,40}$/); // a code ctx.net passes on as one
  const dialer = { fetch: async () => { throw Object.assign(new Error("connection failed"), { code: upper }); }, socket: () => { throw new Error("no sockets here"); } };
  const api = await rawTelegram(() => "hold");
  const { lines, printed, eventLog } = await polling(api.url, { dialer });
  await waitFor(() => lines.some((line) => line.includes("polling failed")), 10_000);
  expect(lines.find((line) => line.includes("polling failed"))).toMatch(/polling failed \(Telegram getUpdates failed: connection lost \(after \d+\.\d s\)\); retrying$/);
  const log = eventLog();
  expect(log).toContain("polling failed");
  // The positive control: the check finds the code where it is.
  expect(showsSecret(`(${upper})`, SECRET)).toBe(true);
  for (const text of [log, ...lines, ...printed]) expect(showsSecret(text, SECRET)).toBe(false);
}, 20_000);

test("a token check whose failure words carry the secret lower-cased or in hex: the owner's words show neither", async () => {
  const lib = pluginLib();
  const token = "7171:AAH4xMixedCaseSecretValue0123456789ab", secret = token.slice(token.indexOf(":") + 1);
  let thrown: unknown;
  const check = telegramBotToken(testRuntime("http://127.0.0.1:1", { fetch: async () => { throw thrown; } }), () => Date.now(), false);
  const hex = Buffer.from(secret).toString("hex");
  for (const suffix of [`: ${secret.toLowerCase()}`, `: ${hex}`, ` (${secret.toUpperCase()})`]) {
    thrown = lib.userError(`plugin Telegram could not reach api.telegram.org${suffix}`);
    const told = await check.accept(token).then(() => "accepted", (error: unknown) => (error as Error).message);
    expect(told).toMatch(/^Telegram could not be asked about the token: Telegram getMe failed: connection lost \(after \d+\.\d s\); try again$/);
    expect(showsSecret(told, secret)).toBe(false);
  }
  expect(showsSecret(`x ${hex}`, secret)).toBe(true);
});

test("a call its caller cancels says no reason, whatever the cancellation carries: getFile and the file itself", async () => {
  const lib = pluginLib();
  const token = "8181:AAH4xAbortedCallSecret00000000000000", secret = token.slice(token.indexOf(":") + 1);
  const runtime = testRuntime("http://127.0.0.1:1", { fetch: () => new Promise<never>(() => {}) });
  const shaped = () => lib.userError(`plugin Telegram could not reach api.telegram.org (ECONNRESET): ${secret.toLowerCase()}`);
  const plain = () => lib.userError("plugin Telegram could not reach api.telegram.org (ECONNRESET)");
  for (const reason of [shaped, plain]) {
    const getFile = new AbortController();
    setTimeout(() => getFile.abort(reason()), 50);
    const asked = await failure(new BotApi(runtime, token).call("getFile", { file_id: "x" }, { signal: getFile.signal }));
    expect(asked.message).toMatch(/^Telegram getFile failed: no answer in time \(after 0\.\d s\)$/);
    expect(asked.reason).toBeUndefined();
    const file = new AbortController();
    setTimeout(() => file.abort(reason()), 50);
    const read = await failure(new BotApi(runtime, token).file("photos/file_1.jpg", 1024, file.signal));
    expect(read.message).toMatch(/^Telegram file failed: no answer in time \(after 0\.\d s\)$/);
    expect(showsSecret(`${asked.message} ${read.message}`, secret)).toBe(false);
  }
});

test("a poller's line per kind of failure: the first quiet, the second an ERROR, the same reason again not said again, however long it ran; another reason is", async () => {
  const lib = pluginLib();
  const reasons = ["could not reach api.telegram.org (ECONNRESET)", "could not reach api.telegram.org (ECONNRESET)", "could not reach api.telegram.org: its name does not resolve"];
  let calls = 0;
  const lines: string[] = [];
  const runtime = testRuntime("http://127.0.0.1:1", {
    log: { info: (line) => lines.push(line), error: (line) => lines.push(`ERROR ${line}`) },
    fetch: async () => {
      const reason = reasons[calls++];
      if (reason === undefined) return new Promise<never>(() => {});
      await Bun.sleep(calls * 150); // each ran its own time: 0.1 s apart at least, as the line says it
      // As ctx.net words them; one whose name does not resolve went nowhere (`unsent`), as ctx.net says it.
      throw Object.assign(lib.userError(`plugin Telegram ${reason}`), reason.includes("does not resolve") ? { unsent: true } : {});
    },
  });
  const bot = testBot("http://127.0.0.1:1", { token: TOKEN, name: "workspace work", runtime, retryMs: 1 });
  stops.push(() => bot.halt());
  bot.listen({ take: async () => {} });
  await waitFor(() => calls > reasons.length);
  expect(lines.map((line) => line.replace(/after \d+\.\d s/, "after N s"))).toEqual([
    "telegram workspace work: polling failed (Telegram getUpdates failed: connection lost (could not reach api.telegram.org (ECONNRESET), after N s)); retrying",
    "ERROR telegram workspace work: polling failed (Telegram getUpdates failed: connection lost (could not reach api.telegram.org (ECONNRESET), after N s)); retrying",
    "ERROR telegram workspace work: polling failed (Telegram getUpdates failed: unreachable (could not reach api.telegram.org: its name does not resolve, after N s)); retrying",
  ]);
});

test("a token checked while Telegram is unreachable: the owner is told why, in ctx.net's words, and never the token", async () => {
  const closed = await new Promise<number>((resolve) => { const probe = createServer(); probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const check = telegramBotToken(netRuntime(`http://127.0.0.1:${closed}`), () => Date.now(), false);
  const told = await check.accept(TOKEN).then(() => "accepted", (error: unknown) => (error as Error).message);
  expect(told).toMatch(/^Telegram could not be asked about the token: Telegram getMe failed: unreachable \(could not reach api\.telegram\.org \(ECONNREFUSED\), after \d+\.\d s\); try again$/);
  expect(showsToken(told)).toBe(false);
});

/** Telegram's inbox source over the real `ctx.net` to `api` (a raw Bot API), its log lines in `lines` (an ERROR's marked). */
function inboxSource(api: string) {
  const lines: string[] = [];
  const runtime = netRuntime(api, { info: (line) => lines.push(line), error: (line) => lines.push(`ERROR ${line}`) });
  const source = botUpdatesSource(runtime);
  const poll = (signal = new AbortController().signal) => source.poll({ kind: "telegram-bot", token: TOKEN }, undefined, "new", signal, "Bot updates", "scope-1").then(() => "polled", (error: unknown) => (error as Error).message);
  return { lines, poll };
}

/** The inbox source's line for a reset of its getUpdates, as a pattern (the start: an ERROR's mark, or none). */
const inboxReset = (start: string) => new RegExp(`^${start}telegram inbox «Bot updates»: polling failed \\(Telegram getUpdates failed: connection lost \\(could not reach api\\.telegram\\.org \\(ECONNRESET\\), after \\d+\\.\\d s\\)\\); retrying$`);

test("an inbox of a bot's updates: a reset, again on its retry, then a poll that works, is one info line with its cause and time, no ERROR; the owner's words stay the fixed ones", async () => {
  const api = await rawTelegram((nth) => (nth <= 2 ? { resetAfterMs: 100 } : "empty"));
  const { lines, poll } = inboxSource(api.url);
  expect(await poll()).toBe("Telegram request failed. Check the bot token and connection.");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(inboxReset(""));
  expect(await poll()).toBe("polled");
  expect(lines).toHaveLength(1);
  for (const text of lines) expect(showsToken(text)).toBe(false);
});

test("an inbox of a bot's updates: two polls failing in a row (each reset twice) are an ERROR on the second, and a poll that works after them says so once", async () => {
  const api = await rawTelegram((nth) => (nth <= 4 ? { resetAfterMs: 100 } : "empty"));
  const { lines, poll } = inboxSource(api.url);
  expect(await poll()).toBe("Telegram request failed. Check the bot token and connection.");
  expect(await poll()).toBe("Telegram request failed. Check the bot token and connection.");
  expect(await poll()).toBe("polled");
  expect(await poll()).toBe("polled");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(inboxReset(""));
  expect(lines[1]).toMatch(inboxReset("ERROR "));
  expect(lines[2]).toBe("telegram inbox «Bot updates»: polling again after 2 failures");
  // The token was on the wire, and is in none of the lines.
  expect(showsToken(api.paths.join(" "))).toBe(true);
  for (const text of lines) expect(showsToken(text)).toBe(false);
});

test("an inbox's poll cancelled under way is no failure of its source: nothing said, and the next failure is still the first", async () => {
  const api = await rawTelegram((nth) => (nth === 1 ? "hold" : { resetAfterMs: 100 }));
  const { lines, poll } = inboxSource(api.url);
  const stop = new AbortController();
  const cancelled = poll(stop.signal);
  await waitFor(() => api.polls() >= 1, 10_000);
  stop.abort();
  expect(await cancelled).toBe("Poll cancelled");
  expect(lines).toEqual([]);
  expect(await poll()).toBe("Telegram request failed. Check the bot token and connection.");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(inboxReset(""));
});
