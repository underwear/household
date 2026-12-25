import { HouseholdError } from "../core/errors";
import { dropBodyHeaders, isRedirectStatus, outboundCovers, outboundTarget, redirectedMethod, stripCredentials, type OutboundEntry, type OutboundOrigin, type OutboundRefusal, type OutboundTarget } from "../core/outbound";
import { NET_FOLLOW_MAX, NET_TIMEOUT_MAX_MS, NET_TIMEOUT_MS, type PluginFetchInit, type PluginSocket } from "../core/plugin";
import type { DialRequest, OutboundDialer, PinnedTarget } from "../infra/outbound";
import { screenHost, type Resolve } from "../infra/public-resolve";

/*
 * `ctx.net.fetch` and `ctx.net.socket` (grant `outbound`, p4-design.md §2.2): a plugin's own traffic to the hosts its
 * manifest declares. At every request and every redirect hop, before anything is dialed: the URL canonical (https or wss
 * only, no user), its host and port declared, the name resolved once and every address public (`screenHost`, the
 * network grants' screening, with no local-network exception), and the connection made to the screened address
 * (infra/outbound.ts). Errors name the host, never the path or the query, which may carry a token. Everything open
 * (a response's body, a socket) closes when the activation's generation ends; nothing starts after.
 *
 * The test seam is the resolver and the dialer (`OutboundIO`), below every rule here. `HOUSEHOLD_OUTBOUND_ORIGINS`
 * (`origins`) sends a named host to a local test server: for that host alone the address is not screened and the
 * connection may be plain http; matching, redirects, errors and the ledger hold as ever.
 */

/** What `ctx.net` connects with: the resolver, this machine's addresses, the dialer, and the overrides. */
export interface OutboundIO {
  resolve: Resolve;
  ownAddresses: () => string[];
  dialer: OutboundDialer;
  origins: ReadonlyMap<string, OutboundOrigin>;
  /** How long resolving a name may take (`screenHost`'s 10 s unless given). */
  resolveTimeoutMs?: number;
}

/**
 * What a plugin's `ctx.net` did: requests dispatched (the dialer called after every rule passed: one that then failed
 * to connect counts, so an outcome is never wrongly "not sent") and requests refused by a rule.
 */
export interface OutboundLedger {
  dispatched: number;
  refused: number;
}

/** One activation of a plugin, as its `ctx.net` is bound to it. */
export interface NetScope {
  label: string;
  entries: readonly OutboundEntry[];
  alive(): boolean;
  onEnd(fn: () => void): void;
  /** What a call after the end is told. */
  offWords(): string;
  /** Text as the owner and the log may see it: every secret Household knows taken out. */
  redact(text: string): string;
  /** Runs a listener of the plugin's (a socket's) as its code: refused after the end, its failure its own and caught. */
  enter(what: string, fn: () => void): void;
  ledger: OutboundLedger;
}

/** The most messages a socket keeps for a message listener not set yet. */
const SOCKET_QUEUE_MAX = 256;
/** A method as a request line has it; the ones that tunnel or echo are never sent. */
const METHOD = /^[A-Za-z]{1,20}$/;
const NEVER_SENT = new Set(["CONNECT", "TRACE", "TRACK"]);
/** A subprotocol's name: an HTTP token. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}$/;
/** Headers about the connection rather than the request: never the plugin's to set. */
const HOP_HEADERS = ["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"];
/** Statuses whose response has no body (`new Response` refuses one). */
const NULL_BODY = new Set([101, 204, 205, 304]);

const bounded = (value: unknown, min: number, max: number, missing: number) => (typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), min), max) : missing);

