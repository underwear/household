import { afterEach, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { SlackBot } from "../../src/plugins/slack/bot.ts";
import { SlackChannel } from "../../src/plugins/slack/channel.ts";
import { slackError, SlackWebApi } from "../../src/plugins/slack/api.ts";
import { SlackAppTokenRefused, SlackSocketMode, SlackSocketUnavailable } from "../../src/plugins/slack/socket.ts";
import type { SlackSocket, SlackTransport } from "../../src/plugins/slack/transport.ts";
import { DownloadRefused } from "../../src/core/channel";
import { pluginLib } from "../../src/app/plugin-host";
import { botOptions, bunTransport, testRuntime } from "./slack-kit";
import { waitFor } from "../helpers";
import { fakeSlack, rawSocketServer } from "./slack-fake";

/** What the rewritten client does beyond the SDK's rules it keeps (slack-wire.test.ts): its own bounds and fixes. */
const BOT = "xoxb-synthetic-client-test-000000000";
const APP = "xapp-synthetic-client-test-000000000";
const stops: (() => unknown)[] = [];
const lib = pluginLib();
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** Bun's transport, its sockets cut down to the members every socket has: no ping, pong or terminate (a transport without them). */
function pluginShaped(): SlackTransport {
  const bun = bunTransport();
  return {
    fetch: bun.fetch,
    async socket(url) {
      const socket = await bun.socket(url);
      return { protocol: socket.protocol, send: socket.send, close: socket.close, onMessage: socket.onMessage, onClose: socket.onClose } satisfies SlackSocket;
    },
  };
}

test("only the runtime's transport (ctx.net) reaches the network: the Web API, Socket Mode and files all go through it", async () => {
  const dir = `${import.meta.dir}/../../src/plugins/slack`;
  for (const file of readdirSync(dir).filter(name => name.endsWith(".ts"))) {
    expect({ file, hits: readFileSync(`${dir}/${file}`, "utf8").match(/(?<![.\w])fetch\((?!url: )|new WebSocket\b|\bBun\.(connect|listen)\b/g) ?? [] }).toEqual({ file, hits: [] });
  }
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const seen: string[] = [];
  const real = bunTransport();
  const files = (url: string | URL) => String(url).replace("https://files.slack.com", `http://127.0.0.1:${fake.port}`);
  fake.on("apps.connections.open", () => ({ ok: true, url: "wss://wss-primary.slack.com/link/?ticket=t1&app_id=ATEST" }));
  const transport: SlackTransport = {
    fetch(url, init) { seen.push(`fetch ${new URL(String(url)).pathname}`); return real.fetch(files(url).replace("https://slack.com/api/", fake.api), init); },
    socket(url) { seen.push(`socket ${new URL(url).host}${new URL(url).pathname}`); return real.socket(url.replace("wss://wss-primary.slack.com", `ws://127.0.0.1:${fake.port}`)); },
  };
  const infos: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info: message => infos.push(message), error() {} }, transport }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => infos.length === 1);
  await channel.sendAttachment({ id: "inbox", kind: "house-inbox", title: "Inbox" }, { kind: "document", name: "a.txt", bytes: new Uint8Array([1]) });
  await channel.download({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 }, new AbortController().signal);
  expect(seen).toEqual(["fetch /api/auth.test", "fetch /api/apps.connections.open", "socket wss-primary.slack.com/link/", "fetch /api/conversations.info", "fetch /api/files.getUploadURLExternal", "fetch /upload/v1/CwABAAAAXgo", "fetch /api/files.completeUploadExternal", "fetch /api/files.info", "fetch /files-pri/TTEST-F0FILE1/download/a.txt"]);
  expect(infos).toEqual(["Slack Socket Mode connected to wss-primary.slack.com", "Slack file uploads go to files.slack.com"]);
}, 10_000);

