import { afterAll, beforeAll, expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";
import { petCredentials } from "../../src/app/gateway";
import type { SubjectRule } from "../../src/core/egress";
import { ensureCertificates } from "../../src/infra/certificates";
import { CREDENTIAL_NO_LONGER_ALLOWED, CREDENTIAL_REPLACED, SIGNIN_CHANGED, SIGNIN_ENDED, SIGNIN_SOURCE_OFF, signinSourceFailed, SOURCE_NOT_FOR_HOST, SOURCE_UNAVAILABLE, SOURCE_VALUE_UNAVAILABLE, startInterceptor, TOKEN_CHECKING, TOKEN_UNAVAILABLE, WEBSOCKET_REFUSED, type Interceptor, type TokenOutlook } from "../../src/infra/mitm-server";
import type { GatewayPolicy } from "../../src/infra/gateway-policy";
import { startProxy, type ProxyLogEntry } from "../../src/infra/proxy-server";
import { tempDir } from "../helpers";

// A local HTTPS "upstream" on localhost, a test CA trusted by both the client and the interceptor,
// and the real proxy in front: client → CONNECT → interceptor → upstream. Who calls is the gateway's seam
// (in production the pet's token, once per CONNECT); here the tests say who calls: two pets, two keys. Each call
// opens its own tunnel (no keep-alive), so it is identified anew.

const REAL = "REAL-SECRET-VALUE";
const OTHER = "OTHER-PETS-KEY";
const OWN = "ghp_REAL-OWN-SECRET";
const PLACEHOLDER = "household-secret-github";
const SOURCED = "household-secret-vault";
const secrets: Record<string, string> = { "key.one": REAL, "key.two": OTHER, "secret.github": OWN };
let policy: GatewayPolicy;
/** Who the identity seam says is calling (in production: the pet's token). */
let who: { house: string; pet: string } | undefined;
const at = (pet: string | undefined) => {
  who = pet ? { house: "work", pet } : undefined;
};
let secretError: Error | undefined;
/** What the meter says of the next request (the gateway's `guard` seam); undefined lets it go. */
let hold: { reason: string; retryAfterMs?: number } | undefined;
/** Whether a sign-in's token is coming, by its key's file (the `tokenComing` seam); none: it may. */
let coming: ((secret: string, signal: AbortSignal, binding?: string, value?: string) => TokenOutlook) | undefined;
/** What the meter was told of each answer (the `observe` seam). */
const observed: { pet: string; target: string; headers: Record<string, string> }[] = [];
const logs: ProxyLogEntry[] = [];
const seen: { path: string; headers: Record<string, string> }[] = [];
let releaseSecondChunk = () => {};
let ca: string;
let upstream: ReturnType<typeof Bun.serve>;
let interceptor: Interceptor;
let proxy: net.Server;
let proxyUrl: string;

beforeAll(async () => {
  const { files } = await ensureCertificates(join(tempDir(), "tls"), ["localhost"]);
  ca = await Bun.file(files.caCert).text();
  const tlsFiles = { cert: await Bun.file(files.leafCert).text(), key: await Bun.file(files.leafKey).text() };
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: tlsFiles,
    fetch(request, server) {
      const url = new URL(request.url);
      seen.push({ path: url.pathname + url.search, headers: Object.fromEntries(request.headers) });
      if (url.pathname === "/ws" && server.upgrade(request, { data: undefined })) return undefined; // a host that takes WebSockets
      if (url.pathname !== "/stream") return Response.json({ ok: true });
      const second = new Promise<void>((resolve) => (releaseSecondChunk = resolve));
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("data: one\n\n"));
          await second;
          controller.enqueue(new TextEncoder().encode("data: two\n\n"));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
    websocket: { message: (socket, message) => void socket.send(message) },
  });
  const readSecret = (name: string) => {
    if (secretError) throw secretError;
    return secrets[name];
  };
  const target = { host: "localhost", port: upstream.port! };
  const rules: SubjectRule[] = [{ subject: { kind: "house", name: "work" }, policy: { kind: "allowlist", allow: [target] }, intercept: [target] }];
  const wire = { target, header: "authorization", prefix: "Bearer ", strip: ["authorization", "x-api-key"] };
  policy = {
    rules,
    tokens: [],
    keys: [
      { house: "work", pet: "sibling", credentials: [{ ...wire, secret: "key.one" }] },
      { house: "work", pet: "chair", credentials: [{ ...wire, secret: "key.two" }] },
      { house: "work", pet: "keyless", credentials: [] },
      { house: "work", pet: "api", credentials: [{ target, header: "x-api-key", prefix: "", secret: "key.one", strip: ["authorization", "x-api-key"] }] },
      { house: "work", pet: "coder", credentials: [{ target, header: "authorization", prefix: "", secret: "secret.github", strip: [], match: PLACEHOLDER }] },
      // On a sign-in its credential source keeps: its token comes and goes.
      { house: "work", pet: "signed", credentials: [{ ...wire, secret: "key.sub", managed: true }] },
      // An owner's secret a plugin's credential source keeps (p4-design.md §5.2): its value comes and goes too.
      { house: "work", pet: "sourced", credentials: [{ target, header: "authorization", prefix: "", secret: "secret.work.vault", strip: [], match: SOURCED, managed: true }] },
      // A sign-in's key and an owner's secret a source keeps, both on one request (a harness whose key goes in one header only).
      { house: "work", pet: "mixed", credentials: [{ ...wire, strip: ["authorization"], secret: "key.sub", managed: true }, { target, header: "x-api-key", prefix: "", secret: "secret.work.vault", strip: [], match: SOURCED, managed: true }] },
    ],
  };
  at("sibling");
  interceptor = startInterceptor({
    ...tlsFiles, credentials: (pet, to) => petCredentials(policy, pet, to), readSecret, log: (e) => logs.push(e), upstreamCa: ca,
    guard: () => hold,
    tokenComing: (secret, signal, binding, value) => coming?.(secret, signal, binding, value) ?? {},
    holdMs: 300,
    observe: (pet, to, headers) => observed.push({ pet: pet.pet, target: `${to.host}:${to.port}`, headers: Object.fromEntries(headers) }),
  });
  proxy = await startProxy({ host: "127.0.0.1", port: 0, rules: () => rules, identify: () => who, interceptor, log: (e) => logs.push(e) });
  proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
});

