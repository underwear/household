import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server as NetServer } from "node:net";
import { join } from "node:path";
import type { Server } from "bun";

import { parseOutboundEntry, type OutboundEntry, type OutboundOrigin } from "../../src/core/outbound";
import type { PluginSocket } from "../../src/core/plugin";
import { Generation } from "../../src/app/plugin-host";
import { pluginNet, type NetScope, type OutboundLedger } from "../../src/app/plugin-net";
import { ensureCertificates } from "../../src/infra/certificates";
import { pinnedDialer, type OutboundDialer, type PinnedTarget } from "../../src/infra/outbound";
import { tempDir, waitFor } from "../helpers";

/*
 * `ctx.net.fetch` and `ctx.net.socket` (p4-design.md §2.2, P4.0a): the rules, against real TLS servers on this machine.
 * The seam is the resolver and the dialer only, below every rule, and no override is on (`origins` empty) unless a
 * test says so: so each SSRF row is refused by the rules themselves, and the dial spy shows nothing was dialed. The
 * dialer under the spy is the production one (`pinnedDialer`, given the tests' CA), moved from the public test addresses
 * the fake resolver answers to the local server: so pinning, `serverName`, the `host` header, `proxy: false` and
 * `keepalive: false` are the real ones.
 */

/** Public addresses the fake resolver answers; the spy moves a dial to one of them to the local server, and refuses any other. */
const API = "93.184.215.14";
const OTHER = "151.101.1.1";
const V6 = "2606:4700:4700::1111";
/** That address as the screening spells it (`canonicalAddress`): what is dialed. */
const V6_DIALED = "2606:4700:4700:0:0:0:0:1111";
const OWN = "151.101.9.9";
const PUBLIC = new Set([API, OTHER, V6_DIALED, OWN]);

let server: Server<{ host: string | null }>;
let ca: string;
const seen = { aborted: 0, wsOpen: 0, wsClosed: 0, wsHosts: [] as (string | null)[], requests: [] as string[] };
const encoder = new TextEncoder();

beforeAll(async () => {
  const { files } = await ensureCertificates(join(tempDir(), "tls"), ["api.example.org", "other.example.org", "files.example.org", "rebind.example.org", "x.example.net"]);
  ca = await Bun.file(files.caCert).text();
  server = Bun.serve<{ host: string | null }>({
    hostname: "127.0.0.1", port: 0,
    tls: { cert: await Bun.file(files.leafCert).text(), key: await Bun.file(files.leafKey).text() },
    async fetch(request, bun) {
      const url = new URL(request.url);
      seen.requests.push(`${request.method} ${request.headers.get("host")}${url.pathname}`);
      if (url.pathname === "/ws" && bun.upgrade(request, { data: { host: request.headers.get("host") } })) return undefined;
      if (url.pathname === "/redirect") return new Response("moved", { status: Number(url.searchParams.get("status") ?? 302), headers: { location: url.searchParams.get("to")! } });
      if (url.pathname === "/stream") {
        request.signal.addEventListener("abort", () => { seen.aborted++; });
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode("first")); } }));
      }
      if (url.pathname.startsWith("/slow")) return new Promise<Response>(() => {});
      const header = (name: string) => request.headers.get(name);
      return Response.json({
        method: request.method, host: header("host"), authorization: header("authorization"), cookie: header("cookie"), proxyAuthorization: header("proxy-authorization"),
        apiKey: header("x-api-key"), keep: header("x-keep"), upgrade: header("upgrade"), te: header("te"), keepAlive: header("keep-alive"), contentType: header("content-type"), body: await request.text(), port: bun.requestIP(request)?.port,
      });
    },
    websocket: {
      open(ws) { seen.wsOpen++; seen.wsHosts.push(ws.data.host); },
      message(ws, message) { ws.send(`echo:${String(message)}`); },
      close() { seen.wsClosed++; },
    },
  });
});
afterAll(() => { void server.stop(true); });

