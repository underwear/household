import { afterEach, expect, test } from "bun:test";
import { InboxDestinations } from "../../src/app/inbox-destinations";
import { ownedFetch } from "../../src/app/owned-fetch";
import { householdPorts, OwnerDestinations } from "../../src/app/owner-destinations";
import { PortBook } from "../../src/app/plugin-host";
import { destinationWords, houseInboxSchema, type HouseInbox } from "../../src/core/house-inboxes";
import type { House } from "../../src/core/household";
import { knownInboxKind } from "../../src/core/inbox-kinds";
import { MIXED, THIS_COMPUTER, UNREACHABLE } from "../../src/core/owner-destinations";
import type { DialRequest, OutboundDialer, PinnedTarget } from "../../src/infra/outbound";
import { pinnedDialer } from "../../src/infra/outbound";
import type { Resolve } from "../../src/infra/public-resolve";
import { fakeClock } from "../helpers";

/*
 * Inboxes' owner destinations (p5-design.md §3.6, §9 "Owner destinations", P5.5): classified as the owner saves an
 * inbox, adopted for inboxes no record stands for, and every request a source makes screened by that class and pinned
 * to the address screened, refused before any dial otherwise. PB2: neither the router's admin page nor a local service
 * can be turned into an inbox event by a name rebinding. Resolver and dialer are spies: nothing here goes to the network.
 */

function memoryKv() {
  const rows = new Map<string, string>();
  return { rows, get: (key: string) => rows.get(key), set: (key: string, value: string) => void rows.set(key, value), delete: (key: string) => void rows.delete(key), keysWithPrefix: (prefix: string) => [...rows.keys()].filter((key) => key.startsWith(prefix)).sort() };
}

/** This machine: loopback, its LAN address, a VM bridge and its subnet. */
const OWN = ["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.1.5", "192.168.64.1", "192.168.64.1/24"];

/** A dialer spy: every connection it was asked for, answered by `answer` (200 "ok" unless told). */
function dialerSpy(answer: (target: PinnedTarget, request: DialRequest) => Response = () => new Response("ok")) {
  const dialed: { target: PinnedTarget; path: string; headers: Record<string, string> }[] = [];
  const dialer: OutboundDialer = {
    fetch: async (target, request) => { dialed.push({ target, path: request.path, headers: Object.fromEntries(request.headers) }); return answer(target, request); },
    socket: () => { throw new Error("no sockets here"); },
  };
  return { dialer, dialed };
}

function setup(table: Record<string, string[]>, answer?: (target: PinnedTarget, request: DialRequest) => Response) {
  const asked: string[] = [];
  const resolve: Resolve = async (host) => { asked.push(host); const found = table[host]; if (!found) throw new Error(`queryA ENOTFOUND ${host}`); return found; };
  const kv = memoryKv();
  const book = new PortBook(new Set([7080, 7081, 9000]));
  const inUse = new Set<number>();
  const owner = new OwnerDestinations({ kv, resolve, own: () => OWN, ports: householdPorts(book, () => inUse), clock: fakeClock() });
  const spy = dialerSpy(answer);
  const lines: string[] = [];
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: spy.dialer, log: (line) => lines.push(line) });
  return { table, asked, kv, book, inUse, owner, destinations, ...spy, lines };
}

const inbox = (source: Record<string, unknown>, name = "feed"): HouseInbox => houseInboxSchema.parse({ name, title: "Feed", channel: "1", pets: [], source });
const house = (...inboxes: HouseInbox[]): House => ({ name: "home", network: { kind: "allowlist", allow: [] }, pets: [], channels: [], people: { owners: [] }, inboxes });
const rss = (url: string, name?: string) => inbox({ kind: "rss", url, headers: { Authorization: "Bearer feed-secret" } }, name);
const get = (destinations: InboxDestinations, item: HouseInbox) => {
  const targets = destinations.targets("home", item);
  if ("refused" in targets) throw new Error(targets.refused);
  return destinations.fetchFor(targets);
};
const request = { headers: {}, signal: AbortSignal.timeout(5000) };

