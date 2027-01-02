import { HouseholdError } from "../core/errors";
import { crossOriginHeaders, dropBodyHeaders, isRedirectStatus, outboundCovers, outboundTarget, redirectedMethod, type OutboundEntry, type OutboundOrigin, type OutboundRefusal, type OutboundTarget } from "../core/outbound";
import {
  NET_BODY_BYTES, NET_BODY_MAX_BYTES, NET_CLOSE_WAIT_MS, NET_FOLLOW_MAX, NET_MESSAGE_BYTES, NET_PING_MAX_BYTES, NET_MESSAGE_MAX_BYTES, NET_QUEUE_BYTES, NET_QUEUE_MESSAGES, NET_RETRY_JITTER_MS, NET_TIMEOUT_MAX_MS, NET_TIMEOUT_MS,
  type PluginFetchInit, type PluginSocket, type PluginSocketOptions,
} from "../core/plugin";
import { unsentDial, type DialRequest, type OutboundDialer, type PinnedTarget } from "../infra/outbound";
import { screenHost, type Resolve } from "../infra/public-resolve";

/*
 * `ctx.net.fetch` and `ctx.net.socket` (grant `outbound`, p4-design.md §2.2): a plugin's own traffic to the hosts its
 * manifest declares. At every request and every redirect hop, before anything is dialed: the URL canonical (https or wss
 * only, no user), its host and port declared, the name resolved once and every address public (`screenHost`, the
 * network grants' screening, with no local-network exception), and the connection made to the screened address
 * (infra/outbound.ts). Errors name the host, never the path or the query, which may carry a token. Everything open
 * (a response's body, a socket) closes when the activation's generation ends; nothing starts after.
 *
 * A connection that fails before any byte of the request was written (the dialer says so: `DialFailure.unsent`) is
 * dialed again once, after a moment's jitter, within the exchange's time: that request cannot have taken effect. So is
 * one of a request its plugin calls idempotent that failed before any answer came, whatever the phase. Never a stream
 * body, never twice. Quiet: the plugin sees the outcome of the retry, and a failure that went nowhere says `unsent`.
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
  /** Its code may still be entered (a socket's listeners told): not past its generation's end. */
  alive(): boolean;
  /**
   * A new request or socket may start now: before the end, or from a call still draining until the drain deadline
   * (p4-design.md §2.6). Refused: it parks (`park`).
   */
  admit(): boolean;
  /** A refused call's promise: rejected with `error` only after a moment (parking), so a stale loop does not spin. */
  park(error: Error): Promise<never>;
  /** A request dispatched (the dialer called after every rule passed): counted for the call it runs under too. */
  dispatched?(): void;
  /**
   * A dispatched request's exchange with the dialer, settling once its transport has let it go (answered, failed, or its
   * cancellation done), and each cancellation of a response's body until it is done (the generation's finish cancels
   * every body still open): what the host waits for before a bot's lock goes at a generation's finish (P5.7 re-check M1).
   */
  inFlight?(settling: Promise<unknown>): void;
  /** Runs `fn` when everything open must close: the generation's finish (the drain's end). */
  onEnd(fn: () => void): void;
  /** What a call after the end is told. */
  offWords(): string;
  /** Text as the owner and the log may see it: every secret Household knows taken out. */
  redact(text: string): string;
  /** Runs a listener of the plugin's (a socket's) as its code: refused after the end, its failure its own and caught. */
  enter(what: string, fn: () => void): void;
  ledger: OutboundLedger;
}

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

/** The bounds of one `ctx.net.fetch`, each its default unless the plugin says less (or more, up to its cap). */
export function fetchBounds(init: Pick<PluginFetchInit, "timeoutMs" | "follow" | "maxBytes">): { timeoutMs: number; follow: number; maxBytes: number } {
  return { timeoutMs: bounded(init.timeoutMs, 1, NET_TIMEOUT_MAX_MS, NET_TIMEOUT_MS), follow: bounded(init.follow, 0, NET_FOLLOW_MAX, 0), maxBytes: bounded(init.maxBytes, 1, NET_BODY_MAX_BYTES, NET_BODY_BYTES) };
}

