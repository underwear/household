import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { checkServerIdentity, createServer as createTlsServer, type PeerCertificate, type Server as TlsServer } from "node:tls";
import { join } from "node:path";
import type { Server } from "bun";

import { parseOutboundEntry } from "../../src/core/outbound";
import type { PluginFetchInit } from "../../src/core/plugin";
import { HouseholdError } from "../../src/core/errors";
import { Generation } from "../../src/app/plugin-host";
import { pluginNet, type NetScope, type OutboundLedger } from "../../src/app/plugin-net";
import { ensureCertificates, type TlsFiles } from "../../src/infra/certificates";
import { DialFailure, pinnedDialer, type DialRequest, type OutboundDialer, type PinnedTarget } from "../../src/infra/outbound";
import type { Resolve } from "../../src/infra/public-resolve";
import { tempDir } from "../helpers";

/*
 * A connection that fails before any byte of its request was written is dialed again once; so is one of a request its
 * plugin calls idempotent that failed before any answer. Two parts: the production dialer, against real servers on this
 * machine, says which failures sent nothing (`DialFailure.unsent`), and the Bun behaviour that claim rests on is held
 * here (the certificate checked on every handshake, the request written only once the check returned and passed);
 * `ctx.net.fetch`, over a scripted dialer (no network), retries exactly those, once, checked again as the first try, and
 * marks a failure that went nowhere `unsent`.
 */

const HOST = "api.example.org";
const PUBLIC = "93.184.215.14";
let files: TlsFiles;
let ca = "";
let otherCa = "";
let ok: Server<undefined>;
/** Takes a connection and resets it at once, before the handshake. */
let acceptReset: NetServer;
/** Resets a connection once the client's first bytes (its TLS hello) came: the handshake never ends. */
let helloReset: NetServer;
/** Completes the handshake, reads the request, then cuts the connection: the request reached it. */
let afterRequest: TlsServer;
/** The same over plain http: there is no handshake to tell the phase by. */
let plainAfterRequest: NetServer;
/** Completes the handshake and answers every request head it gets: what reached it is counted (`reached.counting`). */
let counting: TlsServer;
/** Resets every other connection before its handshake; answers the others once the whole body came (`replayed`). */
let flaky: TlsServer;
/** Request heads each server read. */
const reached = { tls: 0, plain: 0, counting: 0 };
/** The bodies `flaky` received whole, with their type. */
const replayed: string[] = [];
let closedPort = 0;
const sockets = new Set<Socket>();