const entry = (text: string): OutboundEntry => {
  const parsed = parseOutboundEntry(text, { wildcards: true });
  if ("refused" in parsed) throw new Error(parsed.refused);
  return parsed;
};

type Answer = string[] | (() => string[]) | (() => Promise<string[]>);

interface NetOptions {
  hosts?: string[];
  dns?: Record<string, Answer>;
  origins?: Map<string, OutboundOrigin>;
}

const DECLARED = ["api.example.org", "other.example.org", "files.example.org:8443", "rebind.example.org", "*.example.net"];

/** A plugin's `ctx.net` under the seam: the fake resolver, the dial spy over the real dialer, a generation of its own. */
function net(options: NetOptions = {}) {
  const gen = new Generation(1);
  const ledger: OutboundLedger = { dispatched: 0, refused: 0 };
  const dials: PinnedTarget[] = [];
  const resolves: string[] = [];
  const failures: string[] = [];
  const real = pinnedDialer({ ca });
  const local = (target: PinnedTarget): PinnedTarget => {
    if (PUBLIC.has(target.address)) return { ...target, address: "127.0.0.1", port: server.port! };
    if (options.origins && target.address === "127.0.0.1") return target;
    throw new Error(`the test dialer reaches no other address (${target.address})`);
  };
  const dialer: OutboundDialer = {
    fetch(target, request) { dials.push(target); return real.fetch(local(target), request); },
    socket(target, path, protocols) { dials.push(target); return real.socket(local(target), path, protocols); },
  };
  const dns: Record<string, Answer> = { "api.example.org": [API], "other.example.org": [OTHER], "files.example.org": [API], "x.example.net": [V6], ...options.dns };
  const scope: NetScope = {
    label: "Fixture",
    entries: (options.hosts ?? DECLARED).map(entry),
    alive: () => gen.alive,
    onEnd: (fn) => gen.onEnd(fn),
    offWords: () => "plugin Fixture is turned off",
    redact: (text) => text.replaceAll("s3cretvalue", "[redacted]"),
    enter: (what, fn) => { if (!gen.alive) return; try { fn(); } catch (error) { failures.push(`${what}: ${(error as Error).message}`); } },
    ledger,
  };
  const io = {
    resolve: async (host: string) => {
      resolves.push(host);
      const answer = dns[host];
      if (answer === undefined) throw new Error(`no such host ${host}`);
      return typeof answer === "function" ? await answer() : answer;
    },
    ownAddresses: () => [OWN],
    dialer,
    origins: options.origins ?? new Map(),
    resolveTimeoutMs: 2_000,
  };
  return { ...pluginNet(scope, io), gen, ledger, dials, resolves, failures };
}

/** The message a rejected promise carries. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { return (error as Error).message; }
  throw new Error("it was not refused");
}

/** A socket's next message. */
const nextMessage = (socket: PluginSocket) => new Promise<string | Uint8Array>((resolve) => socket.onMessage(resolve));