/** `ctx.net.fetch` and `ctx.net.socket` for one activation. */
export function pluginNet(scope: NetScope, io: OutboundIO): { fetch(url: string | URL, init?: PluginFetchInit): Promise<Response>; socket(url: string | URL, protocols?: string[]): Promise<PluginSocket> } {
  /** What closes each request and socket still open: all of them at the generation's end. */
  const open = new Set<() => void>();
  scope.onEnd(() => { for (const close of [...open]) close(); open.clear(); });

  const words = (text: string) => {
    try { return scope.redact(text); } catch { return `plugin ${scope.label} could not reach a host`; }
  };
  const fail = (text: string) => new HouseholdError(words(`plugin ${scope.label} ${text}`));
  const refuse = (text: string) => { scope.ledger.refused++; return fail(text); };
  const off = () => new HouseholdError(scope.offWords());
  const live = () => { if (!scope.alive()) throw off(); };
  const checked = (target: OutboundTarget | OutboundRefusal): OutboundTarget => {
    if ("refused" in target) throw refuse(`may not reach this address: ${target.refused}`);
    return target;
  };
  const urlText = (input: string | URL): string => {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    throw refuse("may reach a URL only (a string or a URL)");
  };

  /** The rules of one hop past the URL's own: the host declared, every address it resolves to public; where to connect. */
  async function pin(target: OutboundTarget): Promise<PinnedTarget> {
    if (!outboundCovers(scope.entries, target.host, target.port)) throw refuse(`may not reach ${target.authority}: it is not among the hosts its manifest declares`);
    const origin = io.origins.get(`${target.host}:${target.port}`);
    if (origin) return { address: origin.address, port: origin.port, scheme: origin.scheme, serverName: target.host, authority: target.authority };
    const screened = await screenHost(target.host, io.resolve, io.ownAddresses, io.resolveTimeoutMs);
    if ("private" in screened) throw refuse(`may not reach ${target.authority}: it resolves to an address that is not public`);
    if ("failed" in screened) throw fail(`could not reach ${target.authority}: its name does not resolve`);
    return { address: screened.address, port: target.port, scheme: "https", serverName: target.host, authority: target.authority };
  }

  /** A failure to connect or to read, in words naming the host and at most an error code (never its message: it quotes the URL). */
  const unreachable = (target: OutboundTarget, error: unknown) => {
    const code = (error as { code?: unknown } | null)?.code;
    return fail(`could not reach ${target.authority}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : ""}`);
  };

  /** A body as it is sent at every hop: bytes (with the type the plugin's body implies), or its stream, sent once. */
  async function bodyOf(body: PluginFetchInit["body"], headers: Headers, method: string): Promise<Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null> {
    if (body === undefined || body === null) return null;
    if (method === "GET" || method === "HEAD") throw fail("may not send a body with a GET or HEAD request");
    if (body instanceof ReadableStream) return body;
    const probe = new Request("https://body.invalid/", { method: "POST", body });
    // Bun's `Request` gives a string body no type, where `fetch` would send text/plain: said here as the standard does.
    const type = probe.headers.get("content-type") ?? (typeof body === "string" ? "text/plain;charset=UTF-8" : null);
    if (type && !headers.has("content-type")) headers.set("content-type", type);
    return new Uint8Array(await probe.arrayBuffer());
  }

  async function netFetch(input: string | URL, init: PluginFetchInit = {}): Promise<Response> {
    live();
    let target = checked(outboundTarget(urlText(input), "https:"));
    const timeoutMs = bounded(init.timeoutMs, 1, NET_TIMEOUT_MAX_MS, NET_TIMEOUT_MS);
    const follow = bounded(init.follow, 0, NET_FOLLOW_MAX, 0);
    let method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
    if (!METHOD.test(method) || NEVER_SENT.has(method)) throw fail(`may not send a ${method.slice(0, 20)} request`);
    const credentialHeaders = Array.isArray(init.credentialHeaders) ? init.credentialHeaders.filter((name): name is string => typeof name === "string").map((name) => name.toLowerCase()) : [];
    let headers: Headers;
    try { headers = new Headers(init.headers); } catch { throw fail("gave headers that are no headers"); }
    // The host header is Household's; the connection's own headers too (one connection per request, nothing upgraded).
    for (const name of HOP_HEADERS) headers.delete(name);
    let body = await bodyOf(init.body, headers, method);
    const signal = init.signal;
    if (signal?.aborted) throw signal.reason;

    // One controller for the whole exchange: the plugin's signal, the time, the generation's end.
    const controller = new AbortController();
    let timedOut = false;
    let ended = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let closeBody: (() => void) | undefined;
    const close = () => { ended = true; controller.abort(); closeBody?.(); release(); };
    open.add(close);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      open.delete(close);
    };
    /** Why the exchange stopped, as the plugin is told. */
    const stopped = (error: unknown) => {
      if (ended || !scope.alive()) return off();
      if (timedOut) return fail(`could not reach ${target.authority}: the request took longer than ${timeoutMs / 1000} s`);
      if (signal?.aborted) return signal.reason as unknown;
      return unreachable(target, error);
    };

    try {
      for (let hop = 0; ; hop++) {
        const pinned = await pin(target);
        if (ended || !scope.alive()) throw off();
        if (controller.signal.aborted) throw stopped(undefined);
        const request: DialRequest = { method, path: target.path, headers, body, signal: controller.signal };
        scope.ledger.dispatched++;
        let response: Response;
        try { response = await io.dialer.fetch(pinned, request); } catch (error) { throw stopped(error); }
        const location = response.headers.get("location");
        const next = redirectedMethod(response.status, method);
        // A stream is never sent twice: a redirect that would send it again is given back, as one past `follow` is.
        if (hop >= follow || !isRedirectStatus(response.status) || location === null || (next.keepBody && body instanceof ReadableStream)) {
          return tracked(response, target, controller, release, stopped, (fn) => { closeBody = fn; });
        }
        await response.body?.cancel().catch(() => {});
        const to = checked(outboundTarget(location, "https:", target.url));
        method = next.method;
        if (!next.keepBody) { body = null; dropBodyHeaders(headers); }
        if (to.origin !== target.origin) stripCredentials(headers, credentialHeaders);
        target = to;
      }
    } catch (error) {
      release();
      controller.abort();
      throw error;
    }
  }

  /**
   * The response as the plugin gets it: its body read through the host, so the generation's end closes it (a read under
   * way fails with the off words), and the request is let go once the body is read, cancelled or failed.
   */
  function tracked(response: Response, target: OutboundTarget, controller: AbortController, release: () => void, stopped: (error: unknown) => unknown, onClose: (close: () => void) => void): Response {
    const init = { status: response.status, statusText: response.statusText, headers: response.headers };
    const source = response.body;
    let out: Response;
    if (!source || NULL_BODY.has(response.status)) {
      void source?.cancel().catch(() => {});
      release();
      out = new Response(null, init);
    } else {
      const reader = source.getReader();
      let sink: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { sink = controller; },
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) { release(); controller.close(); } else controller.enqueue(value);
          } catch (error) {
            release();
            controller.error(stopped(error));
          }
        },
        cancel(reason) {
          release();
          controller.abort();
          return reader.cancel(reason).catch(() => {});
        },
      });
      onClose(() => {
        try { sink?.error(new HouseholdError(scope.offWords())); } catch { /* already closed */ }
        void reader.cancel().catch(() => {});
      });
      out = new Response(stream, init);
    }
    Object.defineProperty(out, "url", { value: target.url.href });
    return out;
  }

  async function netSocket(input: string | URL, protocols: string[] = []): Promise<PluginSocket> {
    live();
    const target = checked(outboundTarget(urlText(input), "wss:"));
    if (!Array.isArray(protocols) || protocols.length > 10 || !protocols.every((protocol) => typeof protocol === "string" && TOKEN.test(protocol))) throw fail("gave subprotocols that are not names");
    const pinned = await pin(target);
    live();
    scope.ledger.dispatched++;
    let ws: WebSocket;
    try { ws = io.dialer.socket(pinned, target.path, protocols); } catch (error) { throw unreachable(target, error); }
    ws.binaryType = "arraybuffer";

    let closed = false;
    let messageListener: ((data: string | Uint8Array) => void) | undefined;
    let closeListener: ((code: number, reason: string) => void) | undefined;
    const queue: (string | Uint8Array)[] = [];
    /** Fails the wait for the socket to open (the generation ended meanwhile). */
    let failOpen: ((error: unknown) => void) | undefined;
    const terminate = () => {
      closed = true;
      open.delete(closer);
      // Bun's WebSocket cuts the connection at once with `terminate` (no closing handshake to wait for); not in the DOM's type.
      try { (ws as unknown as { terminate(): void }).terminate(); } catch { try { ws.close(); } catch { /* already gone */ } }
    };
    const closer = () => {
      const failing = failOpen;
      failOpen = undefined;
      failing?.(off());
      terminate();
    };
    open.add(closer);

    // Open, or why not: refused, gone before it opened, too slow, or the generation ended meanwhile.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => settle(fail(`could not reach ${target.authority}: the socket did not open within ${NET_TIMEOUT_MS / 1000} s`)), NET_TIMEOUT_MS);
      timer.unref?.();
      function settle(error?: unknown) {
        clearTimeout(timer);
        failOpen = undefined;
        ws.onopen = null;
        ws.onerror = null;
        ws.onclose = null;
        if (error === undefined) resolve(); else reject(error);
      }
      failOpen = settle;
      const gone = () => settle(closed || !scope.alive() ? off() : fail(`could not reach ${target.authority}`));
      ws.onopen = () => settle(closed || !scope.alive() ? off() : undefined);
      ws.onerror = gone;
      ws.onclose = gone;
    }).catch((error: unknown) => { terminate(); throw error; });

    ws.onmessage = (event: MessageEvent) => {
      if (closed || !scope.alive()) return;
      const data = typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer);
      if (messageListener) { const listener = messageListener; scope.enter("its socket's message listener", () => listener(data)); }
      else if (queue.length < SOCKET_QUEUE_MAX) queue.push(data);
    };
    ws.onerror = () => {};
    ws.onclose = (event: CloseEvent) => {
      const wasOpen = !closed;
      closed = true;
      open.delete(closer);
      if (wasOpen && closeListener && scope.alive()) { const listener = closeListener; scope.enter("its socket's close listener", () => listener(event.code, event.reason)); }
    };
    return Object.freeze({
      get protocol() { return ws.protocol; },
      send(data: string | Uint8Array | ArrayBuffer) {
        live();
        if (closed) throw fail(`can't send: its socket to ${target.authority} is closed`);
        ws.send(typeof data === "string" || data instanceof ArrayBuffer ? data : new Uint8Array(data));
      },
      close(code?: number, reason?: string) {
        if (closed) return;
        ws.close(code, reason);
      },
      onMessage(listener: (data: string | Uint8Array) => void) {
        live();
        messageListener = listener;
        for (const data of queue.splice(0)) scope.enter("its socket's message listener", () => listener(data));
      },
      onClose(listener: (code: number, reason: string) => void) {
        live();
        closeListener = listener;
      },
    });
  }

  return { fetch: netFetch, socket: netSocket };
}
