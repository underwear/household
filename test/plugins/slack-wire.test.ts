import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SlackBot } from "../../src/plugins/slack/bot.ts";
import { SlackChannel } from "../../src/plugins/slack/channel.ts";
import { isSlackError, SlackWebApi } from "../../src/plugins/slack/api.ts";
import { SlackSocketMode, type SocketClient } from "../../src/plugins/slack/socket.ts";
import { botOptions, testRuntime } from "./slack-kit";
import type { InboundMessage, MessageRef, PostRef } from "../../src/core/channel";
import { waitFor } from "../helpers";
import { fakeSlack, rawSocketServer, type FakeSlack } from "./slack-fake";

/**
 * The Slack client's wire, recorded from the client Household shipped through v0.21 (`@slack/web-api` 8.3.0 and
 * `@slack/socket-mode` 3.1.1, at the commit that added this test, where `client` built those) and checked against the
 * client that replaced it: the same requests, bodies byte for byte, the same frames, the same outcomes. The fixture is
 * never recorded again from the new client: that would prove nothing.
 */
const client = {
  api: (token: string, base: string) => new SlackWebApi(token, testRuntime(), base),
  socket: (appToken: string, base: string, ping: { client?: number; server?: number } = {}): SocketClient => new SlackSocketMode({
    runtime: testRuntime(), appToken, apiBase: base, ...(ping.client ? { clientPingTimeoutMs: ping.client } : {}), ...(ping.server ? { serverPingTimeoutMs: ping.server } : {}),
  }),
};

const BOT = "xoxb-synthetic-wire-test-0000000000";
const APP = "xapp-synthetic-wire-test-0000000000";
const FIXTURE = `${import.meta.dir}/../fixtures/slack-wire.json`;
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** Private file and upload URLs are Slack's (https, files.slack.com): sent to the fake instead, as they are. */
function routeFiles(fake: FakeSlack) {
  const original = globalThis.fetch;
  const routed = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol === "https:" && url.hostname === "files.slack.com") return original(`http://127.0.0.1:${fake.port}${url.pathname}${url.search}`, init);
    return original(input, init);
  }) as typeof fetch;
  globalThis.fetch = Object.assign(routed, { preconnect: original.preconnect });
  return () => { globalThis.fetch = original; };
}

/** What a run sent, the fake's port and the frames' timing taken out. */
function wire(fake: FakeSlack) {
  return {
    http: fake.http.map(request => ({ ...request, body: request.body.replaceAll(String(fake.port), "PORT") })),
    sockets: fake.sockets.map(({ path, query, headerNames, frames, closedBy }) => ({ path, query, headerNames, frames, closedBy })),
  };
}