const portOf = (server: NetServer | TlsServer) => (server.address() as { port: number }).port;
const listening = (server: NetServer | TlsServer) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
/** Calls `cut` once a whole request head came on `socket`. */
const onHead = (socket: Socket, cut: () => void) => {
  let head = "";
  socket.on("data", (chunk: Buffer) => { if (head.includes("\r\n\r\n")) return; head += chunk.toString("latin1"); if (head.includes("\r\n\r\n")) cut(); });
};
const keep = (socket: Socket) => { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); };
const answer = (socket: Socket, text = "ok") => socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${text.length}\r\nconnection: close\r\n\r\n${text}`);

beforeAll(async () => {
  files = (await ensureCertificates(join(tempDir(), "tls"), [HOST])).files;
  ca = await Bun.file(files.caCert).text();
  otherCa = await Bun.file((await ensureCertificates(join(tempDir(), "tls-other"), [HOST])).files.caCert).text();
  const cert = await Bun.file(files.leafCert).text(), key = await Bun.file(files.leafKey).text();
  ok = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key }, fetch: async (request) => new Response(`ok ${await request.text()}`) });
  acceptReset = createServer((socket) => { keep(socket); socket.resetAndDestroy(); });
  helloReset = createServer((socket) => { keep(socket); socket.once("data", () => socket.resetAndDestroy()); });
  afterRequest = createTlsServer({ cert, key }, (socket) => { keep(socket); onHead(socket, () => { reached.tls++; socket.destroy(); }); });
  plainAfterRequest = createServer((socket) => { keep(socket); onHead(socket, () => { reached.plain++; socket.resetAndDestroy(); }); });
  counting = createTlsServer({ cert, key }, (socket) => { keep(socket); onHead(socket, () => { reached.counting++; answer(socket); }); });
  flaky = createTlsServer({ cert, key }, (socket) => {
    keep(socket);
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const text = buffer.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/content-length: *(\d+)/i.exec(text)?.[1] ?? 0);
      if (buffer.length - end - 4 < length) return;
      replayed.push(`${/content-type: *([^\r;]*)/i.exec(text)?.[1]} | ${buffer.subarray(end + 4, end + 4 + length).toString("latin1")}`);
      answer(socket);
    });
  });
  let raw = 0;
  flaky.on("connection", (socket: Socket) => { if (raw++ % 2 === 0) { socket.on("error", () => {}); socket.resetAndDestroy(); } });
  await Promise.all([acceptReset, helloReset, afterRequest, plainAfterRequest, counting, flaky].map(listening));
  const probe = createServer();
  await listening(probe);
  closedPort = portOf(probe);
  await new Promise((resolve) => probe.close(resolve));
});
afterAll(() => {
  void ok.stop(true);
  for (const socket of sockets) socket.destroy();
  for (const server of [acceptReset, helloReset, afterRequest, plainAfterRequest, counting, flaky]) server.close();
});

const target = (port: number, scheme: "https" | "http" = "https", serverName = HOST): PinnedTarget => ({ address: "127.0.0.1", port, scheme, serverName, authority: serverName });
const request = (signal = new AbortController().signal): DialRequest => ({ method: "POST", path: "/sendMessage", headers: new Headers(), body: new TextEncoder().encode("{}"), signal });
/** How the dial failed: its class (a DialFailure's code and `unsent`), or what else it threw. */
async function dialFailure(dial: Promise<Response>): Promise<{ code: string | undefined; unsent: boolean } | string> {
  try { await dial; } catch (error) { return error instanceof DialFailure ? { code: error.code, unsent: error.unsent } : `other: ${String(error)}`; }
  return "answered";
}
/** What Bun's TLS says of a chain it does not trust (this build: a signature failure; a leaf it can't verify elsewhere). */
const TRUST_CODES = ["CERT_SIGNATURE_FAILURE", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT"];

describe("the production dialer says which failures sent nothing", () => {
  test("a refused connection, a reset before the handshake ended: nothing was written", async () => {
    const dialer = pinnedDialer({ ca });
    expect(await dialFailure(dialer.fetch(target(closedPort), request()))).toEqual({ code: "ECONNREFUSED", unsent: true });
    expect(await dialFailure(dialer.fetch(target(portOf(acceptReset)), request()))).toEqual({ code: "ECONNRESET", unsent: true });
    expect(await dialFailure(dialer.fetch(target(portOf(helloReset)), request()))).toEqual({ code: "ECONNRESET", unsent: true });
    // Refused over plain http (a test origin) is as sure.
    expect(await dialFailure(dialer.fetch(target(closedPort, "http"), request()))).toEqual({ code: "ECONNREFUSED", unsent: true });
  });

  test("a reset once the request was read may have sent it, on every connection, answered ones between (each certificate checked anew, no session resumed)", async () => {
    const dialer = pinnedDialer({ ca });
    const before = reached.tls;
    for (let index = 0; index < 3; index++) {
      expect(await (await dialer.fetch(target(portOf(counting)), request())).text()).toBe("ok");
      expect(await dialFailure(dialer.fetch(target(portOf(afterRequest)), request()))).toEqual({ code: "ECONNRESET", unsent: false });
    }
    expect(reached.tls - before).toBe(3);
    // Over plain http there is no handshake to tell by: a reset is never "nothing was written".
    expect(await dialFailure(dialer.fetch(target(portOf(plainAfterRequest), "http"), request()))).toEqual({ code: "ECONNRESET", unsent: false });
    expect(reached.plain).toBe(1);
  });

  test("a name the certificate is not for is refused, and nothing of the request reached the server: unsent", async () => {
    const before = reached.counting;
    expect(await dialFailure(pinnedDialer({ ca }).fetch(target(portOf(counting), "https", "other.example.org"), request()))).toEqual({ code: "ERR_TLS_CERT_ALTNAME_INVALID", unsent: true });
    expect(reached.counting).toBe(before);
    // The positive control: the right name reaches it.
    expect(await (await pinnedDialer({ ca }).fetch(target(portOf(counting)), request())).text()).toBe("ok");
    expect(reached.counting).toBe(before + 1);
  });

  test("a chain it does not trust is refused for trust, and nothing reached the server", async () => {
    const before = reached.counting;
    const untrusted = await dialFailure(pinnedDialer({ ca: otherCa }).fetch(target(portOf(counting)), request()));
    expect(typeof untrusted === "object" && TRUST_CODES.includes(untrusted.code ?? "")).toBe(true);
    expect(untrusted).toMatchObject({ unsent: true });
    expect(reached.counting).toBe(before);
  });

  test("a dial its signal cut short rejects with the signal's own reason", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped");
    const hang = createServer((socket) => { keep(socket); });
    await listening(hang);
    const dial = pinnedDialer({ ca }).fetch(target(portOf(hang)), request(stop.signal));
    setTimeout(() => stop.abort(reason), 50);
    let thrown: unknown;
    try { await dial; } catch (error) { thrown = error; }
    expect(thrown).toBe(reason);
    hang.close();
  });

  test("Bun writes the request only once the certificate check returned (a slow check, timed by a server in another process), and none when it refused", async () => {
    const script = `
      const tls = require("node:tls"); const fs = require("node:fs");
      const server = tls.createServer({ cert: fs.readFileSync(process.env.CERT), key: fs.readFileSync(process.env.KEY) }, (socket) => {
        let head = ""; socket.on("error", () => {});
        socket.on("data", (chunk) => { head += chunk.toString("latin1"); if (head.includes("\\r\\n\\r\\n")) { console.log("HEAD " + Date.now()); socket.end("HTTP/1.1 200 OK\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\nok"); head = ""; } });
      });
      server.listen(0, "127.0.0.1", () => console.log("PORT " + server.address().port));`;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, CERT: files.leafCert, KEY: files.leafKey }, stdout: "pipe", stderr: "ignore" });
    try {
      const reader = child.stdout.getReader();
      let out = "";
      while (!out.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the server process ended before it listened");
        out += new TextDecoder().decode(value);
      }
      const port = Number(/PORT (\d+)/.exec(out)![1]);
      const lines: string[] = [];
      void (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; lines.push(...new TextDecoder().decode(value).split("\n").filter(Boolean)); } })();
      const call = async (name: string) => {
        let returned = 0;
        const hook = (_host: string, cert: PeerCertificate) => {
          const start = Date.now();
          while (Date.now() - start < 300) { /* a slow check */ }
          const verdict = checkServerIdentity(name, cert);
          returned = Date.now();
          return verdict;
        };
        const outcome = await fetch(`https://127.0.0.1:${port}/x`, { method: "POST", body: "{}", keepalive: false, proxy: false, tls: { serverName: name, ca, checkServerIdentity: hook } } as RequestInit)
          .then((response) => response.text(), (error: { code?: string }) => `refused ${error.code}`);
        return { outcome, returned };
      };
      const passed = await call(HOST);
      expect(passed.outcome).toBe("ok");
      expect(passed.returned).toBeGreaterThan(0);
      await Bun.sleep(200);
      expect(lines).toHaveLength(1);
      expect(Number(lines[0]!.split(" ")[1])).toBeGreaterThanOrEqual(passed.returned);
      const refused = await call("other.example.org");
      expect(refused.outcome).toBe("refused ERR_TLS_CERT_ALTNAME_INVALID");
      expect(refused.returned).toBeGreaterThan(0);
      await Bun.sleep(200);
      expect(lines).toHaveLength(1);
    } finally {
      child.kill();
    }
  }, 15_000);

  test("as in production (no ca given: the system's roots, the test CA added by NODE_EXTRA_CA_CERTS): answered, a reset after the write not unsent, a refused name unsent", async () => {
    const dir = tempDir();
    const script = join(dir, "dial.ts");
    writeFileSync(script, `
      import { createServer } from "node:tls";
      import { DialFailure, pinnedDialer } from ${JSON.stringify(join(import.meta.dir, "../../src/infra/outbound.ts"))};
      let mode = "answer"; let heads = 0;
      const server = createServer({ cert: await Bun.file(process.env.CERT!).text(), key: await Bun.file(process.env.KEY!).text() }, (socket) => {
        socket.on("error", () => {}); let head = "";
        socket.on("data", (chunk) => { head += chunk.toString("latin1"); if (!head.includes("\\r\\n\\r\\n")) return; heads++; head = "";
          if (mode === "cut") socket.destroy(); else socket.end("HTTP/1.1 200 OK\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\nok"); });
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = server.address().port;
      const target = (serverName) => ({ address: "127.0.0.1", port, scheme: "https", serverName, authority: serverName });
      const request = () => ({ method: "POST", path: "/x", headers: new Headers(), body: new Uint8Array([1]), signal: new AbortController().signal });
      const dial = async (name) => { try { return await (await pinnedDialer().fetch(target(name), request())).text(); } catch (error) { return error instanceof DialFailure ? { code: error.code, unsent: error.unsent } : String(error); } };
      const answered = await dial(${JSON.stringify(HOST)});
      mode = "cut"; const cut = await dial(${JSON.stringify(HOST)}); const headsAfterCut = heads;
      mode = "answer"; const wrong = await dial("other.example.org");
      console.log(JSON.stringify({ answered, cut, headsAfterCut, wrong, heads }));
      server.close(); process.exit(0);
    `);
    const child = Bun.spawn([process.execPath, script], { cwd: dir, env: { ...process.env, CERT: files.leafCert, KEY: files.leafKey, NODE_EXTRA_CA_CERTS: files.caCert }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(err.trim()).toBe("");
    expect(JSON.parse(out)).toEqual({ answered: "ok", cut: { code: "ECONNRESET", unsent: false }, headsAfterCut: 2, wrong: { code: "ERR_TLS_CERT_ALTNAME_INVALID", unsent: true }, heads: 2 });
  }, 15_000);
});

