import { afterEach, expect, test } from "bun:test";
import { HttpChannel, HttpListener, type HttpEndpointOptions, type HttpLog } from "../../src/plugins/http-channel/channel.ts";
import { httpTokenCheck as tokenCheckOf, isHttpSlug } from "../../src/plugins/http-channel/kind.ts";
import { REFUSAL_FOLDING, RefusalFolding, sourceOf, type RefusalLine } from "../../src/plugins/http-channel/refusals.ts";
import { pluginLib } from "../../src/app/plugin-host";
import { testRuntime } from "./http-channel-kit";
import type { PluginConnection } from "../../src/core/plugin";
import { createHash } from "node:crypto";
import { readLog } from "../../src/app/household-log";
import { EventLog } from "../../src/infra/event-log";
import { QUEUED_UNAVAILABLE, type Choices, type InboundMessage, type MessageRef, type Place, type SenderRef } from "../../src/core/channel";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { tempDir, waitFor } from "../helpers";

/*
 * The HTTP channel plugin's endpoints (p3-design.md §5), on a runtime as its ctx gives it (`testRuntime`: a server on a
 * free port, timers, a log): requests, tokens, turns, the refusals' log. The plugin's life in the host (its ports close
 * when it is off, the port rules) is http-channel-plugin.test.ts's.
 */

const TOKEN = "s3cret-token-of-the-endpoint";
const httpTokenCheck = tokenCheckOf(pluginLib());
/** A listener on a free port of this computer, its runtime the test's with `log`. */
const listenerOn = (log: HttpLog, now?: () => number, idleSeconds?: number, refusalLog?: ReturnType<typeof options>) => new HttpListener("127.0.0.1", 0, testRuntime(log), now, idleSeconds, refusalLog);
/** How the listener's options are given in a test: the defaults, with some changed. */
const options = (changed: Partial<typeof REFUSAL_FOLDING & { flushMs: number; backlog: number; problems: number; sweepMs: number; drainMs: number }>) =>
  ({ flushMs: 20, backlog: 1000, problems: 100, sweepMs: 60_000, drainMs: 2000, ...REFUSAL_FOLDING, ...changed });
/** How an unknown path is said: its length and digest, never the path. */
const unknownPath = (path: string) => `a path of ${path.length} characters (#${createHash("sha256").update(path).digest("hex").slice(0, 8)})`;
const place: Place = { id: "pet:sibling@http-endpoint:homepod", kind: "pet-thread", title: "🤖 Sibling" };
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A log into `lines`; what is written without holding up the caller is marked with its level, `(info)` or `(error)`. */
const logInto = (lines: string[]) => ({
  info: (line: string) => void lines.push(line),
  error: (line: string) => void lines.push(line),
  infoAsync: async (line: string) => void lines.push(`(info) ${line}`),
  errorAsync: async (line: string) => void lines.push(`(error) ${line}`),
});

/** An endpoint on a free port of this computer, started: what it passed on, and what it logged. */
function setup(options: Partial<HttpEndpointOptions> = {}, listener?: HttpListener) {
  const lines: string[] = [];
  const log = logInto(lines);
  const server = listener ?? listenerOn(log);
  if (!listener) stops.push(() => server.close());
  const channel = new HttpChannel(server, { slug: "homepod", authHeader: "Authorization", token: TOKEN, replyText: "Got it.", waitSeconds: 5, ...options });
  channel.setMainPlace(place.id);
  const received: InboundMessage[] = [];
  channel.start(async (message) => void received.push(message));
  stops.push(() => channel.stop());
  const url = `http://127.0.0.1:${server.port}/${options.slug ?? "homepod"}`;
  const ask = (body: string | object = { text: "turn on the lights" }, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }, init: RequestInit = {}) =>
    fetch(url, { method: "POST", headers: { ...(typeof body === "string" ? { "content-type": "text/plain" } : { "content-type": "application/json" }), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body), ...init });
  /**
   * The bot's turn on `answers` (the last message passed on, unless said), as Household's live status drives it:
   * typing first, aborted when the turn ends; `say` is a post of that turn.
   */
  const turn = (answers: MessageRef[] = received.slice(-1).map((message) => message.ref)) => {
    const controller = new AbortController();
    void channel.typing(place, controller.signal, answers);
    const say = (text: string, choices?: Choices) => channel.post(place, text, choices, undefined, answers);
    return { signal: controller.signal, end: () => controller.abort(), say, answers };
  };
  return { channel, listener: server, url, ask, received, lines, turn };
}

test("only a request with the token reaches the bot: Bearer in Authorization; anything else is a bare 401, logged without what it carried", async () => {
  const { ask, received, lines, url, listener } = setup({ waitSeconds: 0 });
  const refused: Record<string, string>[] = [
    {},
    { authorization: `Bearer ${TOKEN}x` },
    { authorization: TOKEN }, // no scheme
    { authorization: `Basic ${TOKEN}` },
    { "x-token": TOKEN }, // another header
  ];
  for (const headers of refused) {
    const response = await ask({ text: "hi" }, headers);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  }
  // Never in the query string.
  expect((await fetch(`${url}?token=${TOKEN}`, { method: "POST", body: "hi" })).status).toBe(401);
  expect(received).toEqual([]);
  await waitFor(() => lines.length === 2); // logged a moment later, off the requests' path
  // Written without holding up the serving loop, a moment after the answers, as information: the first of each
  // reason as it comes, the repeats counted.
  const missing = "(info) HTTP endpoint /homepod: a request from 127.0.0.1 without a token was refused";
  const wrong = "(info) HTTP endpoint /homepod: a request from 127.0.0.1 with a wrong token was refused";
  expect(lines).toEqual([missing, wrong]); // another header than the endpoint's carries none
  const ok = await ask({ text: "hi" }, { authorization: `bearer  ${TOKEN}` });
  expect(ok.status).toBe(200);
  await waitFor(() => received.length === 1);
  expect(received[0]).toMatchObject({ kind: "text", text: "hi", place: place.id, from: { ref: "http.homepod", name: "HTTP caller" }, external: {} });
  listener.close(); // the counts are said
  await waitFor(() => lines.length === 4);
  expect(lines[2]).toMatch(/^\(info\) HTTP endpoint \/homepod: 2 more requests from 127\.0\.0\.1 without a token were refused in \d+ s$/);
  expect(lines[3]).toMatch(/^\(info\) HTTP endpoint \/homepod: 2 more requests from 127\.0\.0\.1 with a wrong token were refused in \d+ s$/);
  expect(lines.some((line) => line.includes(TOKEN))).toBe(false);
});

