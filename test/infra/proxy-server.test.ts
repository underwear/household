import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Duplex } from "node:stream";
import net from "node:net";
import type { Caller, SubjectRule } from "../../src/core/egress";
import { parseAllowEntry, type AllowEntry, type Reach } from "../../src/core/network-policy";
import { startProxy, type ConnectLogEntry } from "../../src/infra/proxy-server";
import { utilitySubject } from "../../src/app/credential-sources";
import { waitFor } from "../helpers";

const work = { kind: "house", name: "work" } as const;
let rules: SubjectRule[] = [];
const logs: ConnectLogEntry[] = [];
let proxy: net.Server;
let echo: net.Server;
let proxyPort: number;
let echoPort: number;
let closedPort: number;
let replyAfterEnd: net.Server;
let replyPort: number;
/** What the proxy asked its identity seam, and whose header (R1's House token) it saw. */
const asked: Caller[] = [];
/** The stub DNS for hosts only a wildcard allows, and what it was asked. */
const dns: Record<string, string[]> = { "rebind.example.net": ["127.0.0.1"], "lan.example.net": ["93.184.215.14", "192.168.1.10"], "localtest.me": ["127.0.0.1"] };
const resolved: string[] = [];
/** Which pet of work calls. */
let pet = "sibling";
/** Under which house it calls (a sign-in VM's: `household-auth`). */
let callerHouse = "work";
/** Where each tunnel was told to go once settled (`identified`). */
const opened: { pet: string; target: string; reach: Reach }[] = [];
/** Whether the host revokes each tunnel it is told of (as for a pet whose token went meanwhile). */
let revoked = false;
/** What a refused pet is told, whatever the reason. */
const NOT_ALLOWED = "Household: not allowed by the network policy\n";

const port = (server: net.Server) => (server.address() as net.AddressInfo).port;

beforeAll(async () => {
  echo = net.createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  echoPort = port(echo);
  const closed = net.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  closedPort = port(closed);
  await new Promise((resolve) => closed.close(resolve));
  // Answers only after the client's FIN, like a server that reads the whole request first.
  replyAfterEnd = net.createServer({ allowHalfOpen: true }, (socket) => {
    let got = "";
    socket.on("data", (chunk) => (got += chunk));
    socket.on("end", () => setTimeout(() => socket.end(`reply:${got}`), 20));
  });
  await new Promise<void>((resolve) => replyAfterEnd.listen(0, "127.0.0.1", resolve));
  replyPort = port(replyAfterEnd);
  proxy = await startProxy({
    host: "127.0.0.1",
    port: 0,
    rules: () => rules,
    // The gateway's seam (in production the pet's token): here every caller is pet sibling of work, unless not `known`.
    identify: (caller) => {
      asked.push(caller);
      return known ? { house: callerHouse, pet } : undefined;
    },
    identified: (socket, who, target, reach) => {
      opened.push({ pet: who.pet, target: `${target.host}:${target.port}`, reach });
      if (revoked) socket.destroy();
    },
    // No rule here intercepts a host, so nothing is ever intercepted (see mitm-server.test.ts for that).
    interceptor: { port: 1, track: () => () => {}, stop: () => {} },
    log: (entry) => logs.push(entry),
    timeouts: { headMs: 150, lingerMs: 150, connectMs: 300 },
    resolve: async (host) => {
      resolved.push(host);
      if (host === "slow.example.net") return new Promise<string[]>(() => {}); // a resolver that never answers
      if (host === "reloaded.example.net") {
        useEntries([]); // the daemon reloads while the host resolves: this house allows nothing any more
        return ["93.184.215.14"];
      }
      if (!dns[host]) throw new Error(`ENOTFOUND ${host}`);
      return dns[host];
    },
    ownAddresses: () => [],
  });
  proxyPort = port(proxy);
});

afterAll(() => {
  proxy.close();
  echo.close();
  replyAfterEnd.close();
});

/** Whether the identity seam knows the caller. */
let known = true;

function useRules(allow: string[]): void {
  rules = [
    {
      subject: work,
      policy: {
        kind: "allowlist",
        allow: allow.map((entry) => ({ host: "127.0.0.1", port: Number(entry) })),
      },
      intercept: [],
    },
  ];
  logs.length = 0;
}

/** Sends a raw request head, then optionally a payload once the tunnel is up; resolves with everything received. */
function request(head: string, payload?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (payload && received.endsWith(`\r\n\r\n${payload}`)) socket.end();
      else if (payload && received.startsWith("HTTP/1.1 200") && received.endsWith("\r\n\r\n")) socket.write(payload);
    });
    socket.on("close", () => resolve(received));
    socket.on("error", reject);
    socket.write(head);
  });
}