describe("ctx.net.fetch over the production dialer", () => {
  test("a body (text, bytes, a form with a file) reset before its handshake is sent again whole", async () => {
    const gen = new Generation(1);
    const entry = parseOutboundEntry(HOST, { wildcards: false });
    if ("refused" in entry) throw new Error(entry.refused);
    const ledger: OutboundLedger = { dispatched: 0, refused: 0 };
    const scope: NetScope = {
      label: "Fixture", entries: [entry], alive: () => gen.alive, admit: () => gen.alive, park: (error) => Promise.reject(error), onEnd: (fn) => gen.onFinish(fn),
      offWords: () => "plugin Fixture is turned off", redact: (text) => text, enter: (_what, fn) => fn(), ledger,
    };
    const net = pluginNet(scope, { resolve: async () => [], ownAddresses: () => [], dialer: pinnedDialer({ ca }), origins: new Map([[`${HOST}:443`, { scheme: "https", address: "127.0.0.1", port: portOf(flaky) }]]) });
    const form = new FormData();
    form.append("chat_id", "1");
    form.append("document", new Blob(["file-content"]), "a.txt");
    for (const body of ['{"text":"hi"}', new TextEncoder().encode("bytes-body"), form]) {
      expect(await (await net.fetch(`https://${HOST}/sendDocument`, { method: "POST", body })).text()).toBe("ok");
    }
    expect(ledger).toEqual({ dispatched: 6, refused: 0 });
    expect(replayed).toHaveLength(3);
    expect(replayed[0]).toBe('text/plain | {"text":"hi"}');
    expect(replayed[1]).toEndWith(" | bytes-body");
    expect(replayed[2]).toStartWith("multipart/form-data | ");
    expect(replayed[2]).toContain("file-content");
  });
});

