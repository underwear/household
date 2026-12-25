import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { SlackBot, SlackChannel } from "../../src/channel-adapters/slack";
import { SlackError, SlackWebApi } from "../../src/channel-adapters/slack/api";
import { SlackSocketMode } from "../../src/channel-adapters/slack/socket";
import { bunTransport, type SlackSocket, type SlackTransport } from "../../src/channel-adapters/slack/transport";
import { DownloadRefused } from "../../src/core/channel";
import { waitFor } from "../helpers";
import { fakeSlack, rawSocketServer } from "./slack-fake";

/** What the rewritten client does beyond the SDK's rules it keeps (slack-wire.test.ts): its own bounds and fixes. */
const BOT = "xoxb-synthetic-client-test-000000000";
const APP = "xapp-synthetic-client-test-000000000";
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** Bun's transport, its sockets cut down to what `ctx.net.socket` offers today: no ping, pong or terminate. */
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

test("only transport.ts reaches the network: the Web API, Socket Mode and files all go through the bot's transport", async () => {
  const dir = `${import.meta.dir}/../../src/channel-adapters/slack`;
  for (const file of readdirSync(dir).filter(name => name.endsWith(".ts") && name !== "transport.ts")) {
    expect({ file, hits: readFileSync(`${dir}/${file}`, "utf8").match(/(?<![.\w])fetch\(|new WebSocket\b|\bBun\.(connect|listen)\b/g) ?? [] }).toEqual({ file, hits: [] });
  }
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const seen: string[] = [];
  const real = bunTransport();
  const files = (url: string | URL) => String(url).replace("https://files.slack.com", `http://127.0.0.1:${fake.port}`);
  const transport: SlackTransport = {
    fetch(url, init) { seen.push(`fetch ${new URL(String(url)).pathname}`); return real.fetch(files(url).replace("https://slack.com/api/", fake.api), init); },
    socket(url) { seen.push(`socket ${new URL(url).pathname}`); return real.socket(url); },
  };
  const infos: string[] = [];
  const bot = new SlackBot({ token: BOT, appToken: APP, state: new Map(), log: { info: message => infos.push(message), error() {} }, transport });
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  await waitFor(() => infos.length === 1);
  await channel.sendAttachment({ id: "inbox", kind: "house-inbox", title: "Inbox" }, { kind: "document", name: "a.txt", bytes: new Uint8Array([1]) });
  await channel.download({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 }, new AbortController().signal);
  expect(seen).toEqual(["fetch /api/auth.test", "fetch /api/apps.connections.open", "socket /link/", "fetch /api/conversations.info", "fetch /api/files.getUploadURLExternal", "fetch /upload/v1/CwABAAAAXgo", "fetch /api/files.completeUploadExternal", "fetch /api/files.info", "fetch /files-pri/TTEST-F0FILE1/download/a.txt"]);
  expect(infos).toEqual(["Slack Socket Mode connected to 127.0.0.1"]);
}, 10_000);

test("a socket as ctx.net offers it (no ping frames) still starts, acks, reconnects and stops", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const socket = new SlackSocketMode({ appToken: APP, apiBase: fake.api, transport: pluginShaped(), clientPingTimeoutMs: 200 });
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
  const socket = new SlackSocketMode({ appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 100 });
  const errors: unknown[] = [];
  socket.on("error", error => errors.push(error));
  stops.push(() => socket.disconnect());
  await socket.start();
  // The token is revoked, then the network fails, then all is well again.
  fake.once("apps.connections.open", { ok: false, error: "invalid_auth" }, new Response("down", { status: 503 }));
  fake.sockets[0]!.ws.close(1001);
  await waitFor(() => fake.sockets.length === 2, 3000);
  expect(errors.map(String)).toEqual(["Error: Slack refused Socket Mode: invalid_auth", "Error: Slack could not be asked for a Socket Mode connection"]);
  for (const error of errors) expect(JSON.stringify([String(error), (error as Error).stack])).not.toContain(APP.slice(5));
}, 10_000);

test("a stop cuts a start short at every step, and no socket opens after it", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  // Waiting for apps.connections.open.
  let answer!: () => void;
  const slow: SlackTransport = { ...bunTransport(), fetch: async (url, init) => { await new Promise<void>(resolve => { answer = resolve; }); return bunTransport().fetch(url, init); } };
  const first = new SlackSocketMode({ appToken: APP, apiBase: fake.api, transport: slow });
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
  const second = new SlackSocketMode({ appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 60_000 });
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
  const socket = new SlackSocketMode({ appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 150, maxReconnectMs: 250 });
  stops.push(() => socket.disconnect());
  await socket.start();
  const gaps = times.slice(1).map((time, i) => time - times[i]!);
  expect(gaps).toHaveLength(3);
  expect(gaps[0]).toBeGreaterThanOrEqual(140); expect(gaps[0]).toBeLessThan(240);
  expect(gaps[1]).toBeGreaterThanOrEqual(240); expect(gaps[1]).toBeLessThan(340);
  expect(gaps[2]).toBeGreaterThanOrEqual(240); expect(gaps[2]).toBeLessThan(340);
  await socket.disconnect();

  times.length = 0;
  fake.on("apps.connections.open", () => (times.push(Date.now()) === 1 ? new Response("slow", { status: 429, headers: { "retry-after": "1" } }) : undefined));
  const limited = new SlackSocketMode({ appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 100 });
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
  const socket = new SlackSocketMode({ appToken: APP, apiBase: fake.api, closeTimeoutMs: 300 });
  await socket.start();
  const at = Date.now();
  await socket.disconnect();
  expect(Date.now() - at).toBeGreaterThanOrEqual(280);
  expect(Date.now() - at).toBeLessThan(1500);
  expect(deaf.connections[0]!.closedBy).toBe(1000);
  await waitFor(() => deaf.connections[0]!.ended);
}, 10_000);

test("acks go out on the socket open now; one when none is open fails, and envelopes of other shapes are skipped", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const socket = new SlackSocketMode({ appToken: APP, apiBase: fake.api, clientPingTimeoutMs: 100 });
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
  const slow = new SlackWebApi(BOT, `http://127.0.0.1:${server.port}/api/`, bunTransport(), 100);
  await expect(slow.call("auth.test")).rejects.toEqual(new SlackError("request_failed"));

  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const redirecting: SlackTransport = {
    fetch: (url, init) => String(url).startsWith("https://files.slack.com/") ? Promise.resolve(new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })) : bunTransport().fetch(url, init),
    socket: url => bunTransport().socket(url),
  };
  const bot = new SlackBot({ token: BOT, appToken: APP, state: new Map(), log: { info() {}, error() {} }, api: new SlackWebApi(BOT, fake.api), socket: () => ({ on() {}, start: async () => {}, disconnect: async () => {} }), transport: redirecting });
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
  const bot = new SlackBot({ token: BOT, appToken: APP, state: new Map(), log: { info() {}, error() {} }, api: new SlackWebApi(BOT, fake.api), socket: () => ({ on() {}, start: async () => {}, disconnect: async () => {} }), transport: big });
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  channel.start(async () => {});
  stops.push(() => channel.stop());
  const download = channel.download({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 1 }, new AbortController().signal);
  await expect(download).rejects.toBeInstanceOf(DownloadRefused);
  await expect(download).rejects.toThrow("Slack file exceeds 20 MB");
}, 20_000);
