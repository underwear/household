import { HouseholdError } from "../core/errors";
import { hostKey, urlDestination, type Screen } from "../core/owner-destinations";
import type { PluginFetchInit } from "../core/plugin";
import type { DialRequest, OutboundDialer, PinnedTarget } from "../infra/outbound";
import { fetchBounds } from "./plugin-net";

/*
 * A request to an owner destination (p5-design.md §3.6, `ctx.net.fetchOwned`, and core's own inbox sources): only to
 * an origin the owner typed (its scheme, host and port), screened by the class fixed when the owner saved it (or, for a
 * "Test connection" of an unsaved draft, classified for that call alone), and connected to at the address screened:
 * nothing resolves the name again. No redirect is followed (a 3xx is given back), no proxy is read (`HTTP(S)_PROXY`),
 * no connection is kept. An error names the host, never the path or the query.
 */

/** An owner destination a request may go to: the origin the owner typed, and where a request to it may connect now. */
export interface OwnedTarget {
  scheme: "http:" | "https:";
  host: string;
  port: number;
  /** `OwnerDestinations.screen` (a saved destination's class) or `screenDraft` (a test's). */
  screen(): Promise<Screen>;
}

/** What a request did, for a plugin's ledger (P4 §2.2 step 8): dispatched once every rule passed, or refused by one. */
export interface OwnedLedger {
  dispatched(): void;
  refused(): void;
}

/** A request refused by a rule before anything was dialed (as against a connection that failed): its words name the host. */
export class OwnedRefused extends HouseholdError {}

/**
 * How a plugin's `ctx.net.fetchOwned` rejects (P5.6): Household refused the address (`refused: true`, the owner's words,
 * naming its host: unavailable, moved since its save, not an address of the plugin's inboxes), or the request failed
 * (the connection, the time). Both name the host, which bots never get: what a source's check tells them of either is
 * core's (`HouseInboxes`), never these words.
 */
export class OwnedRequestError extends HouseholdError {
  /** `words`: the owner's, without the plugin's name in front (what an inbox's page shows). */
  constructor(message: string, readonly refused: boolean, readonly words = message) { super(message); }
}

/** Headers about the connection rather than the request: never the caller's to set. */
const HOP_HEADERS = ["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"];
const METHOD = /^[A-Za-z]{1,20}$/;
const NEVER_SENT = new Set(["CONNECT", "TRACE", "TRACK"]);
/** Statuses whose response has no body. */
const NULL_BODY = new Set([101, 204, 205, 304]);

/** A host as a `host` header and a URL hold it: an IPv6 literal bracketed. */
const bracketed = (host: string) => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

/**
 * `input` requested of one of `targets`, screened and pinned. `redact`: what an error's words go through (the plugin
 * host's redaction of every secret Household knows); its words name the host alone.
 */