afterAll(() => {
  proxy.close();
  interceptor.stop();
  upstream.stop(true);
});

const call = (path: string, headers: Record<string, string> = {}) =>
  fetch(`https://localhost:${upstream.port}${path}`, { proxy: proxyUrl, tls: { ca }, headers, keepalive: false });

test("the credential header is replaced with the secret; other headers, path and query pass", async () => {
  logs.length = 0;
  seen.length = 0;
  const response = await call("/v1/messages?beta=true", {
    authorization: "Bearer placeholder",
    "x-keep": "yes",
    "accept-encoding": "gzip",
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(seen).toEqual([
    {
      path: "/v1/messages?beta=true",
      headers: expect.objectContaining({ authorization: `Bearer ${REAL}`, "x-keep": "yes" }),
    },
  ]);
  expect(logs).toMatchObject([
    { kind: "connect", verdict: "ALLOW", intercepted: true },
    { kind: "request", method: "GET", target: `localhost:${upstream.port}/v1/messages`, status: 200, swapped: true },
  ]);
  expect(JSON.stringify(logs)).not.toContain(REAL);
});

test("two pets on two keys: each request gets its own pet's key, by who calls", async () => {
  seen.length = 0;
  try {
    for (const pet of ["sibling", "chair", "sibling"]) {
      at(pet);
      expect((await call("/v1/messages", { authorization: "Bearer placeholder" })).status).toBe(200);
    }
  } finally {
    at("sibling");
  }
  expect(seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${REAL}`, `Bearer ${OTHER}`, `Bearer ${REAL}`]);
});

test("every credential header goes, exactly the pet's key's is set; a request with none is refused, never sent on", async () => {
  seen.length = 0;
  try {
    at("api");
    expect((await call("/v1/messages", { authorization: "Bearer placeholder", "x-api-key": "placeholder" })).status).toBe(200);
    const refused = await call("/v1/messages", { "x-keep": "yes" });
    expect([refused.status, await refused.text()]).toEqual([403, "Household gateway: the request carries no credential to replace\n"]);
  } finally {
    at("sibling");
  }
  expect(seen).toHaveLength(1);
  expect(seen[0]!.headers["x-api-key"]).toBe(REAL);
  expect(seen[0]!.headers.authorization).toBeUndefined(); // the placeholder never goes on
});

test("fail closed: an unknown caller, a pet without a key, a key missing on the gateway — refused here, never sent", async () => {
  seen.length = 0;
  logs.length = 0;
  const refused = async () => {
    const response = await call("/v1/messages", { authorization: "Bearer placeholder" });
    return { status: response.status, body: await response.text() };
  };
  try {
    at(undefined); // refused at its CONNECT: the proxy says so, fetch fails
    await expect(call("/v1/messages", { authorization: "Bearer placeholder" })).rejects.toThrow();
    at("keyless");
    expect(await refused()).toEqual({ status: 403, body: "Household gateway: bot work/keyless has no key for localhost\n" });
    at("sibling");
    delete secrets["key.one"];
    expect((await refused()).status).toBe(403);
  } finally {
    secrets["key.one"] = REAL;
    at("sibling");
  }
  expect(seen).toEqual([]); // nothing reached upstream, not even the placeholder
  expect(logs.filter((e) => e.kind === "request").map((e) => e.status)).toEqual([403, 403]);
  // Refused at its CONNECT with no credentials: asked for them (407), which the log does not count as a refusal.
  expect(logs.some((e) => e.kind === "connect" && e.verdict === "DENY")).toBe(false);
});


test("a sign-in's key between tokens: 503 with when to try again, never sent; held while its renewal is under way; an ended sign-in and an owner's secret missing are 403s", async () => {
  seen.length = 0;
  logs.length = 0;
  const asked: string[] = [];
  const answer = async (path = "/v1/messages", authorization = "Bearer placeholder") => {
    const response = await call(path, { authorization });
    return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
  };
  const unavailable = { status: 503, retryAfter: "10", body: `Household gateway: ${TOKEN_UNAVAILABLE}\n` };
  try {
    at("signed");
    // No renewal under way: told at once.
    expect(await answer()).toEqual(unavailable);
    // A renewal that does not end in time: held no longer than the bound (its wait called off), then told the same.
    let calledOff = false;
    coming = (secret, signal) => { asked.push(secret); signal.addEventListener("abort", () => { calledOff = true; }); return { renewal: new Promise<void>(() => {}) }; };
    const started = Date.now();
    expect(await answer()).toEqual(unavailable);
    expect(Date.now() - started).toBeLessThan(3000);
    // Asked again after the hold (a source turned off meanwhile is refused), without waiting a second time.
    expect([asked, calledOff]).toEqual([["key.sub", "key.sub"], true]);
    // A sign-in that ended: no token comes by waiting, refused at once, not told to try again.
    coming = () => ({ ended: true });
    expect(await answer()).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SIGNIN_ENDED}\n` });
    expect(seen).toEqual([]); // nothing reached upstream, not even the placeholder
    // A renewal that brings a token back while the request waits: it goes out with that token.
    coming = () => ({ renewal: new Promise<void>((done) => setTimeout(() => { secrets["key.sub"] = "RENEWED-TOKEN"; done(); }, 50)) });
    expect((await answer()).status).toBe(200);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer RENEWED-TOKEN"]);
    // An owner's secret is no sign-in: missing, it is a 403, as ever.
    at("coder");
    delete secrets["secret.github"];
    expect((await answer("/own", PLACEHOLDER)).status).toBe(403);
  } finally {
    coming = undefined;
    delete secrets["key.sub"];
    secrets["secret.github"] = OWN;
    at("sibling");
  }
  const requests = logs.filter((e) => e.kind === "request");
  expect(requests.map((e) => e.status)).toEqual([503, 503, 403, 200, 403]);
  expect(requests.slice(0, 2).map((e) => e.reason)).toEqual([TOKEN_UNAVAILABLE, TOKEN_UNAVAILABLE]);
  expect(requests[0]).toMatchObject({ pet: "signed", swapped: false });
  // The log never names the token.
  expect(JSON.stringify(logs)).not.toContain("RENEWED-TOKEN");
});