type Step = "unsent" | "ambiguous" | "thrown" | "ok" | "hang" | { after: number; step: "ambiguous" };

/**
 * `ctx.net.fetch` for a plugin declaring `HOST`, over a dialer that plays `steps` in turn (the last one again after);
 * `io` in place of the resolver's parts; `onDial` told each dial (its number) before it plays.
 */
function scripted(steps: Step[], options: { end?: { atDial: number }; resolve?: Resolve; ownAddresses?: () => string[]; resolveTimeoutMs?: number; onDial?: (nth: number) => void; admit?: () => boolean; drainAt?: number } = {}) {
  const gen = new Generation(1);
  const ledger: OutboundLedger = { dispatched: 0, refused: 0 };
  const entry = parseOutboundEntry(HOST, { wildcards: false });
  if ("refused" in entry) throw new Error(entry.refused);
  const bodies: string[] = [];
  const addresses: string[] = [];
  let dials = 0;
  const dialer: OutboundDialer = {
    async fetch(pinned, dialed) {
      const step = steps[Math.min(dials, steps.length - 1)]!;
      dials++;
      addresses.push(pinned.address);
      options.onDial?.(dials);
      if (options.end?.atDial === dials) gen.end();
      // Its generation ends here (step 1) and drains: the host admits a call that entered before (`admit`).
      if (options.drainAt === dials) gen.endDraining(Date.now());
      const body = dialed.body instanceof Uint8Array ? new TextDecoder().decode(dialed.body) : dialed.body ? "(stream)" : "";
      bodies.push(body);
      if (typeof step === "object") { await Bun.sleep(step.after); throw new DialFailure("ECONNRESET", false); }
      if (step === "unsent") throw new DialFailure("ECONNRESET", true);
      if (step === "ambiguous") throw new DialFailure("ECONNRESET", false);
      if (step === "thrown") throw Object.assign(new Error("closed"), { code: "ECONNRESET" });
      if (step === "hang") return new Promise<Response>((_resolve, reject) => dialed.signal.addEventListener("abort", () => reject(dialed.signal.reason), { once: true }));
      return new Response(`answered ${body}`);
    },
    socket() { throw new Error("no sockets here"); },
  };
  const scope: NetScope = {
    label: "Fixture", entries: [entry], alive: () => gen.alive, admit: () => (options.admit ? options.admit() : gen.alive), park: (error) => Promise.reject(error), onEnd: (fn) => gen.onFinish(fn),
    offWords: () => "plugin Fixture is turned off", redact: (text) => text, enter: (_what, fn) => fn(), ledger,
  };
  const net = pluginNet(scope, {
    resolve: options.resolve ?? (async () => [PUBLIC]), ownAddresses: options.ownAddresses ?? (() => []), dialer, origins: new Map(),
    ...(options.resolveTimeoutMs === undefined ? {} : { resolveTimeoutMs: options.resolveTimeoutMs }),
  });
  return { fetch: (init: PluginFetchInit = {}, url = `https://${HOST}/call`) => net.fetch(url, init), dials: () => dials, bodies, addresses, ledger };
}