const connect = (target: string, payload?: string) =>
  request(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`, payload);

test("allowed CONNECT tunnels bytes both ways and logs ALLOW", async () => {
  useRules([String(echoPort)]);
  const response = await connect(`127.0.0.1:${echoPort}`, "ping");
  expect(response).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
  expect(logs).toEqual([
    {
      kind: "connect",
      ts: expect.any(String),
      verdict: "ALLOW",
      subject: work,
      pet: "sibling",
      source: "127.0.0.1",
      method: "CONNECT",
      target: `127.0.0.1:${echoPort}`,
      reason: undefined,
    },
  ]);
});

test("bytes sent right behind the CONNECT head are forwarded", async () => {
  useRules([String(echoPort)]);
  const target = `127.0.0.1:${echoPort}`;
  const response = await new Promise<string>((resolve) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (received.endsWith("early")) socket.end();
    });
    socket.on("close", () => resolve(received));
    socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\nearly`);
  });
  expect(response).toBe("HTTP/1.1 200 Connection Established\r\n\r\nearly");
});

test("a denied host gets a fixed 403; the log says why", async () => {
  useRules([String(echoPort)]);
  const response = await connect("example.com:443");
  expect(response).toStartWith("HTTP/1.1 403 Forbidden\r\n");
  expect(response).toContain(`Content-Length: ${NOT_ALLOWED.length}\r\n`);
  expect(response).toEndWith(`\r\n\r\n${NOT_ALLOWED}`);
  expect(logs).toMatchObject([{ verdict: "DENY", subject: work, target: "example.com:443", reason: "host example.com:443 is not allowed by Household for workspace 'work'", policy: true }]);
});

/** Rules of house work allowing exactly `allow` (allowlist entries, parsed), and its pets' `grants`. */
function useEntries(allow: string[], grants: SubjectRule["grants"] = []): void {
  rules = [{ subject: work, policy: { kind: "allowlist", allow: allow.map((entry) => parseAllowEntry(entry)!) }, grants, intercept: [] }];
  logs.length = 0;
  resolved.length = 0;
  opened.length = 0;
}

test("what only a wildcard allows is resolved once, and refused when an address is private, without telling the pet where", async () => {
  useEntries(["*:*"]);
  for (const [target, address] of [[`rebind.example.net:${echoPort}`, "127.0.0.1"], ["lan.example.net:443", "192.168.1.10"]]) {
    const response = await connect(target!);
    expect(response).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(response).toEndWith(`\r\n\r\n${NOT_ALLOWED}`);
    expect(response).not.toContain(address!);
  }
  expect(resolved).toEqual(["rebind.example.net", "lan.example.net"]);
  expect(logs).toMatchObject([
    { verdict: "DENY", target: `rebind.example.net:${echoPort}`, reason: expect.stringContaining("resolves to 127.0.0.1, which is not on the public internet") },
    { verdict: "DENY", target: "lan.example.net:443", reason: expect.stringContaining("resolves to 192.168.1.10") },
  ]);
  expect(opened).toEqual([]);
});

test("a wildcard never reaches a local name or a private address, and does not resolve it", async () => {
  useEntries(["*:*"]);
  for (const target of [`localhost:${echoPort}`, `127.0.0.1:${echoPort}`, `127.0.0.1.:${echoPort}`, "host.docker.internal:443", "169.254.169.254:80"]) {
    const response = await connect(target);
    expect(response).toEndWith(`\r\n\r\n${NOT_ALLOWED}`);
  }
  expect(resolved).toEqual([]);
  expect(logs.every(({ reason }) => reason?.includes("not on the public internet: only an exact entry the owner wrote reaches a private address"))).toBe(true);
});