test("another header carries the token alone; the method, the path and the body are checked", async () => {
  const { ask, received, url } = setup({ authHeader: "X-Household-Token", waitSeconds: 0 });
  expect((await ask({ text: "hi" }, { authorization: `Bearer ${TOKEN}` })).status).toBe(401);
  expect((await ask({ text: "hi" }, { "x-household-token": `Bearer ${TOKEN}` })).status).toBe(401);
  const headers = { "x-household-token": TOKEN };
  expect((await fetch(url, { headers })).status).toBe(405);
  expect((await fetch(url)).status).toBe(401); // the method only once the token is right
  expect((await fetch(`${url}-not`, { method: "POST", headers })).status).toBe(401);
  expect((await ask({ text: "  " }, headers)).status).toBe(400);
  expect((await ask({ words: "hi" }, headers)).status).toBe(400);
  expect((await ask("{not json", { ...headers, "content-type": "application/json" })).status).toBe(400);
  expect((await ask("x".repeat(17 * 1024), headers)).status).toBe(413);
  expect(received).toEqual([]);
  expect(await (await ask("plain words\n", headers)).text()).toBe("Got it.");
  expect(await (await ask({ text: "json words" }, headers)).text()).toBe("Got it.");
  await waitFor(() => received.length === 2);
  expect(received.map((message) => message.kind === "text" && message.text)).toEqual(["plain words", "json words"]);
  expect(new Set(received.map((message) => message.ref)).size).toBe(2); // fresh refs: never a replay
});

test("an address that keeps trying without the token is refused for a while, but the right token still gets in", async () => {
  const { ask } = setup({ waitSeconds: 0 });
  for (let i = 0; i < 10; i++) expect((await ask({ text: "hi" }, {})).status).toBe(401);
  expect((await ask({ text: "hi" }, { authorization: "Bearer wrong-token-0123456789" })).status).toBe(429);
  expect((await ask()).status).toBe(200);
});

test("waiting 0: the reply text at once, and the bot still gets the message; what it says then reaches nobody", async () => {
  const { ask, received, turn, channel } = setup({ waitSeconds: 0 });
  const response = await ask({ text: "add milk" }, { authorization: `Bearer ${TOKEN}`, accept: "application/json" });
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual({ reply: "Got it.", answered: false });
  await waitFor(() => received.length === 1);
  await expect(turn().say("added")).rejects.toThrow("reached nobody");
  expect(channel.awaits([received[0]!.ref])).toBe(false); // nobody waits: a turn's closing words are not posted either
});

test("the bot's turn is the answer: its posts and Household's notices, joined, once the turn ends", async () => {
  const { ask, received, turn, channel } = setup();
  const answer = ask();
  await waitFor(() => received.length === 1);
  const { end, say, answers } = turn();
  expect(channel.awaits(answers)).toBe(true);
  await say("Looking…");
  await channel.notice(place, "<b>Lights</b> &amp; fans &lt;on&gt;", undefined, "html", answers); // about its message
  await channel.notice(place, "About another request's message.", undefined, "plain", ["http.homepod.other" as MessageRef]);
  await channel.notice(place, "About no message at all.");
  await say("Done: the lights are on.");
  await expect(channel.notice(place, "Allow?", [["Yes", "No"]])).rejects.toThrow("no choices"); // a card cannot be shown here
  await expect(say("Which room?", [["Kitchen", "Hall"]])).rejects.toThrow("no buttons"); // nor the bot's buttons
  expect(await channel.postStatus()).toBeString(); // status posts are nothing here
  end();
  const response = await answer;
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe("Looking…\n\nLights & fans <on>\n\nDone: the lights are on.");
  await expect(say("one more thing")).rejects.toThrow("reached nobody"); // late: after the answer
  expect(channel.awaits(answers)).toBe(false);
});

test("a bot that cannot run now: the request is answered at once that its message is queued, never left waiting for a turn", async () => {
  const { url, channel } = setup({ waitSeconds: 30 });
  channel.start(async () => QUEUED_UNAVAILABLE);
  const ask = (accept: string) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept }, body: JSON.stringify({ text: "turn on the lights" }) });
  const json = await ask("application/json");
  expect([json.status, await json.json()]).toEqual([202, { reply: "Queued: the bot can't run right now. Your message is kept, and reaches it once it can.", answered: false, queued: true, unavailable: true }]);
  const plain = await ask("text/plain");
  expect([plain.status, await plain.text()]).toEqual([202, "Queued: the bot can't run right now. Your message is kept, and reaches it once it can."]);
});