/** The bounds of one `ctx.net.socket`. */
export function socketBounds(options: Pick<PluginSocketOptions, "timeoutMs" | "maxMessageBytes">): { timeoutMs: number; maxMessageBytes: number } {
  return { timeoutMs: bounded(options.timeoutMs, 1, NET_TIMEOUT_MAX_MS, NET_TIMEOUT_MS), maxMessageBytes: bounded(options.maxMessageBytes, 1, NET_MESSAGE_MAX_BYTES, NET_MESSAGE_BYTES) };
}

/** What a wait cut short by its signal rejects with: the caller says why (the time, the plugin's signal, the end). */
const CUT = Symbol("cut");

/** `promise`, or `CUT` thrown as soon as `signal` aborts. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { promise.catch(() => {}); return Promise.reject(CUT); }
  return new Promise<T>((resolve, reject) => {
    const cut = () => reject(CUT);
    signal.addEventListener("abort", cut, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", cut); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", cut); reject(error); });
  });
}

/**
 * The options of one `ctx.net.fetch`, each field `PluginFetchInit` defines read once, as a property (a getter, an
 * inherited or a non-enumerable one too: what a spread would lose), into a plain object nothing else changes.
 */
function optionsOf(given: unknown): PluginFetchInit {
  if (given === null || typeof given !== "object") return {};
  const { method, headers, body, signal, timeoutMs, follow, credentialHeaders, keepHeaders, maxBytes, idempotent } = given as PluginFetchInit;
  const fields: { [K in keyof Required<PluginFetchInit>]: PluginFetchInit[K] } = { method, headers, body, signal, timeoutMs, follow, credentialHeaders, keepHeaders, maxBytes, idempotent };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as PluginFetchInit;
}