test("SSRF: a chat grant of a name that resolves to loopback is refused; the owner's exact entry for it still connects", async () => {
  // localtest.me is a public name whose DNS answers 127.0.0.1: what a pet would ask for to reach the host.
  const target = `localtest.me:${echoPort}`;
  for (const reach of ["public" as const, { pinned: ["127.0.0.1"] }]) {
    useEntries([], [{ pet: "sibling", entry: { host: "localtest.me", port: echoPort, reach } }]);
    const response = await connect(target, "ping");
    expect(response).toBe(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${NOT_ALLOWED.length}\r\nConnection: close\r\n\r\n${NOT_ALLOWED}`);
    expect(logs).toMatchObject([{ verdict: "DENY", target, reason: expect.stringContaining("resolves to 127.0.0.1") }]);
    expect(opened).toEqual([]);
  }
  // The owner's exact entry dials through the system's resolver: localhost, so the test needs no internet DNS
  // (a CI runner's answer for localtest.me need not be 127.0.0.1).
  const exact = `localhost:${echoPort}`;
  useEntries([exact]);
  expect(await connect(exact, "ping")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
  expect(opened).toEqual([{ pet: "sibling", target: exact, reach: "any" }]);
});

test("a pinned grant goes only to its own addresses: DNS is not asked again, so rebinding after approval changes nothing", async () => {
  dns["flip.example.net"] = ["127.0.0.1"]; // what DNS answers now, after the owner approved 93.184.215.14
  useEntries([], [{ pet: "sibling", entry: { host: "flip.example.net", port: 9, reach: { pinned: ["93.184.215.14"] } } }]);
  revoked = true; // the host closes it once told where it goes: nothing is connected to, here
  await connect("flip.example.net:9").finally(() => (revoked = false));
  expect(resolved).toEqual([]);
  expect(opened).toEqual([{ pet: "sibling", target: "flip.example.net:9", reach: { pinned: ["93.184.215.14"] } }]);
  expect(logs).toMatchObject([{ verdict: "DENY", reason: "the caller's capability was revoked" }]);
  expect(logs[0]).not.toHaveProperty("policy"); // no policy's: never folded with others
});

test("a grant is its pet's only: a housemate is refused it", async () => {
  useEntries([], [{ pet: "sibling", entry: { host: "flip.example.net", port: 9, reach: { pinned: ["93.184.215.14"] } } }]);
  pet = "chair";
  const response = await connect("flip.example.net:9").finally(() => (pet = "sibling"));
  expect(response).toEndWith(`\r\n\r\n${NOT_ALLOWED}`);
  expect(logs).toMatchObject([{ verdict: "DENY", pet: "chair", reason: "host flip.example.net:9 is not allowed by Household for workspace 'work'" }]);
});

test("a resolver that does not answer in time: 502 and FAIL", async () => {
  useEntries(["*"]);
  const response = await connect("slow.example.net:443");
  expect(response).toStartWith("HTTP/1.1 502 Bad Gateway\r\n");
  expect(response).toEndWith("\r\n\r\nHousehold: cannot reach this host\n");
  expect(logs).toMatchObject([{ verdict: "FAIL", reason: "cannot resolve slow.example.net: timed out after 300 ms" }]);
});

test("a reload while the host resolves applies: the CONNECT is judged again before any connect", async () => {
  useEntries(["*"]);
  const response = await connect("reloaded.example.net:443");
  expect(response).toEndWith(`\r\n\r\n${NOT_ALLOWED}`);
  expect(logs).toMatchObject([{ verdict: "DENY", target: "reloaded.example.net:443", reason: "host reloaded.example.net:443 is not allowed by Household for workspace 'work'" }]);
});

test("a client that leaves while its host resolves is logged once, and nothing is opened", async () => {
  useEntries(["*"]);
  await new Promise<void>((resolve) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write("CONNECT slow.example.net:443 HTTP/1.1\r\n\r\n"));
    socket.on("error", () => {});
    setTimeout(() => {
      socket.resetAndDestroy();
      resolve();
    }, 50);
  });
  await waitFor(() => logs.length > 0);
  await Bun.sleep(400); // past the resolution deadline: no second line
  expect(logs).toMatchObject([{ verdict: "FAIL", target: "slow.example.net:443", reason: "client left before the tunnel was up" }]);
  expect(logs).toHaveLength(1);
});

test("a name the wildcard allows that does not resolve: 502 and FAIL, the resolver's words in the log only", async () => {
  useEntries(["*"]);
  const response = await connect("nowhere.example.net:443");
  expect(response).toStartWith("HTTP/1.1 502 Bad Gateway\r\n");
  expect(response).not.toContain("ENOTFOUND");
  expect(logs).toMatchObject([{ verdict: "FAIL", reason: "cannot resolve nowhere.example.net: ENOTFOUND nowhere.example.net" }]);
});

test("an unreachable exact host: 502, the connect error in the log only", async () => {
  useRules([String(closedPort)]);
  const response = await connect(`127.0.0.1:${closedPort}`);
  expect(response).toEndWith("\r\n\r\nHousehold: cannot reach this host\n");
  expect(logs).toMatchObject([{ verdict: "FAIL", reason: expect.stringContaining(`cannot reach 127.0.0.1:${closedPort}`) }]);
});

test("an exact entry reaches its private host as before, by name; a trailing dot is the same host", async () => {
  useEntries(["*:*", `localhost:${echoPort}`]);
  expect(await connect(`localhost:${echoPort}`, "ping")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
  expect(await connect(`localhost.:${echoPort}`, "ping")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nping");
  expect(resolved).toEqual([]);
  expect(logs).toMatchObject([{ verdict: "ALLOW" }, { verdict: "ALLOW", target: `localhost.:${echoPort}` }]);
});

test("a caller the identity seam does not know is denied at its CONNECT", async () => {
  useRules([String(echoPort)]);
  known = false;
  const target = `127.0.0.1:${echoPort}`;
  const response = await request(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${btoa("household:nope")}\r\n\r\n`).finally(() => (known = true));
  expect(response).toStartWith("HTTP/1.1 407 Proxy Authentication Required\r\n");
  expect(response).toContain('Proxy-Authenticate: Basic realm="Household"\r\n');
  expect(response).toEndWith("\r\n\r\nHousehold: not a known bot\n");
  expect(logs).toEqual([expect.objectContaining({ verdict: "DENY", source: "127.0.0.1", reason: "127.0.0.1 is not a known bot" })]);
  expect(logs[0]).not.toHaveProperty("policy");
});

test("a CONNECT with no credentials yet is asked for them (407), not logged as refused: git sends them on the retry", async () => {
  useRules([String(echoPort)]);
  known = false;
  const response = await connect(`127.0.0.1:${echoPort}`).finally(() => (known = true));
  expect(response).toStartWith("HTTP/1.1 407 Proxy Authentication Required\r\n");
  expect(response).toContain('Proxy-Authenticate: Basic realm="Household"\r\n');
  expect(logs).toEqual([]);
});

test("the identity seam is asked once per CONNECT, with its source and its headers (a House token, later)", async () => {
  useRules([String(echoPort)]);
  asked.length = 0;
  const response = await new Promise<string>((resolve) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (received.endsWith("x")) socket.end();
    });
    socket.on("close", () => resolve(received));
    socket.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: Bearer house-token\r\n\r\nx`);
  });
  expect(response).toEndWith("x");
  expect(asked).toHaveLength(1);
  expect(asked[0]!.source).toBe("127.0.0.1");
  expect(asked[0]!.header("proxy-authorization")).toBe("Bearer house-token");
});

test("plain HTTP to any port but 80, and an origin-form request, are denied: only CONNECT or an absolute http:// request to port 80", async () => {
  useRules([String(echoPort)]);
  const response = await request(`GET http://127.0.0.1:${echoPort}/secret-path HTTP/1.1\r\nHost: x\r\n\r\n`);
  expect(response).toStartWith("HTTP/1.1 403 Forbidden\r\n");
  expect(response).toContain("Household: only CONNECT host:port, or a plain http:// request to port 80, is accepted");
  expect(logs).toMatchObject([{ verdict: "DENY", method: "GET", target: `127.0.0.1:${echoPort}` }]);
  expect(JSON.stringify(logs)).not.toContain("secret-path"); // a path is never logged
  for (const head of ["GET / HTTP/1.1\r\nHost: x\r\n\r\n", "GET https://127.0.0.1/ HTTP/1.1\r\n\r\n", "GET http://user:pw@127.0.0.1/ HTTP/1.1\r\n\r\n", "GET http://127.0.0.1/ HTTP/2\r\n\r\n"]) {
    expect(await request(head)).toStartWith("HTTP/1.1 403 Forbidden\r\n");
  }
});

