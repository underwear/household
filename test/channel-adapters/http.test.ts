import { afterEach, expect, test } from "bun:test";
import { HttpChannel, HttpListener, httpTokenCheck, type HttpEndpointOptions } from "../../src/channel-adapters/http";
import { isHttpSlug } from "../../src/channel-adapters/http/kind";
import type { InboundMessage, Place, SenderRef } from "../../src/core/channel";
import { waitFor } from "../helpers";

const TOKEN = "s3cret-token-of-the-endpoint";
const place: Place = { id: "pet:sibling@http-endpoint:homepod", kind: "pet-thread", title: "🤖 Sibling" };
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** An endpoint on a free port of this computer, started: what it passed on, and what it logged. */
function setup(options: Partial<HttpEndpointOptions> = {}, listener?: HttpListener) {
  const lines: string[] = [];
  const log = { info: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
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
  /** The bot's turn on the message, as Household's live status drives it: typing first, aborted when the turn ends. */
  const turn = () => {
    const controller = new AbortController();
    void channel.typing(place, controller.signal);
    return { signal: controller.signal, end: () => controller.abort() };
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
  expect(lines.some((line) => line.includes(TOKEN))).toBe(false);
  expect(lines.at(-1)).toContain("HTTP endpoint /homepod: a request from 127.0.0.1 without its token was refused");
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
  expect((await fetch(`${url}-not`, { method: "POST", headers })).status).toBe(404);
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
  turn();
  await expect(channel.post(place, "added")).rejects.toThrow("reached nobody");
});

test("the bot's turn is the answer: its posts and Household's notices, joined, once the turn ends", async () => {
  const { ask, received, turn, channel } = setup();
  const answer = ask();
  await waitFor(() => received.length === 1);
  const { end } = turn();
  await channel.post(place, "Looking…");
  await channel.notice(place, "<b>Lights</b> &amp; fans &lt;on&gt;", undefined, "html");
  await channel.post(place, "Done: the lights are on.");
  await expect(channel.notice(place, "Allow?", [["Yes", "No"]])).rejects.toThrow("no choices"); // a card cannot be shown here
  await expect(channel.post(place, "Which room?", [["Kitchen", "Hall"]])).rejects.toThrow("no buttons"); // nor the bot's buttons
  expect(await channel.postStatus()).toBeString(); // status posts are nothing here
  end();
  const response = await answer;
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe("Looking…\n\nLights & fans <on>\n\nDone: the lights are on.");
  await expect(channel.post(place, "one more thing")).rejects.toThrow("reached nobody"); // late: after the answer
});

test("a turn already going on when the request came is not its answer: its posts are late; the next turn's are", async () => {
  const { ask, received, turn, channel } = setup();
  const before = turn(); // the bot is busy with something else in this place
  const answer = ask({ text: "and now?" }, { authorization: `Bearer ${TOKEN}`, accept: "application/json" });
  await waitFor(() => received.length === 1);
  void channel.typing(place, before.signal); // its typing goes on
  await expect(channel.post(place, "the earlier answer")).rejects.toThrow("reached nobody");
  before.end();
  const next = turn();
  await channel.post(place, "now: this");
  next.end();
  expect(await (await answer).json()).toEqual({ reply: "now: this", answered: true });
});

test("too long: what came so far, else the reply text", async () => {
  const { ask, received, turn, channel } = setup({ waitSeconds: 0.3 });
  const started = Date.now();
  expect(await (await ask()).text()).toBe("Got it.");
  expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  await waitFor(() => received.length === 1);
  const partial = ask();
  await waitFor(() => received.length === 2);
  turn();
  await channel.post(place, "Working on it, the first half is done.");
  expect(await (await partial).text()).toBe("Working on it, the first half is done.");
  await expect(channel.post(place, "the second half")).rejects.toThrow("reached nobody");
});

test("one request waits at a time: another meanwhile gets the reply text at once, its message still goes", async () => {
  const { ask, received, turn, channel } = setup();
  const first = ask({ text: "first" });
  await waitFor(() => received.length === 1);
  expect(await (await ask({ text: "second" })).text()).toBe("Got it.");
  await waitFor(() => received.length === 2);
  const { end } = turn();
  await channel.post(place, "both done");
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
  expect((await first.ask()).status).toBe(404);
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
  const log = { info: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  const listener = new HttpListener("127.0.0.1", 0, log, Date.now, 1); // Bun checks idle connections every few seconds
  stops.push(() => listener.close());
  const { ask, received, turn, channel } = setup({ waitSeconds: 10 }, listener);
  const answer = ask();
  await waitFor(() => received.length === 1);
  const { end } = turn();
  await Bun.sleep(6000);
  await channel.post(place, "Done after a while.");
  end();
  expect(await (await answer).text()).toBe("Done after a while.");
}, 15_000);
