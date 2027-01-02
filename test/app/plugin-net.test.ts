import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, type Server as NetServer } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from "node:tls";
import { join } from "node:path";
import type { Server } from "bun";

import { parseOutboundEntry, type OutboundEntry, type OutboundOrigin } from "../../src/core/outbound";
import type { PluginSocket } from "../../src/core/plugin";
import { Generation } from "../../src/app/plugin-host";
import { fetchBounds, pluginNet, socketBounds, type NetScope, type OutboundLedger } from "../../src/app/plugin-net";
import { NET_BODY_BYTES, NET_BODY_MAX_BYTES, NET_CLOSE_WAIT_MS, NET_MESSAGE_BYTES, NET_MESSAGE_MAX_BYTES, NET_QUEUE_MESSAGES, NET_TIMEOUT_MAX_MS, NET_TIMEOUT_MS } from "../../src/core/plugin";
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
/** Dialed to a server on this machine that takes the connection and never answers. */
const HANG = "151.101.7.7";
/** Dialed to a TLS server on this machine that opens a WebSocket, then never answers anything (a close among it). */
const SILENT = "151.101.5.5";
const PUBLIC = new Set([API, OTHER, V6_DIALED, OWN]);

let server: Server<{ host: string | null }>;
let hang: NetServer;
let silent: TlsServer;
/** What the silent server was sent, its connections' sockets (to see a cut), as they come. */
const silentSeen = { connections: [] as TLSSocket[], closed: 0 };
let ca: string;
const seen = { aborted: 0, wsOpen: 0, wsClosed: 0, wsHosts: [] as (string | null)[], requests: [] as string[], pongs: [] as string[] };
const encoder = new TextEncoder();

