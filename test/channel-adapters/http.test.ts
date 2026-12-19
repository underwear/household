import { afterEach, expect, test } from "bun:test";
import { HttpChannel, HttpListener, httpTokenCheck, type HttpEndpointOptions } from "../../src/channel-adapters/http";
import { isHttpSlug } from "../../src/channel-adapters/http/kind";
import type { Choices, InboundMessage, MessageRef, Place, SenderRef } from "../../src/core/channel";
import { waitFor } from "../helpers";

const TOKEN = "s3cret-token-of-the-endpoint";
const place: Place = { id: "pet:sibling@http-endpoint:homepod", kind: "pet-thread", title: "🤖 Sibling" };
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A log into `lines`; what is written without holding up the caller (`errorAsync`) is marked `(async)`. */
const logInto = (lines: string[]) => ({
  info: (line: string) => void lines.push(line),
  error: (line: string) => void lines.push(line),
  errorAsync: async (line: string) => void lines.push(`(async) ${line}`),
});

/** An endpoint on a free port of this computer, started: what it passed on, and what it logged. */
function setup(options: Partial<HttpEndpointOptions> = {}, listener?: HttpListener) {
  const lines: string[] = [];
  const log = logInto(lines);
  const server = listener ?? new HttpListener("127.0.0.1", 0, log);
  if (!listener) stops.push(() => server.close());
  const channel = new HttpChannel(server, { slug: "homepod", authHeader: "Authorization", token: TOKEN, replyText: "Got it.", waitSeconds: 5, log, ...options });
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
  const { ask, received, lines, url } = setup({ waitSeconds: 0 });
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
  await waitFor(() => lines.length === 6); // logged a moment later, off the requests' path
  expect(lines.some((line) => line.includes(TOKEN))).toBe(false);
  // Written without holding up the serving loop, a moment after the answers.
  const missing = "(async) HTTP endpoint /homepod: a request from 127.0.0.1 without a token was refused";
  const wrong = "(async) HTTP endpoint /homepod: a request from 127.0.0.1 with a wrong token was refused";
  expect(lines).toEqual([missing, wrong, wrong, wrong, missing, missing]); // another header than the endpoint's carries none
  const ok = await ask({ text: "hi" }, { authorization: `bearer  ${TOKEN}` });
  expect(ok.status).toBe(200);
  await waitFor(() => received.length === 1);
  expect(received[0]).toMatchObject({ kind: "text", text: "hi", place: place.id, from: { ref: "http.homepod", name: "HTTP caller" }, external: {} });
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
  expect(Date.now() - started).toBeLessThan(1000);
  expect(listener.closed).toBe(true); // its last endpoint left
  await expect(fetch(url, { method: "POST", body: "x" })).rejects.toThrow();
});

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
  const listener = new HttpListener("127.0.0.1", 0, logInto(lines), Date.now, 1); // Bun checks idle connections every few seconds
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
  const listener = new HttpListener("127.0.0.1", 0, logInto(lines), () => clock);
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
  expect(lines.filter((line) => line.startsWith("(async) HTTP endpoint /homepod: "))).toHaveLength(3);
  expect(lines).toContain(`(async) HTTP endpoints on port ${listener.port}: a request from 127.0.0.1 to "/kitchen" was refused: no such endpoint`);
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
  for (const waitSeconds of [0, 5]) {
    const { ask, channel, received } = setup({ waitSeconds });
    channel.setMainPlace(undefined);
    const started = Date.now();
    const response = await ask();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("No bot is listening on this endpoint");
    expect(Date.now() - started).toBeLessThan(1000);
    await waitFor(() => received.length === 1);
    expect(received[0]).not.toHaveProperty("place");
    await channel.stop();
  }
});

test("an endpoint with its own header: an unknown path reads that header too, and is answered the same", async () => {
  const { url, lines } = setup({ authHeader: "X-Household-Token", waitSeconds: 0 });
  const known = await fetch(url, { method: "POST", body: "hi", headers: { "x-household-token": "a-wrong-token-0123456789" } });
  const unknown = await fetch(`${url}-not`, { method: "POST", body: "hi", headers: { "x-household-token": "a-wrong-token-0123456789" } });
  expect([unknown.status, await unknown.text()]).toEqual([known.status, await known.text()]);
  await waitFor(() => lines.length === 2);
  expect(lines[0]).toBe("(async) HTTP endpoint /homepod: a request from 127.0.0.1 with a wrong token was refused");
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
  const log = {
    info: () => {},
    error: (line: string) => void written.push(`(sync) ${line}`),
    errorAsync: async (line: string) => {
      most = Math.max(most, ++inFlight);
      await gate; // the disk is slow
      written.push(line);
      inFlight--;
    },
  };
  const listener = new HttpListener("127.0.0.1", 0, log, Date.now, 10, { flushMs: 1, backlog: 3 });
  stops.push(() => listener.close());
  const { url } = setup({ waitSeconds: 0 }, listener);
  for (let i = 0; i < 8; i++) expect((await fetch(`${url}-probe-${i}`, { method: "POST", body: "hi" })).status).toBe(401);
  expect(written).toEqual([]); // nothing written yet: all wait behind the first write
  open();
  await waitFor(() => written.some((line) => line.includes("log backlog")));
  const refusals = written.filter((line) => line.includes("no such endpoint"));
  const left = Number(/: (\d+) refusals were not logged \(log backlog\)$/.exec(written.at(-1)!)?.[1]);
  expect(most).toBe(1);
  expect(refusals.length).toBeLessThanOrEqual(4); // the one being written, and the backlog of 3
  expect(refusals.length + left).toBe(8);
  expect(written.at(-1)).toBe(`HTTP endpoints on port ${listener.port}: ${left} refusals were not logged (log backlog)`);
  // The backlog is free again: the next refusal is logged as it comes.
  expect((await fetch(`${url}-later`, { method: "POST", body: "hi" })).status).toBe(401);
  await waitFor(() => written.at(-1)!.includes('"/homepod-later"'));
  expect(written.some((line) => line.startsWith("(sync)"))).toBe(false);
});