/** A wait of `ms`, or `CUT` thrown as soon as `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) => until(new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }), signal);

/** The bytes a socket message takes. */
const messageBytes = (data: string | Uint8Array) => (typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength);
/** `ctx.net.fetch` and `ctx.net.socket` for one activation. */
export function pluginNet(scope: NetScope, io: OutboundIO): { fetch(url: string | URL, init?: PluginFetchInit): Promise<Response>; socket(url: string | URL, options?: PluginSocketOptions): Promise<PluginSocket> } {
  /** What closes each request and socket still open: all of them at the generation's end. */
  const open = new Set<() => void>();
  scope.onEnd(() => { for (const close of [...open]) close(); open.clear(); });

  const words = (text: string) => {
    try { return scope.redact(text); } catch { return `plugin ${scope.label} could not reach a host`; }
  };
  /**
   * One dial's lifetime, told to the host among the requests in flight (`inFlight`) from the dial on: over once its
   * transport let it go, whatever came first (its failure, its answer's body read to its end, or cancelled, by the
   * plugin, a redirect, the size cap or the generation's finish, and that cancellation done). A bot's lock never goes
   * while a connection of it may still be read, a late answer to a dial the finish already gave up on included.
   */
  const lifetime = () => {
    const over = Promise.withResolvers<void>();
    scope.inFlight?.(over.promise);
    let done = false;
    return {
      /** Over now, or once `cancelling` settles. */
      end(cancelling?: Promise<unknown>): Promise<void> {
        if (done) return cancelling ? cancelling.then(() => undefined, () => undefined) : Promise.resolve();
        done = true;
        if (!cancelling) { over.resolve(); return Promise.resolve(); }
        return cancelling.then(() => undefined, () => undefined).then(() => over.resolve());
      },
    };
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

  /**
   * The rules of one hop past the URL's own: the host declared, every address it resolves to public; where to connect.
   * Resolving is cut short (`CUT`) when `signal` aborts: the exchange's time covers it.
   */
  async function pin(target: OutboundTarget, signal: AbortSignal): Promise<PinnedTarget> {
    if (!outboundCovers(scope.entries, target.host, target.port)) throw refuse(`may not reach ${target.authority}: it is not among the hosts its manifest declares`);
    const origin = io.origins.get(`${target.host}:${target.port}`);
    if (origin) return { address: origin.address, port: origin.port, scheme: origin.scheme, serverName: target.host, authority: target.authority };
    const screened = await until(screenHost(target.host, io.resolve, io.ownAddresses, io.resolveTimeoutMs), signal);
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

  /**
   * `ctx.net.fetch`: the exchange, its failure marked `unsent` (an own property) when nothing of it can have reached a
   * server: refused, not resolved, ended or failed to connect before anything was written (`exchange`'s `reached`).
   */
  async function netFetch(input: string | URL, given: PluginFetchInit = {}): Promise<Response> {
    // Its options as they are now, once: a caller that changes the object afterwards (reusing it for its next request)
    // changes nothing of this one, least of all whether it may be sent twice.
    const init = optionsOf(given);
    const progress = { reached: false };
    try {
      return await exchange(input, init, progress);
    } catch (error) {
      if (!progress.reached && error instanceof HouseholdError && error !== init.signal?.reason) Object.assign(error, { unsent: true });
      throw error;
    }
  }

  /**
   * One request and the hops it follows, `init` read once (`netFetch`). `progress.reached`: a dial was made that may
   * have reached its server.
   */
  async function exchange(input: string | URL, init: Readonly<PluginFetchInit>, progress: { reached: boolean }): Promise<Response> {
    const signal = init.signal;
    const idempotent = init.idempotent === true;
    if (!scope.admit()) return scope.park(off());
    let target = checked(outboundTarget(urlText(input), "https:"));
    const { timeoutMs, follow, maxBytes } = fetchBounds(init);
    let method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
    if (!METHOD.test(method) || NEVER_SENT.has(method)) throw fail(`may not send a ${method.slice(0, 20)} request`);
    const names = (list: unknown) => (Array.isArray(list) ? list.filter((name): name is string => typeof name === "string").map((name) => name.toLowerCase()) : []);
    const credentialHeaders = names(init.credentialHeaders);
    const keepHeaders = names(init.keepHeaders);
    let headers: Headers;
    try { headers = new Headers(init.headers); } catch { throw fail("gave headers that are no headers"); }
    // The host header is Household's; the connection's own headers too (one connection per request, nothing upgraded).
    for (const name of HOP_HEADERS) headers.delete(name);
    let body = await bodyOf(init.body, headers, method);
    if (signal?.aborted) throw signal.reason;

    // One controller for the whole exchange: the plugin's signal, the time, the generation's end.
    const controller = new AbortController();
    let timedOut = false;
    let ended = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    timer.unref?.();
    // The same time on a monotonic clock, read where a timer may not have fired yet (a busy event loop): before a dial.
    const deadline = performance.now() + timeoutMs;
    /** At least half the exchange's time is left: what a retry needs to start, and to be dialed. */
    const halfLeft = () => deadline - performance.now() >= timeoutMs / 2;
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let closeBody: (() => void) | undefined;
    /** Whether its one retry was spent (`PluginFetchInit.idempotent`). */
    let retried = false;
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
      if (ended) return off();
      if (timedOut) return fail(`could not reach ${target.authority}: the request took longer than ${timeoutMs / 1000} s`);
      if (signal?.aborted) return signal.reason as unknown;
      return unreachable(target, error);
    };

    try {
      for (let hop = 0; ; hop++) {
        let response: Response;
        /** The failure a retry is for: told as it is when the retry is not dialed after all (too little time left). */
        let first: unknown;
        let answerLife!: ReturnType<typeof lifetime>;
        for (;;) {
          // Every attempt, its retry too, checked as the first was: the host declared, its addresses screened now (an
          // address that has become this machine's own, or private, since the first is refused), within the time.
          if (retried && (ended || !scope.admit())) throw off();
          let pinned: PinnedTarget;
          try { pinned = await pin(target, controller.signal); } catch (error) { throw error === CUT ? stopped(undefined) : error; }
          if (ended || !scope.admit()) throw off();
          if (!controller.signal.aborted && performance.now() >= deadline) { timedOut = true; controller.abort(); }
          if (controller.signal.aborted) throw stopped(undefined);
          // Half its time still left once the jitter and the lookup are over, or the retry is not dialed (`halfLeft`).
          if (retried && !halfLeft()) throw stopped(first);
          const request: DialRequest = { method, path: target.path, headers, body, signal: controller.signal };
          scope.ledger.dispatched++;
          scope.dispatched?.();
          const before = progress.reached;
          progress.reached = true;
          const life = lifetime();
          // A dialer that throws at once fails as one that rejects: the dial's lifetime ends on every path.
          let dialing: Promise<Response>;
          try { dialing = io.dialer.fetch(pinned, request); } catch (error) { dialing = Promise.reject(error); }
          try {
            response = await dialing;
          } catch (error) {
            void life.end();
            const unsent = unsentDial(error);
            if (unsent) progress.reached = before;
            // Once, and only for what cannot do harm twice: nothing of it was written, or its plugin says it may go twice.
            // A stream may have been read from already; the time, a cancellation or the end stop it as ever. Only while
            // half its time is left: a retry of a request that failed late (a long poll reset well into its wait) would
            // mostly run out of time, turning a prompt failure into a late one.
            if (retried || body instanceof ReadableStream || !(unsent || idempotent) || controller.signal.aborted || !halfLeft()) throw stopped(error);
            retried = true;
            first = error;
            try { await pause(Math.random() * NET_RETRY_JITTER_MS, controller.signal); } catch { throw stopped(undefined); }
            continue;
          }
          // An answer to a dial the generation's finish has already closed (a dialer that ignored its abort): its body let
          // go at once, the dial's lifetime over only once that cancellation is done.
          if (ended) {
            void life.end(response.body ? response.body.cancel() : undefined);
            throw off();
          }
          answerLife = life;
          break;
        }
        const location = response.headers.get("location");
        const next = redirectedMethod(response.status, method);
        // A stream is never sent twice: a redirect that would send it again is given back, as one past `follow` is.
        if (hop >= follow || !isRedirectStatus(response.status) || location === null || (next.keepBody && body instanceof ReadableStream)) {
          try {
            return tracked(response, target, controller, release, stopped, maxBytes, (fn) => { closeBody = fn; }, answerLife);
          } catch (error) {
            // An answer whose body cannot be read through the host (a dialer's body already locked): over, as failed.
            void answerLife.end();
            throw stopped(error);
          }
        }
        await answerLife.end(response.body ? response.body.cancel() : undefined);
        const to = checked(outboundTarget(location, "https:", target.url));
        method = next.method;
        if (!next.keepBody) { body = null; dropBodyHeaders(headers); }
        if (to.origin !== target.origin) crossOriginHeaders(headers, { credentialHeaders, keepHeaders });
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
  function tracked(response: Response, target: OutboundTarget, abort: AbortController, release: () => void, stopped: (error: unknown) => unknown, maxBytes: number, onClose: (close: () => void) => void, life: ReturnType<typeof lifetime>): Response {
    const init = { status: response.status, statusText: response.statusText, headers: response.headers };
    const source = response.body;
    let out: Response;
    if (!source || NULL_BODY.has(response.status)) {
      void life.end(source ? source.cancel() : undefined);
      release();
      out = new Response(null, init);
    } else {
      const reader = source.getReader();
      let sink: ReadableStreamDefaultController<Uint8Array> | undefined;
      let read = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { sink = controller; },
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) { release(); void life.end(); controller.close(); return; }
            read += value.byteLength;
            if (read > maxBytes) {
              // Counted as the plugin reads it, decompressed: what it would hold in memory.
              release();
              controller.error(fail(`could not read ${target.authority}: its answer is larger than ${maxBytes} bytes`));
              abort.abort();
              void life.end(reader.cancel());
              return;
            }
            controller.enqueue(value);
          } catch (error) {
            release();
            void life.end();
            controller.error(stopped(error));
          }
        },
        cancel(reason) {
          release();
          abort.abort();
          return life.end(reader.cancel(reason));
        },
      });
      onClose(() => {
        try { sink?.error(new HouseholdError(scope.offWords())); } catch { /* already closed */ }
        void life.end(reader.cancel());
      });
      out = new Response(stream, init);
    }
    Object.defineProperty(out, "url", { value: target.url.href });
    return out;
  }

  async function netSocket(input: string | URL, options: PluginSocketOptions = {}): Promise<PluginSocket> {
    if (!scope.admit()) return scope.park(off());
    const target = checked(outboundTarget(urlText(input), "wss:"));
    const protocols = options.protocols ?? [];
    if (!Array.isArray(protocols) || protocols.length > 10 || !protocols.every((protocol) => typeof protocol === "string" && TOKEN.test(protocol))) throw fail("gave subprotocols that are not names");
    const { timeoutMs, maxMessageBytes } = socketBounds(options);
    const tooSlow = () => fail(`could not reach ${target.authority}: the socket did not open within ${timeoutMs / 1000} s`);

    // One deadline for resolving and opening; the generation's end cuts both short.
    const opening = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; opening.abort(); }, timeoutMs);
    timer.unref?.();
    const cutWhileResolving = () => opening.abort();
    open.add(cutWhileResolving);
    let pinned: PinnedTarget;
    try {
      pinned = await pin(target, opening.signal);
    } catch (error) {
      clearTimeout(timer);
      throw error !== CUT ? error : timedOut ? tooSlow() : off();
    } finally {
      open.delete(cutWhileResolving);
    }
    if (!scope.admit()) { clearTimeout(timer); throw off(); }
    scope.ledger.dispatched++;
    scope.dispatched?.();
    let ws: WebSocket;
    try { ws = io.dialer.socket(pinned, target.path, protocols); } catch (error) { clearTimeout(timer); throw unreachable(target, error); }
    ws.binaryType = "arraybuffer";

    let closed = false;
    let messageListener: ((data: string | Uint8Array) => void) | undefined;
    let closeListener: ((code: number, reason: string) => void) | undefined;
    let pingListener: ((data: Uint8Array) => void) | undefined;
    let pongListener: ((data: Uint8Array) => void) | undefined;
    /** How it closed, once it has (before a close listener was set, it is told when one is). */
    let closedWith: { code: number; reason: string } | undefined;
    const queue: (string | Uint8Array)[] = [];
    let queued = 0;
    /** Fails the wait for the socket to open (the generation ended meanwhile, or the time is up). */
    let failOpen: ((error: unknown) => void) | undefined;
    /** The plugin's close waits this long for the server's answer, then the connection is cut (`NET_CLOSE_WAIT_MS`). */
    let closeWait: ReturnType<typeof setTimeout> | undefined;
    const cut = () => {
      clearTimeout(closeWait);
      // Bun's WebSocket cuts the connection at once with `terminate` (no closing handshake to wait for); not in the DOM's type.
      try { (ws as unknown as { terminate(): void }).terminate(); } catch { try { ws.close(); } catch { /* already gone */ } }
    };
    const terminate = () => {
      closed = true;
      open.delete(closer);
      cut();
    };
    const closer = () => {
      const failing = failOpen;
      failOpen = undefined;
      failing?.(off());
      terminate();
    };
    open.add(closer);
    const tellClosed = (code: number, reason: string) => {
      if (closedWith) return;
      clearTimeout(closeWait);
      closedWith = { code, reason };
      if (closeListener && scope.alive()) { const listener = closeListener; scope.enter("its socket's close listener", () => listener(code, reason)); }
    };
    /** Too much at once (one message, or the early queue): closed (1009), the close listener told in host-only words. */
    const overflow = (words: string) => {
      if (closed) return;
      closed = true;
      open.delete(closer);
      queue.length = 0;
      try { ws.close(1009, "message too big"); } catch { terminate(); }
      tellClosed(1009, fail(words).message);
    };

    // Open, or why not: refused, gone before it opened, too slow, or the generation ended meanwhile.
    await new Promise<void>((resolve, reject) => {
      function settle(error?: unknown) {
        clearTimeout(timer);
        opening.signal.removeEventListener("abort", late);
        failOpen = undefined;
        ws.onopen = null;
        ws.onerror = null;
        ws.onclose = null;
        if (error === undefined) resolve(); else reject(error);
      }
      const late = () => settle(timedOut ? tooSlow() : off());
      if (opening.signal.aborted) { late(); return; }
      opening.signal.addEventListener("abort", late, { once: true });
      failOpen = settle;
      // Closed meanwhile: the generation finished (its `closer` failed the wait already), or it was cut.
      const gone = () => settle(closed ? off() : fail(`could not reach ${target.authority}`));
      ws.onopen = () => settle(closed ? off() : undefined);
      ws.onerror = gone;
      ws.onclose = gone;
    }).catch((error: unknown) => { terminate(); throw error; });

    ws.onmessage = (event: MessageEvent) => {
      if (closed || !scope.alive()) return;
      const data = typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer);
      const bytes = messageBytes(data);
      if (bytes > maxMessageBytes) { overflow(`closed its socket to ${target.authority}: a message was larger than ${maxMessageBytes} bytes`); return; }
      if (messageListener) { const listener = messageListener; scope.enter("its socket's message listener", () => listener(data)); return; }
      if (queue.length >= NET_QUEUE_MESSAGES || queued + bytes > NET_QUEUE_BYTES) { overflow(`closed its socket to ${target.authority}: more came than it keeps before a message listener is set`); return; }
      queue.push(data);
      queued += bytes;
    };
    // A ping (Bun answers it with its pong itself) and a pong, each told as a copy of its data: a control frame's, at most 125 bytes.
    const control = (what: "ping" | "pong") => (event: Event) => {
      const listener = what === "ping" ? pingListener : pongListener;
      if (closed || !scope.alive() || !listener) return;
      const raw = (event as MessageEvent).data as unknown;
      const data = raw instanceof Uint8Array ? new Uint8Array(raw) : raw instanceof ArrayBuffer ? new Uint8Array(raw.slice(0)) : typeof raw === "string" ? new TextEncoder().encode(raw) : new Uint8Array();
      scope.enter(`its socket's ${what} listener`, () => listener(data.byteLength > NET_PING_MAX_BYTES ? data.slice(0, NET_PING_MAX_BYTES) : data));
    };
    ws.addEventListener("ping", control("ping"));
    ws.addEventListener("pong", control("pong"));
    ws.onerror = () => {};
    ws.onclose = (event: CloseEvent) => {
      const wasOpen = !closed;
      closed = true;
      open.delete(closer);
      clearTimeout(closeWait);
      if (wasOpen) tellClosed(event.code, event.reason);
    };
    /** Its listener told how it closed, as the plugin cut it (or its close went unanswered): 1006, no handshake. */
    const cutByPlugin = () => {
      if (closed && closeWait === undefined) return;
      closed = true;
      open.delete(closer);
      cut();
      tellClosed(1006, "");
    };
    return Object.freeze({
      get protocol() { return ws.protocol; },
      send(data: string | Uint8Array | ArrayBuffer) {
        live();
        if (closed || closeWait !== undefined) throw fail(`can't send: its socket to ${target.authority} is closed`);
        ws.send(typeof data === "string" || data instanceof ArrayBuffer ? data : new Uint8Array(data));
      },
      close(code?: number, reason?: string) {
        if (closed || closeWait !== undefined) return;
        // The closing handshake, waited for a moment only: a server that never answers it is cut (`NET_CLOSE_WAIT_MS`).
        closeWait = setTimeout(cutByPlugin, NET_CLOSE_WAIT_MS);
        closeWait.unref?.();
        try { ws.close(code, reason); } catch { cutByPlugin(); }
      },
      terminate() {
        if (closed && closeWait === undefined) return;
        cutByPlugin();
      },
      ping(data?: string | Uint8Array) {
        live();
        if (closed || closeWait !== undefined) throw fail(`can't ping: its socket to ${target.authority} is closed`);
        const bytes = data === undefined ? new Uint8Array() : typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? new Uint8Array(data) : undefined;
        if (!bytes) throw fail("may ping with text or bytes only");
        if (bytes.byteLength > NET_PING_MAX_BYTES) throw fail(`may ping with at most ${NET_PING_MAX_BYTES} bytes`);
        (ws as unknown as { ping(data?: Uint8Array): void }).ping(bytes);
      },
      onMessage(listener: (data: string | Uint8Array) => void) {
        live();
        messageListener = listener;
        queued = 0;
        for (const data of queue.splice(0)) scope.enter("its socket's message listener", () => listener(data));
      },
      onClose(listener: (code: number, reason: string) => void) {
        live();
        closeListener = listener;
        if (closedWith) { const { code, reason } = closedWith; scope.enter("its socket's close listener", () => listener(code, reason)); }
      },
      onPing(listener: (data: Uint8Array) => void) { live(); pingListener = listener; },
      onPong(listener: (data: Uint8Array) => void) { live(); pongListener = listener; },
    });
  }

  return { fetch: netFetch, socket: netSocket };
}