test("a socket that offers no ping frames still starts, acks, reconnects and stops", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, transport: pluginShaped(), clientPingTimeoutMs: 200 });
  const events: unknown[] = [];
  socket.on("slack_event", event => { events.push(event); void (event as { ack(): Promise<void> }).ack(); });
  await socket.start();
  fake.send({ type: "events_api", envelope_id: "e1", payload: { x: 1 } });
  await waitFor(() => fake.sockets[0]!.frames.length === 1);
  expect(fake.sockets[0]!.frames).toEqual(['{"envelope_id":"e1","payload":{}}']);
  fake.send({ type: "disconnect", reason: "warning" });
  await waitFor(() => fake.sockets.length === 2, 3000);
  await Bun.sleep(300);
  expect(fake.sockets.flatMap(socket => socket.pings)).toEqual([]);
  await socket.disconnect();
  await waitFor(() => fake.sockets[1]!.closedBy === 1000);
}, 10_000);

test("a socket that does not open says so without its URL, whose ticket opens a socket", async () => {
  const error = await bunTransport().socket("ws://127.0.0.1:1/link/?ticket=secret-ticket").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(JSON.stringify([String(error), (error as Error).stack])).not.toContain("secret-ticket");
});

test("a refusal for good while running is an error event, and the client keeps trying instead of going quiet", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 100 });
  const errors: unknown[] = [];
  socket.on("error", error => errors.push(error));
  stops.push(() => socket.disconnect());
  await socket.start();
  // The token is revoked, then the network fails, then all is well again.
  fake.once("apps.connections.open", { ok: false, error: "invalid_auth" }, new Response("down", { status: 503 }));
  fake.sockets[0]!.ws.close(1001);
  await waitFor(() => fake.sockets.length === 2, 3000);
  expect(errors.map(String)).toEqual(["Error: Slack refused the app-level token (invalid_auth)", "Error: Slack could not be asked for a Socket Mode connection"]);
  expect(errors[0]).toBeInstanceOf(SlackAppTokenRefused);
  expect((errors[0] as SlackAppTokenRefused).code).toBe("invalid_auth");
  expect(errors[1]).toBeInstanceOf(SlackSocketUnavailable);
  for (const error of errors) expect(JSON.stringify([String(error), (error as Error).stack])).not.toContain(APP.slice(5));
}, 10_000);

test("a stop cuts a start short at every step, and no socket opens after it", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  // Waiting for apps.connections.open.
  let answer!: () => void;
  const slow: SlackTransport = { ...bunTransport(), fetch: async (url, init) => { await new Promise<void>(resolve => { answer = resolve; }); return bunTransport().fetch(url, init); } };
  const first = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, transport: slow });
  const started = first.start();
  await waitFor(() => !!answer);
  await first.disconnect();
  await expect(started).rejects.toThrow("Slack Socket Mode stopped");
  answer();
  await Bun.sleep(100);
  expect(fake.sockets).toHaveLength(0);
  // Waiting out a passing refusal's delay (the call the first had under way came back meanwhile: no socket from it).
  await waitFor(() => fake.http.length === 1);
  fake.http.length = 0;
  fake.once("apps.connections.open", { ok: false, error: "internal_error" });
  const second = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 60_000 });
  const waiting = second.start();
  await waitFor(() => fake.http.length === 1);
  const at = Date.now();
  await second.disconnect();
  await expect(waiting).rejects.toThrow("Slack Socket Mode stopped");
  expect(Date.now() - at).toBeLessThan(1000);
  await Bun.sleep(100);
  expect(fake.http).toHaveLength(1);
  expect(fake.sockets).toHaveLength(0);
  // Nothing of the stopped start lingers: it starts again at once.
  await second.start();
  expect(fake.sockets).toHaveLength(1);
  await second.disconnect();
}, 10_000);