describe("plain HTTP on port 80 (amendment 8)", () => {
  let plain: net.Server;
  let plainProxyPort: number;
  let origin: net.Server;
  /** Each request as the origin server got it, whole. */
  const got: string[] = [];
  const plainLogs: ConnectLogEntry[] = [];
  let plainRules: SubjectRule[] = [];
  const plainOpened: string[] = [];
  /** Whether the host cuts each connection it is told of (as for a revoked capability): nothing is opened then. */
  let cut = false;
  const allow = (entries: AllowEntry[], intercept: { host: string; port: number }[] = []) => {
    plainRules = [{ subject: work, policy: { kind: "allowlist", allow: entries }, intercept }];
    plainLogs.length = 0;
    got.length = 0;
  };
  const send = (head: string, body = ""): Promise<string> => new Promise((resolve, reject) => {
    const socket = net.connect(plainProxyPort, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => { received += chunk.toString(); });
    socket.on("close", () => resolve(received));
    socket.on("error", reject);
    socket.write(head + body);
  });

  beforeAll(async () => {
    // An origin server: answers once it has the head and the body its Content-Length says, then closes.
    origin = net.createServer({ allowHalfOpen: true }, (socket) => {
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk.toString("latin1");
        const end = data.indexOf("\r\n\r\n");
        if (end === -1) return;
        const length = Number(/\r\ncontent-length: *(\d+)/i.exec(data.slice(0, end))?.[1] ?? 0);
        if (data.length - end - 4 < length) return;
        got.push(data);
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello");
      });
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    plain = await startProxy({
      host: "127.0.0.1",
      port: 0,
      rules: () => plainRules,
      identify: (caller) => (caller.header("proxy-authorization") === "Basic aG91c2Vob2xkOnRva2Vu" ? { house: "work", pet: "sibling" } : undefined),
      identified: (socket, who, target) => { plainOpened.push(`${who.pet}:${target.host}:${target.port}`); if (cut) socket.destroy(); },
      log: (entry) => plainLogs.push(entry),
      timeouts: { headMs: 300, lingerMs: 150, connectMs: 300 },
      resolve: async (host) => {
        if (!dns[host]) throw new Error(`ENOTFOUND ${host}`);
        return dns[host];
      },
      ownAddresses: () => [],
      plainMaxBody: 64,
      plainPort: port(origin),
    });
    plainProxyPort = port(plain);
  });
  afterAll(() => {
    plain.close();
    origin.close();
  });
  const AUTH = "Proxy-Authorization: Basic aG91c2Vob2xkOnRva2Vu\r\n";

  test("an allowed absolute-form request goes on in origin form, under the same decision, its answer passed back; logged without its path", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    const response = await send(`GET http://127.0.0.1/news/today?city=andorra HTTP/1.1\r\nHost: wrong.example\r\n${AUTH}Accept: */*\r\n\r\n`);
    expect(response).toStartWith("HTTP/1.1 200 OK\r\n");
    expect(response).toEndWith("hello");
    expect(got).toHaveLength(1);
    const [line, ...headers] = got[0]!.split("\r\n\r\n")[0]!.split("\r\n");
    expect(line).toBe("GET /news/today?city=andorra HTTP/1.1");
    expect(headers).toEqual(["Host: 127.0.0.1", "Accept: */*", "Connection: close"]);
    expect(plainLogs).toEqual([expect.objectContaining({ kind: "connect", verdict: "ALLOW", method: "GET", target: "127.0.0.1:80", plain: true, subject: work, pet: "sibling" })]);
    expect(JSON.stringify(plainLogs)).not.toContain("andorra");
    expect(plainOpened.at(-1)).toBe("sibling:127.0.0.1:80"); // bound to its capability, as a tunnel is
    // An explicit :80 is the same request; any other port is refused before anything is judged.
    expect(await send(`GET http://127.0.0.1:80/ HTTP/1.1\r\n${AUTH}\r\n`)).toStartWith("HTTP/1.1 200 OK");
  });

  test("a host the policy does not allow is refused, and so is one that resolves to a private address", async () => {
    allow([{ host: "127.0.0.1", port: 443 }, { host: "*.example.net", port: 80, reach: "public" }]);
    const denied = await send(`GET http://127.0.0.1/ HTTP/1.1\r\n${AUTH}\r\n`);
    expect(denied).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(denied).toContain(NOT_ALLOWED);
    expect(plainLogs).toMatchObject([{ verdict: "DENY", method: "GET", target: "127.0.0.1:80", policy: true }]);
    plainLogs.length = 0;
    const rebound = await send(`GET http://rebind.example.net/ HTTP/1.1\r\n${AUTH}\r\n`);
    expect(rebound).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(plainLogs).toMatchObject([{ verdict: "DENY", target: "rebind.example.net:80" }]);
    expect(got).toEqual([]);
    // No credentials: asked for them, as for CONNECT.
    expect(await send("GET http://127.0.0.1/ HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 407 Proxy Authentication Required\r\n");
  });

  test("Proxy-Authorization, the token header and the hop-by-hop headers are stripped; nothing is substituted, even on a host whose secret is filled in over HTTPS", async () => {
    // The host is one the gateway intercepts over HTTPS (a secret's): over plain HTTP its placeholder stays as it is.
    allow([{ host: "127.0.0.1", port: 80 }], [{ host: "127.0.0.1", port: 80 }]);
    const head = `POST http://127.0.0.1/form HTTP/1.1\r\n${AUTH}X-Household-Token: token-of-the-bot\r\nConnection: keep-alive, X-Drop-Me\r\nX-Drop-Me: 1\r\nKeep-Alive: timeout=5\r\nProxy-Connection: keep-alive\r\nTE: trailers\r\nUpgrade: websocket\r\nAuthorization: Bearer household-secret-github\r\nContent-Length: 11\r\n\r\n`;
    const response = await send(head, "token=house");
    expect(response).toStartWith("HTTP/1.1 200 OK\r\n");
    const sent = got[0]!;
    const headers = sent.split("\r\n\r\n")[0]!.split("\r\n").slice(1);
    expect(headers).toEqual(["Host: 127.0.0.1", "Authorization: Bearer household-secret-github", "Content-Length: 11", "Connection: close"]);
    expect(sent.split("\r\n\r\n")[1]).toBe("token=house");
    expect(sent).not.toMatch(/proxy-authorization|x-household-token|keep-alive|x-drop-me|upgrade|\bte:/i);
  });

  test("a body over the bound, or of unknown length, is refused before anything is sent; one within it goes whole and nothing after it", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    const big = await send(`POST http://127.0.0.1/ HTTP/1.1\r\n${AUTH}Content-Length: 65\r\n\r\n`, "x".repeat(65));
    expect(big).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(big).toContain("Content-Length within the limit");
    const chunked = await send(`POST http://127.0.0.1/ HTTP/1.1\r\n${AUTH}Transfer-Encoding: chunked\r\n\r\n`, "5\r\nhello\r\n0\r\n\r\n");
    expect(chunked).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(got).toEqual([]);
    // A second request pipelined right after the body: refused, nothing sent.
    const pipelined = await send(`POST http://127.0.0.1/ HTTP/1.1\r\n${AUTH}Content-Length: 4\r\n\r\n`, "abcdGET http://127.0.0.1/again HTTP/1.1\r\n\r\n");
    expect(pipelined).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(got).toEqual([]);
    // Within it: its body exactly; what the caller sends after it, later, is read and dropped, never sent.
    const later = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(plainProxyPort, "127.0.0.1");
      let received = "";
      socket.on("data", (chunk) => { received += chunk.toString(); });
      socket.on("close", () => resolve(received));
      socket.on("error", reject);
      socket.write(`POST http://127.0.0.1/ HTTP/1.1\r\n${AUTH}Content-Length: 4\r\n\r\nab`);
      setTimeout(() => socket.write("cdGET http://127.0.0.1/again HTTP/1.1\r\n\r\n"), 30);
    });
    expect(later).toStartWith("HTTP/1.1 200 OK");
    expect(got).toHaveLength(1);
    expect(got[0]!.split("\r\n\r\n")[1]).toBe("abcd");
  });

  test("duplicate Content-Length lines, a bare LF in a header, a folded header line: refused, nothing sent", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    const smuggled = "GET /second HTTP/1.1\r\nHost: other-vhost.example\r\n\r\n";
    const heads = [
      `POST http://127.0.0.1/ HTTP/1.1\r\n${AUTH}Content-Length: 0\r\nContent-Length: ${smuggled.length}\r\n\r\n${smuggled}`,
      `POST http://127.0.0.1/ HTTP/1.1\r\n${AUTH}Content-Length: 4\r\nContent-Length: 4\r\n\r\nabcd`,
      `GET http://127.0.0.1/ HTTP/1.1\r\n${AUTH}X-A: 1\nHost: other-vhost.example\nTransfer-Encoding: chunked\r\n\r\n`,
      `GET http://127.0.0.1/ HTTP/1.1\r\n${AUTH}X-A: 1\r\n Host: other-vhost.example\r\n\r\n`,
    ];
    for (const head of heads) expect(await send(head)).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(got).toEqual([]);
  });

  test("a request with userinfo in its URL is refused, and its log line names the host alone", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    expect(await send(`GET http://admin:hunter2@127.0.0.1/ HTTP/1.1\r\n${AUTH}\r\n`)).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(plainLogs).toMatchObject([{ verdict: "DENY", target: "127.0.0.1" }]);
    expect(JSON.stringify(plainLogs)).not.toContain("hunter2");
    expect(JSON.stringify(plainLogs)).not.toContain("admin");
    expect(got).toEqual([]);
  });

  test("once the request is whole its upstream side is ended, and after the answer both legs are let go, a caller that never closes too", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    // An origin that answers only once the request's side has ended (its FIN), and says when its connection closed.
    const closed: string[] = [];
    const strict = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("data", () => {});
      socket.on("end", () => { closed.push("origin saw the end of the request"); socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"); });
      socket.on("close", () => closed.push("origin closed"));
    });
    await new Promise<void>((resolve) => strict.listen(0, "127.0.0.1", resolve));
    const proxy2 = await startProxy({ host: "127.0.0.1", port: 0, rules: () => plainRules, identify: () => ({ house: "work", pet: "sibling" }), log: () => {}, timeouts: { headMs: 300, lingerMs: 100, connectMs: 300 }, resolve: async () => [], ownAddresses: () => [], plainPort: port(strict) });
    try {
      // A caller that keeps its side open (it never sends its FIN): it gets the whole answer and its end, and the proxy
      // lets its connection go all the same.
      const socket = net.connect({ port: port(proxy2), host: "127.0.0.1", allowHalfOpen: true });
      let received = "", ended = false;
      socket.on("data", (chunk) => { received += chunk.toString(); });
      socket.on("end", () => { ended = true; });
      socket.write("GET http://127.0.0.1/ HTTP/1.1\r\nAccept: */*\r\n\r\n");
      await waitFor(() => ended);
      expect(received).toStartWith("HTTP/1.1 200 OK");
      expect(received).toEndWith("ok");
      await waitFor(() => closed.includes("origin closed"));
      expect(closed[0]).toBe("origin saw the end of the request");
      const connections = () => new Promise<number>((resolve) => proxy2.getConnections((_error, count) => resolve(count)));
      let open = await connections();
      for (let tries = 0; open > 0 && tries < 50; tries++) { await Bun.sleep(20); open = await connections(); }
      expect(open).toBe(0);
      socket.destroy();
    } finally {
      proxy2.close();
      strict.close();
    }
  });

  /** Two in-memory half-open ends of one connection: what one writes the other reads; one's end is the other's EOF. */
  const halfOpenPair = (): [Duplex, Duplex] => {
    let a!: Duplex, b!: Duplex;
    const end = (peer: () => Duplex) => new Duplex({ allowHalfOpen: true, read() {}, write(chunk, _encoding, done) { peer().push(chunk); done(); }, final(done) { peer().push(null); done(); } });
    a = end(() => b); b = end(() => a);
    return [a, b];
  };
  /**
   * One plain request through the proxy with both legs in memory (half-open, as TCP is): `caller` gets the proxy's side
   * of the caller's connection, `origin` the origin's side of the upstream once it is made. Resolves with both ends.
   */
  const throughMemory = async (origin: (end: Duplex, head: string) => void) => {
    const [caller, proxySide] = halfOpenPair();
    let upstream: Duplex | undefined;
    const connect = spyOn(net, "connect").mockImplementation((() => {
      const [originEnd, proxyUp] = halfOpenPair();
      upstream = proxyUp;
      Object.assign(proxyUp, { setTimeout: () => proxyUp });
      let head = "";
      originEnd.on("data", (chunk: Buffer) => { const first = !head.includes("\r\n\r\n"); head += chunk.toString(); if (first && head.includes("\r\n\r\n")) origin(originEnd, head); });
      queueMicrotask(() => proxyUp.emit("connect"));
      return proxyUp;
    }) as never);
    plain.emit("connection", proxySide);
    return { caller, proxySide, upstream: () => upstream!, restore: () => connect.mockRestore() };
  };
  const read = (end: Duplex) => { let got = ""; end.on("data", (chunk: Buffer) => { got += chunk.toString(); }); return () => got; };

  test("a final answer before the body (a 417 to Expect: 100-continue): passed on, and both half-open legs are finished and let go", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    const legs = await throughMemory((origin) => { origin.end("HTTP/1.1 417 Expectation Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); });
    try {
      const got = read(legs.caller);
      let callerEnded = false;
      legs.caller.on("end", () => { callerEnded = true; legs.caller.end(); }); // the caller sends no body, and ends its side
      legs.caller.write(`POST http://127.0.0.1/upload HTTP/1.1\r\n${AUTH}Expect: 100-continue\r\nContent-Length: 4\r\n\r\n`);
      await waitFor(() => callerEnded);
      expect(got()).toStartWith("HTTP/1.1 417 Expectation Failed\r\n");
      await waitFor(() => legs.proxySide.destroyed && legs.upstream().destroyed, 2000);
      expect(legs.upstream().writableEnded).toBe(true); // the request's side was finished, not left open
      expect(legs.proxySide.writableEnded).toBe(true);
    } finally { legs.restore(); }
  });

  test("an upload cut short by the caller: the origin is told (its request's side ends), its answer still reaches the caller, both legs let go", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    let body = "";
    const legs = await throughMemory((origin, head) => {
      body = head.slice(head.indexOf("\r\n\r\n") + 4);
      origin.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      origin.on("end", () => origin.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbad"));
    });
    try {
      const got = read(legs.caller);
      let callerEnded = false;
      legs.caller.on("end", () => { callerEnded = true; });
      legs.caller.write(`POST http://127.0.0.1/upload HTTP/1.1\r\n${AUTH}Content-Length: 4\r\n\r\nab`);
      await Bun.sleep(20);
      legs.caller.end(); // two of its four bytes, then its end
      await waitFor(() => callerEnded);
      expect(got()).toStartWith("HTTP/1.1 400 Bad Request\r\n");
      expect(got()).toEndWith("bad");
      expect(body).toBe("ab");
      await waitFor(() => legs.proxySide.destroyed && legs.upstream().destroyed, 2000);
    } finally { legs.restore(); }
  });

  test("CONNECT to port 80 is still a tunnel, judged as before", async () => {
    allow([{ host: "127.0.0.1", port: 80 }]);
    // Allowed and about to be opened as a tunnel (the host told of it, as for any tunnel), never taken for a plain
    // request; the host cuts it there, so nothing is connected to this machine's port 80.
    cut = true;
    try {
      const tunnel = await send(`CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:80\r\n${AUTH}\r\n`);
      expect(tunnel).not.toContain("only CONNECT");
      expect(plainOpened.at(-1)).toBe("sibling:127.0.0.1:80");
      await waitFor(() => plainLogs.length > 0);
      expect(plainLogs).toMatchObject([{ verdict: "DENY", method: "CONNECT", target: "127.0.0.1:80", reason: "the caller's capability was revoked" }]);
      expect(plainLogs[0]).not.toHaveProperty("plain");
    } finally { cut = false; }
  });
});