test("the messenger's requests and frames are the recorded ones, byte for byte", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  stops.push(routeFiles(fake));
  const errors: string[] = [], infos: string[] = [];
  const state = new Map<string, string>();
  const bot = new SlackBot(botOptions({ token: BOT, appToken: APP, state, log: { info: message => infos.push(message), error: message => errors.push(message) }, api: client.api(BOT, fake.api), socket: () => client.socket(APP, fake.api, { client: 900 }) }));
  const channel = new SlackChannel(bot, "TTEST:DTEST");
  const pet = { id: "pet:sibling@slack-private:TTEST:DTEST", kind: "pet-thread" as const, title: "🐾 Sibling & co" };
  const main = { id: "inbox", kind: "house-inbox" as const, title: "Inbox" };
  const received: InboundMessage[] = [];
  channel.start(async message => { received.push(message); return message.kind === "choice" ? "Only the owner can answer this." : undefined; });
  let stopped = false;
  stops.push(async () => { if (!stopped) await channel.stop(); });
  await waitFor(() => fake.sockets.length === 1 && infos.length === 1);

  const [first] = await channel.post(pet, "Plan: *bold* & <tag> 🐾 a+b=c?d/e!'()*~ <!channel>\nsecond line");
  const [card] = await channel.notice(pet, "Allow api.example.com?", [["Allow"], ["Deny"]]);
  await channel.editPost(pet, first!, "Edited *text*", [["Continue"]]);
  await channel.setChoices(card!, [], "Allowed by the owner");
  const status = await channel.postStatus(pet, { state: "working", line: "Reading files", stop: "Stop" });
  await channel.editStatus(status, { state: "over", title: "Done" });
  await channel.dropStatus(status);
  const theirs = "slack.TTEST.DTEST.1700000001.000001" as MessageRef;
  await channel.react(theirs, "👀");
  await channel.react(theirs, "👍");
  expect(await channel.placeLink(pet)).toBe("https://test.slack.com/archives/DTEST/p1700000000000001");
  await channel.retitle({ ...pet, title: "Renamed <bot>" });
  expect(await channel.sendAttachment(pet, { kind: "document", name: "notes & plan.txt", bytes: new TextEncoder().encode("hello file"), caption: "see <this>" })).toBe("slack.TTEST.DTEST.file.F0UPLOAD1" as PostRef);
  expect(new TextDecoder().decode(await channel.download({ kind: "document", file: "slack.TTEST.DTEST.file.F0FILE1" as never, size: 10 }, new AbortController().signal))).toBe("file bytes");
  fake.once("chat.postMessage", new Response("slow down", { status: 429, headers: { "retry-after": "0" } }));
  await channel.post(main, "After a pause");

  fake.send({ type: "events_api", envelope_id: "env-1", accepts_response_payload: false, retry_attempt: 0, retry_reason: "", payload: { team_id: "TTEST", api_app_id: "ATEST", event_id: "Ev1", event: { type: "message", channel: "DTEST", user: "UOWNER", ts: "1700000010.000001", text: "Hello <https://example.com|example.com> &amp; you" } } });
  await waitFor(() => received.length === 1 && fake.sockets[0]!.frames.length === 1);
  fake.send({ type: "interactive", envelope_id: "env-2", accepts_response_payload: false, payload: { type: "block_actions", team: { id: "TTEST" }, channel: { id: "DTEST" }, user: { id: "UGUEST", name: "guest" }, message: { ts: card, thread_ts: state.get(`slack.TTEST.DTEST.thread.${pet.id}`) }, container: { message_ts: card!.split(".").slice(-2).join("."), channel_id: "DTEST" }, actions: [{ action_id: "household_choice_1", value: "1", action_ts: "1700000020.000001", text: { type: "plain_text", text: "Deny" } }] } });
  await waitFor(() => received.length === 2 && fake.http.some(request => request.path.endsWith("/chat.postEphemeral")));
  fake.send({ type: "slash_commands", envelope_id: "env-3" });
  fake.send("not json");
  fake.sockets[0]!.ws.sendBinary(new Uint8Array([1, 2, 3]));
  await waitFor(() => errors.length === 1);

  fake.send({ type: "disconnect", reason: "refresh_requested", debug_info: { host: "applink-fake" } });
  await waitFor(() => fake.sockets.length === 2 && fake.sockets[0]!.closedBy !== undefined, 5000);
  fake.send({ type: "events_api", envelope_id: "env-4", payload: { team_id: "TTEST", event_id: "Ev2", event: { type: "message", channel: "DTEST", user: "UOWNER", ts: "1700000030.000001", text: "Again" } } });
  await waitFor(() => received.length === 3 && fake.sockets[1]!.frames.length === 1);
  fake.sockets[1]!.ws.close(1001, "going away");
  await waitFor(() => fake.sockets.length === 3, 5000);
  await Bun.sleep(400); // A few pings on the open socket.
  await channel.stop();
  stopped = true;
  await waitFor(() => fake.sockets[2]!.closedBy !== undefined);

  // The log names each socket host once now (three sockets, one host), and the upload host once, never a URL.
  expect(infos).toEqual(["Slack Socket Mode connected to 127.0.0.1", "Slack file uploads go to files.slack.com"]);
  const recorded = ["Slack Socket Mode connected"];
  const run = { ...wire(fake), received, state: Object.fromEntries([...state].sort(([a], [b]) => a.localeCompare(b))), errors, infos: recorded };
  for (const token of [BOT, APP]) {
    expect(JSON.stringify({ errors, infos, received, state: run.state, frames: run.sockets })).not.toContain(token.slice(5));
    expect(run.http.filter(request => request.body.includes(token.slice(5)))).toEqual([]);
  }
  // Pings go out on an open socket, in the SDK's words.
  expect(fake.sockets[2]!.pings.length).toBeGreaterThan(0);
  expect(fake.sockets[2]!.pings.every(ping => /^Ping from client \(\d+\)$/.test(ping))).toBe(true);
  expect(run).toEqual(JSON.parse(readFileSync(FIXTURE, "utf8")));
}, 20_000);