test("reconnects back off by the ping timeout per failure, never past the cap; a 429 waits its Retry-After first", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const times: number[] = [];
  fake.on("apps.connections.open", () => (times.push(Date.now()) <= 3 ? { ok: false, error: "internal_error" } : undefined));
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 150, maxReconnectMs: 250 });
  stops.push(() => socket.disconnect());
  // The waits it asks for, as set: a busy machine stretches the gaps between tries, never what was asked.
  const timers = spyOn(globalThis, "setTimeout");
  let delays: (number | undefined)[];
  try { await socket.start(); } finally { delays = timers.mock.calls.map(([, ms]) => ms); timers.mockRestore(); }
  const asked = delays.filter((ms) => ms === 150 || ms === 250 || ms === 300 || ms === 450);
  expect(asked.slice(0, 3)).toEqual([150, 250, 250]); // the ping timeout per failure, capped
  // And waited whole (a timer never fires early).
  const gaps = times.slice(1).map((time, i) => time - times[i]!);
  expect(gaps).toHaveLength(3);
  expect(gaps[0]).toBeGreaterThanOrEqual(140);
  expect(gaps[1]).toBeGreaterThanOrEqual(240);
  expect(gaps[2]).toBeGreaterThanOrEqual(240);
  await socket.disconnect();

  times.length = 0;
  fake.on("apps.connections.open", () => (times.push(Date.now()) === 1 ? new Response("slow", { status: 429, headers: { "retry-after": "1" } }) : undefined));
  const limited = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 100 });
  stops.push(() => limited.disconnect());
  await limited.start();
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1080);
}, 10_000);

test("a close the server never answers is cut after the close timeout; the stop does not wait past it", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const deaf = rawSocketServer({ pong: true, onOpen: connection => connection.text(JSON.stringify({ type: "hello" })) });
  stops.push(() => deaf.stop());
  fake.on("apps.connections.open", () => ({ ok: true, url: `ws://127.0.0.1:${deaf.port}/link/` }));
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, closeTimeoutMs: 300 });
  await socket.start();
  const at = Date.now();
  await socket.disconnect();
  // The close timeout was waited out; past it, no clock: a stop that waited for this server would never end.
  expect(Date.now() - at).toBeGreaterThanOrEqual(280);
  expect(deaf.connections[0]!.closedBy).toBe(1000);
  await waitFor(() => deaf.connections[0]!.ended);
}, 10_000);

test("acks go out on the socket open now; one when none is open fails, and envelopes of other shapes are skipped", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 100 });
  const events: { ack(response?: object | string): Promise<void>; type?: unknown; body?: unknown }[] = [];
  socket.on("slack_event", event => events.push(event as never));
  await socket.start();
  for (const raw of ["[1]", "null", "7", "\"text\""]) fake.send(raw);
  fake.send({ type: "events_api", envelope_id: "e1", payload: { x: 1 } });
  await waitFor(() => events.length === 1);
  await events[0]!.ack({ text: "ok" });
  await events[0]!.ack("plain");
  await waitFor(() => fake.sockets[0]!.frames.length === 2);
  expect(fake.sockets[0]!.frames).toEqual(['{"envelope_id":"e1","payload":{"text":"ok"}}', '{"envelope_id":"e1","payload":{"text":"plain"}}']);
  await socket.disconnect();
  await expect(events[0]!.ack()).rejects.toThrow("Slack's socket is not open");
}, 10_000);

