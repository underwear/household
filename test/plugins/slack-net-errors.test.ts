import { afterEach, expect, test } from "bun:test";
import { Generation, pluginLib } from "../../src/app/plugin-host";
import { pluginNet, type NetScope } from "../../src/app/plugin-net";
import { parseOutboundEntry } from "../../src/core/outbound";
import type { OutboundDialer } from "../../src/infra/outbound";
import { isSlackError, netReason, SlackWebApi } from "../../src/plugins/slack/api.ts";
import { SlackBot } from "../../src/plugins/slack/bot.ts";
import { SlackChannel } from "../../src/plugins/slack/channel.ts";
import { SlackSocketMode, SlackSocketUnavailable } from "../../src/plugins/slack/socket.ts";
import { netTransport, type SlackTransport } from "../../src/plugins/slack/transport.ts";
import { channelKey, type ChannelConfig } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { waitFor } from "../helpers";
import { fakeSlack } from "./slack-fake";
import { botOptions, slackHost, testRuntime } from "./slack-kit";

/*
 * A Slack call, socket or file that gets no answer says why, in `ctx.net`'s own words rebuilt from known parts (the host
 * the client dialed and at most a transport code or a bounded number, never a URL, a token or a socket ticket): a name
 * that does not resolve, a refused or reset connection and a time-out can be told apart in the log, the channel's
 * problem and what a bot is told. Through the real `ctx.net` (its rules and words), over a dialer that fails as told.
 */

const BOT = "xoxb-synthetic-net-errors-0000000000";
const APP = "xapp-1-ANETERR-synthetic-net-errors-000";
const lib = pluginLib();
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** A failure of the dialer's: its message quoting what a raw error may (the URL, a token), its code as the transport's. */
const dialFailure = (code: string) => Object.assign(new Error(`connect ${code} https://slack.com/api/auth.test?token=${BOT}`), { code });

/**
 * The Slack plugin's transport over the real `ctx.net` (the hosts its manifest declares, label "Slack"), every name
 * resolving to a public address unless `unresolved`, the dialer failing as `fetch` and `socket` say.
 */
function ctxNet(options: { fetch?: OutboundDialer["fetch"]; socket?: OutboundDialer["socket"]; unresolved?: boolean }): SlackTransport {
  const gen = new Generation(1);
  stops.push(() => gen.end());
  const scope: NetScope = {
    label: "Slack",
    entries: ["slack.com", "files.slack.com", "wss-primary.slack.com", "wss-backup.slack.com"].map((host) => {
      const parsed = parseOutboundEntry(host, { wildcards: true });
      if ("refused" in parsed) throw new Error(parsed.refused);
      return parsed;
    }),
    alive: () => gen.alive,
    admit: () => gen.alive,
    park: (error) => Promise.reject(error),
    onEnd: (fn) => gen.onFinish(fn),
    offWords: () => "plugin Slack is turned off",
    redact: (text) => text,
    enter: (_what, fn) => fn(),
    ledger: { dispatched: 0, refused: 0 },
  };
  const dialer: OutboundDialer = {
    fetch: options.fetch ?? (() => Promise.reject(dialFailure("ECONNRESET"))),
    socket: options.socket ?? (() => { throw dialFailure("ECONNREFUSED"); }),
  };
  const net = pluginNet(scope, {
    resolve: async (host) => { if (options.unresolved) throw new Error(`queryA ENOTFOUND ${host}`); return ["93.184.215.14"]; },
    ownAddresses: () => [],
    dialer,
    origins: new Map(),
    resolveTimeoutMs: 2_000,
  });
  return netTransport(net);
}

/** What a promise was rejected with. */
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: unknown) => error as Error);