/**
 * What a call came to: its result, or its error's class, message and what it carries. Never the token. A refusal the
 * plugin makes is `lib.userError`'s with Slack's code (`isSlackError`): the class the SDK-era fixture calls SlackError.
 */
async function outcome(call: Promise<unknown>) {
  try { return { ok: await call }; }
  catch (error) {
    const e = error as Error & { code?: string; retryAfterMs?: number };
    for (const text of [e.message, String(e.stack), JSON.stringify(e)]) expect(text).not.toContain(BOT.slice(5));
    return { error: isSlackError(e) ? "SlackError" : e.constructor.name, message: e.message, ...(e.code !== undefined ? { code: e.code } : {}), ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}) };
  }
}

test("Web API answers come to the same results and errors: Slack's codes, rate limits, broken answers", async () => {
  const answers: Record<string, () => Response> = {
    ok: () => Response.json({ ok: true, team_id: "TTEST" }, { headers: { "x-oauth-scopes": " chat:write , im:history", "x-accepted-oauth-scopes": "chat:write", "retry-after": "3" } }),
    "ok-truthy": () => Response.json({ ok: 1, x: 1 }),
    "rate-2": () => new Response("slow", { status: 429, headers: { "retry-after": "2" } }),
    "rate-1.5": () => new Response("slow", { status: 429, headers: { "retry-after": "1.5" } }),
    "rate-0": () => new Response("slow", { status: 429, headers: { "retry-after": "0" } }),
    "rate-none": () => new Response("slow", { status: 429 }),
    "rate-text": () => new Response("slow", { status: 429, headers: { "retry-after": "soon" } }),
    "http-500": () => new Response("{\"ok\":false,\"error\":\"internal_error\"}", { status: 500 }),
    "http-201": () => Response.json({ ok: true }, { status: 201 }),
    redirect: () => new Response(null, { status: 302, headers: { location: "/api/ok" } }),
    "not-in-channel": () => Response.json({ ok: false, error: "not_in_channel" }),
    "odd-code": () => Response.json({ ok: false, error: "Weird-Code" }),
    "number-code": () => Response.json({ ok: false, error: 42 }),
    "no-code": () => Response.json({ ok: false }),
    "no-ok": () => Response.json({ team_id: "TTEST" }),
    "text-code": () => new Response("invalid_auth"),
    "text-html": () => new Response("<html>oops</html>"),
    "json-null": () => new Response("null"),
    "json-string": () => new Response("\"invalid_auth\""),
    "json-array": () => new Response("[]"),
  };
  const bodies: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    bodies.push(await request.text());
    return answers[new URL(request.url).pathname.slice(5)]?.() ?? new Response("missing", { status: 404 });
  } });
  stops.push(() => server.stop(true));
  const api = client.api(BOT, `http://127.0.0.1:${server.port}/api`);
  const results: Record<string, unknown> = {};
  for (const name of Object.keys(answers)) results[name] = await outcome(api.call(name));
  results.refused = await outcome(client.api(BOT, "http://127.0.0.1:1/api/").call("auth.test"));
  expect(results).toEqual({
    ok: { ok: { ok: true, team_id: "TTEST", response_metadata: { scopes: ["chat:write", "im:history"], acceptedScopes: ["chat:write"], retryAfter: 3 } } },
    "ok-truthy": { ok: { ok: 1, x: 1, response_metadata: {} } },
    "rate-2": { error: "RateLimited", message: "rate limited: retry after 2 s", retryAfterMs: 2000 },
    "rate-1.5": { error: "RateLimited", message: "rate limited: retry after 1 s", retryAfterMs: 1000 },
    "rate-0": { error: "RateLimited", message: "rate limited: retry after 0 s", retryAfterMs: 0 },
    "rate-none": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "rate-text": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "http-500": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "http-201": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    redirect: { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "not-in-channel": { error: "SlackError", message: "Slack refused the call: not_in_channel (the bot is not a member of this channel; ask your human to invite it)", code: "not_in_channel" },
    "odd-code": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "number-code": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "no-code": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "no-ok": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "text-code": { error: "SlackError", message: "Slack refused the call: invalid_auth", code: "invalid_auth" },
    "text-html": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "json-null": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "json-string": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    "json-array": { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
    refused: { error: "SlackError", message: "Slack refused the call: request_failed", code: "request_failed" },
  });
  // Parameters as Slack's SDK sent them: form fields, objects as JSON, nothing for undefined or null.
  bodies.length = 0;
  await api.call("ok", { channel: "D1", none: undefined, nil: null, list: [1, "a b"], object: { x: "y&z" }, yes: true, zero: 0, empty: "", text: "a b!'()*~ &=+?/ 🐾\n" });
  expect(bodies).toEqual(["channel=D1&list=%5B1%2C%22a%20b%22%5D&object=%7B%22x%22%3A%22y%26z%22%7D&yes=true&zero=0&empty=&text=a%20b!'()*~%20%26%3D%2B%3F%2F%20%F0%9F%90%BE%0A"]);
}, 10_000);