describe("an allowed request", () => {
  test("goes to the screened address, TLS checked against the host, the host header Household's, the URL canonical", async () => {
    const { fetch, dials, resolves, ledger } = net();
    const response = await fetch("https://API.Example.org./echo?x=1", { headers: { host: "evil.example.com", "x-keep": "1" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ method: "GET", host: "api.example.org", keep: "1" });
    expect(response.url).toBe("https://api.example.org/echo?x=1");
    expect(dials).toEqual([{ address: API, port: 443, scheme: "https", serverName: "api.example.org", authority: "api.example.org" }]);
    expect(resolves).toEqual(["api.example.org"]);
    expect(ledger).toEqual({ dispatched: 1, refused: 0 });
  });

  test("an IPv6-only host is dialed at its screened address; a declared port other than 443 is kept", async () => {
    const { fetch, dials } = net();
    expect((await fetch("https://x.example.net/echo")).status).toBe(200);
    expect((await (await fetch("https://files.example.org:8443/echo")).json()).host).toBe("files.example.org:8443");
    expect(dials.map(({ address, port, authority }) => [address, port, authority])).toEqual([[V6_DIALED, 443, "x.example.net"], [API, 8443, "files.example.org:8443"]]);
  });

  test("a POST sends its body with the type it implies; a Headers instance and an array keep every header", async () => {
    const { fetch } = net();
    const posted = await (await fetch("https://api.example.org/echo", { method: "post", body: JSON.stringify({ a: 1 }), headers: new Headers({ "content-type": "application/json", authorization: "Bearer t" }) })).json();
    expect(posted).toMatchObject({ method: "POST", body: '{"a":1}', contentType: "application/json", authorization: "Bearer t" });
    const form = await (await fetch("https://api.example.org/echo", { method: "POST", body: new URLSearchParams({ q: "1" }), headers: [["x-keep", "2"]] })).json();
    expect(form).toMatchObject({ body: "q=1", contentType: "application/x-www-form-urlencoded;charset=UTF-8", keep: "2" });
  });

  test("the connection's own headers are never the plugin's", async () => {
    const { fetch } = net();
    const sent = await (await fetch("https://api.example.org/echo", { headers: { upgrade: "h2c", te: "trailers", "keep-alive": "timeout=60", "x-keep": "1" } })).json();
    expect(sent).toMatchObject({ upgrade: null, te: null, keepAlive: null, keep: "1" });
  });

  test("no connection is used for a second request", async () => {
    const { fetch } = net();
    const ports: number[] = [];
    for (let index = 0; index < 3; index++) ports.push((await (await fetch("https://api.example.org/echo", { headers: { connection: "keep-alive", "keep-alive": "timeout=60" } })).json()).port);
    expect(new Set(ports).size).toBe(3);
  });

  test("a certificate that is not the host's is refused, though the address is the screened one", async () => {
    const { fetch, dials } = net({ dns: { "mismatch.example.net": [API] } });
    const words = await rejection(fetch("https://mismatch.example.net/echo"));
    expect(words).toBe("plugin Fixture could not reach mismatch.example.net (ERR_TLS_CERT_ALTNAME_INVALID)");
    expect(dials).toHaveLength(1);
  });

  test("the time it may take, and the plugin's own signal", async () => {
    const { fetch } = net();
    expect(await rejection(fetch("https://api.example.org/slow", { timeoutMs: 200 }))).toBe("plugin Fixture could not reach api.example.org: the request took longer than 0.2 s");
    const controller = new AbortController();
    const pending = fetch("https://api.example.org/slow", { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("mine")), 50);
    expect(await rejection(pending)).toBe("mine");
    const aborted = new AbortController();
    aborted.abort(new Error("before"));
    expect(await rejection(fetch("https://api.example.org/echo", { signal: aborted.signal }))).toBe("before");
  });
});

describe("refused before anything is dialed (SSRF, override off)", () => {
  // Refused by the URL alone: the resolver is never asked.
  test.each([
    ["https://127.0.0.1/", "127.0.0.1"],
    ["https://[::1]/", "::1"],
    ["https://0.0.0.0/", "0.0.0.0"],
    ["https://2130706433/", "127.0.0.1"],
    ["https://0x7f.1/", "127.0.0.1"],
    ["https://169.254.169.254/latest/meta-data/", "169.254.169.254"],
    ["https://[::ffff:127.0.0.1]/", "::ffff:7f00:1"],
    ["https://[::ffff:169.254.169.254]/", "::ffff:a9fe:a9fe"],
    ["https://localhost/", "localhost"],
    ["https://localhost./", "localhost"],
    ["https://LOCALHOST:443/", "localhost"],
    ["https://api.localhost/", "api.localhost"],
    ["https://аpi.example.org/", "xn--pi-6kc.example.org"],
    ["https://undeclared.example.org/", "undeclared.example.org"],
    ["https://example.net/", "example.net"],
    ["https://api.example.org:8443/", "api.example.org:8443"],
    ["https://files.example.org/", "files.example.org"],
  ])("%s: not declared", async (url, shown) => {
    const { fetch, socket, dials, resolves, ledger } = net();
    expect(await rejection(fetch(url))).toBe(`plugin Fixture may not reach ${shown}: it is not among the hosts its manifest declares`);
    expect(await rejection(socket(url.replace("https:", "wss:")))).toBe(`plugin Fixture may not reach ${shown}: it is not among the hosts its manifest declares`);
    expect(dials).toEqual([]);
    expect(resolves).toEqual([]);
    expect(ledger).toEqual({ dispatched: 0, refused: 2 });
  });

  test("http, ws, a user in the URL, or no URL", async () => {
    const { fetch, socket, dials, resolves } = net();
    expect(await rejection(fetch("http://api.example.org/echo"))).toBe("plugin Fixture may not reach this address: api.example.org is reached over https only");
    expect(await rejection(socket("ws://api.example.org/ws"))).toBe("plugin Fixture may not reach this address: api.example.org is reached over wss only");
    expect(await rejection(socket("https://api.example.org/ws"))).toBe("plugin Fixture may not reach this address: api.example.org is reached over wss only");
    expect(await rejection(fetch("https://user:pw@api.example.org/echo"))).toBe("plugin Fixture may not reach this address: a URL of api.example.org may not carry a user or a password");
    expect(await rejection(fetch("nonsense"))).toBe("plugin Fixture may not reach this address: it is not a URL");
    expect(await rejection(fetch(42 as unknown as string))).toBe("plugin Fixture may reach a URL only (a string or a URL)");
    expect(dials).toEqual([]);
    expect(resolves).toEqual([]);
  });

  // Declared (by the wildcard), resolving to what is not the public internet: refused when any address is not.
  test.each([
    ["loopback", ["127.0.0.1"]],
    ["another loopback", ["127.0.0.2"]],
    ["this network", ["0.0.0.0"]],
    ["private", ["10.0.0.5"]],
    ["a home network", ["192.168.1.10"]],
    ["private, 172.16/12", ["172.16.0.1"]],
    ["link-local (cloud metadata)", ["169.254.169.254"]],
    ["CGNAT", ["100.64.0.1"]],
    ["IPv6 loopback", ["::1"]],
    ["IPv6 unspecified", ["::"]],
    ["IPv6 unique local", ["fd00::1"]],
    ["IPv6 link-local", ["fe80::1"]],
    ["IPv4-mapped loopback", ["::ffff:127.0.0.1"]],
    ["IPv4-mapped private, in hex", ["::ffff:a00:1"]],
    ["NAT64 of loopback", ["64:ff9b::7f00:1"]],
    ["6to4 of loopback", ["2002:7f00:1::"]],
    ["one public and one private", [API, "10.0.0.5"]],
    ["this machine's own address", [OWN]],
  ])("a host resolving to %s", async (_what, addresses) => {
    const { fetch, socket, dials, ledger } = net({ dns: { "h.example.net": addresses } });
    expect(await rejection(fetch("https://h.example.net/echo"))).toBe("plugin Fixture may not reach h.example.net: it resolves to an address that is not public");
    expect(await rejection(socket("wss://h.example.net/ws"))).toBe("plugin Fixture may not reach h.example.net: it resolves to an address that is not public");
    expect(dials).toEqual([]);
    expect(ledger.dispatched).toBe(0);
  });

  test("a name that does not resolve is said, without the resolver's words", async () => {
    const { fetch, dials } = net({ dns: { "gone.example.net": () => { throw new Error("ENOTFOUND gone.example.net/botsecret"); } } });
    expect(await rejection(fetch("https://gone.example.net/botsecret/getMe"))).toBe("plugin Fixture could not reach gone.example.net: its name does not resolve");
    expect(dials).toEqual([]);
  });

  test("DNS rebinding: a public answer, then loopback; each request dials only what it screened", async () => {
    let answers = 0;
    const { fetch, dials, resolves } = net({ dns: { "rebind.example.org": () => (answers++ === 0 ? [API] : ["127.0.0.1"]) } });
    expect((await (await fetch("https://rebind.example.org/echo")).json()).host).toBe("rebind.example.org");
    expect(resolves).toEqual(["rebind.example.org"]);
    expect(await rejection(fetch("https://rebind.example.org/echo"))).toBe("plugin Fixture may not reach rebind.example.org: it resolves to an address that is not public");
    expect(dials.map(({ address }) => address)).toEqual([API]);
  });
});

describe("the environment's proxy is never used", () => {
  let sink: NetServer;
  let sinkHits = 0;
  const saved: Record<string, string | undefined> = {};
  const names = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
  beforeAll(async () => {
    sink = createServer((socket) => { sinkHits++; socket.destroy(); });
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  });
  afterEach(() => { for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });
  afterAll(() => { sink.close(); });

  test("HTTPS_PROXY set to a sink: requests and sockets go to the host, and nothing reaches the sink", async () => {
    const port = (sink.address() as { port: number }).port;
    for (const name of names) { saved[name] = process.env[name]; process.env[name] = `http://127.0.0.1:${port}`; }
    const { fetch, socket } = net();
    expect((await (await fetch("https://api.example.org/echo")).json()).host).toBe("api.example.org");
    const ws = await socket("wss://api.example.org/ws");
    const reply = nextMessage(ws);
    ws.send("through");
    expect(await reply).toBe("echo:through");
    ws.close();
    expect(sinkHits).toBe(0);
  });
});

describe("redirects", () => {
  const to = (target: string, status = 302) => `https://api.example.org/redirect?status=${status}&to=${encodeURIComponent(target)}`;

  test("not followed unless asked: the 3xx comes back", async () => {
    const { fetch, dials } = net();
    const response = await fetch(to("https://other.example.org/echo"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://other.example.org/echo");
    expect(dials).toHaveLength(1);
  });

  test("to another origin: credentials dropped, the plugin's named ones too; the same origin keeps them", async () => {
    const { fetch, dials } = net();
    const headers = { authorization: "Bearer t", cookie: "c=1", "proxy-authorization": "Basic p", "x-api-key": "k", "x-keep": "kept" };
    const crossed = await (await fetch(to("https://other.example.org/echo"), { follow: 1, headers, credentialHeaders: ["X-Api-Key"] })).json();
    expect(crossed).toMatchObject({ host: "other.example.org", authorization: null, cookie: null, proxyAuthorization: null, apiKey: null, keep: "kept" });
    expect(dials.map(({ address, serverName }) => [address, serverName])).toEqual([[API, "api.example.org"], [OTHER, "other.example.org"]]);
    const same = await (await fetch(to("/echo"), { follow: 1, headers })).json();
    expect(same).toMatchObject({ host: "api.example.org", authorization: "Bearer t", cookie: "c=1", apiKey: "k" });
    // Another port is another origin.
    const port = await (await fetch(to("https://files.example.org:8443/echo"), { follow: 1, headers: { authorization: "Bearer t" } })).json();
    expect(port).toMatchObject({ host: "files.example.org:8443", authorization: null });
  });

  test("each hop is checked: an undeclared host, a private address, http or an address literal is refused, never dialed", async () => {
    const { fetch, dials } = net({ dns: { "private.example.net": ["10.0.0.5"] } });
    expect(await rejection(fetch(to("https://evil.example.com/botSECRET/x"), { follow: 1 }))).toBe("plugin Fixture may not reach evil.example.com: it is not among the hosts its manifest declares");
    expect(await rejection(fetch(to("https://private.example.net/x"), { follow: 1 }))).toBe("plugin Fixture may not reach private.example.net: it resolves to an address that is not public");
    expect(await rejection(fetch(to("http://other.example.org/x"), { follow: 1 }))).toBe("plugin Fixture may not reach this address: other.example.org is reached over https only");
    expect(await rejection(fetch(to("https://127.0.0.1/x"), { follow: 1 }))).toBe("plugin Fixture may not reach 127.0.0.1: it is not among the hosts its manifest declares");
    expect(await rejection(fetch(to("https://169.254.169.254/latest/"), { follow: 1 }))).toBe("plugin Fixture may not reach 169.254.169.254: it is not among the hosts its manifest declares");
    expect(dials.map(({ address }) => address)).toEqual([API, API, API, API, API]);
  });

  test("307 and 308 send the method and the body again; 303 becomes a GET without them; a stream is never sent twice", async () => {
    const { fetch } = net();
    const kept = await (await fetch(to("/echo", 307), { method: "POST", body: "payload", follow: 1 })).json();
    expect(kept).toMatchObject({ method: "POST", body: "payload", contentType: "text/plain;charset=UTF-8" });
    const put = await (await fetch(to("https://other.example.org/echo", 308), { method: "PUT", body: new Uint8Array([104, 105]), follow: 1 })).json();
    expect(put).toMatchObject({ method: "PUT", body: "hi", host: "other.example.org" });
    const seeOther = await (await fetch(to("/echo", 303), { method: "POST", body: "payload", headers: { "content-type": "text/plain" }, follow: 1 })).json();
    expect(seeOther).toMatchObject({ method: "GET", body: "", contentType: null });
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode("once")); controller.close(); } });
    const given = await fetch(to("/echo", 307), { method: "POST", body: stream, follow: 1 });
    expect(given.status).toBe(307);
  });

  test("at most `follow` hops: past them the 3xx comes back", async () => {
    const { fetch, dials } = net();
    const response = await fetch(to(to(to("/echo"))), { follow: 2 });
    expect(response.status).toBe(302);
    expect(dials).toHaveLength(3);
  });
});