test("Web API: a call that takes too long is request_failed; file redirects fail as they did, never followed", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { await Bun.sleep(500); return Response.json({ ok: true }); } });
  stops.push(() => server.stop(true));
  const slow = new SlackWebApi(BOT, testRuntime(), `http://127.0.0.1:${server.port}/api/`, 100);
  // A time-out may have reached Slack: a post that timed out is one Household never repeats by itself (#165).
  await expect(slow.call("auth.test")).rejects.toEqual(slackError(lib, "request_failed", "uncertain"));
  await expect(slow.call("auth.test")).rejects.toMatchObject({ postFailure: "uncertain" });
  // How else a failed post reads for an approval card: an answer that can't be read, a 5xx, may have posted it; a refused
  // connection did not; Slack's own code is a refusal.
  const answering = (response: () => Response | Promise<Response>): SlackTransport => ({ fetch: async () => response(), socket: (url) => bunTransport().socket(url) });
  const classOf = (transport: SlackTransport) => new SlackWebApi(BOT, testRuntime({ transport }), "https://slack.com/api/", 100).call("chat.postMessage").then(() => "posted", (error: { postFailure?: string }) => error.postFailure);
  expect(await classOf(answering(() => new Response('{"ok":tr', { status: 200 })))).toBe("uncertain");
  expect(await classOf(answering(() => new Response("bad gateway", { status: 502 })))).toBe("uncertain");
  expect(await classOf(answering(() => Response.json({ ok: false, error: "channel_not_found" })))).toBe("refused");
  expect(await classOf({ fetch: () => Promise.reject(new Error("plugin Slack could not reach slack.com (ECONNREFUSED)")), socket: (url) => bunTransport().socket(url) })).toBe("unreachable");
  // A reset: sent nothing only when ctx.net says so (`unsent`, its error's own property: the connection failed before the
  // request was written); else it may have reached Slack.
  const reset = (unsent: boolean): SlackTransport => ({ fetch: () => Promise.reject(Object.assign(new Error("plugin Slack could not reach slack.com (ECONNRESET)"), unsent ? { unsent } : {})), socket: (url) => bunTransport().socket(url) });
  expect(await classOf(reset(true))).toBe("unreachable");
  expect(await classOf(reset(false))).toBe("uncertain");

  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const redirecting: SlackTransport = {
    fetch: (url, init) => String(url).startsWith("https://files.slack.com/") ? Promise.resolve(new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })) : bunTransport().fetch(url, init),
    socket: url => bunTransport().socket(url),
  };
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info() {}, error() {} }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => ({ on() {}, start: async () => {}, disconnect: async () => {} }), transport: redirecting }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  const download = channel.download({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 }, new AbortController().signal);
  await expect(download).rejects.toThrow("Slack file download failed");
  await expect(download).rejects.not.toBeInstanceOf(DownloadRefused);
  await expect(channel.sendAttachment({ id: "inbox", kind: "house-inbox", title: "Inbox" }, { kind: "document", name: "a.txt", bytes: new Uint8Array([1]) })).rejects.toThrow("Slack file upload failed");
  expect(fake.http.map(request => request.path)).not.toContain("/api/files.completeUploadExternal");
}, 10_000);

test("the transport bounds as ctx.net does: a body past maxBytes, a message past maxMessageBytes (1009)", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === "/link") { server.upgrade(request); return undefined; }
      return new Response("x".repeat(2048));
    },
    websocket: { open(ws) { ws.send("small"); ws.send("y".repeat(2048)); }, message() {} },
  });
  stops.push(() => server.stop(true));
  const transport = bunTransport();
  expect(await (await transport.fetch(`http://127.0.0.1:${server.port}/`, { maxBytes: 2048 })).text()).toHaveLength(2048);
  await expect((await transport.fetch(`http://127.0.0.1:${server.port}/`, { maxBytes: 1000 })).text()).rejects.toThrow("larger than 1000 bytes");
  const socket = await transport.socket(`ws://127.0.0.1:${server.port}/link`, { maxMessageBytes: 1000 });
  expect(socket.protocol).toBe("");
  const got: (string | Uint8Array)[] = [];
  let closed: number | undefined;
  socket.onMessage(data => got.push(data));
  socket.onClose(code => { closed = code; });
  await waitFor(() => closed !== undefined);
  expect(got).toEqual(["small"]);
  expect(closed).toBe(1009);
}, 10_000);

test("a Slack download over 20 MB is refused by the channel's own cap, as before, not cut by the transport's", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const file = Buffer.alloc(22 * 1024 * 1024);
  const files = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(file) });
  stops.push(() => files.stop(true));
  const big: SlackTransport = {
    fetch: (url, init) => bunTransport().fetch(String(url).replace("https://files.slack.com", `http://127.0.0.1:${files.port}`), init),
    socket: url => bunTransport().socket(url),
  };
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info() {}, error() {} }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => ({ on() {}, start: async () => {}, disconnect: async () => {} }), transport: big }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  const download = channel.download({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 }, new AbortController().signal);
  await expect(download).rejects.toBeInstanceOf(DownloadRefused);
  await expect(download).rejects.toThrow("Slack file exceeds 20 MB");
}, 20_000);