test("m2: a sign-in's key whose renewed sign-in waits for its check is told so (503, try again later), never \"being renewed\"; with a renewal under way it is held first and asked again", async () => {
  seen.length = 0;
  logs.length = 0;
  const answer = async () => {
    const response = await call("/v1/messages", { authorization: "Bearer placeholder" });
    return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
  };
  const checking = { status: 503, retryAfter: "10", body: `Household gateway: ${TOKEN_CHECKING}\n` };
  // The test before leaves timers that bring its renewed token back a moment later: let them run first.
  await Bun.sleep(150);
  const had = secrets["key.sub"];
  delete secrets["key.sub"];
  try {
    at("signed");
    coming = () => ({ checking: true });
    expect(await answer()).toEqual(checking);
    expect(TOKEN_CHECKING).not.toContain("being renewed");
    // Held while a renewal is under way, then asked again (with its wait over): that answer decides the words.
    coming = (_secret, signal) => (signal.aborted ? { checking: true } : { renewal: new Promise<void>((done) => setTimeout(done, 20)) });
    expect(await answer()).toEqual(checking);
    coming = (_secret, signal) => (signal.aborted ? {} : { renewal: new Promise<void>((done) => setTimeout(done, 20)), checking: true });
    expect(await answer()).toEqual({ status: 503, retryAfter: "10", body: `Household gateway: ${TOKEN_UNAVAILABLE}\n` });
  } finally {
    coming = undefined;
    if (had !== undefined) secrets["key.sub"] = had;
    at("sibling");
  }
  expect(seen).toEqual([]);
  expect(logs.filter((e) => e.kind === "request").map((e) => e.reason)).toEqual([TOKEN_CHECKING, TOKEN_CHECKING, TOKEN_UNAVAILABLE]);
});

test("P6.8b request binding: a request on a stored sign-in's key is bound to the life it was first vetted under; held across a life change (signed in again, removed and added) it is 503 and tried again, never sent with the successor's token", async () => {
  seen.length = 0;
  logs.length = 0;
  const asked: (string | undefined)[] = [];
  const answer = async () => {
    const response = await call("/v1/messages", { authorization: "Bearer placeholder" });
    return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
  };
  try {
    at("signed");
    // Held for a renewal under life L1; meanwhile the key is signed in again (life L2) and its token arrives: refused.
    let life = "L1";
    coming = (_secret, _signal, binding) => {
      asked.push(binding);
      if (binding !== undefined && binding !== life) return { moved: true };
      return binding === undefined ? { none: true, life, renewal: new Promise<void>((done) => setTimeout(() => { life = "L2"; secrets["key.sub"] = "SUCCESSOR-TOKEN"; done(); }, 50)) } : { life };
    };
    expect(await answer()).toEqual({ status: 503, retryAfter: "10", body: `Household gateway: ${SIGNIN_CHANGED}\n` });
    expect(asked).toEqual([undefined, "L1"]);
    expect(seen).toEqual([]);
    // Tried again: bound to L2 from the start (asked after its hold and right before it goes), sent with L2's token.
    asked.length = 0;
    expect((await answer()).status).toBe(200);
    expect(asked).toEqual([undefined, "L2", "L2"]);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer SUCCESSOR-TOKEN"]);
    // Not held at all, its life changed while its body came in: asked again right before it goes, 503, never sent.
    seen.length = 0;
    let calls = 0;
    coming = (_secret, _signal, binding) => (++calls === 1 ? { life: "L2" } : binding === "L2" ? { moved: true } : { life: "L3" });
    expect(await answer()).toEqual({ status: 503, retryAfter: "10", body: `Household gateway: ${SIGNIN_CHANGED}\n` });
    expect(seen).toEqual([]);
    // A renewal within the same life (a promotion) is what a hold waits for: sent with the renewed token.
    seen.length = 0;
    delete secrets["key.sub"];
    coming = (_secret, _signal, binding) => (binding !== undefined && binding !== "L2" ? { moved: true } : binding === undefined ? { none: true, life: "L2", renewal: new Promise<void>((done) => setTimeout(() => { secrets["key.sub"] = "RENEWED-TOKEN"; done(); }, 50)) } : { life: "L2" });
    expect((await answer()).status).toBe(200);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer RENEWED-TOKEN"]);
  } finally {
    coming = undefined;
    delete secrets["key.sub"];
    at("sibling");
  }
  expect(JSON.stringify(logs)).not.toContain("SUCCESSOR-TOKEN");
});