test("Socket Mode: a refusal for good fails the start; a passing one is retried after the delay", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  fake.once("apps.connections.open", { ok: false, error: "invalid_auth" });
  const refused = client.socket(APP, fake.api, { client: 300 });
  // Bounded: a client that retried a refusal for good would wait forever, and this would hang instead of failing.
  await expect(Promise.race([refused.start(), Bun.sleep(2000).then(() => "still waiting")])).rejects.toThrow("Slack refused the app-level token (invalid_auth)");
  await refused.disconnect();
  expect(fake.sockets).toHaveLength(0);

  fake.once("apps.connections.open", { ok: false, error: "internal_error" });
  const socket = client.socket(APP, fake.api, { client: 300 });
  stops.push(() => socket.disconnect());
  const started = Date.now();
  await socket.start();
  expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  expect(fake.http.map(request => [request.path, request.authorization, request.body])).toEqual([
    ["/api/apps.connections.open", `Bearer ${APP}`, ""], ["/api/apps.connections.open", `Bearer ${APP}`, ""], ["/api/apps.connections.open", `Bearer ${APP}`, ""],
  ]);
  expect(fake.sockets).toHaveLength(1);
}, 10_000);

test("Socket Mode: a socket that cannot connect is an error event, then a reconnect", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  let opened = 0;
  fake.on("apps.connections.open", () => ({ ok: true, url: opened++ === 0 ? "ws://127.0.0.1:1/link/?ticket=t0" : `ws://127.0.0.1:${fake.port}/link/?ticket=t${opened}` }));
  const socket = client.socket(APP, fake.api, { client: 300 });
  const errors: unknown[] = [];
  socket.on("error", error => errors.push(error));
  stops.push(() => socket.disconnect());
  await socket.start();
  expect(errors).toHaveLength(1);
  expect(String(errors[0])).not.toContain("ticket");
  expect(fake.http.filter(request => request.path === "/api/apps.connections.open")).toHaveLength(2);
}, 10_000);

test("Socket Mode: pongs that stop coming close the socket and reconnect; so do a server's pings that stop", async () => {
  const fake = fakeSlack();
  stops.push(() => fake.stop());
  const silent = rawSocketServer({ onOpen: connection => connection.text(JSON.stringify({ type: "hello" })) });
  stops.push(() => silent.stop());
  fake.on("apps.connections.open", () => ({ ok: true, url: `ws://127.0.0.1:${silent.port}/link/` }));
  const socket = client.socket(APP, fake.api, { client: 300 });
  stops.push(() => socket.disconnect());
  await socket.start();
  await waitFor(() => silent.connections.length === 2, 4000);
  // More than three pings unanswered, then a close frame; never answered, the socket is let go.
  expect(silent.connections[0]!.pings).toBeGreaterThan(3);
  expect(silent.connections[0]!.closedBy).toBe(1000);
  await socket.disconnect();

  const pinging = rawSocketServer({ pong: true, echoClose: true, onOpen: connection => { connection.text(JSON.stringify({ type: "hello" })); connection.frame(9, "server ping"); } });
  stops.push(() => pinging.stop());
  fake.on("apps.connections.open", () => ({ ok: true, url: `ws://127.0.0.1:${pinging.port}/link/` }));
  const watched = client.socket(APP, fake.api, { client: 3000, server: 400 });
  stops.push(() => watched.disconnect());
  await watched.start();
  await waitFor(() => pinging.connections[0]!.closedBy !== undefined, 3000);
  expect(pinging.connections[0]!.closedBy).toBe(1000);
}, 15_000);