/** Slack's real hosts sent to the fake: the Web API's, and the WebSocket hosts it hands out (Bun's transport below). */
function toFake(fake: ReturnType<typeof fakeSlack>, opened: string[] = []): SlackTransport {
  const real = bunTransport();
  return {
    fetch: (url, init) => real.fetch(String(url).replace("https://slack.com/api/", fake.api).replace("https://files.slack.com", `http://127.0.0.1:${fake.port}`), init),
    socket: (url, options) => { opened.push(new URL(url).host); return real.socket(url.replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${fake.port}`), options); },
  };
}

test("against Slack's own Web API, only wss URLs on the Socket Mode hosts the plugin declares are opened; the others are an error naming the host alone, never the URL", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const handed = ["ws://wss-primary.slack.com/link/?ticket=t0", "wss://evil.example/link/?ticket=t1", "wss://slack.com.evil.example/link/?ticket=t2", "wss://u:p@wss-primary.slack.com/link/?ticket=t3", "wss://slack.com/link/?ticket=t4", "wss://wss-tertiary.slack.com/link/?ticket=t5", "wss://wss-primary.slack.com:8443/link/?ticket=t6", "not a url", "wss://wss-backup.slack.com/link/?ticket=t8"];
  let asked = 0;
  fake.on("apps.connections.open", () => ({ ok: true, url: handed[asked++] }));
  const opened: string[] = [];
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, transport: toFake(fake, opened), clientPingTimeoutMs: 20, maxReconnectMs: 20 });
  const errors: unknown[] = [];
  socket.on("error", error => errors.push(error));
  stops.push(() => socket.disconnect());
  await socket.start();
  expect(opened).toEqual(["wss-backup.slack.com"]);
  expect(socket.host).toBe("wss-backup.slack.com");
  const said = (host: string) => `Error: Slack handed out Socket Mode host ${host}, which this Household's Slack plugin doesn't connect to`;
  expect(errors.map(String)).toEqual([said("wss-primary.slack.com"), said("evil.example"), said("slack.com.evil.example"), said("wss-primary.slack.com"), said("slack.com"), said("wss-tertiary.slack.com"), said("wss-primary.slack.com"), said("(an address that is no host name)")]);
  expect(JSON.stringify(errors.map(String))).not.toMatch(/ticket|t\d/);
});

test("every hello says its host; the bot logs each new Socket Mode host once, for QA's list of hosts", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const hosts = ["wss-primary.slack.com", "wss-backup.slack.com", "wss-primary.slack.com"];
  let asked = 0;
  fake.on("apps.connections.open", () => ({ ok: true, url: `wss://${hosts[asked++] ?? "wss-primary.slack.com"}/link/?ticket=t${asked}` }));
  const infos: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info: message => infos.push(message), error() {} }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => new SlackSocketMode({ runtime: testRuntime(), appToken: APP, transport: toFake(fake), clientPingTimeoutMs: 50 }) }));
  const connected: unknown[] = [];
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => fake.sockets.length === 1 && infos.length === 1);
  for (const at of [1, 2]) { fake.send({ type: "disconnect", reason: "refresh_requested" }); await waitFor(() => fake.sockets.length === at + 1, 3000); }
  await waitFor(() => fake.sockets[2]!.frames !== undefined);
  await Bun.sleep(100);
  expect(infos).toEqual(["Slack Socket Mode connected to wss-primary.slack.com", "Slack Socket Mode connected to wss-backup.slack.com"]);
  // The fake's own socket URLs again (never Slack's real hosts, which only the transport above maps to the fake).
  fake.on("apps.connections.open", () => undefined);
  const client = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api });
  client.on("connected", host => connected.push(host));
  stops.push(() => client.disconnect());
  await client.start();
  expect(connected).toEqual(["127.0.0.1"]);
}, 10_000);

test("a revoked app-level token while running: said once per change, the channel's problem in the owner's words, gone once accepted", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  let refusing: string | undefined;
  fake.on("apps.connections.open", () => (refusing ? { ok: false, error: refusing } : undefined));
  const errors: string[] = [], infos: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info: message => infos.push(message), error: message => errors.push(message) }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 30, maxReconnectMs: 30 }) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => infos.length === 1);
  expect(channel.readerProblem()).toBeUndefined();
  const asked = () => fake.http.filter(request => request.path === "/api/apps.connections.open").length;
  refusing = "invalid_auth";
  let before = asked();
  fake.sockets[0]!.ws.close(1001);
  await waitFor(() => asked() > before + 3, 3000);
  expect(errors).toEqual(["Slack refused the app-level token (invalid_auth): check it"]);
  expect(channel.readerProblem()).toBe("Slack refused the app-level token (invalid_auth): check it");
  refusing = "account_inactive";
  before = asked();
  await waitFor(() => asked() > before + 3, 3000);
  expect(errors).toEqual(["Slack refused the app-level token (invalid_auth): check it", "Slack refused the app-level token (account_inactive): check it"]);
  refusing = undefined;
  await waitFor(() => fake.sockets.length === 2, 3000);
  await waitFor(() => channel.readerProblem() === undefined);
  expect(infos).toEqual(["Slack Socket Mode connected to 127.0.0.1", "Slack accepts the app-level token again"]);
  for (const line of [...errors, ...infos]) expect(line).not.toContain(APP.slice(5));
}, 10_000);