test("answered without waiting for a turn (no wait, or behind a waiting request): a bot that cannot run is said at once; a slow handover is waited for a moment only", async () => {
  const unavailable = "Queued: the bot can't run right now. Your message is kept, and reaches it once it can.";
  const zero = setup({ waitSeconds: 0 });
  zero.channel.start(async () => QUEUED_UNAVAILABLE);
  const at = await zero.ask("turn on the lights");
  expect([at.status, await at.text()]).toEqual([202, unavailable]);
  // Behind a request that waits: the same.
  const { channel, ask, received } = setup({ slug: "kitchen", waitSeconds: 30 });
  let unable = false;
  channel.start(async (message) => { received.push(message); return unable ? QUEUED_UNAVAILABLE : undefined; });
  const first = ask();
  await waitFor(() => received.length === 1);
  unable = true;
  const second = await ask({ text: "and the fans" }, { authorization: `Bearer ${TOKEN}`, accept: "application/json" });
  expect([second.status, await second.json()]).toEqual([202, { reply: unavailable, answered: false, queued: true, unavailable: true }]);
  void channel.stop();
  await first;
  // A handover that takes long: the reply text once the moment is over.
  const slow = setup({ slug: "hall", waitSeconds: 0, admissionMs: 50 });
  slow.channel.start(() => new Promise(() => {}));
  const late = await slow.ask("turn on the lights");
  expect([late.status, await late.text()]).toEqual([200, "Got it."]);
});

test("a turn already going on when the request came is not its answer: its posts are late; the next turn's are", async () => {
  const { ask, received, turn, channel } = setup();
  const before = turn(["telegram.earlier" as MessageRef]); // the bot is busy with something else in this place
  const answer = ask({ text: "and now?" }, { authorization: `Bearer ${TOKEN}`, accept: "application/json" });
  await waitFor(() => received.length === 1);
  void channel.typing(place, before.signal, before.answers); // its typing goes on
  await expect(before.say("the earlier answer")).rejects.toThrow("reached nobody");
  before.end();
  const next = turn();
  await next.say("now: this");
  next.end();
  expect(await (await answer).json()).toEqual({ reply: "now: this", answered: true });
});

test("too long: what came so far, else the reply text", async () => {
  const { ask, received, turn } = setup({ waitSeconds: 0.3 });
  const started = Date.now();
  expect(await (await ask()).text()).toBe("Got it.");
  expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  await waitFor(() => received.length === 1);
  const partial = ask();
  await waitFor(() => received.length === 2);
  const { say } = turn();
  await say("Working on it, the first half is done.");
  expect(await (await partial).text()).toBe("Working on it, the first half is done.");
  await expect(say("the second half")).rejects.toThrow("reached nobody");
});

test("one request waits at a time: another meanwhile gets the reply text at once, its message still goes", async () => {
  const { ask, received, turn } = setup();
  const first = ask({ text: "first" });
  await waitFor(() => received.length === 1);
  expect(await (await ask({ text: "second" })).text()).toBe("Got it.");
  await waitFor(() => received.length === 2);
  const { end, say } = turn(received.map((message) => message.ref)); // one turn on both
  await say("both done");
  end();
  expect(await (await first).text()).toBe("both done");
});

test("a reload's new settings apply in place; stopping answers a waiting request at once and frees the path", async () => {
  const { ask, received, channel, listener, url } = setup();
  channel.configure({ replyText: "On it.", waitSeconds: 30 });
  const waiting = ask();
  await waitFor(() => received.length === 1);
  const started = Date.now();
  await channel.stop();
  expect(await (await waiting).text()).toBe("On it.");
  // Far below the 30 s it would wait for its bot otherwise: no tighter clock that a busy machine could overrun.
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(listener.closed).toBe(true); // its last endpoint left
  await expect(fetch(url, { method: "POST", body: "x" })).rejects.toThrow();
}, 20_000);

test("endpoints share a listener by path; one that leaves keeps the other answering", async () => {
  const first = setup({ waitSeconds: 0 });
  const second = setup({ slug: "kitchen", token: "another-token-0123456789", replyText: "Kitchen here.", waitSeconds: 0 }, first.listener);
  expect(await (await second.ask({ text: "hi" }, { authorization: "Bearer another-token-0123456789" })).text()).toBe("Kitchen here.");
  expect((await second.ask({ text: "hi" })).status).toBe(401); // the other endpoint's token is not this one's
  await first.channel.stop();
  expect(first.listener.closed).toBe(false);
  expect((await first.ask()).status).toBe(401); // its path is no endpoint's now: answered as any other
  expect((await second.ask({ text: "hi" }, { authorization: "Bearer another-token-0123456789" })).status).toBe(200);
});

test("the caller is the owner the config names by the endpoint's path, nobody else", () => {
  const { channel } = setup();
  expect(channel.isSender("http.homepod" as SenderRef, "homepod")).toBe(true);
  expect(channel.isSender("http.homepod" as SenderRef, "kitchen")).toBe(false);
  expect(channel.isSender("telegram.user.1" as SenderRef, "homepod")).toBe(false);
});

test("a token is long enough and never shown; a path starts with a letter", async () => {
  await expect(httpTokenCheck.accept("short")).rejects.toThrow("16 or more");
  await expect(httpTokenCheck.accept("sixteen chars but spaces")).rejects.toThrow("without spaces");
  expect(await httpTokenCheck.accept(` ${TOKEN} `)).toEqual({ value: TOKEN, identity: expect.any(String), shown: "token set" });
  expect(httpTokenCheck.describe(TOKEN)).toBe("token set");
  expect(httpTokenCheck.identityOf(TOKEN)).toBeUndefined(); // no endpoint is another's by its token
  expect(["homepod", "a", "kitchen-2"].every(isHttpSlug)).toBe(true);
  expect(["2home", "Home", "home/pod", "", "a".repeat(41)].some(isHttpSlug)).toBe(false);
});

test("a request with the token outlasts the server's idle timeout while its bot works; one without it does not get to wait", async () => {
  const lines: string[] = [];
  const listener = listenerOn(logInto(lines), Date.now, 1); // Bun checks idle connections every few seconds
  stops.push(() => listener.close());
  const { ask, received, turn } = setup({ waitSeconds: 10 }, listener);
  const answer = ask();
  await waitFor(() => received.length === 1);
  const { end, say } = turn();
  await Bun.sleep(6000);
  await say("Done after a while.");
  end();
  expect(await (await answer).text()).toBe("Done after a while.");
}, 15_000);