test("a half-closed client still gets the upstream's reply", async () => {
  useRules([String(replyPort)]);
  const response = await new Promise<string>((resolve) => {
    const socket = net.connect({ port: proxyPort, host: "127.0.0.1", allowHalfOpen: true });
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (received === "HTTP/1.1 200 Connection Established\r\n\r\n") socket.end("ping");
    });
    socket.on("end", () => resolve(received));
    socket.write(`CONNECT 127.0.0.1:${replyPort} HTTP/1.1\r\n\r\n`);
  });
  expect(response).toBe("HTTP/1.1 200 Connection Established\r\n\r\nreply:ping");
});

/** A client that never sends its FIN: resolves with what it got once the proxy has sent its FIN. */
function stubbornClient(data: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ port: proxyPort, host: "127.0.0.1", allowHalfOpen: true });
    let received = "";
    socket.on("data", (chunk) => (received += chunk));
    socket.on("end", () => resolve(received));
    socket.on("error", () => {});
    if (data) socket.write(data);
  });
}

const openConnections = () => new Promise<number>((resolve) => proxy.getConnections((_, count) => resolve(count)));

test("an incomplete request head times out with a 403", async () => {
  useRules([]);
  expect(await stubbornClient("CONNECT 127.0.0.1:1 HTTP/1.1\r\n")).toStartWith("HTTP/1.1 403 Forbidden\r\n");
  expect(logs).toMatchObject([{ verdict: "DENY", reason: "no complete request within 150 ms" }]);
});