test("a sign-in's key whose source's plugin is not working, past its hold: 403 naming the plugin (p6-design.md §4.8), never sent; a label that is no plain words is not quoted", async () => {
  seen.length = 0;
  const answer = async () => {
    const response = await call("/v1/messages", { authorization: "Bearer placeholder" });
    return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
  };
  try {
    at("signed");
    coming = () => ({ ended: "source-failed", label: "Fixture sign-in" });
    expect(await answer()).toEqual({ status: 403, retryAfter: null, body: "Household gateway: the key's sign-in comes from plugin Fixture sign-in, which is not working: it gets no token until that plugin works again\n" });
    // Words a label could smuggle (a line break, markup) are never quoted.
    coming = () => ({ ended: "source-failed", label: "x\nGET / HTTP/1.1" });
    expect((await answer()).body).toBe(`Household gateway: ${signinSourceFailed(undefined)}\n`);
    expect(signinSourceFailed("<b>Signer</b>")).toBe("the key's sign-in comes from a credential source that is not working: it gets no token until that source works again");
    // Off names its plugin the same way.
    coming = () => ({ ended: "source-off", label: "Fixture sign-in" });
    expect((await answer()).body).toBe("Household gateway: the key's sign-in comes from plugin Fixture sign-in, which is off: it gets no token until that plugin is on again\n");
    expect(seen).toEqual([]);
  } finally {
    coming = undefined;
    at("sibling");
  }
});

test("streamed responses arrive chunk by chunk", async () => {
  const response = await call("/stream", { authorization: "Bearer placeholder" });
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe("data: one\n\n"); // before upstream sent the rest
  releaseSecondChunk();
  let rest = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += new TextDecoder().decode(chunk.value);
  expect(rest).toBe("data: two\n\n");
});

/** Opens CONNECT + TLS by hand and sends `requests` one after another on that single connection. */
async function sameConnection(requests: string[]): Promise<string[]> {
  const raw = net.connect((proxy.address() as net.AddressInfo).port, "127.0.0.1");
  await new Promise<void>((resolve) => {
    raw.once("data", () => resolve()); // the 200 Connection Established
    raw.write(`CONNECT localhost:${upstream.port} HTTP/1.1\r\n\r\n`);
  });
  const socket = tls.connect({ socket: raw, servername: "localhost", ca });
  await new Promise<void>((resolve) => socket.once("secureConnect", () => resolve()));
  const responses: string[] = [];
  for (const request of requests) {
    responses.push(
      await new Promise<string>((resolve) => {
        let got = "";
        const onData = (chunk: Buffer) => {
          got += chunk.toString();
          const [head = "", body = ""] = got.split("\r\n\r\n");
          const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? -1);
          if (length >= 0 && Buffer.byteLength(body) >= length) {
            socket.off("data", onData);
            resolve(got);
          }
        };
        socket.on("data", onData);
        socket.write(request);
      }),
    );
  }
  socket.destroy();
  return responses;
}