test("a path that is no endpoint's is answered as a known one without its token: probing finds no names", async () => {
  let clock = 0;
  const lines: string[] = [];
  const listener = listenerOn(logInto(lines), () => clock);
  stops.push(() => listener.close());
  const { url } = setup({ waitSeconds: 0 }, listener);
  const base = url.replace(/\/homepod$/, "");
  const answers = async (path: string, init: RequestInit) => {
    clock += 11 * 60_000; // no throttle in the way: each request in a window of its own
    const response = await fetch(`${base}${path}`, init);
    return { status: response.status, body: await response.text(), headers: [...response.headers].filter(([name]) => name !== "date") };
  };
  for (const init of [{ method: "POST", body: "hi" }, { method: "GET" }, { method: "POST", body: "hi", headers: { authorization: `Bearer ${TOKEN}x` } }]) {
    const known = await answers("/homepod", init);
    expect(known.status).toBe(401);
    for (const path of ["/kitchen", "/", "/Not-A-Path", "/homepod/more"]) expect(await answers(path, init)).toEqual(known);
  }
  // Each is logged, an unknown path too (a typo in a shortcut shows), never with what it carried.
  await waitFor(() => lines.length === 15);
  expect(lines.filter((line) => line.startsWith("(info) HTTP endpoint /homepod: "))).toHaveLength(3);
  expect(lines).toContain(`(info) HTTP endpoints on port ${listener.port}: a request from 127.0.0.1 to ${unknownPath("/kitchen")} was refused: no such endpoint`);
  expect(lines.some((line) => line.includes("kitchen") || line.includes("Not-A-Path"))).toBe(false);
  expect(lines.some((line) => line.includes(TOKEN))).toBe(false);
});

test("an unknown path counts against the address as a request without the token does", async () => {
  const { ask, url } = setup({ waitSeconds: 0 });
  for (let i = 0; i < 10; i++) expect((await fetch(`${url}-probe-${i}`, { method: "POST", body: "hi" })).status).toBe(401);
  expect((await fetch(`${url}-probe`, { method: "POST", body: "hi" })).status).toBe(429);
  expect((await ask({ text: "hi" }, {})).status).toBe(429);
  expect((await ask()).status).toBe(200); // the right token still gets in
});

test("no bot on the endpoint: 503 at once, saying so, whatever it waits for; the message is still passed on to be logged", async () => {
  for (const waitSeconds of [0, 30]) {
    const { ask, channel, received } = setup({ waitSeconds });
    channel.setMainPlace(undefined);
    const started = Date.now();
    const response = await ask();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("No bot is listening on this endpoint");
    expect(Date.now() - started).toBeLessThan(15_000); // far below the 30 s: no tighter clock a busy machine could overrun
    await waitFor(() => received.length === 1);
    expect(received[0]).not.toHaveProperty("place");
    await channel.stop();
  }
}, 20_000);

test("an endpoint with its own header: an unknown path reads that header too, and is answered the same", async () => {
  const { url, lines } = setup({ authHeader: "X-Household-Token", waitSeconds: 0 });
  const known = await fetch(url, { method: "POST", body: "hi", headers: { "x-household-token": "a-wrong-token-0123456789" } });
  const unknown = await fetch(`${url}-not`, { method: "POST", body: "hi", headers: { "x-household-token": "a-wrong-token-0123456789" } });
  expect([unknown.status, await unknown.text()]).toEqual([known.status, await known.text()]);
  await waitFor(() => lines.length === 2);
  expect(lines[0]).toBe("(info) HTTP endpoint /homepod: a request from 127.0.0.1 with a wrong token was refused");
});

test("a request is answered only by the turn on its own message: a late turn of an earlier request does not take it", async () => {
  const { ask, received, turn, channel } = setup({ waitSeconds: 0.3 });
  expect(await (await ask({ text: "first" })).text()).toBe("Got it."); // timed out: its turn has not begun
  await waitFor(() => received.length === 1);
  const second = ask({ text: "second" });
  await waitFor(() => received.length === 2);
  const late = turn([received[0]!.ref]); // the first request's turn, begun only now
  expect(channel.awaits(late.answers)).toBe(false);
  await expect(late.say("the first's answer")).rejects.toThrow("reached nobody");
  late.end(); // its end is not the second request's either
  const own = turn([received[1]!.ref]);
  await own.say("the second's answer");
  own.end();
  expect(await (await second).text()).toBe("the second's answer");
});

test("a post of another turn (one queued behind it) does not go into the answer of the turn going on", async () => {
  const { ask, received, turn } = setup();
  const answer = ask({ text: "lights" });
  await waitFor(() => received.length === 1);
  const going = turn();
  const queued = turn(["http.homepod.queued" as MessageRef]); // a message behind it, its turn not this one
  await expect(queued.say("the queued one's words")).rejects.toThrow("reached nobody");
  await going.say("lights on");
  going.end();
  expect(await (await answer).text()).toBe("lights on");
});

test("every request does the same work whatever its path: each header any endpoint here uses is read, in one order", async () => {
  const first = setup({ waitSeconds: 0 });
  setup({ slug: "kitchen", authHeader: "X-Household-Token", token: "another-token-0123456789", waitSeconds: 0 }, first.listener);
  const base = first.url.replace(/\/homepod$/, "");
  const read: string[][] = [];
  const get = Headers.prototype.get;
  Headers.prototype.get = function (this: Headers, name: string) {
    read.at(-1)?.push(name.toLowerCase());
    return get.call(this, name);
  };
  try {
    for (const path of ["/homepod", "/kitchen", "/nothing-here"]) {
      read.push([]);
      const response = await fetch(`${base}${path}`, { method: "POST", body: "hi", headers: { authorization: "Bearer a-wrong-token-0123456789" } });
      expect(response.status).toBe(401);
    }
  } finally {
    Headers.prototype.get = get;
  }
  // An endpoint on Authorization, one on its own header, and no endpoint: the same reads, every header, sorted.
  expect(read).toEqual(Array.from({ length: 3 }, () => ["authorization", "x-household-token"]));
});