describe("errors name the host, never the path", () => {
  test("a token in the path appears in no refusal or failure", async () => {
    const token = "123456:AAsecretTOKENvalue";
    const { fetch, socket } = net({ dns: { "mismatch.example.net": [API], "private.example.net": ["10.0.0.5"] } });
    const words = [
      await rejection(fetch(`https://undeclared.example.org/bot${token}/getMe`)),
      await rejection(fetch(`http://api.example.org/bot${token}/getMe`)),
      await rejection(fetch(`https://private.example.net/bot${token}/getMe?key=${token}`)),
      await rejection(fetch(`https://mismatch.example.net/file/bot${token}/doc.pdf`)),
      await rejection(fetch(`https://api.example.org/redirect?to=${encodeURIComponent(`https://evil.example.com/bot${token}/x`)}`, { follow: 1 })),
      await rejection(fetch(`https://api.example.org/slow/bot${token}`, { timeoutMs: 100 })),
      await rejection(socket(`wss://mismatch.example.net/bot${token}`)),
    ];
    for (const each of words) {
      expect(each).not.toContain("AAsecret");
      expect(each).not.toContain("/bot");
    }
    expect(words[3]).toBe("plugin Fixture could not reach mismatch.example.net (ERR_TLS_CERT_ALTNAME_INVALID)");
  });
});

describe("the generation's end", () => {
  test("closes a response body being read, and the request at the server", async () => {
    const { fetch, gen } = net();
    const response = await fetch("https://api.example.org/stream");
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    const pending = reader.read();
    gen.end();
    expect(await rejection(pending)).toBe("plugin Fixture is turned off");
    await waitFor(() => seen.aborted > 0);
  });

  test("closes a body already received but not read", async () => {
    const { fetch, gen } = net();
    const response = await fetch("https://api.example.org/echo");
    await Bun.sleep(50);
    gen.end();
    expect(await rejection(response.text())).toBe("plugin Fixture is turned off");
  });

  test("closes a body never read; a request still resolving is refused before it is dialed", async () => {
    const { fetch, gen, dials } = net({ dns: { "late.example.net": () => new Promise<string[]>((resolve) => setTimeout(() => resolve([API]), 100)) } });
    const response = await fetch("https://api.example.org/stream");
    const resolving = fetch("https://late.example.net/echo");
    gen.end();
    expect(await rejection(response.text())).toBe("plugin Fixture is turned off");
    expect(await rejection(resolving)).toBe("plugin Fixture is turned off");
    expect(dials).toHaveLength(1);
  });

  test("closes an open socket, and tells its listeners nothing after", async () => {
    const { socket, gen, failures } = net();
    const closedBefore = seen.wsClosed;
    const ws = await socket("wss://api.example.org/ws", ["chat"]);
    const messages: (string | Uint8Array)[] = [];
    const closes: number[] = [];
    ws.onMessage((data) => messages.push(data));
    ws.onClose((code) => closes.push(code));
    ws.send("hello");
    await waitFor(() => messages.length === 1);
    expect(messages).toEqual(["echo:hello"]);
    expect(seen.wsHosts.at(-1)).toBe("api.example.org");
    gen.end();
    await waitFor(() => seen.wsClosed > closedBefore);
    expect(() => ws.send("after")).toThrow("plugin Fixture is turned off");
    await Bun.sleep(50);
    expect(closes).toEqual([]);
    expect(failures).toEqual([]);
  });

  test("a call after it is refused, and nothing is dialed", async () => {
    const { fetch, socket, gen, dials, resolves } = net();
    gen.end();
    expect(await rejection(fetch("https://api.example.org/echo"))).toBe("plugin Fixture is turned off");
    expect(await rejection(socket("wss://api.example.org/ws"))).toBe("plugin Fixture is turned off");
    expect(dials).toEqual([]);
    expect(resolves).toEqual([]);
  });
});

describe("sockets", () => {
  test("a message that comes before the listener is kept for it; closing tells the close listener", async () => {
    const { socket } = net();
    const ws = await socket("wss://api.example.org/ws");
    ws.send("early");
    await Bun.sleep(50);
    expect(await nextMessage(ws)).toBe("echo:early");
    const closed = new Promise<number>((resolve) => ws.onClose((code) => resolve(code)));
    ws.close(1000, "done");
    expect(await closed).toBe(1000);
    expect(() => ws.send("after")).toThrow("plugin Fixture can't send: its socket to api.example.org is closed");
  });

  test("a refused upgrade is said with the host only", async () => {
    const { socket } = net();
    expect(await rejection(socket("wss://api.example.org/echo/botSECRET"))).toBe("plugin Fixture could not reach api.example.org");
  });
});

describe("HOUSEHOLD_OUTBOUND_ORIGINS", () => {
  test("sends a named host to a local server, unscreened; matching and redirects hold as ever", async () => {
    const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/redirect") return new Response(null, { status: 302, headers: { location: url.searchParams.get("to")! } });
      return Response.json({ host: request.headers.get("host") });
    } });
    try {
      const { fetch, dials, resolves } = net({ origins: new Map([["api.example.org:443", { scheme: "http", address: "127.0.0.1", port: plain.port! }]]), dns: { "private.example.net": ["10.0.0.5"] } });
      expect(await (await fetch("https://api.example.org/echo")).json()).toEqual({ host: "api.example.org" });
      expect(resolves).toEqual([]);
      expect(dials[0]).toMatchObject({ address: "127.0.0.1", scheme: "http", authority: "api.example.org" });
      expect(await rejection(fetch("https://undeclared.example.org/"))).toContain("not among the hosts its manifest declares");
      expect(await rejection(fetch(`https://api.example.org/redirect?to=${encodeURIComponent("https://private.example.net/")}`, { follow: 1 }))).toContain("not public");
      expect(await rejection(fetch("http://api.example.org/echo"))).toContain("https only");
    } finally {
      void plain.stop(true);
    }
  });
});