/** What a rejected promise carries: its message, and whether it says it went nowhere (`unsent`, an own property). */
async function failed(promise: Promise<unknown>): Promise<{ message: string; unsent: unknown }> {
  try { await promise; } catch (error) { return { message: (error as Error).message, unsent: Object.hasOwn(error as object, "unsent") ? (error as { unsent: unknown }).unsent : "none" }; }
  throw new Error("it did not fail");
}

describe("ctx.net.fetch tries a request again once, when that can do no harm", () => {
  test("a POST whose connection failed before anything was written: dialed again once, its body whole, the retry's answer given", async () => {
    const net = scripted(["unsent", "ok"]);
    const response = await net.fetch({ method: "POST", body: '{"text":"hi"}' });
    expect(await response.text()).toBe('answered {"text":"hi"}');
    expect(net.dials()).toBe(2);
    expect(net.bodies).toEqual(['{"text":"hi"}', '{"text":"hi"}']);
    expect(net.ledger).toEqual({ dispatched: 2, refused: 0 });
  });

  test("a POST whose connection failed after it may have gone out is never dialed again; its failure does not say unsent", async () => {
    for (const step of ["ambiguous", "thrown"] as const) {
      const net = scripted([step, "ok"]);
      expect(await failed(net.fetch({ method: "POST", body: "{}" }))).toEqual({ message: "plugin Fixture could not reach api.example.org (ECONNRESET)", unsent: "none" });
      expect(net.dials()).toBe(1);
    }
  });

  test("its options are read when it starts: the same object made idempotent for the next request right after changes nothing of this one", async () => {
    const net = scripted(["ambiguous", "ok"]);
    const stop = new AbortController();
    stop.abort();
    const init: PluginFetchInit = { method: "POST", body: "write", idempotent: false };
    const pending = net.fetch(init);
    Object.assign(init, { method: "GET", body: null, idempotent: true, signal: stop.signal });
    expect((await failed(pending)).message).toBe("plugin Fixture could not reach api.example.org (ECONNRESET)");
    expect(net.dials()).toBe(1);
    expect(net.bodies).toEqual(["write"]);
  });

  test("an idempotent request is dialed again after any failure before an answer; never a third time", async () => {
    const once = scripted(["ambiguous", "ok"]);
    expect(await (await once.fetch({ method: "POST", body: "{}", idempotent: true })).text()).toBe("answered {}");
    expect(once.dials()).toBe(2);
    const always = scripted(["thrown"]);
    expect((await failed(always.fetch({ idempotent: true }))).message).toBe("plugin Fixture could not reach api.example.org (ECONNRESET)");
    expect(always.dials()).toBe(2);
  });

  test("one reset with less than half its time left (a long poll reset well into its wait) is not tried again: it fails at once", async () => {
    const late = scripted([{ after: 600, step: "ambiguous" }, "ok"]);
    const started = performance.now();
    expect((await failed(late.fetch({ idempotent: true, timeoutMs: 1_000 }))).message).toBe("plugin Fixture could not reach api.example.org (ECONNRESET)");
    expect(performance.now() - started).toBeLessThan(900);
    expect(late.dials()).toBe(1);
    // Reset early in its time: tried again.
    const early = scripted([{ after: 100, step: "ambiguous" }, "ok"]);
    expect(await (await early.fetch({ idempotent: true, timeoutMs: 1_000 })).text()).toBe("answered ");
    expect(early.dials()).toBe(2);
  });

  test("one that went nowhere twice is not dialed a third time, and says unsent; so does a refusal, never dialed", async () => {
    const net = scripted(["unsent"]);
    expect(await failed(net.fetch({ method: "POST", body: "{}" }))).toEqual({ message: "plugin Fixture could not reach api.example.org (ECONNRESET)", unsent: true });
    expect(net.dials()).toBe(2);
    // Went nowhere, then may have reached it: not unsent.
    const mixed = scripted(["unsent", "ambiguous"]);
    expect((await failed(mixed.fetch({ idempotent: true }))).unsent).toBe("none");
    const refused = scripted(["ok"]);
    expect(await failed(refused.fetch({}, "https://undeclared.example.org/call"))).toEqual({ message: "plugin Fixture may not reach undeclared.example.org: it is not among the hosts its manifest declares", unsent: true });
    expect(refused.dials()).toBe(0);
  });

  test("a stream body is sent once: never dialed again, even when nothing of it was written", async () => {
    const net = scripted(["unsent", "ok"]);
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{}")); controller.close(); } });
    expect((await failed(net.fetch({ method: "POST", body, idempotent: true }))).message).toBe("plugin Fixture could not reach api.example.org (ECONNRESET)");
    expect(net.dials()).toBe(1);
  });

  test("the retry runs within the exchange's time, and the generation's end stops it before it is dialed", async () => {
    // Its jitter (up to NET_RETRY_JITTER_MS) well within half the time, so the retry is dialed and runs out of time.
    const slow = scripted(["unsent", "hang"]);
    expect((await failed(slow.fetch({ timeoutMs: 1_000 }))).message).toBe("plugin Fixture could not reach api.example.org: the request took longer than 1 s");
    expect(slow.dials()).toBe(2);
    const ended = scripted(["unsent", "ok"], { end: { atDial: 1 } });
    const off = await failed(ended.fetch({ method: "POST", body: "{}" }));
    expect(off.message).toBe("plugin Fixture is turned off");
    expect(ended.dials()).toBe(1);
  });

  test("a retry whose lookup took it past half its time is not dialed: the first failure is told as it was, unsent", async () => {
    let resolves = 0;
    const net = scripted(["unsent", "ok"], { resolve: async () => { if (++resolves === 2) await Bun.sleep(600); return [PUBLIC]; } });
    expect(await failed(net.fetch({ method: "POST", body: "{}", timeoutMs: 1_000 }))).toEqual({ message: "plugin Fixture could not reach api.example.org (ECONNRESET)", unsent: true });
    expect(resolves).toBe(2);
    expect(net.dials()).toBe(1);
  });

  test("a retry whose time ran out while the event loop was busy (its timer not fired yet) is not dialed", async () => {
    let resolves = 0;
    const net = scripted(["unsent", "ok"], {
      // The retry's lookup holds the event loop past the deadline: the timer can't fire before the dial would.
      resolve: async () => { if (++resolves === 2) { const start = performance.now(); while (performance.now() - start < 450) { /* busy */ } } return [PUBLIC]; },
    });
    expect((await failed(net.fetch({ method: "POST", body: "{}", timeoutMs: 400 }))).message).toBe("plugin Fixture could not reach api.example.org: the request took longer than 0.4 s");
    expect(resolves).toBe(2);
    expect(net.dials()).toBe(1);
  });

  test("the plugin's own cancellation is its own: never retried, its reason never marked", async () => {
    const stop = new AbortController();
    const reason = new HouseholdError("cancelled by the plugin");
    const net = scripted(["hang"]);
    const pending = net.fetch({ signal: stop.signal, idempotent: true });
    setTimeout(() => stop.abort(reason), 30);
    let thrown: unknown;
    try { await pending; } catch (error) { thrown = error; }
    expect(thrown).toBe(reason);
    expect(Object.hasOwn(reason, "unsent")).toBe(false);
    expect(net.dials()).toBe(1);
  });
});