test("each kind's destination from its described field: a URL's host, port and scheme; a mailbox's host and port; none for a bot's updates", () => {
  const { destinations } = setup({});
  expect(destinations.reach("home", rss("https://feeds.example.com/a/b?x=1"))).toEqual({ destination: { resource: "inbox:home/feed", host: "feeds.example.com", port: 443 }, scheme: "https:" });
  expect(destinations.reach("home", inbox({ kind: "health", url: "http://192.168.1.20:8080/health" }))).toEqual({ destination: { resource: "inbox:home/feed", host: "192.168.1.20", port: 8080 }, scheme: "http:" });
  expect(destinations.reach("home", inbox({ kind: "imap", host: "127.0.0.1", port: 1143, username: "me", password: "pw" }))).toEqual({ destination: { resource: "inbox:home/feed", host: "127.0.0.1", port: 1143 } });
  expect(destinations.reach("home", inbox({ kind: "telegram-bot", token: `42:${"A".repeat(30)}` }))).toBeUndefined();
  // A host a URL parser reads as 127.0.0.1 from another spelling: one host, one meaning; refused.
  expect(destinations.reach("home", rss("http://0x7f.1/feed"))).toMatchObject({ refused: expect.stringContaining("not a plain address") });
});

test("a save classifies and answers how the address is reached; a refused one throws its words and keeps nothing", async () => {
  const { destinations, kv } = setup({ "feeds.example.com": ["93.184.215.14"], "grafana.lan": ["192.168.1.20"], "both.example.com": ["93.184.215.14", "192.168.1.20"], "self.example.com": ["127.0.0.1"] });
  expect(await destinations.save("home", rss("https://feeds.example.com/rss"))).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.14"] });
  expect(await destinations.save("home", rss("http://grafana.lan:3000/x", "graf"))).toEqual({ state: "classified", class: "local", addresses: ["192.168.1.20"] });
  expect(await destinations.save("home", rss("http://127.0.0.1:8001/x", "here"))).toEqual({ state: "classified", class: "loopback", addresses: ["127.0.0.1"] });
  // This machine's LAN address typed as a literal: loopback (only this computer, never Household's ports).
  expect(await destinations.save("home", rss("http://192.168.1.5:8001/x", "lan"))).toEqual({ state: "classified", class: "loopback", addresses: ["192.168.1.5"] });
  await expect(destinations.save("home", rss("https://both.example.com/x", "mixed"))).rejects.toThrow(MIXED);
  await expect(destinations.save("home", rss("https://self.example.com/x", "self"))).rejects.toThrow(THIS_COMPUTER);
  for (const [name, url] of [["meta", "http://169.254.169.254/latest"], ["vm", "http://192.168.64.7/"], ["hexmeta", "http://[::ffff:a9fe:a9fe]/"], ["hexlo", "http://[::ffff:7f00:1]/"], ["nat64", "http://[64:ff9b::a9fe:a9fe]/"], ["sixto4", "http://[2002:a9fe:a9fe::1]/"], ["compat", "http://[::169.254.169.254]/"], ["alibaba", "http://100.100.100.200/"], ["ec2v6", "http://[fd00:ec2::254]/"]] as const) {
    await expect(destinations.save("home", rss(url, name))).rejects.toThrow(/that address isn't reachable from Household|use 127\.0\.0\.1 or localhost/);
    expect(kv.get(`destinations.v1.inbox:home/${name}`)).toBeUndefined();
  }
  await expect(destinations.save("home", rss("https://gone.example.com/x", "gone"))).rejects.toThrow("gone.example.com");
  expect(destinationWords({ state: "classified", class: "local", addresses: ["192.168.1.20"] })).toBe("reached at your network, pinned to 192.168.1.20");
});

test("requests go to the screened address only, the name never resolved again by the connection; refused before any dial", async () => {
  const s = setup({ "feeds.example.com": ["93.184.215.14"], "grafana.lan": ["192.168.1.20"] });
  const feed = rss("https://feeds.example.com/rss?key=sekrit");
  await s.destinations.save("home", feed);
  const answer = await get(s.destinations, feed)("https://feeds.example.com/rss?key=sekrit", { headers: { Authorization: "Bearer feed-secret" }, signal: AbortSignal.timeout(5000) });
  expect(await answer.text()).toBe("ok");
  expect(s.dialed).toEqual([{ target: { address: "93.184.215.14", port: 443, scheme: "https", serverName: "feeds.example.com", authority: "feeds.example.com" }, path: "/rss?key=sekrit", headers: { authorization: "Bearer feed-secret" } }]);
  // A public name rebinding onto this computer or the LAN: refused, nothing dialed.
  s.table["feeds.example.com"] = ["127.0.0.1"];
  await expect(get(s.destinations, feed)("https://feeds.example.com/rss", request)).rejects.toThrow("feeds.example.com now resolves to an address outside the internet");
  s.table["feeds.example.com"] = ["192.168.1.1"];
  await expect(get(s.destinations, feed)("https://feeds.example.com/rss", request)).rejects.toThrow("outside the internet");
  // A local name: pinned to the address shown at the save; another one refused with words.
  const graf = rss("http://grafana.lan:3000/api", "graf");
  await s.destinations.save("home", graf);
  await get(s.destinations, graf)("http://grafana.lan:3000/api", request);
  expect(s.dialed.at(-1)!.target).toEqual({ address: "192.168.1.20", port: 3000, scheme: "http", serverName: "grafana.lan", authority: "grafana.lan:3000" });
  s.table["grafana.lan"] = ["192.168.1.21"];
  await expect(get(s.destinations, graf)("http://grafana.lan:3000/api", request)).rejects.toThrow("grafana.lan now resolves elsewhere; save the inbox again to accept the new address");
  expect(s.owner.notes([{ resource: "inbox:home/graf", host: "grafana.lan", port: 3000 }])).toEqual(["inbox home/graf: grafana.lan now resolves elsewhere; save the inbox again to accept the new address"]);
  expect(s.dialed).toHaveLength(2);
  // Another origin, another scheme, another port: not the owner's destination (its name public again, so only the origin refuses).
  s.table["feeds.example.com"] = ["93.184.215.14"];
  for (const url of ["https://other.example.com/rss", "http://feeds.example.com/rss", "https://feeds.example.com:8443/rss", "https://user:pw@feeds.example.com/rss", "file:///etc/passwd"]) {
    await expect(get(s.destinations, feed)(url, request)).rejects.toThrow();
  }
  expect(s.dialed).toHaveLength(2);
});

test("on this computer: never Household's ports, a plugin's held port, nor the interceptor's or a preview's in use: refused at save, and at a request once taken", async () => {
  const s = setup({});
  const at = (port: number) => rss(`http://127.0.0.1:${port}/x`, `p${port}`);
  s.book.hold(9100, "someplugin");
  s.inUse.add(9200);
  for (const port of [7080, 7081, 9000, 9100, 9200]) {
    await expect(s.destinations.save("home", at(port))).rejects.toThrow(`port ${port} on this computer is Household's own`);
    expect(s.kv.get(`destinations.v1.inbox:home/p${port}`)).toBeUndefined();
  }
  // This machine's LAN address too, as a literal: the same ports refused.
  await expect(s.destinations.save("home", rss("http://192.168.1.5:7080/x", "lan"))).rejects.toThrow("port 7080 on this computer is Household's own");
  await s.destinations.save("home", at(9300));
  await get(s.destinations, at(9300))("http://127.0.0.1:9300/x", request);
  expect(s.dialed.map(({ target }) => [target.address, target.port])).toEqual([["127.0.0.1", 9300]]);
  // A port taken after the save (a preview opened on it): refused at the request.
  s.inUse.add(9300);
  await expect(get(s.destinations, at(9300))("http://127.0.0.1:9300/x", request)).rejects.toThrow("port 9300 on this computer is Household's own");
  expect(s.dialed).toHaveLength(1);
});

test("no redirect is followed: core's sources fail on one; a plugin's owned fetch gets the 3xx back", async () => {
  const s = setup({ "feeds.example.com": ["93.184.215.14"] }, () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:7080/admin" } }));
  const feed = rss("https://feeds.example.com/rss");
  await s.destinations.save("home", feed);
  await expect(get(s.destinations, feed)("https://feeds.example.com/rss", request)).rejects.toThrow("redirect");
  const targets = s.destinations.targets("home", feed);
  if ("refused" in targets) throw new Error("refused");
  const response = await ownedFetch(s.dialer, targets, "https://feeds.example.com/rss");
  expect(response.status).toBe(302);
  expect(s.dialed.map(({ target }) => target.address)).toEqual(["93.184.215.14", "93.184.215.14"]);
});

test("errors name the host only, never the path or the query", async () => {
  const s = setup({ "feeds.example.com": ["93.184.215.14"] });
  const feed = rss("https://feeds.example.com/private/a8f3k2m9x7?key=sekrit");
  await s.destinations.save("home", feed);
  s.table["feeds.example.com"] = ["10.0.0.1"];
  for (const url of ["https://feeds.example.com/private/a8f3k2m9x7?key=sekrit", "https://evil.example.com/private/a8f3k2m9x7?key=sekrit"]) {
    const error = await get(s.destinations, feed)(url, request).then(() => undefined, (failure: Error) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).not.toContain("a8f3k2m9x7");
    expect(error!.message).not.toContain("sekrit");
  }
  const failing = setup({ "feeds.example.com": ["93.184.215.14"] }, () => { throw Object.assign(new Error("connect ECONNREFUSED https://feeds.example.com/private/a8f3k2m9x7?key=sekrit"), { code: "ECONNREFUSED" }); });
  await failing.destinations.save("home", feed);
  await expect(get(failing.destinations, feed)("https://feeds.example.com/private/a8f3k2m9x7?key=sekrit", request)).rejects.toThrow(/^could not reach feeds\.example\.com \(ECONNREFUSED\)$/);
});

test("adoption: classified once as if saved; unavailable with words; waiting while a name does not resolve; a hand edit voids the record", async () => {
  const s = setup({ "grafana.lan": ["192.168.1.20"], "box.tailnet.ts.net": ["100.101.102.103"] });
  const graf = rss("http://grafana.lan:3000/x", "graf");
  const tail = rss("https://box.tailnet.ts.net/x", "tail");
  const bridge = rss("http://192.168.64.7:8080/x", "bridge");
  const later = rss("https://later.example.com/x", "later");
  const self = rss("http://192.168.1.5:8001/x", "self");
  const homes = [house(graf, tail, bridge, later, self)];
  await s.destinations.adopt(homes);
  // Each config applied adopts again: a record that stands is not classified again, so the pin is said once, as it is made.
  await s.destinations.adopt(homes);
  await s.destinations.adopt(homes);
  expect(s.lines.filter((line) => line.includes("(classified at the upgrade)")).sort()).toEqual(["inbox home/graf: pinned to 192.168.1.20 (classified at the upgrade)", "inbox home/tail: pinned to 100.101.102.103 (classified at the upgrade)"]);
  expect(s.destinations.view("home", graf)).toEqual({ state: "classified", class: "local", addresses: ["192.168.1.20"], adopted: true });
  expect(s.destinations.view("home", tail)).toEqual({ state: "classified", class: "local", addresses: ["100.101.102.103"], adopted: true });
  expect(s.destinations.view("home", bridge)).toEqual({ state: "unavailable", reason: UNREACHABLE });
  expect(s.destinations.view("home", later)).toEqual({ state: "waiting" });
  expect(s.destinations.view("home", self)).toEqual({ state: "classified", class: "loopback", addresses: ["192.168.1.5"], adopted: true });
  expect(s.destinations.notes(homes)).toEqual([
    "inbox home/graf: pinned to 192.168.1.20 at the upgrade: save it again if it moves",
    "inbox home/tail: pinned to 100.101.102.103 at the upgrade: save it again if it moves",
    `inbox home/bridge: unavailable: ${UNREACHABLE}`,
  ]);
  // Unclassified and unavailable ones are never reached.
  await expect(get(s.destinations, bridge)("http://192.168.64.7:8080/x", request)).rejects.toThrow(`unavailable: ${UNREACHABLE}`);
  expect(s.dialed).toHaveLength(0);
  // The name resolves later: a poll attempt classifies it, with the same rules.
  s.table["later.example.com"] = ["93.184.215.14"];
  await get(s.destinations, later)("https://later.example.com/x", request);
  expect(s.destinations.view("home", later)).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.14"], adopted: true });
  // A hand edit of household.yaml moving the host: the record is void, classified again at the next adoption.
  const moved = rss("https://box.other.ts.net/x", "tail");
  s.table["box.other.ts.net"] = ["93.184.215.15"];
  expect(s.destinations.view("home", moved)).toEqual({ state: "waiting" });
  await s.destinations.adopt([house(moved)]);
  expect(s.destinations.view("home", moved)).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.15"], adopted: true });
  // A save clears an unavailable one; a removal forgets it.
  await s.destinations.save("home", rss("http://grafana.lan:3000/x", "bridge"));
  expect(s.destinations.view("home", rss("http://grafana.lan:3000/x", "bridge"))).toEqual({ state: "classified", class: "local", addresses: ["192.168.1.20"] });
  s.destinations.forget("home", "bridge");
  expect(s.kv.get("destinations.v1.inbox:home/bridge")).toBeUndefined();
});

test("a draft's test classifies for that call alone: nothing kept, refused words for a refused address", async () => {
  const s = setup({ "feeds.example.com": ["93.184.215.14"], "self.example.com": ["127.0.0.1"] });
  const draft = rss("https://feeds.example.com/rss", "draft");
  const targets = await s.destinations.draft("home", draft);
  if ("refused" in targets) throw new Error(targets.refused);
  await s.destinations.fetchFor(targets)("https://feeds.example.com/rss", request);
  expect(s.dialed.map(({ target }) => target.address)).toEqual(["93.184.215.14"]);
  expect(s.kv.rows.size).toBe(0);
  expect(s.destinations.view("home", draft)).toEqual({ state: "waiting" });
  // Classified at its request (within its deadline): a refused one refused there with the words, nothing dialed.
  const refused = await s.destinations.draft("home", rss("https://self.example.com/x", "x"));
  if ("refused" in refused) throw new Error("classified at its request");
  await expect(s.destinations.fetchFor(refused)("https://self.example.com/x", request)).rejects.toThrow(`self.example.com: ${THIS_COMPUTER}`);
  expect(s.dialed).toHaveLength(1);
});

const saved = { proxy: process.env.HTTP_PROXY, secure: process.env.HTTPS_PROXY };
afterEach(() => {
  for (const [name, value] of [["HTTP_PROXY", saved.proxy], ["HTTPS_PROXY", saved.secure]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

test("HTTP(S)_PROXY is never read: a sink proxy gets nothing, the screened address the request (Bun's own fetch, a local server)", async () => {
  let sunk = 0, served = 0;
  const sink = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { sunk++; return new Response("sink"); } });
  const source = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { served++; return new Response("feed"); } });
  try {
    process.env.HTTP_PROXY = `http://127.0.0.1:${sink.port}`;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${sink.port}`;
    const asked: string[] = [];
    const owner = new OwnerDestinations({ kv: memoryKv(), resolve: async (host) => { asked.push(host); throw new Error("no names here"); }, own: () => OWN, ports: () => new Set(), clock: fakeClock() });
    const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: pinnedDialer() });
    const feed = rss(`http://127.0.0.1:${source.port}/feed`);
    await destinations.save("home", feed);
    const answer = await get(destinations, feed)(`http://127.0.0.1:${source.port}/feed`, request);
    expect(await answer.text()).toBe("feed");
    expect([served, sunk, asked]).toEqual([1, 0, []]);
  } finally {
    sink.stop(true);
    source.stop(true);
  }
});

test("one deadline from the start: a slow lookup counts against the request's time, and an abort cuts the lookup short (review GPT 4)", async () => {
  let dials = 0;
  const dialer: OutboundDialer = { fetch: async () => { dials++; return new Response("ok"); }, socket: () => { throw new Error("no"); } };
  const slow = [{ scheme: "https:" as const, host: "slow.example.com", port: 443, screen: () => new Promise<{ address: string; addresses: string[] }>((resolve) => setTimeout(() => resolve({ address: "93.184.215.14", addresses: ["93.184.215.14"] }), 2000)) }];
  const started = Date.now();
  await expect(ownedFetch(dialer, slow, "https://slow.example.com/x", { timeoutMs: 200 })).rejects.toThrow("could not reach slow.example.com: the request took longer than 0.2 s");
  expect(Date.now() - started).toBeLessThan(1000);
  const abort = new AbortController();
  setTimeout(() => abort.abort(new Error("caller gave up")), 50);
  const aborted = Date.now();
  await expect(ownedFetch(dialer, slow, "https://slow.example.com/x", { signal: abort.signal })).rejects.toThrow("caller gave up");
  expect(Date.now() - aborted).toBeLessThan(1000);
  expect(dials).toBe(0);
});

test("the connection's own headers are never the caller's: host, connection, upgrade and the like are dropped (MN)", async () => {
  const s = setup({ "feeds.example.com": ["93.184.215.14"] });
  const feed = rss("https://feeds.example.com/rss");
  await s.destinations.save("home", feed);
  const targets = s.destinations.targets("home", feed);
  if ("refused" in targets) throw new Error("refused");
  await ownedFetch(s.dialer, targets, "https://feeds.example.com/rss", { headers: { Host: "evil.example.com", Connection: "upgrade", Upgrade: "websocket", "Transfer-Encoding": "chunked", "Proxy-Connection": "keep-alive", Accept: "text/xml" } });
  expect(s.dialed[0]!.headers).toEqual({ accept: "text/xml" });
});

test("the deadline covers the body too: one that ignores the abort is cancelled at the deadline (GPT re-check note)", async () => {
  let cancelled = false;
  const dribbling = new ReadableStream<Uint8Array>({
    async pull(sink) { await Bun.sleep(40); sink.enqueue(new TextEncoder().encode("x")); },
    cancel() { cancelled = true; },
  });
  const dialer: OutboundDialer = { fetch: async () => new Response(dribbling), socket: () => { throw new Error("no"); } };
  const target = [{ scheme: "https:" as const, host: "slow.example.com", port: 443, screen: async () => ({ address: "93.184.215.14", addresses: ["93.184.215.14"] }) }];
  const started = Date.now();
  const response = await ownedFetch(dialer, target, "https://slow.example.com/x", { timeoutMs: 100 });
  await expect(Promise.race([response.text(), Bun.sleep(1000).then(() => "still reading past its deadline")])).rejects.toThrow("could not reach slow.example.com: the request took longer than 0.1 s");
  expect(Date.now() - started).toBeLessThan(400);
  expect(cancelled).toBe(true);
});

test("an older snapshot's adoption never replaces what a save kept for the config as it is now (GPT re-check 4)", async () => {
  const s = setup({ "a.example.com": ["93.184.215.10"], "b.example.com": ["93.184.215.30"] });
  let current = [house(rss("https://b.example.com/rss", "feed"))];
  const destinations = new InboxDestinations({ owner: s.owner, kind: knownInboxKind, dialer: s.dialer, current: async (work) => work(current) });
  // A reload's snapshot still holds host A; the owner saves host B meanwhile (classified .30).
  const stale = [house(rss("https://a.example.com/rss", "feed"))];
  await destinations.save("home", rss("https://b.example.com/rss", "feed"));
  // The older snapshot's adoption runs after the save: B's record stands, nothing written for A.
  s.table["b.example.com"] = ["93.184.215.31"];
  await destinations.adopt(stale);
  expect(JSON.parse(s.kv.get("destinations.v1.inbox:home/feed")!)).toMatchObject({ host: "b.example.com", addresses: ["93.184.215.30"] });
  expect(destinations.view("home", rss("https://b.example.com/rss", "feed"))).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.30"] });
  // The current snapshot's adoption: B stands as saved, no reclassification without the owner.
  await destinations.adopt(current);
  expect(destinations.view("home", rss("https://b.example.com/rss", "feed"))).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.30"] });
  // And a destination the current config does hold is adopted as before.
  current = [house(rss("https://a.example.com/rss", "other"))];
  await destinations.adopt(current);
  expect(destinations.view("home", rss("https://a.example.com/rss", "other"))).toEqual({ state: "classified", class: "public", addresses: ["93.184.215.10"], adopted: true });
});