export async function ownedFetch(dialer: OutboundDialer, targets: readonly OwnedTarget[], input: string | URL, init: PluginFetchInit = {}, ledger?: OwnedLedger): Promise<Response> {
  const refuse = (words: string): never => { ledger?.refused(); throw new OwnedRefused(words); };
  const text = typeof input === "string" ? input : input instanceof URL ? input.href : refuse("may reach a URL only (a string or a URL)");
  let url: URL;
  try { url = new URL(text); } catch { return refuse("that is not a URL"); }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (url.protocol !== "http:" && url.protocol !== "https:") return refuse(`${host || "that address"} is reached over http or https only`);
  if (url.username || url.password) return refuse(`a URL of ${host} may not carry a user or a password`);
  // One meaning per host: a non-plain IPv4 spelling (`127.1`, `0x7f.1`) is refused here as the owner's save refuses it.
  const destination = urlDestination(text);
  if (!destination || "refused" in destination) return refuse(`${host}: ${destination && "refused" in destination ? destination.refused : "not an address"}`);
  const target = targets.find((each) => each.scheme === url.protocol && each.port === destination.port && hostKey(each.host) === hostKey(destination.host));
  if (!target) return refuse(`may not reach ${host}${url.port ? `:${url.port}` : ""}: it is not an address entered for an inbox it reads`);
  const { timeoutMs, maxBytes } = fetchBounds(init);
  // One deadline from the start: screening (the name's lookup), the dial and the body all within it, and the caller's
  // abort cuts any of them short, a lookup under way included (its answer is then not waited for).
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort();
  init.signal?.addEventListener("abort", onAbort, { once: true });
  const done = () => { clearTimeout(timer); init.signal?.removeEventListener("abort", onAbort); };
  if (init.signal?.aborted) { done(); throw init.signal.reason; }
  const tooLong = (where: string) => new HouseholdError(`could not reach ${where}: the request took longer than ${timeoutMs / 1000} s`);
  try {
    const method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
    if (!METHOD.test(method) || NEVER_SENT.has(method)) return refuse(`may not send a ${method.slice(0, 20)} request`);
    let headers: Headers;
    try { headers = new Headers(init.headers); } catch { return refuse("gave headers that are no headers"); }
    for (const name of HOP_HEADERS) headers.delete(name);
    let body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null = null;
    if (init.body !== undefined && init.body !== null) {
      if (method === "GET" || method === "HEAD") return refuse("may not send a body with a GET or HEAD request");
      if (init.body instanceof ReadableStream) body = init.body;
      else {
        const probe = new Request("https://body.invalid/", { method: "POST", body: init.body });
        const type = probe.headers.get("content-type") ?? (typeof init.body === "string" ? "text/plain;charset=UTF-8" : null);
        if (type && !headers.has("content-type")) headers.set("content-type", type);
        body = new Uint8Array(await probe.arrayBuffer());
      }
    }
    const authority = `${bracketed(host)}${url.port ? `:${url.port}` : ""}`;
    const screened = await cutShort(target.screen(), controller.signal);
    if (screened === CUT) {
      if (init.signal?.aborted) throw init.signal.reason;
      throw tooLong(authority);
    }
    // A name that did not resolve just now is the source's failure (a request that could not be made), not a refusal.
    if ("refused" in screened && screened.transient) { ledger?.refused(); throw new HouseholdError(`could not reach ${authority}: its name does not resolve now`); }
    if ("refused" in screened) return refuse(screened.refused.includes(host) ? screened.refused : `${host}: ${screened.refused}`);
    const pinned: PinnedTarget = { address: screened.address, port: destination.port, scheme: url.protocol === "https:" ? "https" : "http", serverName: host, authority };
    const request: DialRequest = { method, path: `${url.pathname}${url.search}`, headers, body, signal: controller.signal };
    // Stopped while its address was screened (its caller's signal, its deadline): never dispatched, never dialed.
    if (controller.signal.aborted) {
      if (init.signal?.aborted) throw init.signal.reason;
      throw tooLong(authority);
    }
    ledger?.dispatched();
    let response: Response;
    try {
      response = await dialer.fetch(pinned, request);
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason;
      if (timedOut) throw tooLong(authority);
      const code = (error as { code?: unknown } | null)?.code;
      throw new HouseholdError(`could not reach ${authority}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : ""}`);
    }
    return bounded(response, maxBytes, authority, done, controller, () => (init.signal?.aborted ? init.signal.reason : tooLong(authority)));
  } catch (error) {
    done();
    throw error;
  }
}

const CUT = Symbol("cut");
/** `promise`, or `CUT` as soon as `signal` aborts (what it would give is then not waited for). */
function cutShort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof CUT> {
  if (signal.aborted) { promise.catch(() => {}); return Promise.resolve(CUT); }
  return new Promise((resolve, reject) => {
    const cut = () => resolve(CUT);
    signal.addEventListener("abort", cut, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", cut); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", cut); reject(error); });
  });
}

/** The response with its body read through a bound: past `maxBytes` (decompressed) it fails, naming the host alone. */
function bounded(response: Response, maxBytes: number, authority: string, done: () => void, controller: AbortController, stopped: () => unknown): Response {
  const init = { status: response.status, statusText: response.statusText, headers: response.headers };
  const source = response.body;
  if (!source || NULL_BODY.has(response.status)) {
    void source?.cancel().catch(() => {});
    done();
    return new Response(null, init);
  }
  const reader = source.getReader();
  let read = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(sink) {
      try {
        // Within the deadline whatever the transport does: a body that ignores the abort is cancelled at it.
        const next = await cutShort(reader.read(), controller.signal);
        if (next === CUT) { done(); void reader.cancel().catch(() => {}); sink.error(stopped()); return; }
        const { done: finished, value } = next;
        if (finished) { done(); sink.close(); return; }
        read += value.byteLength;
        if (read > maxBytes) {
          done();
          controller.abort();
          void reader.cancel().catch(() => {});
          sink.error(new HouseholdError(`could not read ${authority}: its answer is larger than ${maxBytes} bytes`));
          return;
        }
        sink.enqueue(value);
      } catch {
        done();
        sink.error(new HouseholdError(`could not read ${authority}`));
      }
    },
    cancel(reason) {
      done();
      controller.abort();
      return reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(stream, init);
}