describe("its options are read as properties, once", () => {
  /** `ctx.net.fetch` for a plugin declaring two hosts: the first redirects to the second; each dial's host and headers. */
  function redirecting() {
    const gen = new Generation(1);
    const entries = [HOST, "files.example.org"].map((host) => { const entry = parseOutboundEntry(host, { wildcards: false }); if ("refused" in entry) throw new Error(entry.refused); return entry; });
    const dials: { host: string; demo: boolean }[] = [];
    const dialer: OutboundDialer = {
      async fetch(pinned, dialed) {
        dials.push({ host: pinned.serverName, demo: dialed.headers.has("x-demo") });
        return pinned.serverName === HOST ? new Response(null, { status: 302, headers: { location: "https://files.example.org/" } }) : new Response("there");
      },
      socket() { throw new Error("no sockets here"); },
    };
    const scope: NetScope = {
      label: "Fixture", entries, alive: () => gen.alive, admit: () => gen.alive, park: (error) => Promise.reject(error), onEnd: (fn) => gen.onFinish(fn),
      offWords: () => "plugin Fixture is turned off", redact: (text) => text, enter: (_what, fn) => fn(), ledger: { dispatched: 0, refused: 0 },
    };
    return { net: pluginNet(scope, { resolve: async () => [PUBLIC], ownAddresses: () => [], dialer, origins: new Map() }), dials };
  }

  test("a credential header declared by a getter is never sent to another origin, though named to keep there", async () => {
    class Options {
      get credentialHeaders() { return ["x-demo"]; }
      // Its own field: what a copy of own fields keeps, so only the declaration read as a property holds the header back.
      keepHeaders = ["x-demo"];
      headers = { "x-demo": "fixture" };
      follow = 1;
    }
    /** Both through a getter: kept from following only by the declaration, read as a property too. */
    class Getters {
      get credentialHeaders() { return ["x-demo"]; }
      get keepHeaders() { return ["x-demo"]; }
      get headers() { return { "x-demo": "fixture" }; }
      get follow() { return 1; }
    }
    for (const options of [new Options(), new Getters()]) {
      const { net, dials } = redirecting();
      expect(await (await net.fetch(`https://${HOST}/`, options)).text()).toBe("there");
      expect(dials).toEqual([{ host: HOST, demo: true }, { host: "files.example.org", demo: false }]);
    }
  });

  test("a signal given by a getter, aborted already: the caller's reason, nothing dialed", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped before it started");
    stop.abort(reason);
    class Write { method = "POST"; body = "abc"; get signal() { return stop.signal; } }
    const { net, dials } = redirecting();
    let thrown: unknown;
    try { await net.fetch(`https://${HOST}/`, new Write()); } catch (error) { thrown = error; }
    expect(thrown).toBe(reason);
    expect(dials).toEqual([]);
  });
});