test("an outage while running: said once as it starts and once as it ends, never each try; the channel's problem meanwhile", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  let down = false;
  fake.on("apps.connections.open", () => (down ? new Response("down", { status: 503 }) : undefined));
  const errors: string[] = [], infos: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info: message => infos.push(message), error: message => errors.push(message) }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 30, maxReconnectMs: 30 }) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => infos.length === 1);
  const asked = () => fake.http.filter(request => request.path === "/api/apps.connections.open").length;
  down = true;
  const before = asked();
  fake.sockets[0]!.ws.close(1001);
  await waitFor(() => asked() > before + 4, 3000);
  expect(errors).toEqual(["Slack can't be reached; Household keeps reconnecting"]);
  expect(channel.readerProblem()).toBe("Slack can't be reached; Household keeps reconnecting");
  down = false;
  await waitFor(() => fake.sockets.length === 2, 3000);
  await waitFor(() => channel.readerProblem() === undefined);
  expect(infos).toEqual(["Slack Socket Mode connected to 127.0.0.1", "Slack is reachable again: Socket Mode connected"]);
  expect(errors).toHaveLength(1);
}, 10_000);

test("Slack unreachable from the first start: said once, the channel's problem, until it connects", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  fake.on("auth.test", () => new Response("down", { status: 503 }));
  const errors: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info() {}, error: message => errors.push(message) }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api }) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => errors.length === 1);
  expect(channel.readerProblem()).toBe("Slack connection failed (check the bot and app tokens, and that Socket Mode is on); Household tries again every 30 s");
  await channel.stop();
  expect(channel.readerProblem()).toBeUndefined();
});

test("a token refused from the first start: said once, the channel's problem, and the bot's 30 s retry as before", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  fake.on("apps.connections.open", () => ({ ok: false, error: "invalid_auth" }));
  const errors: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info() {}, error: message => errors.push(message) }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api }) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => errors.length === 1);
  expect(errors).toEqual(["Slack refused the app-level token (invalid_auth): check it"]);
  expect(channel.readerProblem()).toBe("Slack refused the app-level token (invalid_auth): check it");
  await channel.stop();
  expect(channel.readerProblem()).toBeUndefined();
});

test("a socket that opens only after the stop is closed (1000) at once, and hands nothing over", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let asked = false;
  const real = bunTransport();
  const late: SlackTransport = { fetch: real.fetch, socket: async (url, options) => { asked = true; await gate; return real.socket(url, options); } };
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, transport: late });
  const events: unknown[] = [];
  socket.on("slack_event", event => events.push(event));
  socket.on("connected", host => events.push(host));
  const started = socket.start().catch((error: unknown) => error);
  await waitFor(() => asked);
  await socket.disconnect();
  release();
  await waitFor(() => fake.sockets.length === 1 && fake.sockets[0]!.ws !== undefined);
  fake.send({ type: "events_api", envelope_id: "late", payload: { x: 1 } });
  await waitFor(() => fake.sockets[0]!.closedBy !== undefined);
  expect(fake.sockets[0]!.closedBy).toBe(1000);
  await Bun.sleep(100);
  expect(events).toEqual([]);
  expect(fake.sockets[0]!.frames).toEqual([]);
  expect(String(await started)).toBe("Error: Slack Socket Mode stopped");
});

test("disconnect envelopes in a row: each reconnect waits one ping timeout, the failures counted afresh after each good open", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 300 });
  stops.push(() => socket.disconnect());
  await socket.start();
  const gaps: number[] = [];
  for (let at = 1; at <= 4; at++) {
    const sent = Date.now();
    fake.send({ type: "disconnect", reason: "refresh_requested" });
    await waitFor(() => fake.sockets.length === at + 1, 3000);
    gaps.push(Date.now() - sent);
  }
  for (const gap of gaps) { expect(gap).toBeGreaterThanOrEqual(250); expect(gap).toBeLessThan(550); }
}, 10_000);