test("keep-alive: every request on one TLS connection gets the credential", async () => {
  seen.length = 0;
  const request = `GET /again HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer placeholder\r\n\r\n`;
  const responses = await sameConnection([request, request]);
  expect(responses.every((response) => response.startsWith("HTTP/1.1 200"))).toBe(true);
  expect(seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${REAL}`, `Bearer ${REAL}`]);
});

test("an internal error answers a short plain 502, never details", async () => {
  secretError = new Error(`boom ${REAL}`);
  try {
    const response = await call("/v1/messages", { authorization: "Bearer placeholder" });
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toBe("Household gateway: upstream request failed\n");
  } finally {
    secretError = undefined;
  }
});

const basic = (text: string) => `Basic ${Buffer.from(text).toString("base64")}`;

test("an owner's secret: its value only where its placeholder stands, as is or in Basic credentials", async () => {
  at("coder");
  seen.length = 0;
  logs.length = 0;
  expect((await call("/user", { authorization: `token ${PLACEHOLDER}` })).status).toBe(200);
  expect((await call("/repo.git/info/refs", { authorization: basic(`x-access-token:${PLACEHOLDER}`) })).status).toBe(200);
  expect((await call("/public", { authorization: "Bearer the-pets-own" })).status).toBe(200); // not ours: untouched
  expect((await call("/anonymous")).status).toBe(200);
  expect(seen.map(({ headers }) => headers.authorization)).toEqual([`token ${OWN}`, basic(`x-access-token:${OWN}`), "Bearer the-pets-own", undefined]);
  expect(logs.filter((entry) => entry.kind === "request").map((entry) => (entry as { swapped: boolean }).swapped)).toEqual([true, true, false, false]);
  expect(JSON.stringify(logs)).not.toContain(OWN);
  at("sibling");
});

test("the request goes to the tunnel's host whatever Host it names; a pet without the secret gets only its own key", async () => {
  at("coder");
  seen.length = 0;
  expect((await call("/user", { authorization: `token ${PLACEHOLDER}`, host: "evil.example" })).status).toBe(200);
  expect(seen).toHaveLength(1); // answered by the upstream the tunnel was opened to
  expect(seen[0]!.headers.host).toBe(`localhost:${upstream.port}`);
  at("sibling");
  seen.length = 0;
  await call("/user", { authorization: `Bearer ${PLACEHOLDER}` });
  expect(seen[0]!.headers.authorization).toBe(`Bearer ${REAL}`); // its key's rule, never another pet's secret
});

test("a screened intercept connects to its pinned IP while preserving Host, SNI and certificate verification", async () => {
  const host = "never-resolve.household.example.com";
  const { files } = await ensureCertificates(join(tempDir(), "pinned-tls"), [host]);
  const trust = await Bun.file(files.caCert).text();
  const tlsFiles = { cert: await Bun.file(files.leafCert).text(), key: await Bun.file(files.leafKey).text() };
  const requests: string[] = [];
  const remote = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: tlsFiles, fetch(request) {
    requests.push(request.headers.get("host")!);
    return new Response("PINNED_OK");
  } });
  const mitm = startInterceptor({ ...tlsFiles, credentials: () => [], readSecret: () => undefined, log: () => {}, upstreamCa: trust });
  const fetchPinned = async (targetHost: string) => {
    const raw = net.connect(mitm.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => { raw.once("connect", resolve); raw.once("error", reject); });
    const untrack = mitm.track(raw.localPort!, { subject: { kind: "house", name: "work" }, pet: { house: "work", pet: "sibling" }, source: "test", target: { host: targetHost, port: remote.port! }, address: "127.0.0.1" });
    const socket = tls.connect({ socket: raw, servername: host, ca: trust });
    await new Promise<void>((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); });
    try {
      return await new Promise<string>((resolve, reject) => {
        let result = "";
        socket.on("data", chunk => result += chunk.toString());
        socket.once("end", () => resolve(result));
        socket.once("error", reject);
        socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
    } finally { socket.destroy(); untrack(); }
  };
  try {
    expect(await fetchPinned(host)).toContain("PINNED_OK");
    expect(requests).toEqual([`${host}:${remote.port}`]);
    const invalid = await fetchPinned("wrong.household.example.com");
    expect(invalid).toContain("502");
    expect(invalid).not.toContain("PINNED_OK");
    expect(requests).toHaveLength(1);
  } finally { await mitm.stop(); await remote.stop(true); }
});

test("same-host secrets with prefix-related names select independently in either gateway rule order", async () => {
  const coder = policy.keys!.find(key => key.pet === "coder")!;
  const original = coder.credentials;
  const atlasValue = "SYNTHETIC_ATLAS_CREDENTIAL";
  const atlasPlaceholder = `${PLACEHOLDER}-atlas`;
  const atlas = { ...original[0]!, secret: "secret.github-atlas", match: atlasPlaceholder };
  secrets[atlas.secret] = atlasValue;
  seen.length = 0;
  logs.length = 0;
  const expected: string[] = [];
  try {
    at("coder");
    for (const credentials of [[original[0]!, atlas], [atlas, original[0]!]]) {
      coder.credentials = credentials;
      for (const [placeholder, value] of [[PLACEHOLDER, OWN], [atlasPlaceholder, atlasValue]]) {
        for (const format of [(token: string) => `Bearer ${token}`, (token: string) => basic(`x-access-token:${token}`)]) {
          const response = await call("/multi-secret", { authorization: format(placeholder!) });
          expect(response.status).toBe(200);
          await response.text();
          expected.push(format(value!));
        }
      }
    }
    expect(seen.map(request => request.headers.authorization)).toEqual(expected);
    expect(logs.filter(entry => entry.kind === "request")).toHaveLength(8);
    expect(JSON.stringify(logs)).not.toContain(OWN);
    expect(JSON.stringify(logs)).not.toContain(atlasValue);
  } finally {
    coder.credentials = original;
    delete secrets[atlas.secret];
    at("sibling");
  }
});

test("the meter's seams: a held request answers 429 with retry-after and never goes out; every answer's headers are observed for the pet", async () => {
  at("sibling");
  const before = seen.length;
  hold = { reason: "key 'one': its 7d subscription allowance is used up until Sun 10:00; overage is off for it", retryAfterMs: 90_000 };
  try {
    const held = await call("/v1/messages", { authorization: "Bearer placeholder" });
    expect(held.status).toBe(429);
    expect(held.headers.get("retry-after")).toBe("90");
    expect(await held.text()).toBe("Household gateway: key 'one': its 7d subscription allowance is used up until Sun 10:00; overage is off for it\n");
    expect(seen).toHaveLength(before);
    expect(logs.at(-1)).toMatchObject({ kind: "request", status: 429, pet: "sibling", reason: expect.stringContaining("used up") });
  } finally {
    hold = undefined;
  }
  // An owner's secret (coder's) is not a key: the meter is not asked, nor told.
  at("coder");
  observed.length = 0;
  expect((await call("/own", { authorization: PLACEHOLDER })).status).toBe(200);
  expect(observed).toEqual([]);
  at("sibling");
  expect((await call("/v1/messages", { authorization: "Bearer placeholder" })).status).toBe(200);
  expect(observed).toHaveLength(1);
  expect(observed[0]).toMatchObject({ pet: "sibling", target: `localhost:${upstream.port}`, headers: { "content-type": expect.stringContaining("application/json") } });
});

test("a request to upgrade the connection (a WebSocket) is told 426 at once and never goes out: the client uses HTTP", async () => {
  at("sibling");
  const before = seen.length;
  const [answer] = await sameConnection([
    "GET /ws HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer placeholder\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  ]);
  expect(answer).toStartWith("HTTP/1.1 426");
  // RFC 9110: a 426 names the protocol to switch to. A client checks the status before any of them (tungstenite:
  // anything but 101 is an HTTP error), and Codex takes 426 as "HTTPS for this session".
  expect(answer).toMatch(/\r\nupgrade: HTTP\/1\.1\r\n/i);
  expect(answer).toMatch(/\r\nconnection: upgrade\r\n/i);
  expect(answer).toContain(`Household gateway: ${WEBSOCKET_REFUSED}`);
  expect(seen).toHaveLength(before);
  expect(logs.at(-1)).toMatchObject({ kind: "request", method: "GET", target: `localhost:${upstream.port}/ws`, status: 426, swapped: false });
});

test("an owner's secret a credential source keeps: held while a value is under way, 503 without one, 403 when its source isn't available; only where its placeholder stands", async () => {
  seen.length = 0;
  logs.length = 0;
  const asked: string[] = [];
  const answer = async (authorization?: string) => {
    const response = await call("/repos", authorization === undefined ? {} : { authorization });
    return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
  };
  const unavailable = { status: 503, retryAfter: "10", body: `Household gateway: ${SOURCE_VALUE_UNAVAILABLE}\n` };
  try {
    at("sourced");
    // No value, nothing under way: 503 with when to try again, never sent (not even the placeholder).
    expect(await answer(`token ${SOURCED}`)).toEqual(unavailable);
    // A renewal that does not end in time: held no longer than the bound, its wait called off, then the same.
    let calledOff = false;
    coming = (secret, signal) => { asked.push(secret); signal.addEventListener("abort", () => { calledOff = true; }); return { renewal: new Promise<void>(() => {}) }; };
    const started = Date.now();
    expect(await answer(`token ${SOURCED}`)).toEqual(unavailable);
    expect(Date.now() - started).toBeLessThan(3000);
    expect([asked, calledOff]).toEqual([["secret.work.vault", "secret.work.vault"], true]);
    // Its source isn't available (off, failed, another workspace's account): 403 at once.
    coming = () => ({ ended: true });
    expect(await answer(`Bearer ${SOURCED}`)).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SOURCE_UNAVAILABLE}\n` });
    expect(seen).toEqual([]);
    // A request that does not carry its placeholder passes untouched, whatever its source's state: nothing asked.
    asked.length = 0;
    coming = (secret) => { asked.push(secret); return { ended: true }; };
    expect((await answer("Bearer the-bots-own-token")).status).toBe(200);
    expect((await answer()).status).toBe(200);
    expect(asked).toEqual([]);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer the-bots-own-token", undefined]);
    // A renewal that brings a value while the request waits: it goes out with that value, in Basic credentials too.
    seen.length = 0;
    coming = () => ({ renewal: new Promise<void>((done) => setTimeout(() => { secrets["secret.work.vault"] = "ghs_MINTED-BY-SOURCE"; done(); }, 50)) });
    expect((await answer(basic(`x-access-token:${SOURCED}`))).status).toBe(200);
    expect((await answer(`token ${SOURCED}`)).status).toBe(200);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual([basic("x-access-token:ghs_MINTED-BY-SOURCE"), "token ghs_MINTED-BY-SOURCE"]);
    // Its keeper is asked before the file is read: a value it no longer has (a file whose deletion failed) is never
    // sent. Its source isn't available: 403; nothing staged for it now: 503.
    seen.length = 0;
    coming = () => ({ ended: true });
    expect(await answer(`token ${SOURCED}`)).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SOURCE_UNAVAILABLE}\n` });
    coming = () => ({ none: true });
    expect(await answer(`token ${SOURCED}`)).toEqual(unavailable);
    // Its source ends while the request is held for a renewal: asked again after the hold, 403, the file never read.
    let asks = 0;
    coming = () => (asks++ === 0 ? { none: true, renewal: Bun.sleep(20) } : { ended: true });
    expect(await answer(`token ${SOURCED}`)).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SOURCE_UNAVAILABLE}\n` });
    expect(asks).toBe(2);
    // A host the secret names that its source gives no values for: its own words, naming no secret, source or file.
    coming = () => ({ ended: true, elsewhere: true });
    expect(await answer(`token ${SOURCED}`)).toEqual({ status: 403, retryAfter: null, body: `Household gateway: ${SOURCE_NOT_FOR_HOST}\n` });
    expect(seen).toEqual([]);
  } finally {
    coming = undefined;
    delete secrets["secret.work.vault"];
    at("sibling");
  }
  const requests = logs.filter((e) => e.kind === "request");
  expect(requests.map((e) => e.status)).toEqual([503, 503, 403, 200, 200, 200, 200, 403, 503, 403, 403]);
  expect(requests.map((e) => (e as { swapped: boolean }).swapped)).toEqual([false, false, false, false, false, true, true, false, false, false, false]);
  // The log never names the value, the secret's file or its source.
  expect(JSON.stringify(logs)).not.toContain("MINTED");
  expect(JSON.stringify(logs)).not.toContain("secret.work.vault");
});