test("an endpoint keeps the token's digest only: the token is nowhere in it", () => {
  const { channel } = setup();
  expect(Bun.inspect(channel, { depth: 10 })).not.toContain(TOKEN);
});

test("a slow log: one write at a time, a bounded backlog, and one line for the refusals it left out", async () => {
  const written: string[] = [];
  let inFlight = 0;
  let most = 0;
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const slowly = async (line: string) => {
    most = Math.max(most, ++inFlight);
    await gate; // the disk is slow
    written.push(line);
    inFlight--;
  };
  const log = { info: () => {}, error: (line: string) => void written.push(`(sync) ${line}`), infoAsync: slowly, errorAsync: slowly };
  // Each refusal in a window of its own: none folded, all for the backlog.
  const listener = listenerOn(log, Date.now, 10, options({ flushMs: 1, backlog: 3, windowMs: 0, alarm: 1000, spread: 1000 }));
  stops.push(() => listener.close());
  const { url } = setup({ waitSeconds: 0 }, listener);
  for (let i = 0; i < 8; i++) expect((await fetch(`${url}-probe-${i}`, { method: "POST", body: "hi" })).status).toBe(401);
  expect(written).toEqual([]); // nothing written yet: all wait behind the first write
  open();
  // Each line the full backlog left out is counted once, in a line said as soon as the write under way is done: one,
  // or two when the first write began with the backlog already full and more came meanwhile.
  const left = () => written.reduce((sum, line) => sum + Number(/: (\d+) refusals were not logged \(log backlog\)$/.exec(line)?.[1] ?? 0), 0);
  const refusals = () => written.filter((line) => line.includes("no such endpoint"));
  await waitFor(() => refusals().length + left() === 8);
  const reports = written.filter((line) => line.includes("log backlog"));
  expect(most).toBe(1);
  expect(refusals().length).toBeLessThanOrEqual(4); // the one being written, and the backlog of 3
  expect(reports.length).toBeLessThanOrEqual(2);
  for (const report of reports) expect(report).toMatch(new RegExp(`^HTTP endpoints on port ${listener.port}: \\d+ refusals were not logged \\(log backlog\\)$`));
  // Ahead of the backlog: the information that waited comes after the reports, it does not hold them up.
  expect(written.findIndex((line) => line.includes("log backlog"))).toBeLessThanOrEqual(1);
  expect(written.slice(written.findLastIndex((line) => line.includes("log backlog")) + 1)).toHaveLength(3);
  // The backlog is free again: the next refusal is logged as it comes.
  expect((await fetch(`${url}-later`, { method: "POST", body: "hi" })).status).toBe(401);
  await waitFor(() => written.at(-1)!.includes(unknownPath("/homepod-later")));
  expect(written.some((line) => line.startsWith("(sync)"))).toBe(false);
});

test("a stranger probing the endpoint: its refusals are information, folded; one problem line once it keeps on", async () => {
  const events = join(tempDir(), "events.jsonl");
  const listener = listenerOn(new EventLog(events, () => {}), () => 0);
  stops.push(() => listener.close());
  const { url } = setup({ waitSeconds: 0 }, listener);
  const kinds: RequestInit[] = [{ headers: {} }, { headers: { authorization: "Bearer a-wrong-token-0123456789" } }];
  const statuses: number[] = [];
  for (let i = 0; i < 60; i++) {
    const path = i % 3 === 2 ? `${url}-probe-${i}` : url;
    statuses.push((await fetch(path, { method: "POST", body: "hi", ...kinds[i % 3 === 1 ? 1 : 0] })).status);
  }
  expect(statuses.slice(0, 10).every((code) => code === 401) && statuses.slice(10).every((code) => code === 429)).toBe(true);
  const written = () => (existsSync(events) ? readFileSync(events, "utf8").match(/\n/g) ?? [] : []).length;
  await waitFor(() => written() === 4); // the first of each reason, and the problem line
  listener.close();
  await waitFor(() => written() === 7); // and the counts, once the listener closes
  const all = readLog(events, { limit: 100 }).lines;
  const problems = readLog(events, { limit: 100, filter: { problems: true } }).lines;
  expect(problems.map((line) => line.text)).toEqual([`HTTP endpoints on port ${listener.port}: 50 requests from 127.0.0.1 were refused within 10 min (no such endpoint, or no or a wrong token): someone may be probing for endpoints or guessing a token`]);
  expect(all.filter((line) => line.level === "info")).toHaveLength(6);
  const more = all.map((line) => Number(/: (\d+) more requests from 127\.0\.0\.1 /.exec(line.text)?.[1] ?? 0));
  expect(more.reduce((sum, count) => sum + count, 0)).toBe(57); // 60, less the three said as they came
  expect(all.map((line) => line.text)).toContain(`HTTP endpoints on port ${listener.port}: 19 more requests from 127.0.0.1 to paths that are no endpoint's were refused in 1 s`);
});

test("an address's window ends: its count is said, and the next refusal is said as it comes", async () => {
  let clock = 0;
  const lines: string[] = [];
  const listener = listenerOn(logInto(lines), () => clock);
  stops.push(() => listener.close());
  const { ask } = setup({ waitSeconds: 0 }, listener);
  for (let i = 0; i < 3; i++) expect((await ask({ text: "hi" }, {})).status).toBe(401);
  clock += 90_000;
  expect((await ask({ text: "hi" }, {})).status).toBe(401);
  await waitFor(() => lines.length === 1);
  clock += 10 * 60_000;
  expect((await ask({ text: "hi" }, {})).status).toBe(401);
  await waitFor(() => lines.length === 3);
  expect(lines).toEqual([
    "(info) HTTP endpoint /homepod: a request from 127.0.0.1 without a token was refused",
    "(info) HTTP endpoint /homepod: 3 more requests from 127.0.0.1 without a token were refused in 2 min",
    "(info) HTTP endpoint /homepod: a request from 127.0.0.1 without a token was refused",
  ]);
});