test("ctx.net's words are rebuilt with the dialed host: a code from the allow-list, a bounded number, nothing of the failure's own text", () => {
  const net = (text: string) => lib.userError(`plugin Slack ${text}`);
  expect(netReason(net("could not reach slack.com (ECONNRESET)"), "slack.com")).toBe("could not reach slack.com (ECONNRESET)");
  expect(netReason(net("could not reach slack.com: its name does not resolve"), "slack.com")).toBe("could not reach slack.com: its name does not resolve");
  expect(netReason(net("could not reach slack.com: the request took longer than 15 s"), "slack.com")).toBe("could not reach slack.com: the request took longer than 15 s");
  expect(netReason(net("could not reach wss-primary.slack.com: the socket did not open within 30 s"), "wss-primary.slack.com")).toBe("could not reach wss-primary.slack.com: the socket did not open within 30 s");
  expect(netReason(net("could not reach wss-backup.slack.com"), "wss-backup.slack.com")).toBe("could not reach wss-backup.slack.com");
  expect(netReason(net("may not reach slack.com: it resolves to an address that is not public"), "slack.com")).toBe("may not reach slack.com: it resolves to an address that is not public");
  expect(netReason(net("could not read files.slack.com: its answer is larger than 22020096 bytes"), "files.slack.com")).toBe("could not read files.slack.com: its answer is larger than 22020096 bytes");
  // The host is the one dialed, whatever the words say.
  expect(netReason(net("could not reach elsewhere.example (ECONNRESET)"), "slack.com")).toBe("could not reach slack.com (ECONNRESET)");
  // Anything else says nothing: a code off the list, a tail of another form, a raw error, a host that is no host name.
  expect(netReason(net(`could not reach slack.com (${BOT.toUpperCase().replaceAll("-", "_")})`), "slack.com")).toBeUndefined();
  expect(netReason(net(`could not reach slack.com: ${BOT}`), "slack.com")).toBeUndefined();
  expect(netReason(net("may not reach this address: it is a loopback address"), "slack.com")).toBeUndefined();
  expect(netReason(new Error(`connect ECONNRESET https://slack.com/api/auth.test?token=${BOT}`), "slack.com")).toBeUndefined();
  expect(netReason("could not reach slack.com (ECONNRESET)", "slack.com")).toBeUndefined();
  expect(netReason(net("could not reach slack.com (ECONNRESET)"), "slack.com/api?token=x")).toBeUndefined();
});

test("a Web API call that gets no answer says why in ctx.net's words, keeps its code and how a post failed, and never the token", async () => {
  const reset = await failure(new SlackWebApi(BOT, testRuntime({ transport: ctxNet({}) })).call("chat.postMessage", { channel: "D1", text: "hi" }));
  expect(isSlackError(reset)).toBe(true);
  // A reset after it was sent: it may have gone through (review m3), never "could not be reached".
  expect(reset.message).toBe("Slack call failed (request_failed): connection lost, so it may or may not have gone through (could not reach slack.com (ECONNRESET))");
  expect(reset).toMatchObject({ code: "request_failed", reason: "could not reach slack.com (ECONNRESET)", postFailure: "uncertain" });
  const slow = await failure(new SlackWebApi(BOT, testRuntime({ transport: ctxNet({ fetch: (_target, request) => new Promise<Response>((_, reject) => request.signal?.addEventListener("abort", () => reject(request.signal!.reason), { once: true })) }) }), undefined, 200).call("chat.postMessage", { channel: "D1", text: "hi" }));
  expect(slow.message).toBe("Slack call failed (request_failed): no answer in time, so it may or may not have gone through (could not reach slack.com: the request took longer than 0.2 s)");
  expect(slow).toMatchObject({ postFailure: "uncertain" });
  const unresolved = await failure(new SlackWebApi(BOT, testRuntime({ transport: ctxNet({ unresolved: true }) })).call("auth.test"));
  expect(unresolved.message).toBe("Slack could not be reached (request_failed): could not reach slack.com: its name does not resolve");
  expect(unresolved).toMatchObject({ code: "request_failed", postFailure: "unreachable" });
  // A raw failure (no ctx.net words) says what it always did, and nothing of its own text.
  const raw = await failure(new SlackWebApi(BOT, testRuntime({ transport: { fetch: () => Promise.reject(dialFailure("ECONNRESET")), socket: () => Promise.reject(new Error("no")) } })).call("auth.test"));
  expect(raw.message).toBe("Slack refused the call: request_failed");
  expect((raw as { reason?: string }).reason).toBeUndefined();
  for (const error of [reset, slow, unresolved, raw]) expect(JSON.stringify([error.message, error.stack, { ...error }])).not.toContain(BOT.slice(5));
});

/** An answer whose head comes (200) and whose body then fails as `fail` says, or runs past `bytes` (in 1 MiB pieces). */
const halfAnswer = (options: { reset?: true; bytes?: number }): OutboundDialer["fetch"] => async () => {
  const piece = new Uint8Array(1024 * 1024).fill(32);
  let sent = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.reset) { controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })); return; }
      if (sent >= (options.bytes ?? 0)) { controller.close(); return; }
      sent += piece.byteLength;
      controller.enqueue(piece);
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
};