test("a managed value is asked again right before the request goes: a source turned off while its body was still coming in is refused, never sent", async () => {
  seen.length = 0;
  secrets["key.sub"] = "HELD-TOKEN";
  let send!: () => void;
  const ready = new Promise<void>((resolve) => { send = resolve; });
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("{\"part\":"));
      await ready;
      controller.enqueue(new TextEncoder().encode("1}"));
      controller.close();
    },
  });
  try {
    at("signed");
    coming = () => ({});
    const answer = fetch(`https://localhost:${upstream.port}/v1/messages`, { method: "POST", proxy: proxyUrl, tls: { ca }, headers: { authorization: "Bearer placeholder", "content-type": "application/json" }, body, keepalive: false });
    await Bun.sleep(200);
    // Turned off meanwhile.
    coming = () => ({ ended: "source-off" });
    send();
    const response = await answer;
    expect(response.status).toBe(403);
    expect(await response.text()).toBe(`Household gateway: ${SIGNIN_SOURCE_OFF}\n`);
    expect(seen).toEqual([]);
  } finally {
    coming = undefined;
    delete secrets["key.sub"];
    at("sibling");
  }
});

test("m2 (gate review): a token gone while the body came in, its renewed sign-in now waiting for its check, is told so at the last check too; an ended sign-in and a changed life keep their own words there", async () => {
  const run = async (after: TokenOutlook) => {
    seen.length = 0;
    secrets["key.sub"] = "HELD-TOKEN";
    let send!: () => void;
    const ready = new Promise<void>((resolve) => { send = resolve; });
    const body = new ReadableStream<Uint8Array>({ async start(controller) { controller.enqueue(new TextEncoder().encode("{\"part\":")); await ready; controller.enqueue(new TextEncoder().encode("1}")); controller.close(); } });
    try {
      at("signed");
      coming = () => ({ life: "L1" });
      const answer = fetch(`https://localhost:${upstream.port}/v1/messages`, { method: "POST", proxy: proxyUrl, tls: { ca }, headers: { authorization: "Bearer placeholder", "content-type": "application/json" }, body, keepalive: false });
      await Bun.sleep(200);
      delete secrets["key.sub"];
      coming = () => after;
      send();
      const response = await answer;
      return { status: response.status, body: await response.text(), sent: seen.length };
    } finally {
      coming = undefined;
      delete secrets["key.sub"];
      at("sibling");
    }
  };
  expect(await run({ life: "L1", none: true, checking: true })).toEqual({ status: 503, body: `Household gateway: ${TOKEN_CHECKING}\n`, sent: 0 });
  expect(await run({ life: "L1", none: true })).toEqual({ status: 503, body: `Household gateway: ${TOKEN_UNAVAILABLE}\n`, sent: 0 });
  expect(await run({ ended: true })).toEqual({ status: 403, body: `Household gateway: ${SIGNIN_ENDED}\n`, sent: 0 });
  expect(await run({ moved: true })).toEqual({ status: 503, body: `Household gateway: ${SIGNIN_CHANGED}\n`, sent: 0 });
});