/** A folding writing into `written`, its problem lines and the line for those set aside plain to read. */
function folding(written: RefusalLine[], clock: () => number, changed: Partial<typeof REFUSAL_FOLDING>) {
  const words = { alarm: (source: string, count: number) => `${count} from ${source}`, spread: (count: number) => `${count} from all`, others: (count: number, sources: number, span: string) => `${count} more from ${sources} others ${span}` };
  return new RefusalFolding((line) => written.push(line), words, clock, { ...REFUSAL_FOLDING, ...changed });
}
const refusal = (source: string, reason: string) => ({ source, reason, text: `${source} ${reason}`, more: (count: number, span: string) => `${source} ${reason} ×${count} ${span}` });

test("refusal folding: a source and a reason fold, one problem line per window, and sources set aside keep their counts", () => {
  let clock = 0;
  const written: RefusalLine[] = [];
  const fold = folding(written, () => clock, { windowMs: 1000, addresses: 2, alarm: 3 });
  for (let i = 0; i < 5; i++) fold.refused(refusal("a", i % 2 ? "wrong" : "missing"));
  expect(written).toEqual([{ level: "info", text: "a missing" }, { level: "info", text: "a wrong" }, { level: "error", text: "3 from a" }]);
  fold.refused(refusal("b", "missing"));
  fold.refused(refusal("c", "missing")); // a third source: the least recent is set aside, its counts kept for one line
  expect(written.slice(3)).toEqual([{ level: "info", text: "b missing" }, { level: "info", text: "c missing" }]);
  clock = 1001; // past b's window (its three refusals are not within one: no alarm)
  fold.refused(refusal("b", "missing")); // b's window is over: said again as it comes
  fold.expire(); // and the line for those set aside, once its window is over
  expect(written.slice(5)).toEqual([{ level: "info", text: "b missing" }, { level: "info", text: "3 more from 1 others in 1 s" }]);
  fold.refused(refusal("b", "missing"));
  fold.stop();
  expect(written.slice(7)).toEqual([{ level: "info", text: "b missing ×1 in 1 s" }]);
});

test("refusal folding: an idle sweep says the counts of windows that are over, without another refusal", () => {
  let clock = 0;
  const written: RefusalLine[] = [];
  const fold = folding(written, () => clock, { windowMs: 1000 });
  for (let i = 0; i < 3; i++) fold.refused(refusal("a", "missing"));
  fold.expire();
  expect(written).toEqual([{ level: "info", text: "a missing" }]); // not over yet
  clock = 1000;
  fold.expire();
  expect(written.slice(1)).toEqual([{ level: "info", text: "a missing ×2 in 1 s" }]);
});

test("refusal folding: the alarm counts the last window, not a fixed one: 49 before a window's edge and 49 after it alarm", () => {
  let clock = 0;
  const written: RefusalLine[] = [];
  const errors = () => written.filter((line) => line.level === "error");
  const fold = folding(written, () => clock, { windowMs: 10 * 60_000 });
  fold.refused(refusal("a", "missing")); // its folding window: minutes 0 to 10
  clock = 9.9 * 60_000;
  for (let i = 0; i < 48; i++) fold.refused(refusal("a", "missing"));
  clock = 10.1 * 60_000; // a new folding window: a fixed count would start again from 0
  fold.refused(refusal("a", "missing"));
  expect(errors()).toEqual([]);
  fold.refused(refusal("a", "missing")); // 48 in the last minutes, and 2 now
  expect(errors()).toEqual([{ level: "error", text: "50 from a" }]);
  for (let i = 0; i < 60; i++) fold.refused(refusal("a", "missing"));
  expect(errors()).toHaveLength(1); // one per window
  clock = 30 * 60_000;
  for (let i = 0; i < 49; i++) fold.refused(refusal("a", "missing"));
  expect(errors()).toHaveLength(1); // 49 in the last window: quiet
});

test("refusal folding: the alarm counts the last window exactly, by the times of the last 50", () => {
  const errors = (written: RefusalLine[]) => written.filter((line) => line.level === "error");
  // 50 within 10 minutes, ends included, wherever minutes begin: 0.9 to 10.1 is 9.2 minutes, 0 to 10 exactly 10.
  for (const [before, after, alarms] of [[4, 10, 1], [0, 10.5, 0], [0, 9.9, 1], [0.9, 10.1, 1], [0, 10, 1], [0, 10.001, 0]] as const) {
    let clock = before * 60_000;
    const written: RefusalLine[] = [];
    const fold = folding(written, () => clock, { windowMs: 10 * 60_000 });
    for (let i = 0; i < 49; i++) fold.refused(refusal("a", "missing"));
    clock = after * 60_000;
    fold.refused(refusal("a", "missing"));
    expect({ before, after, alarms: errors(written).length }).toEqual({ before, after, alarms });
  }
  // Across all sources the same: 199 at minute 0.9 and one at minute 10.1 are 200.
  let clock = 0.9 * 60_000;
  const written: RefusalLine[] = [];
  const fold = folding(written, () => clock, { windowMs: 10 * 60_000, spread: 200 });
  for (let i = 0; i < 199; i++) fold.refused(refusal(`10.0.${i}.1`, "missing"));
  clock = 10.1 * 60_000;
  fold.refused(refusal("10.9.9.9", "missing"));
  expect(errors(written)).toEqual([{ level: "error", text: "200 from all" }]);
  // And not past 10 minutes.
  let late = 0;
  const quiet: RefusalLine[] = [];
  const spread = folding(quiet, () => late, { windowMs: 10 * 60_000, spread: 200 });
  for (let i = 0; i < 199; i++) spread.refused(refusal(`10.0.${i}.1`, "missing"));
  late = 10.5 * 60_000;
  spread.refused(refusal("10.9.9.9", "missing"));
  expect(errors(quiet)).toEqual([]);
});