test("an answer whose body fails as it is read (a reset after its head, the size cap) says why too, as one that may have gone through; never the tokens (review M3)", async () => {
  const reset = await failure(new SlackWebApi(BOT, testRuntime({ transport: ctxNet({ fetch: halfAnswer({ reset: true }) }) })).call("auth.test"));
  expect(reset.message).toBe("Slack call failed (request_failed): connection lost, so it may or may not have gone through (could not reach slack.com (ECONNRESET))");
  expect(reset).toMatchObject({ code: "request_failed", postFailure: "uncertain" });
  const big = await failure(new SlackWebApi(BOT, testRuntime({ transport: ctxNet({ fetch: halfAnswer({ bytes: 17 * 1024 * 1024 }) }) })).call("conversations.history"));
  expect(big.message).toBe("Slack call failed (request_failed): connection lost, so it may or may not have gone through (could not read slack.com: its answer is larger than 16777216 bytes)");
  // A body that is no JSON is still an answer that could not be read: no reason.
  const garbled = await failure(new SlackWebApi(BOT, testRuntime({ transport: ctxNet({ fetch: async () => new Response("null", { status: 200 }) }) })).call("auth.test"));
  expect(garbled.message).toBe("Slack refused the call: request_failed");

  // The bot: the network is why, not its tokens or Socket Mode.
  const logged: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info: (line) => logged.push(line), error: (line) => logged.push(line) }, transport: ctxNet({ fetch: halfAnswer({ reset: true }) }) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => bot.problem() !== undefined, 5_000);
  expect(bot.problem()).toBe("Slack connection failed (could not reach slack.com (ECONNRESET)); Household tries again every 30 s");

  // Socket Mode's ask for a socket: a failure with why, not a quiet retry.
  const asking = new SlackSocketMode({ appToken: APP, runtime: testRuntime({ transport: ctxNet({ fetch: halfAnswer({ reset: true }) }) }), timeoutMs: 1_000 });
  const refused = await failure(asking.start());
  await asking.disconnect();
  expect(refused.message).toBe("Slack could not be asked for a Socket Mode connection (could not reach slack.com (ECONNRESET))");
});

test("Socket Mode says why it could not ask for a socket, or open one, without the socket's URL or its ticket", async () => {
  // apps.connections.open unreachable: a start fails with the reason.
  const asking = new SlackSocketMode({ appToken: APP, runtime: testRuntime({ transport: ctxNet({}) }), timeoutMs: 1_000 });
  const refused = await failure(asking.start());
  await asking.disconnect();
  expect(refused).toBeInstanceOf(SlackSocketUnavailable);
  expect(refused.message).toBe("Slack could not be asked for a Socket Mode connection (could not reach slack.com (ECONNRESET))");
  expect((refused as SlackSocketUnavailable).reason).toBe("could not reach slack.com (ECONNRESET)");

  // The socket Slack handed out does not open: the error event names its host and the code alone.
  const ticket = "synthetic-ticket-0000";
  const opening = new SlackSocketMode({
    appToken: APP, timeoutMs: 1_000, clientPingTimeoutMs: 60_000,
    runtime: testRuntime({ transport: ctxNet({ fetch: async () => Response.json({ ok: true, url: `wss://wss-primary.slack.com/link/?ticket=${ticket}&app_id=ANETERR` }) }) }),
  });
  const errors: Error[] = [];
  opening.on("error", (error) => errors.push(error as Error));
  void opening.start().catch(() => {});
  stops.push(() => opening.disconnect());
  await waitFor(() => errors.length > 0, 5_000);
  expect(errors[0]).toBeInstanceOf(SlackSocketUnavailable);
  expect(errors[0]!.message).toBe("Slack's socket could not be opened (could not reach wss-primary.slack.com (ECONNREFUSED))");
  for (const error of [refused, errors[0]!]) expect(JSON.stringify([error.message, error.stack, { ...error }])).not.toContain(ticket);
});

test("the bot's problem and its log line say why Slack can't be reached, once per reason", async () => {
  const logged: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info: (line) => logged.push(line), error: (line) => logged.push(line) }, transport: ctxNet({ unresolved: true }) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => bot.problem() !== undefined, 5_000);
  expect(bot.problem()).toBe("Slack connection failed (could not reach slack.com: its name does not resolve); Household tries again every 30 s");
  expect(logged).toEqual(["Slack connection failed (could not reach slack.com: its name does not resolve); Household tries again every 30 s"]);

  // Connected, then the socket's reconnects fail: said with why, once per reason, then back.
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const said: string[] = [];
  const running = new SlackBot(botOptions({
    token: BOT, appToken: APP, state: new Map(), log: { info: (line) => said.push(line), error: (line) => said.push(line) },
    api: { call: async () => ({ team_id: "TTEST", bot_id: "B1", user_id: "U1" }) as never },
    socket: () => ({ on(event: string, listener: (...args: unknown[]) => void) { listeners.set(event, listener); }, start: async () => {}, disconnect: async () => {}, host: "wss-primary.slack.com" }),
  }));
  const chat = new SlackChannel(running, "TTEST:DTEST");
  chat.start(async () => {});
  stops.push(() => chat.stop());
  await waitFor(() => said.includes("Slack Socket Mode connected to wss-primary.slack.com"));
  const reset = new SlackSocketUnavailable("Slack's socket could not be opened", "could not reach wss-primary.slack.com (ECONNRESET)");
  listeners.get("error")!(reset);
  listeners.get("error")!(reset);
  expect(running.problem()).toBe("Slack can't be reached (could not reach wss-primary.slack.com (ECONNRESET)); Household keeps reconnecting");
  listeners.get("error")!(new SlackSocketUnavailable("Slack could not be asked for a Socket Mode connection"));
  expect(running.problem()).toBe("Slack can't be reached; Household keeps reconnecting");
  // Its reasons alternating: each said once in this outage, the problem always the latest.
  listeners.get("error")!(reset);
  expect(running.problem()).toBe("Slack can't be reached (could not reach wss-primary.slack.com (ECONNRESET)); Household keeps reconnecting");
  listeners.get("error")!(new SlackSocketUnavailable("Slack could not be asked for a Socket Mode connection"));
  expect(said.slice(1)).toEqual(["Slack can't be reached (could not reach wss-primary.slack.com (ECONNRESET)); Household keeps reconnecting", "Slack can't be reached; Household keeps reconnecting"]);
  // Back, then down again: said again.
  listeners.get("connected")!("wss-primary.slack.com");
  listeners.get("error")!(reset);
  expect(said.slice(3)).toEqual(["Slack is reachable again: Socket Mode connected", "Slack can't be reached (could not reach wss-primary.slack.com (ECONNRESET)); Household keeps reconnecting"]);
});

