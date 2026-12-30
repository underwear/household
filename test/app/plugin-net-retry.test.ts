import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { join } from "node:path";
import type { Server } from "bun";

import { parseOutboundEntry } from "../../src/core/outbound";
import type { PluginFetchInit } from "../../src/core/plugin";
import { HouseholdError } from "../../src/core/errors";
import { Generation } from "../../src/app/plugin-host";
import { pluginNet, type NetScope, type OutboundLedger } from "../../src/app/plugin-net";
import { ensureCertificates } from "../../src/infra/certificates";
import { DialFailure, pinnedDialer, type DialRequest, type OutboundDialer, type PinnedTarget } from "../../src/infra/outbound";
import { tempDir } from "../helpers";

/*
 * A connection that fails before any byte of its request was written is dialed again once; so is one of a request its
 * plugin calls idempotent that failed before any answer. Two parts: the production dialer, against real servers on this
 * machine, says which failures sent nothing (`DialFailure.unsent`); `ctx.net.fetch`, over a scripted dialer (no
 * network), retries exactly those, once, and marks a failure that went nowhere `unsent`.
 */

const HOST = "api.example.org";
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
/** Requests `afterRequest` and `plainAfterRequest` read before they cut the connection. */
const reached = { tls: 0, plain: 0 };
let closedPort = 0;
const sockets = new Set<Socket>();

const portOf = (server: NetServer | TlsServer) => (server.address() as { port: number }).port;
const listening = (server: NetServer | TlsServer) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
/** Calls `cut` once a whole request head came on `socket`. */
const onHead = (socket: Socket, cut: () => void) => {
  let head = "";
  socket.on("data", (chunk: Buffer) => { head += chunk.toString("latin1"); if (head.includes("\r\n\r\n")) cut(); });
};

beforeAll(async () => {
  const { files } = await ensureCertificates(join(tempDir(), "tls"), [HOST]);
  ca = await Bun.file(files.caCert).text();
  otherCa = await Bun.file((await ensureCertificates(join(tempDir(), "tls-other"), [HOST])).files.caCert).text();
  const cert = await Bun.file(files.leafCert).text(), key = await Bun.file(files.leafKey).text();
  ok = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key }, fetch: async (request) => new Response(`ok ${await request.text()}`) });
  const keep = (socket: Socket) => { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); };
  acceptReset = createServer((socket) => { keep(socket); socket.resetAndDestroy(); });
  helloReset = createServer((socket) => { keep(socket); socket.once("data", () => socket.resetAndDestroy()); });
  afterRequest = createTlsServer({ cert, key }, (socket) => { keep(socket); onHead(socket, () => { reached.tls++; socket.destroy(); }); });
  plainAfterRequest = createServer((socket) => { keep(socket); onHead(socket, () => { reached.plain++; socket.resetAndDestroy(); }); });
  await Promise.all([acceptReset, helloReset, afterRequest, plainAfterRequest].map(listening));
  const probe = createServer();
  await listening(probe);
  closedPort = portOf(probe);
  await new Promise((resolve) => probe.close(resolve));
});
afterAll(() => {
  void ok.stop(true);
  for (const socket of sockets) socket.destroy();
  for (const server of [acceptReset, helloReset, afterRequest, plainAfterRequest]) server.close();
});

const target = (port: number, scheme: "https" | "http" = "https", serverName = HOST): PinnedTarget => ({ address: "127.0.0.1", port, scheme, serverName, authority: serverName });
const request = (signal = new AbortController().signal): DialRequest => ({ method: "POST", path: "/sendMessage", headers: new Headers(), body: new TextEncoder().encode("{}"), signal });
/** How the dial failed: its class (a DialFailure's code and `unsent`), or what else it threw. */
async function dialFailure(dial: Promise<Response>): Promise<{ code: string | undefined; unsent: boolean } | string> {
  try { await dial; } catch (error) { return error instanceof DialFailure ? { code: error.code, unsent: error.unsent } : `other: ${String(error)}`; }
  return "answered";
}