test("refusal folding: a sweep right at a window's end keeps the source: the 50th refusal then still alarms", () => {
  let clock = 0;
  const written: RefusalLine[] = [];
  const fold = folding(written, () => clock, { windowMs: 10 * 60_000 });
  for (let i = 0; i < 49; i++) fold.refused(refusal("a", "missing"));
  clock = 10 * 60_000;
  fold.expire(); // exactly a window after them: not forgotten yet
  fold.refused(refusal("a", "missing"));
  expect(written.filter((line) => line.level === "error")).toEqual([{ level: "error", text: "50 from a" }]);
  // Strictly past the window, a sweep forgets it: 49 more and one are no 50 with the old ones.
  const later: RefusalLine[] = [];
  let at = 0;
  const other = folding(later, () => at, { windowMs: 10 * 60_000 });
  for (let i = 0; i < 49; i++) other.refused(refusal("a", "missing"));
  at = 10 * 60_000 + 1;
  other.expire();
  other.refused(refusal("a", "missing"));
  expect(later.filter((line) => line.level === "error")).toEqual([]);
});

test("refusal folding: probing spread over many sources, each quiet, is one problem line", () => {
  let clock = 0;
  const written: RefusalLine[] = [];
  const fold = folding(written, () => clock, { windowMs: 10 * 60_000, addresses: 50, spread: 200 });
  for (let i = 0; i < 400; i++) fold.refused(refusal(`10.0.${Math.floor(i / 4)}.${i % 4}`, "missing"));
  expect(written.filter((line) => line.level === "error")).toEqual([{ level: "error", text: "200 from all" }]);
  expect(written.filter((line) => line.level === "info")).toHaveLength(400); // each source's first: information
  clock = 10 * 60_000;
  for (let i = 0; i < 200; i++) fold.refused(refusal(`10.1.${Math.floor(i / 4)}.${i % 4}`, "missing"));
  expect(written.filter((line) => line.level === "error")).toHaveLength(2); // a window later: again
});