test("a file download or upload that gets no answer says why, naming the file host alone", async () => {
  const bot = new SlackBot(botOptions({
    token: BOT, appToken: APP, state: new Map(), log: { info() {}, error() {} },
    api: { call: async (method: string) => (method === "files.info" ? { file: { url_private_download: "https://files.slack.com/files-pri/TTEST-F0FILE1/download/a.txt", size: 1 } } : method === "files.getUploadURLExternal" ? { upload_url: `https://files.slack.com/upload/v1/${"X".repeat(20)}`, file_id: "F0FILE2" } : method === "auth.test" ? { team_id: "TTEST", bot_id: "B1", user_id: "U1" } : method === "conversations.info" ? { channel: { is_im: true } } : { ok: true }) as never },
    socket: () => ({ on() {}, start: async () => {}, disconnect: async () => {} }),
    transport: ctxNet({}),
  }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  const download = await failure(channel.download({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 }, new AbortController().signal));
  expect(download.message).toBe("Slack file download failed (could not reach files.slack.com (ECONNRESET))");
  const upload = await failure(channel.sendAttachment({ id: "inbox", kind: "house-inbox", title: "Inbox" }, { kind: "document", name: "a.txt", bytes: new Uint8Array([1]) }));
  expect(upload.message).toBe("Slack file upload failed (could not reach files.slack.com (ECONNRESET))");
  for (const error of [download, upload]) expect(JSON.stringify([error.message, error.stack])).not.toContain(BOT.slice(5));
});

test("through the plugin's host, a file transfer's reason reaches its caller, not only the log (review M4)", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  // The Web API as the fake answers it; every dial to the file host reset.
  const dialer: OutboundDialer = {
    fetch: async (target, request) => {
      if (target.serverName === "files.slack.com") throw dialFailure("ECONNRESET");
      const headers = new Headers(request.headers);
      headers.delete("host");
      return fetch(`http://127.0.0.1:${target.port}${request.path}`, { method: request.method, headers, body: request.body as BodyInit | null, signal: request.signal });
    },
    socket: () => { throw dialFailure("ECONNREFUSED"); },
  };
  const lines: string[] = [];
  const sk = await slackHost(fake.port, { log: lines, outbound: { dialer } });
  stops.push(() => sk.stop());
  const dm: ChannelConfig = { kind: "slack-private", chat: "TTEST:DTEST", token: BOT, fields: { appToken: APP }, pets: ["sibling"], default: "sibling" };
  const house = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [] }, channels: [dm] } as unknown as House;
  const channel = sk.host.messengers()[0]!.reconcile([{ id: `work/${channelKey(dm)}`, house: house as never, key: channelKey(dm), config: dm }], new Set()).get(`work/${channelKey(dm)}`)!.channel!;
  const download = await failure(channel.download!({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 }, new AbortController().signal));
  expect(download.message).toBe("Slack file download failed (could not reach files.slack.com (ECONNRESET))");
  expect(download.name).not.toBe("DownloadRefused"); // tried again by core, as a passing failure
  const upload = await failure(channel.sendAttachment!({ id: "inbox", kind: "house-inbox", title: "Inbox" }, { kind: "document", name: "a.txt", bytes: new Uint8Array([1]) }));
  expect(upload.message).toBe("Slack file upload failed (could not reach files.slack.com (ECONNRESET))");
  expect(JSON.stringify([download.message, upload.message, lines])).not.toContain(BOT.slice(5));
}, 20_000);