test("an oversize request head is denied and logged", async () => {
  useRules([]);
  expect(await stubbornClient(`CONNECT ${"a".repeat(20_000)}`)).toStartWith("HTTP/1.1 403 Forbidden\r\n");
  expect(logs).toMatchObject([{ verdict: "DENY", reason: "request head larger than 16384 bytes" }]);
});

test("after a 403 the proxy drops the socket even if the client never sends its FIN", async () => {
  useRules([]);
  expect(await stubbornClient("CONNECT example.com:443 HTTP/1.1\r\n\r\n")).toContain(NOT_ALLOWED);
  // Dropped once lingerMs (150) is over: looked at until then, as a busy machine can fire that timer late, but given up
  // well before the 2000 ms default linger, which a proxy that ignored its setting would wait out.
  let open = await openConnections();
  for (const deadline = Date.now() + 1000; open > 0 && Date.now() < deadline; open = await openConnections()) await Bun.sleep(20);
  expect(open).toBe(0);
});

test("an intercepted secret host under a wildcard is screened before connecting to MITM", async () => {
  useEntries(["*:*"]);
  rules[0]!.intercept = [{ host: "rebind.example.net", port: echoPort }];
  const response = await connect(`rebind.example.net:${echoPort}`);
  expect(response).toStartWith("HTTP/1.1 403 Forbidden");
  expect(resolved).toEqual(["rebind.example.net"]);
  expect(opened).toEqual([]);
});