test("an IPv6 address is counted by its /64, an IPv4-mapped one as IPv4", () => {
  expect(sourceOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
  expect(sourceOf("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
  expect(sourceOf("2001:0DB8:0001:0002:0:0:0:9")).toBe("2001:db8:1:2::/64");
  expect(sourceOf("::1")).toBe("0:0:0:0::/64");
  expect(sourceOf("::ffff:192.0.2.7")).toBe("192.0.2.7");
  expect(sourceOf("192.0.2.7")).toBe("192.0.2.7");
  expect(sourceOf("unknown")).toBe("unknown");
  const written: RefusalLine[] = [];
  const fold = folding(written, () => 0, { alarm: 3 });
  for (const address of ["2001:db8:1:2::1", "2001:db8:1:2::2", "2001:db8:1:2:ffff::9"]) fold.refused(refusal(sourceOf(address), "missing"));
  expect(written).toEqual([{ level: "info", text: "2001:db8:1:2::/64 missing" }, { level: "error", text: "3 from 2001:db8:1:2::/64" }]);
});

test("a full backlog is a flood from however many addresses: a problem line, once per window; more within it are information", async () => {
  let clock = 0;
  const written: string[] = [];
  /** The lines the log was asked to write: one more than `written` while it waits on the disk. */
  const asked: string[] = [];
  let gate = Promise.withResolvers<void>();
  const slowly = (level: string) => async (line: string) => {
    asked.push(line);
    await gate.promise; // the disk is slow
    written.push(`(${level}) ${line}`);
  };
  const log = { info: () => {}, error: () => {}, infoAsync: slowly("info"), errorAsync: slowly("error") };
  const listener = listenerOn(log, () => clock, 10, options({ flushMs: 1, backlog: 1, alarm: 1000 }));
  stops.push(() => listener.close());
  const { url } = setup({ waitSeconds: 0 }, listener);
  const a = setup({ slug: "a", waitSeconds: 0 }, listener);
  const b = setup({ slug: "b", waitSeconds: 0 }, listener);
  const wrong = { authorization: "Bearer a-wrong-token-0123456789" };
  const refuse = async ([to, headers]: [string, Record<string, string>]) => expect((await fetch(to, { method: "POST", body: "hi", headers })).status).toBe(401);
  // Three refusals of three reasons each round (none folded): the first being written, the second waiting, the third
  // left out. The rest come only once the log holds the first, whenever its flush fires: a flush between the second
  // and the third would say the backlog twice (a line taken, then one more left out), rightly, but not this test's.
  const round = async ([opening, ...rest]: [string, Record<string, string>][]) => {
    gate = Promise.withResolvers<void>();
    const before = written.length;
    await refuse(opening!);
    await waitFor(() => asked.length > before);
    for (const request of rest) await refuse(request);
    gate.resolve();
    await waitFor(() => written.length >= before + 3);
    expect(asked).toHaveLength(written.length); // nothing more under way
    const lines = written.slice(before);
    expect(lines).toHaveLength(3);
    expect(lines.filter((line) => !line.includes("log backlog")).every((line) => line.startsWith("(info)"))).toBe(true);
    return lines.filter((line) => line.includes("log backlog"));
  };
  const backlog = (level: string) => new RegExp(`^\\(${level}\\) HTTP endpoints on port ${listener.port}: 1 refusals were not logged \\(log backlog\\)$`);
  const first = await round([[`${url}-probe`, {}], [url, {}], [url, wrong]]);
  expect(first).toHaveLength(1);
  expect(first[0]).toMatch(backlog("error"));
  clock += 5 * 60_000;
  const second = await round([[a.url, {}], [a.url, wrong], [b.url, {}]]);
  expect(second).toHaveLength(1);
  expect(second[0]).toMatch(backlog("info")); // the same window: said, but no second problem
  clock += 6 * 60_000;
  const third = await round([[`${url}-probe`, {}], [url, {}], [url, wrong]]);
  expect(third).toHaveLength(1);
  expect(third[0]).toMatch(backlog("error")); // a window later: a problem again
  expect(written.filter((line) => line.startsWith("(error)") && !line.includes("log backlog"))).toEqual([]); // the refusals themselves stay information
});

test("a stalled log: problem lines wait apart, bounded, and are written ahead of the information and the backlog's line", async () => {
  const written: string[] = [];
  const gate = Promise.withResolvers<void>();
  const slowly = (level: string) => async (line: string) => {
    await gate.promise;
    written.push(`(${level}) ${line}`);
  };
  const log = { info: () => {}, error: () => {}, infoAsync: slowly("info"), errorAsync: slowly("error") };
  // Every refusal its own window, and each a problem: more problems than wait, more information too.
  const listener = listenerOn(log, Date.now, 10, options({ flushMs: 1, backlog: 2, problems: 2, windowMs: 0, alarm: 1, spread: 1000 }));
  stops.push(() => listener.close());
  const { url } = setup({ waitSeconds: 0 }, listener);
  for (let i = 0; i < 8; i++) expect((await fetch(`${url}-probe-${i}`, { method: "POST", body: "hi" })).status).toBe(401);
  await Bun.sleep(20);
  gate.resolve();
  await waitFor(() => written.some((line) => line.includes("log backlog")) && written.filter((line) => line.startsWith("(info)") && !line.includes("log backlog")).length >= 2);
  const report = written.findIndex((line) => line.includes("log backlog"));
  const problems = written.filter((line) => line.startsWith("(error)") && !line.includes("log backlog"));
  expect(problems.length).toBeLessThanOrEqual(3); // the one being written, and the two that wait
  expect(written[report]).toMatch(/: \d+ refusals were not logged \(log backlog\), nor \d+ problem lines$/);
  // Problems first, then the backlog's line, then the information that waited.
  expect(written.slice(report + 1).every((line) => line.startsWith("(info)"))).toBe(true);
  expect(written.slice(1, report).every((line) => line.startsWith("(error)"))).toBe(true);
});

test("closing waits for the log: the counts not said yet are written before the last endpoint's stop resolves; never past drainMs", async () => {
  const written: string[] = [];
  const slow = { info: () => {}, error: () => {}, infoAsync: async (line: string) => { await Bun.sleep(30); written.push(line); }, errorAsync: async (line: string) => void written.push(line) };
  const listener = listenerOn(slow, Date.now, 10, options({ flushMs: 1 }));
  const { ask, channel } = setup({ waitSeconds: 0 }, listener);
  for (let i = 0; i < 3; i++) expect((await ask({ text: "hi" }, {})).status).toBe(401);
  await channel.stop(); // the last endpoint: the listener closes, and its log is written first
  expect(written).toEqual([
    "HTTP endpoint /homepod: a request from 127.0.0.1 without a token was refused",
    expect.stringMatching(/^HTTP endpoint \/homepod: 2 more requests from 127\.0\.0\.1 without a token were refused in \d+ s$/),
  ]);
  // A stuck log holds a shutdown up for drainMs at most.
  const stuck = { info: () => {}, error: () => {}, infoAsync: () => new Promise<void>(() => {}), errorAsync: () => new Promise<void>(() => {}) };
  const stalled = listenerOn(stuck, Date.now, 10, options({ flushMs: 1, drainMs: 50 }));
  const other = setup({ waitSeconds: 0 }, stalled);
  expect((await other.ask({ text: "hi" }, {})).status).toBe(401);
  // The log never answers: its drainMs (50) ends the stop, well before the 2000 ms default would.
  const at = Date.now();
  await other.channel.stop();
  expect(Date.now() - at).toBeLessThan(1_500);
});

test("a request handled once the listener is closed is not counted: its counts are said already", async () => {
  const lines: string[] = [];
  const listener = listenerOn(logInto(lines), Date.now, 10, options({ flushMs: 1 }));
  const { url } = setup({ waitSeconds: 0 }, listener);
  await listener.close();
  const take = (listener as unknown as { take(request: Request, connection: PluginConnection): Promise<Response> }).take.bind(listener);
  const response = await take(new Request(`${url}-late`, { method: "POST", body: "hi" }), { address: "192.0.2.1", keepOpen: () => {} });
  expect(response.status).toBe(401);
  await Bun.sleep(30);
  expect(lines).toEqual([]);
});

test("an unknown path is logged by its length and a digest, never as sent: it may carry a token", async () => {
  const { url, lines } = setup({ waitSeconds: 0 });
  const secret = "sk-ant-oat01-pasted-into-a-path-0123456789";
  expect((await fetch(`${url}-${secret}`, { method: "POST", body: "hi" })).status).toBe(401);
  await waitFor(() => lines.length === 1);
  expect(lines[0]).toBe(`(info) HTTP endpoints on port ${new URL(url).port}: a request from 127.0.0.1 to ${unknownPath(`/homepod-${secret}`)} was refused: no such endpoint`);
  expect(lines[0]).not.toContain(secret);
});

test("an idle listener's sweep says the counts once their window is over, with no request and no close", async () => {
  const lines: string[] = [];
  const listener = listenerOn(logInto(lines), Date.now, 10, options({ flushMs: 1, windowMs: 100, sweepMs: 20 }));
  stops.push(() => listener.close());
  const { ask } = setup({ waitSeconds: 0 }, listener);
  for (let i = 0; i < 3; i++) expect((await ask({ text: "hi" }, {})).status).toBe(401);
  await waitFor(() => lines.length === 2);
  expect(lines[1]).toMatch(/^\(info\) HTTP endpoint \/homepod: 2 more requests from 127\.0\.0\.1 without a token were refused in \d+ s$/);
  expect(listener.closed).toBe(false);
});