test("a value renewed, or a host the secret no longer names, while the request's body was still coming in: 503, nothing sent; tried again, it goes with the rules and value of then", async () => {
  const send = async (pet: string, authorization: string) => {
    seen.length = 0;
    let go!: () => void;
    const ready = new Promise<void>((resolve) => { go = resolve; });
    const body = new ReadableStream<Uint8Array>({ async start(controller) { controller.enqueue(new TextEncoder().encode("{\"a\":")); await ready; controller.enqueue(new TextEncoder().encode("1}")); controller.close(); } });
    at(pet);
    const answer = fetch(`https://localhost:${upstream.port}/v1/messages`, { method: "POST", proxy: proxyUrl, tls: { ca }, headers: { authorization, "content-type": "application/json" }, body, keepalive: false });
    return { answer, go };
  };
  const once = async (pet: string, authorization: string) => {
    seen.length = 0;
    at(pet);
    return fetch(`https://localhost:${upstream.port}/v1/messages`, { method: "POST", proxy: proxyUrl, tls: { ca }, headers: { authorization, "content-type": "application/json" }, body: "{}", keepalive: false });
  };
  const keys = policy.keys;
  try {
    // A sign-in's key: TOKEN-ONE current at the first check, TOKEN-TWO published while the body comes in.
    secrets["key.sub"] = "TOKEN-ONE";
    let current = "TOKEN-ONE";
    coming = (_secret, _signal, _binding, value) => (value === undefined || value === current ? {} : { none: true });
    const key = await send("signed", "Bearer placeholder");
    await Bun.sleep(200);
    secrets["key.sub"] = "TOKEN-TWO";
    current = "TOKEN-TWO";
    key.go();
    expect((await key.answer).status).toBe(503);
    expect(seen).toEqual([]);
    // Tried again: the current value.
    expect((await once("signed", "Bearer placeholder")).status).toBe(200);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer TOKEN-TWO"]);
    // Whoever keeps it saying nothing of the value it is asked with: the file read again tells it was renewed.
    coming = () => ({});
    const blind = await send("signed", "Bearer placeholder");
    await Bun.sleep(200);
    secrets["key.sub"] = "TOKEN-THREE";
    blind.go();
    expect((await blind.answer).status).toBe(503);
    expect(seen).toEqual([]);
    // An owner's secret a source keeps, renewed meanwhile: 503, then the current value.
    secrets["secret.work.vault"] = "VALUE-ONE";
    coming = () => ({});
    const owned = await send("sourced", SOURCED);
    await Bun.sleep(200);
    secrets["secret.work.vault"] = "VALUE-TWO";
    owned.go();
    expect((await owned.answer).status).toBe(503);
    expect(seen).toEqual([]);
    expect((await once("sourced", SOURCED)).status).toBe(200);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(["VALUE-TWO"]);
    // This host taken off the secret while the body comes in (its value unchanged): nothing sent, said so.
    const narrowed = await send("sourced", SOURCED);
    await Bun.sleep(200);
    policy = { ...policy, keys: (keys ?? []).map((entry) => (entry.pet === "sourced" ? { ...entry, credentials: [] } : entry)) };
    narrowed.go();
    const refusedThere = await narrowed.answer;
    expect([refusedThere.status, await refusedThere.text()]).toEqual([503, `Household gateway: ${CREDENTIAL_NO_LONGER_ALLOWED}\n`]);
    expect(seen).toEqual([]);
    policy = { ...policy, keys };
    // A pasted owner's secret likewise: its host taken off it while the body comes in, nothing sent; its value replaced
    // meanwhile, nothing sent; tried again, the value of then.
    const pasted = await send("coder", PLACEHOLDER);
    await Bun.sleep(200);
    policy = { ...policy, keys: (keys ?? []).map((entry) => (entry.pet === "coder" ? { ...entry, credentials: [] } : entry)) };
    pasted.go();
    expect((await pasted.answer).status).toBe(503);
    expect(seen).toEqual([]);
    policy = { ...policy, keys };
    const before = secrets["secret.github"];
    const replaced = await send("coder", PLACEHOLDER);
    await Bun.sleep(200);
    secrets["secret.github"] = "ghp_replaced-meanwhile-value";
    replaced.go();
    const answered = await replaced.answer;
    expect([answered.status, await answered.text()]).toEqual([503, `Household gateway: ${CREDENTIAL_REPLACED}\n`]);
    expect(seen).toEqual([]);
    expect((await once("coder", PLACEHOLDER)).status).toBe(200);
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(["ghp_replaced-meanwhile-value"]);
    if (before === undefined) delete secrets["secret.github"]; else secrets["secret.github"] = before;
  } finally {
    policy = { ...policy, keys };
    coming = undefined;
    delete secrets["key.sub"];
    delete secrets["secret.work.vault"];
    at("sibling");
  }
});