test("a screened address is handed to MITM and retained for grant expiry", async () => {
  const fakeMitm = net.createServer();
  await new Promise<void>(resolve => fakeMitm.listen(0, "127.0.0.1", resolve));
  const tracked: unknown[] = [];
  const reaches: unknown[] = [];
  const target = { host: "secret.example.com", port: 443 };
  const proxy = await startProxy({ host: "127.0.0.1", port: 0,
    rules: () => [{ subject: work, policy: { kind: "allowlist", allow: [{ ...target, reach: "public" }] }, intercept: [target] }],
    identify: () => ({ house: "work", pet: "sibling" }),
    identified: (_socket, _who, _target, reach) => { reaches.push(reach); },
    interceptor: { port: port(fakeMitm), track: (_port, session) => { tracked.push(session); return () => {}; }, stop: () => {} },
    resolve: async () => ["93.184.215.14"], ownAddresses: () => [], log: () => {},
  });
  const socket = net.connect(port(proxy), "127.0.0.1");
  try {
    const header = await new Promise<string>((resolve, reject) => {
      socket.once("data", data => resolve(data.toString()));
      socket.once("error", reject);
      socket.write("CONNECT secret.example.com:443 HTTP/1.1\r\n\r\n");
    });
    expect(header).toStartWith("HTTP/1.1 200 Connection Established");
    expect(tracked).toEqual([expect.objectContaining({ target, address: "93.184.215.14" })]);
    expect(reaches).toEqual([{ pinned: ["93.184.215.14"] }]);
  } finally { socket.destroy(); proxy.close(); fakeMitm.close(); }
});