describe("the production dialer says which failures sent nothing", () => {
  test("a refused connection, a reset before the handshake ended: nothing was written", async () => {
    const dialer = pinnedDialer({ ca });
    expect(await dialFailure(dialer.fetch(target(closedPort), request()))).toEqual({ code: "ECONNREFUSED", unsent: true });
    expect(await dialFailure(dialer.fetch(target(portOf(acceptReset)), request()))).toEqual({ code: "ECONNRESET", unsent: true });
    expect(await dialFailure(dialer.fetch(target(portOf(helloReset)), request()))).toEqual({ code: "ECONNRESET", unsent: true });
    // Refused over plain http (a test origin) is as sure.
    expect(await dialFailure(dialer.fetch(target(closedPort, "http"), request()))).toEqual({ code: "ECONNREFUSED", unsent: true });
  });

  test("a reset once the request was read may have sent it, on every connection (each certificate checked anew, no session resumed)", async () => {
    const dialer = pinnedDialer({ ca });
    const before = reached.tls;
    for (let index = 0; index < 3; index++) expect(await dialFailure(dialer.fetch(target(portOf(afterRequest)), request()))).toEqual({ code: "ECONNRESET", unsent: false });
    expect(reached.tls - before).toBe(3);
    // Over plain http there is no handshake to tell by: a reset is never "nothing was written".
    expect(await dialFailure(dialer.fetch(target(portOf(plainAfterRequest), "http"), request()))).toEqual({ code: "ECONNRESET", unsent: false });
    expect(reached.plain).toBe(1);
  });

  test("the certificate is still checked against the name and the chain: the check that tells the phase weakens neither", async () => {
    const dialer = pinnedDialer({ ca });
    expect(await dialFailure(dialer.fetch(target(ok.port!, "https", "other.example.org"), request()))).toEqual({ code: "ERR_TLS_CERT_ALTNAME_INVALID", unsent: false });
    const untrusted = await dialFailure(pinnedDialer({ ca: otherCa }).fetch(target(ok.port!), request()));
    expect(typeof untrusted === "object" && untrusted.code !== undefined && untrusted.code !== "ECONNRESET").toBe(true);
    const answered = await dialer.fetch(target(ok.port!), request());
    expect(await answered.text()).toBe("ok {}");
  });

  test("a dial its signal cut short rejects with the signal's reason, no DialFailure", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped");
    const hang = createServer((socket) => { sockets.add(socket); socket.on("error", () => {}); });
    await listening(hang);
    const dial = pinnedDialer({ ca }).fetch(target(portOf(hang)), request(stop.signal));
    setTimeout(() => stop.abort(reason), 50);
    expect(await dialFailure(dial)).toStartWith("other: ");
    hang.close();
  });
});

type Step = "unsent" | "ambiguous" | "thrown" | "ok" | "hang";

/** `ctx.net.fetch` for a plugin declaring `HOST`, over a dialer that plays `steps` in turn (the last one again after). */
function scripted(steps: Step[], end?: { atDial: number }) {
  const gen = new Generation(1);
  const ledger: OutboundLedger = { dispatched: 0, refused: 0 };
  const entry = parseOutboundEntry(HOST, { wildcards: false });
  if ("refused" in entry) throw new Error(entry.refused);
  const bodies: string[] = [];
  let dials = 0;
  const dialer: OutboundDialer = {
    async fetch(_target, dialed) {
      const step = steps[Math.min(dials, steps.length - 1)]!;
      dials++;
      if (end?.atDial === dials) gen.end();
      const body = dialed.body instanceof Uint8Array ? new TextDecoder().decode(dialed.body) : dialed.body ? "(stream)" : "";
      bodies.push(body);
      if (step === "unsent") throw new DialFailure("ECONNRESET", true);
      if (step === "ambiguous") throw new DialFailure("ECONNRESET", false);
      if (step === "thrown") throw Object.assign(new Error("closed"), { code: "ECONNRESET" });
      if (step === "hang") return new Promise<Response>((_resolve, reject) => dialed.signal.addEventListener("abort", () => reject(dialed.signal.reason), { once: true }));
      return new Response(`answered ${body}`);
    },
    socket() { throw new Error("no sockets here"); },
  };
  const scope: NetScope = {
    label: "Fixture", entries: [entry], alive: () => gen.alive, admit: () => gen.alive, park: (error) => Promise.reject(error), onEnd: (fn) => gen.onFinish(fn),
    offWords: () => "plugin Fixture is turned off", redact: (text) => text, enter: (_what, fn) => fn(), ledger,
  };
  const net = pluginNet(scope, { resolve: async () => ["93.184.215.14"], ownAddresses: () => [], dialer, origins: new Map() });
  return { fetch: (init: PluginFetchInit = {}, url = `https://${HOST}/call`) => net.fetch(url, init), dials: () => dials, bodies, ledger };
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

  test("an idempotent request is dialed again after any failure before an answer; never a third time", async () => {
    const once = scripted(["ambiguous", "ok"]);
    expect(await (await once.fetch({ method: "POST", body: "{}", idempotent: true })).text()).toBe("answered {}");
    expect(once.dials()).toBe(2);
    const always = scripted(["thrown"]);
    expect((await failed(always.fetch({ idempotent: true }))).message).toBe("plugin Fixture could not reach api.example.org (ECONNRESET)");
    expect(always.dials()).toBe(2);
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
    const slow = scripted(["unsent", "hang"]);
    expect((await failed(slow.fetch({ timeoutMs: 400 }))).message).toBe("plugin Fixture could not reach api.example.org: the request took longer than 0.4 s");
    expect(slow.dials()).toBe(2);
    const ended = scripted(["unsent", "ok"], { atDial: 1 });
    const off = await failed(ended.fetch({ method: "POST", body: "{}" }));
    expect(off.message).toBe("plugin Fixture is turned off");
    expect(ended.dials()).toBe(1);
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