test("round 1 (GPT M6): a request waiting for a sign-in's key and for a source's secret has one hold bound in all, never one each", async () => {
  logs.length = 0;
  seen.length = 0;
  try {
    at("mixed");
    delete secrets["key.sub"];
    delete secrets["secret.work.vault"];
    // The key's token comes after 250 ms of the 300 ms bound; the secret's renewal never ends.
    coming = (secret) => (secret === "key.sub"
      ? (secrets["key.sub"] === undefined ? { renewal: new Promise<void>((done) => setTimeout(() => { secrets["key.sub"] = "RENEWED-TOKEN"; done(); }, 250)) } : {})
      : { renewal: new Promise<void>(() => {}) });
    const started = Date.now();
    const response = await call("/v1/messages", { authorization: "Bearer placeholder", "x-api-key": SOURCED });
    const took = Date.now() - started;
    expect(response.status).toBe(503);
    expect(await response.text()).toBe(`Household gateway: ${SOURCE_VALUE_UNAVAILABLE}\n`);
    // One 300 ms bound: not 250 ms plus a second 300 ms.
    expect(took).toBeLessThan(450);
    expect(seen).toEqual([]);
  } finally {
    coming = undefined;
    delete secrets["key.sub"];
    at("sibling");
  }
});

test("round 2 (GPT M7): the one hold bound is measured on a monotonic clock: a wall clock stepping back never lengthens it", async () => {
  logs.length = 0;
  seen.length = 0;
  const realNow = Date.now;
  try {
    at("mixed");
    delete secrets["key.sub"];
    delete secrets["secret.work.vault"];
    coming = (secret) => (secret === "key.sub"
      ? (secrets["key.sub"] === undefined ? { renewal: new Promise<void>((done) => setTimeout(() => { secrets["key.sub"] = "RENEWED-TOKEN"; const stepped = realNow() - 300; Date.now = () => stepped; done(); }, 250)) } : {})
      : { renewal: new Promise<void>(() => {}) });
    const started = performance.now();
    const response = await call("/v1/messages", { authorization: "Bearer placeholder", "x-api-key": SOURCED });
    const took = performance.now() - started;
    expect(response.status).toBe(503);
    await response.text();
    expect(took).toBeLessThan(450);
    expect(seen).toEqual([]);
  } finally {
    Date.now = realNow;
    coming = undefined;
    delete secrets["key.sub"];
    at("sibling");
  }
});