describe("a retry is checked again as the first try was", () => {
  test("its address became one of this machine's own since: refused, never dialed again", async () => {
    let own: string[] = [];
    const net = scripted(["unsent", "ok"], { ownAddresses: () => own, onDial: () => { own = [PUBLIC]; } });
    expect(await failed(net.fetch({ method: "POST", body: "{}" }))).toEqual({ message: "plugin Fixture may not reach api.example.org: it resolves to an address that is not public", unsent: true });
    expect(net.dials()).toBe(1);
    expect(net.ledger).toEqual({ dispatched: 1, refused: 1 });
  });

  test("its name resolves to a private address now: refused, never dialed again", async () => {
    let resolves = 0;
    const net = scripted(["ambiguous", "ok"], { resolve: async () => (++resolves === 1 ? [PUBLIC] : ["10.0.0.7"]) });
    expect(await failed(net.fetch({ idempotent: true }))).toEqual({ message: "plugin Fixture may not reach api.example.org: it resolves to an address that is not public", unsent: "none" });
    expect(net.dials()).toBe(1);
    expect(net.addresses).toEqual([PUBLIC]);
  });

  test("admission closed meanwhile (its plugin draining to its end): the retry is not even looked up again", async () => {
    let admitting = true;
    let resolves = 0;
    const net = scripted(["unsent", "ok"], { admit: () => admitting, onDial: () => { admitting = false; }, resolve: async () => { resolves++; return [PUBLIC]; } });
    expect((await failed(net.fetch({ method: "POST", body: "{}" }))).message).toBe("plugin Fixture is turned off");
    expect(resolves).toBe(1);
    expect(net.dials()).toBe(1);
  });

  test("a call admitted before its plugin's end, still draining, is retried through the drain, as the host still admits it", async () => {
    const net = scripted(["unsent", "ok"], { drainAt: 1, admit: () => true });
    expect(await (await net.fetch({ method: "POST", body: "{}" })).text()).toBe("answered {}");
    expect(net.dials()).toBe(2);
    expect(net.ledger).toEqual({ dispatched: 2, refused: 0 });
  });

  test("its second lookup gets no answer in time: it fails as a name that does not resolve, never dialed again", async () => {
    let resolves = 0;
    const net = scripted(["unsent", "ok"], { resolveTimeoutMs: 100, resolve: (async () => (++resolves === 1 ? [PUBLIC] : new Promise<string[]>(() => {}))) });
    expect(await failed(net.fetch({ method: "POST", body: "{}" }))).toEqual({ message: "plugin Fixture could not reach api.example.org: its name does not resolve", unsent: true });
    expect(resolves).toBe(2);
    expect(net.dials()).toBe(1);
  });
});