test("no acknowledgement goes out while the socket closes", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const deaf = rawSocketServer({ pong: true, onOpen: connection => { connection.text(JSON.stringify({ type: "hello" })); connection.text(JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { x: 1 } })); } });
  stops.push(() => deaf.stop());
  fake.on("apps.connections.open", () => ({ ok: true, url: `ws://127.0.0.1:${deaf.port}/link/` }));
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, closeTimeoutMs: 3000 });
  const events: { ack(): Promise<void> }[] = [];
  socket.on("slack_event", event => events.push(event as never));
  stops.push(() => socket.disconnect());
  await socket.start();
  await waitFor(() => events.length === 1);
  deaf.connections[0]!.text(JSON.stringify({ type: "disconnect", reason: "warning" }));
  await waitFor(() => deaf.connections[0]!.closedBy === 1000);
  await expect(events[0]!.ack()).rejects.toThrow("Slack's socket is not open");
  await Bun.sleep(50);
  expect(deaf.connections[0]!.received.filter(frame => frame.op === 1)).toEqual([]);
}, 10_000);

test("a stopped client hears nothing more from the socket it is still closing", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  // A socket that still delivers after its close frame went (Bun's stops; another transport may not).
  let deliver!: (data: string) => void;
  const closes: number[] = [];
  const scripted: SlackTransport = {
    fetch: bunTransport().fetch,
    async socket() {
      return { protocol: "", send() {}, close(code) { closes.push(code ?? 0); }, onMessage(listener) { deliver = listener; }, onClose() {} } satisfies SlackSocket;
    },
  };
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, transport: scripted, closeTimeoutMs: 200 });
  const heard: unknown[] = [];
  socket.on("slack_event", event => heard.push(event));
  socket.on("connected", host => heard.push(host));
  const started = socket.start();
  await waitFor(() => !!deliver);
  deliver(JSON.stringify({ type: "hello" }));
  await started;
  heard.length = 0;
  const stopped = socket.disconnect();
  expect(closes).toEqual([1000]);
  deliver(JSON.stringify({ type: "events_api", envelope_id: "after", payload: { x: 1 } }));
  deliver(JSON.stringify({ type: "hello" }));
  await stopped;
  expect(heard).toEqual([]);
}, 10_000);

test("a server that never answers the upgrade: the socket's open times out (30 s unless told), an error, then a reconnect", async () => {
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  stops.push(() => silent.stop(true));
  const at = Date.now();
  // Bounded: a socket with no open timeout would wait forever, and this would hang instead of failing. The race tells
  // the two apart, its 5 s far from the 300 ms: no tighter clock that a busy machine could overrun.
  await expect(Promise.race([bunTransport().socket(`ws://127.0.0.1:${silent.port}/link/?ticket=x`, { timeoutMs: 300 }), Bun.sleep(5000).then(() => "still waiting")])).rejects.toThrow("Slack's socket did not open");
  expect(Date.now() - at).toBeGreaterThanOrEqual(280);

  const fake = fakeSlack();
  stops.push(() => fake.stop());
  fake.on("apps.connections.open", () => ({ ok: true, url: `ws://127.0.0.1:${silent.port}/link/` }));
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, openTimeoutMs: 200, clientPingTimeoutMs: 100 });
  const errors: unknown[] = [];
  socket.on("error", error => errors.push(error));
  void socket.start().catch(() => {});
  stops.push(() => socket.disconnect());
  await waitFor(() => errors.length >= 2, 3000);
  expect(String(errors[0])).toBe("Error: Slack's socket could not be opened");
}, 10_000);