beforeAll(async () => {
  const { files } = await ensureCertificates(join(tempDir(), "tls"), ["api.example.org", "other.example.org", "files.example.org", "rebind.example.org", "x.example.net"]);
  ca = await Bun.file(files.caCert).text();
  server = Bun.serve<{ host: string | null }>({
    hostname: "127.0.0.1", port: 0,
    tls: { cert: await Bun.file(files.leafCert).text(), key: await Bun.file(files.leafKey).text() },
    async fetch(request, bun) {
      const url = new URL(request.url);
      if (url.pathname === "/ws-ping" && bun.upgrade(request, { data: { host: request.headers.get("host"), ping: true } as { host: string | null } })) return undefined;
      seen.requests.push(`${request.method} ${request.headers.get("host")}${url.pathname}`);
      if (url.pathname === "/ws" && bun.upgrade(request, { data: { host: request.headers.get("host") } })) return undefined;
      if (url.pathname === "/redirect") return new Response("moved", { status: Number(url.searchParams.get("status") ?? 302), headers: { location: url.searchParams.get("to")! } });
      if (url.pathname === "/stream") {
        request.signal.addEventListener("abort", () => { seen.aborted++; });
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode("first")); } }));
      }
      if (url.pathname === "/big") return new Response(new Uint8Array(64 * 1024).fill(97));
      if (url.pathname === "/gzip") return new Response(Bun.gzipSync(new Uint8Array(200 * 1024)), { headers: { "content-encoding": "gzip" } });
      if (url.pathname.startsWith("/slow")) return new Promise<Response>(() => {});
      const header = (name: string) => request.headers.get(name);
      return Response.json({
        method: request.method, host: header("host"), authorization: header("authorization"), cookie: header("cookie"), proxyAuthorization: header("proxy-authorization"),
        apiKey: header("x-api-key"), keep: header("x-keep"), upgrade: header("upgrade"), te: header("te"), keepAlive: header("keep-alive"), contentType: header("content-type"), body: await request.text(), port: bun.requestIP(request)?.port,
      });
    },
    websocket: {
      open(ws) {
        seen.wsOpen++;
        seen.wsHosts.push(ws.data.host);
        if ((ws.data as { ping?: boolean }).ping) ws.ping("from the server");
      },
      pong(_ws, data) { seen.pongs.push(data.toString()); },
      message(ws, message) {
        const [command, count, size] = String(message).split(":");
        if (command === "big") ws.send("x".repeat(Number(count)));
        else if (command === "flood") for (let index = 0; index < Number(count); index++) ws.send("y".repeat(Number(size)));
        else ws.send(`echo:${String(message)}`);
      },
      close() { seen.wsClosed++; },
    },
  });
});
beforeAll(async () => {
  hang = createServer(() => { /* takes the connection, answers nothing */ });
  await new Promise<void>((resolve) => hang.listen(0, "127.0.0.1", resolve));
});
beforeAll(async () => {
  const { files } = await ensureCertificates(join(tempDir(), "tls-silent"), ["silent.example.net"]);
  const silentCa = await Bun.file(files.caCert).text();
  silentCaText = silentCa;
  silent = createTlsServer({ cert: await Bun.file(files.leafCert).text(), key: await Bun.file(files.leafKey).text() }, (socket) => {
    silentSeen.connections.push(socket);
    socket.on("close", () => { silentSeen.closed++; });
    socket.on("error", () => {});
    let head = "";
    socket.on("data", (chunk: Buffer) => {
      if (head.includes("\r\n\r\n")) return; // a frame after the upgrade (the client's close among them): never answered
      head += chunk.toString("latin1");
      const key = /sec-websocket-key: *([^\r\n]+)/i.exec(head)?.[1];
      if (!head.includes("\r\n\r\n") || !key) return;
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
});
let silentCaText = "";
afterAll(() => { void server.stop(true); hang.close(); silent.close(); for (const socket of silentSeen.connections) socket.destroy(); });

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
  /** In place of the spy over the real dialer: what answers every request (a response whose body cancels slowly). */
  fetch?: OutboundDialer["fetch"];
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
  const quiet = pinnedDialer({ ca: silentCaText });
  const local = (target: PinnedTarget): PinnedTarget => {
    if (target.address === SILENT) return { ...target, address: "127.0.0.1", port: (silent.address() as { port: number }).port };
    if (target.address === HANG) return { ...target, address: "127.0.0.1", port: (hang.address() as { port: number }).port };
    if (PUBLIC.has(target.address)) return { ...target, address: "127.0.0.1", port: server.port! };
    if (options.origins && target.address === "127.0.0.1") return target;
    throw new Error(`the test dialer reaches no other address (${target.address})`);
  };
  const dialer: OutboundDialer = {
    fetch(target, request) { dials.push(target); return options.fetch ? options.fetch(target, request) : real.fetch(local(target), request); },
    socket(target, path, protocols) { dials.push(target); return (target.address === SILENT ? quiet : real).socket(local(target), path, protocols); },
  };
  const dns: Record<string, Answer> = { "silent.example.net": [SILENT], "api.example.org": [API], "other.example.org": [OTHER], "files.example.org": [API], "x.example.net": [V6], ...options.dns };
  const scope: NetScope = {
    label: "Fixture",
    entries: (options.hosts ?? DECLARED).map(entry),
    alive: () => gen.alive,
    // No draining here (the host's, test/app/plugin-drain-p4.test.ts): a call after the end is refused at once.
    admit: () => gen.alive,
    park: (error) => Promise.reject(error),
    onEnd: (fn) => gen.onFinish(fn),
    offWords: () => "plugin Fixture is turned off",
    redact: (text) => text.replaceAll("s3cretvalue", "[redacted]"),
    enter: (what, fn) => { if (!gen.alive) return; try { fn(); } catch (error) { failures.push(`${what}: ${(error as Error).message}`); } },
    // As the host keeps them: what a bot's lock waits for at the generation's finish.
    inFlight: (settling) => gen.track(settling),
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
    // A refused name sent nothing (`DialFailure.unsent`): tried once more, refused again.
    expect(dials).toHaveLength(2);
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

  test("to another origin: only safelisted headers and those named to keep, never a credential; the same origin keeps them all", async () => {
    const { fetch, dials } = net();
    const headers = { authorization: "Bearer t", cookie: "c=1", "proxy-authorization": "Basic p", "x-api-key": "k", "x-keep": "kept", "content-type": "text/plain" };
    const crossed = await (await fetch(to("https://other.example.org/echo", 307), { method: "POST", body: "b", follow: 1, headers, credentialHeaders: ["X-Api-Key"] })).json();
    expect(crossed).toMatchObject({ host: "other.example.org", authorization: null, cookie: null, proxyAuthorization: null, apiKey: null, keep: null, contentType: "text/plain", body: "b" });
    // An undeclared header the plugin forgot is dropped too; one it names is kept, a credential never.
    const forgot = await (await fetch(to("https://other.example.org/echo"), { follow: 1, headers: { "x-api-key": "k", "x-keep": "kept" }, keepHeaders: ["x-keep", "authorization"] })).json();
    expect(forgot).toMatchObject({ apiKey: null, keep: "kept" });
    const named = await (await fetch(to("https://other.example.org/echo"), { follow: 1, headers, keepHeaders: ["authorization", "x-api-key"], credentialHeaders: ["x-api-key"] })).json();
    expect(named).toMatchObject({ authorization: null, apiKey: null });
    expect(dials.slice(0, 2).map(({ address, serverName }) => [address, serverName])).toEqual([[API, "api.example.org"], [OTHER, "other.example.org"]]);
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

  test("a dial counts among the requests in flight until its transport let it go: its answer's body read, or its cancellation done (the finish's, the plugin's)", async () => {
    /** A response whose first chunk comes at once, then nothing; its cancellation done only once `done` is called. */
    const slowly = () => {
      const cancel = Promise.withResolvers<void>();
      const cancelled = { asked: 0 };
      const fetch: OutboundDialer["fetch"] = async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(encoder.encode("first")); },
        cancel() { cancelled.asked++; return cancel.promise; },
      }));
      return { fetch, cancelled, done: () => cancel.resolve() };
    };
    // The generation's finish closes a body being read: the dial counts until that cancellation is done.
    const finish = slowly();
    const ending = net({ fetch: finish.fetch });
    const reader = (await ending.fetch("https://api.example.org/stream")).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    expect(ending.gen.dispatching).toBe(1); // its head came, its body is still open
    ending.gen.end();
    await waitFor(() => finish.cancelled.asked === 1);
    await Bun.sleep(50);
    expect(ending.gen.dispatching).toBe(1);
    finish.done();
    await waitFor(() => ending.gen.dispatching === 0);

    // The plugin cancelling a body itself, its generation alive: the same until the transport let it go.
    const own = slowly();
    const live = net({ fetch: own.fetch });
    const response = await live.fetch("https://api.example.org/stream");
    const cancelling = response.body!.cancel();
    await waitFor(() => own.cancelled.asked === 1);
    await Bun.sleep(50);
    expect(live.gen.dispatching).toBe(1);
    own.done();
    await cancelling;
    await waitFor(() => live.gen.dispatching === 0);
    live.gen.end();

    // A body read to its end, and a failed dial: over at once.
    const read = net();
    expect(await (await read.fetch("https://api.example.org/echo")).json()).toMatchObject({ method: "GET" });
    await waitFor(() => read.gen.dispatching === 0);
    const failed = net({ fetch: () => Promise.reject(new Error("reset")) });
    await rejection(failed.fetch("https://api.example.org/echo"));
    expect(failed.gen.dispatching).toBe(0);
    read.gen.end(); failed.gen.end();
  });

  test("a dial's count ends on every path: a dialer that throws at once, an answer whose body is already locked", async () => {
    const throwing = net({ fetch: () => { throw new Error("thrown at once"); } });
    for (let i = 0; i < 5; i++) await rejection(throwing.fetch("https://api.example.org/echo"));
    expect(throwing.gen.dispatching).toBe(0);
    const locked = net({
      fetch: async () => {
        const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode("x")); } }));
        response.body!.getReader(); // locked before the host reads it
        return response;
      },
    });
    for (let i = 0; i < 5; i++) await rejection(locked.fetch("https://api.example.org/echo"));
    expect(locked.gen.dispatching).toBe(0);
    throwing.gen.end(); locked.gen.end();
  });

  test("an answer that comes after the finish closed its dial (a dialer that ignored the abort) counts until its body is let go", async () => {
    const head = Promise.withResolvers<void>();
    const cancel = Promise.withResolvers<void>();
    const cancelled = { asked: 0 };
    let dialed = false;
    const late = net({
      fetch: async () => {
        dialed = true;
        await head.promise; // its abort ignored
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode("late")); }, cancel() { cancelled.asked++; return cancel.promise; } }));
      },
    });
    const fetching = late.fetch("https://api.example.org/stream");
    await waitFor(() => dialed);
    late.gen.end();
    expect(late.gen.dispatching).toBe(1); // the dial, still on its way
    head.resolve();
    expect(await rejection(fetching)).toBe("plugin Fixture is turned off"); // the plugin never gets it
    await waitFor(() => cancelled.asked === 1); // its body let go at once
    await Bun.sleep(50);
    expect(late.gen.dispatching).toBe(1);
    cancel.resolve();
    await waitFor(() => late.gen.dispatching === 0);
  });

  test("closes an open socket, and tells its listeners nothing after", async () => {
    const { socket, gen, failures } = net();
    const closedBefore = seen.wsClosed;
    const ws = await socket("wss://api.example.org/ws", { protocols: ["chat"] });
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

  test("ping: the server's pong comes to the pong listener; a ping from the server is answered by the host and told to the ping listener", async () => {
    const { socket, failures } = net();
    const ws = await socket("wss://api.example.org/ws-ping");
    const pings: string[] = [];
    const pongs: string[] = [];
    ws.onPing((data) => pings.push(new TextDecoder().decode(data)));
    ws.onPong((data) => pongs.push(new TextDecoder().decode(data)));
    ws.ping("are you there");
    await waitFor(() => pongs.length === 1);
    expect(pongs).toEqual(["are you there"]);
    // The server's own ping (sent as it opened, maybe before the listener was set: a ping is not kept for one) was answered.
    await waitFor(() => seen.pongs.includes("from the server"));
    ws.ping(new Uint8Array([1, 2, 3]));
    await waitFor(() => pongs.length === 2);
    expect(() => ws.ping("x".repeat(126))).toThrow("plugin Fixture may ping with at most 125 bytes");
    ws.terminate();
    expect(() => ws.ping()).toThrow("plugin Fixture can't ping: its socket to api.example.org is closed");
    expect(failures).toEqual([]);
    void pings;
  });

  test("terminate cuts the connection at once and tells the close listener (1006)", async () => {
    const { socket } = net();
    const before = seen.wsClosed;
    const ws = await socket("wss://api.example.org/ws");
    const closes: [number, string][] = [];
    ws.onClose((code, reason) => closes.push([code, reason]));
    ws.terminate();
    expect(closes).toEqual([[1006, ""]]);
    expect(() => ws.send("after")).toThrow("its socket to api.example.org is closed");
    await waitFor(() => seen.wsClosed > before);
    ws.terminate(); // again: nothing more
    ws.close();
    await Bun.sleep(50);
    expect(closes).toEqual([[1006, ""]]);
  });

  test("a close the server never answers is cut after NET_CLOSE_WAIT_MS, its listener told (1006): a messenger's stop waits no longer", async () => {
    const { socket } = net();
    const closedBefore = silentSeen.closed;
    const ws = await socket("wss://silent.example.net/ws");
    const told = new Promise<[number, string, number]>((resolve) => ws.onClose((code, reason) => resolve([code, reason, Date.now()])));
    const started = Date.now();
    ws.close(1000, "stopping");
    expect(() => ws.send("after")).toThrow("its socket to silent.example.net is closed");
    const [code, reason, at] = await told;
    expect([code, reason]).toEqual([1006, ""]);
    expect(at - started).toBeGreaterThanOrEqual(NET_CLOSE_WAIT_MS - 50);
    expect(at - started).toBeLessThan(NET_CLOSE_WAIT_MS + 1_000);
    await waitFor(() => silentSeen.closed > closedBefore);
  }, 10_000);

  test("a close the server answers is told with its code at once, not after the wait", async () => {
    const { socket } = net();
    const ws = await socket("wss://api.example.org/ws");
    const told = new Promise<number>((resolve) => ws.onClose((code) => resolve(code)));
    const started = Date.now();
    ws.close(4001, "bye");
    expect(await told).toBe(4001);
    expect(Date.now() - started).toBeLessThan(NET_CLOSE_WAIT_MS);
  });

  test("a refused upgrade is said with the host only", async () => {
    const { socket } = net();
    expect(await rejection(socket("wss://api.example.org/echo/botSECRET"))).toBe("plugin Fixture could not reach api.example.org");
  });
});