test("a grant pinned to a local network address reaches it, also under a wildcard; never this machine's own or loopback", async () => {
  const grant = (host: string, address: string) => [{ pet: "sibling", entry: { host, port: 631, reach: { pinned: [address] } } }];
  revoked = true; // the host closes each tunnel once told where it goes: nothing is connected to, here
  try {
    for (const allow of [[], ["*:*"]]) {
      useEntries(allow, grant("192.168.2.120", "192.168.2.120"));
      await connect("192.168.2.120:631");
      expect(opened).toEqual([{ pet: "sibling", target: "192.168.2.120:631", reach: { pinned: ["192.168.2.120"] } }]);
    }
    useEntries([], grant("printer.local", "192.168.2.120"));
    await connect("printer.local:631");
    expect(resolved).toEqual([]);
    expect(opened).toEqual([{ pet: "sibling", target: "printer.local:631", reach: { pinned: ["192.168.2.120"] } }]);
    // Another pet holds no such grant, and a wildcard alone reaches no private address.
    useEntries(["*:*"], grant("192.168.2.120", "192.168.2.120"));
    pet = "other";
    expect(await connect("192.168.2.120:631").finally(() => (pet = "sibling"))).toEndWith(NOT_ALLOWED);
    for (const address of ["127.0.0.1", "169.254.169.254"]) {
      useEntries([], grant("trick.example.net", address));
      expect(await connect("trick.example.net:631")).toEndWith(NOT_ALLOWED);
    }
    expect(opened).toEqual([]);
  } finally { revoked = false; }
});

test("a sign-in VM's declared hosts reach public addresses only: a name that resolves to a local address is refused, as an exact entry the owner wrote would not be", async () => {
  const hosts = [{ host: "rebind.example.net", port: echoPort }, { host: "lan.example.net", port: 443 }];
  callerHouse = "household-auth";
  pet = "u-1";
  try {
    rules = [utilitySubject("u-1", hosts)];
    logs.length = 0;
    resolved.length = 0;
    opened.length = 0;
    for (const { host, port } of hosts) {
      const response = await connect(`${host}:${port}`);
      expect(response).toStartWith("HTTP/1.1 403 Forbidden\r\n");
      expect(response).toEndWith(`\r\n\r\n${NOT_ALLOWED}`);
    }
    expect(resolved).toEqual(["rebind.example.net", "lan.example.net"]);
    expect(logs).toMatchObject([
      { verdict: "DENY", target: `rebind.example.net:${echoPort}`, reason: expect.stringContaining("resolves to 127.0.0.1, which is not on the public internet") },
      { verdict: "DENY", target: "lan.example.net:443", reason: expect.stringContaining("resolves to 192.168.1.10") },
    ]);
    expect(opened).toEqual([]);
  } finally {
    callerHouse = "work";
    pet = "sibling";
  }
});