test("a stop and a start at once: the new start opens its own socket, the old one is closed, nothing of it lingers", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const socket = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api });
  const events: { ack(): Promise<void> }[] = [];
  socket.on("slack_event", event => events.push(event as never));
  stops.push(() => socket.disconnect());
  await socket.start();
  const stopped = socket.disconnect();
  await socket.start();
  await stopped;
  expect(fake.sockets).toHaveLength(2);
  expect(fake.sockets[0]!.closedBy).toBe(1000);
  fake.send({ type: "events_api", envelope_id: "e1", payload: { x: 1 } });
  await waitFor(() => events.length === 1);
  await events[0]!.ack();
  await waitFor(() => fake.sockets[1]!.frames.length === 1);

  // Stopped while apps.connections.open is under way, started again: only the new start's socket opens.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const real = bunTransport();
  const slow: SlackTransport = { fetch: async (url, init) => { if (calls++ === 0) await gate; return real.fetch(url, init); }, socket: real.socket };
  const again = new SlackSocketMode({ runtime: testRuntime(), appToken: APP, apiBase: fake.api, transport: slow });
  stops.push(() => again.disconnect());
  const first = again.start().catch((error: unknown) => error);
  await waitFor(() => calls === 1);
  void again.disconnect();
  const second = again.start();
  await second;
  release();
  expect(String(await first)).toBe("Error: Slack Socket Mode stopped");
  await Bun.sleep(150);
  expect(fake.sockets).toHaveLength(3);
}, 10_000);

test("an upload URL that is not Slack's upload host (files.slack.com, the one file host the plugin declares) is refused before any byte or token goes out; that host is said once", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const infos: string[] = [];
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info: message => infos.push(message), error() {} }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => ({ on() {}, start: async () => {}, disconnect: async () => {} }), transport: toFake(fake) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  const inbox = { id: "inbox", kind: "house-inbox" as const, title: "Inbox" };
  const file = { kind: "document" as const, name: "a.txt", bytes: new Uint8Array([1]) };
  for (const upload_url of ["http://files.slack.com/upload/v1/x", "https://upload.slack.com/upload/v1/x", "https://evil.example/upload/v1/x", "https://files.slack.com.evil.example/upload/v1/x", "https://files.slack.com:8443/upload/v1/x", "https://u:p@files.slack.com/upload/v1/x", "not a url"]) {
    fake.once("files.getUploadURLExternal", { ok: true, upload_url, file_id: "F0UPLOAD1" });
    await expect(channel.sendAttachment(inbox, file)).rejects.toThrow();
  }
  expect(fake.http.filter(request => !request.path.startsWith("/api/files.getUploadURLExternal") && !request.path.startsWith("/api/auth.test") && !request.path.startsWith("/api/conversations.info"))).toEqual([]);
  await channel.sendAttachment(inbox, file);
  await channel.sendAttachment(inbox, file);
  expect(infos.filter(info => info.startsWith("Slack file uploads"))).toEqual(["Slack file uploads go to files.slack.com"]);
});

test("a download URL Slack gives that is not on files.slack.com (even another of the plugin's own hosts) is refused before any byte or token goes out", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const asked: string[] = [];
  const inner = toFake(fake);
  const transport: SlackTransport = { fetch: (url, init) => { asked.push(String(url)); return inner.fetch(url, init); }, socket: inner.socket };
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state: new Map(), log: { info() {}, error() {} }, api: new SlackWebApi(BOT, testRuntime(), fake.api), socket: () => ({ on() {}, start: async () => {}, disconnect: async () => {} }), transport }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  const file = { kind: "document" as const, file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 };
  for (const url of ["https://slack.com/files-pri/TTEST-F0FILE1/download/a.txt", "https://wss-primary.slack.com/files-pri/TTEST-F0FILE1/download/a.txt", "http://files.slack.com/files-pri/TTEST-F0FILE1/download/a.txt", "https://files.slack.com:8443/files-pri/TTEST-F0FILE1/download/a.txt", "https://u:p@files.slack.com/files-pri/TTEST-F0FILE1/download/a.txt"]) {
    fake.once("files.info", { ok: true, file: { id: "F0FILE1", size: 10, url_private_download: url } });
    await expect(channel.download(file, new AbortController().signal)).rejects.toBeInstanceOf(DownloadRefused);
  }
  expect(asked.filter((url) => !url.includes("/api/"))).toEqual([]);
  // Slack's own file host is taken.
  expect(new TextDecoder().decode(await channel.download(file, new AbortController().signal))).toBe("file bytes");
});