describe("bounds", () => {
  test("each bound is its default unless said, and capped: time, redirects, body size, socket time and message size", () => {
    expect(fetchBounds({})).toEqual({ timeoutMs: NET_TIMEOUT_MS, follow: 0, maxBytes: NET_BODY_BYTES });
    expect(fetchBounds({ timeoutMs: 10_000_000, follow: 99, maxBytes: 10 * NET_BODY_MAX_BYTES })).toEqual({ timeoutMs: NET_TIMEOUT_MAX_MS, follow: 5, maxBytes: NET_BODY_MAX_BYTES });
    expect(NET_TIMEOUT_MAX_MS).toBe(300_000);
    expect(fetchBounds({ timeoutMs: -5, follow: -1, maxBytes: 0 })).toEqual({ timeoutMs: 1, follow: 0, maxBytes: 1 });
    expect(socketBounds({})).toEqual({ timeoutMs: NET_TIMEOUT_MS, maxMessageBytes: NET_MESSAGE_BYTES });
    expect(socketBounds({ timeoutMs: 10_000_000, maxMessageBytes: 10 * NET_MESSAGE_MAX_BYTES })).toEqual({ timeoutMs: NET_TIMEOUT_MAX_MS, maxMessageBytes: NET_MESSAGE_MAX_BYTES });
  });

  test("follow above 5 follows 5 hops, then gives the 3xx back", async () => {
    const { fetch, dials } = net();
    let url = "/echo";
    for (let index = 0; index < 7; index++) url = `https://api.example.org/redirect?status=302&to=${encodeURIComponent(url)}`;
    const response = await fetch(url, { follow: 99 });
    expect(response.status).toBe(302);
    expect(dials).toHaveLength(6);
  });

  test("CONNECT, TRACE and TRACK are never sent", async () => {
    const { fetch, dials } = net();
    for (const method of ["CONNECT", "trace", "TRACK"]) expect(await rejection(fetch("https://api.example.org/echo", { method }))).toBe(`plugin Fixture may not send a ${method.toUpperCase()} request`);
    expect(dials).toEqual([]);
  });

  test("resolving counts in the request's time", async () => {
    // The name resolves only after ten seconds: a request cut at its 0.1 s ends well before that, however slow the machine.
    const { fetch, dials } = net({ dns: { "late.example.net": () => new Promise<string[]>((resolve) => setTimeout(() => resolve([API]), 10_000)) } });
    const started = Date.now();
    expect(await rejection(fetch("https://late.example.net/echo", { timeoutMs: 100 }))).toBe("plugin Fixture could not reach late.example.net: the request took longer than 0.1 s");
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(dials).toEqual([]);
  });

  test("a body larger than maxBytes fails with the host only, counted decompressed", async () => {
    const { fetch } = net();
    expect((await (await fetch("https://api.example.org/big", { maxBytes: 64 * 1024 })).arrayBuffer()).byteLength).toBe(64 * 1024);
    expect(await rejection((await fetch("https://api.example.org/big", { maxBytes: 1000 })).arrayBuffer())).toBe("plugin Fixture could not read api.example.org: its answer is larger than 1000 bytes");
    expect(await rejection((await fetch("https://api.example.org/gzip", { maxBytes: 100_000 })).arrayBuffer())).toBe("plugin Fixture could not read api.example.org: its answer is larger than 100000 bytes");
  });

  test("a socket message larger than its cap closes it (1009), its close listener told in host-only words", async () => {
    const { socket } = net();
    const ws = await socket("wss://api.example.org/ws", { maxMessageBytes: 100 });
    const closed = new Promise<[number, string]>((resolve) => ws.onClose((code, reason) => resolve([code, reason])));
    const messages: (string | Uint8Array)[] = [];
    ws.onMessage((data) => messages.push(data));
    ws.send("big:50");
    await waitFor(() => messages.length === 1);
    ws.send("big:101");
    expect(await closed).toEqual([1009, "plugin Fixture closed its socket to api.example.org: a message was larger than 100 bytes"]);
    expect(messages).toEqual(["x".repeat(50)]);
  });

  test("the early queue is bounded in messages and in bytes; its close is told to a listener set later", async () => {
    const { socket } = net();
    const many = await socket("wss://api.example.org/ws");
    many.send(`flood:${NET_QUEUE_MESSAGES + 1}:1`);
    await Bun.sleep(150);
    const told = new Promise<[number, string]>((resolve) => many.onClose((code, reason) => resolve([code, reason])));
    expect(await told).toEqual([1009, "plugin Fixture closed its socket to api.example.org: more came than it keeps before a message listener is set"]);
    const large = await socket("wss://api.example.org/ws");
    const closed = new Promise<number>((resolve) => large.onClose((code) => resolve(code)));
    large.send("flood:3:2000000");
    expect(await closed).toBe(1009);
  });

  test("a socket that does not open within its time is said, and closed", async () => {
    const { socket, dials } = net({ dns: { "hang.example.net": [HANG] } });
    const started = Date.now();
    expect(await rejection(socket("wss://hang.example.net/ws", { timeoutMs: 200 }))).toBe("plugin Fixture could not reach hang.example.net: the socket did not open within 0.2 s");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(dials).toHaveLength(1);
  });

  test("a socket whose name is still resolving when the generation ends dials nothing", async () => {
    const { socket, gen, dials } = net({ dns: { "late.example.net": () => new Promise<string[]>((resolve) => setTimeout(() => resolve([API]), 100)) } });
    const opening = socket("wss://late.example.net/ws");
    gen.end();
    expect(await rejection(opening)).toBe("plugin Fixture is turned off");
    await Bun.sleep(150);
    expect(dials).toEqual([]);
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
