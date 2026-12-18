import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "bun";
import type { Channel, Choices, InboundMessage, MessageRef, Place, PostRef, SenderRef } from "../../core/channel";
import { HTTP_WAIT_MAX_S, isHttpSlug } from "./kind";
import { HouseholdError } from "../../core/errors";

export { http, httpEndpoint, httpTokenCheck, isHttpSlug, isHttpToken, HTTP_TOKEN_MIN, HTTP_WAIT_MAX_S } from "./kind";

/** The most a request may carry: dictated text, not files. */
const BODY_MAX = 16 * 1024;
/** Requests without the token an address may make in a window; after them it is refused until the window ends. */
const FAILURES = { max: 10, windowMs: 10 * 60_000, addresses: 1000 };

interface Log {
  info(message: string): void;
  error(message: string): void;
}

/** What an endpoint is: its path and token (a change is another endpoint), and what it answers (changed in place). */
export interface HttpEndpointOptions {
  slug: string;
  /** The header the token comes in: `Authorization` carries `Bearer <token>`, any other the token alone. */
  authHeader: string;
  token: string;
  replyText: string;
  /** 0: the request is answered at once with `replyText`; more: up to that long for the bot's turn to end. */
  waitSeconds: number;
  log: Log;
}

/** A request held for its bot's turn: the words it gets, and the turn they come from once it starts. */
interface Waiter {
  /** The turn it answers: the first typing signal of this place that starts after the request came. */
  signal?: AbortSignal;
  texts: string[];
  finish(): void;
}

const digest = (value: string) => createHash("sha256").update(value).digest();
/** Compared in constant time whatever their lengths: both are hashed first. */
const same = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected));

/** Household's HTML notices as words: tags dropped, the few entities it writes turned back. */
const plainText = (html: string) =>
  html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

const status = (code: number, text?: string, headers: Record<string, string> = {}) =>
  new Response(text ?? null, { status: code, headers: { ...(text === undefined ? {} : { "content-type": "text/plain; charset=utf-8" }), "cache-control": "no-store", ...headers } });

/**
 * One server per listening address and port, shared by the endpoints there and routed by their paths. It binds when
 * it is made, so a port in use throws then (the channel is refused, saying why), and closes when its last endpoint
 * leaves. It turns away what is no endpoint's business before an endpoint sees it: an unknown path, another method,
 * a request without the token (logged without what it carried), and an address that keeps trying without one.
 */
export class HttpListener {
  private readonly routes = new Map<string, HttpChannel>();
  private readonly failures = new Map<string, { count: number; since: number }>();
  private readonly server: Server<undefined>;
  closed = false;

  /** `idleSeconds`: how long a connection may sit silent before it is authorized (Bun's own default; tests shorten it). */
  constructor(readonly bindAddress: string, port: number, private readonly log: Log, private readonly now = Date.now, idleSeconds = 10) {
    this.server = Bun.serve({
      hostname: bindAddress,
      port,
      maxRequestBodySize: BODY_MAX,
      idleTimeout: idleSeconds,
      fetch: (request, server) => this.take(request, server),
    });
  }

  get port(): number {
    return this.server.port!;
  }

  /** The endpoint answering at `slug`, if any. */
  routeOf(slug: string): HttpChannel | undefined {
    return this.routes.get(slug);
  }

  /** `channel` answers at `slug` now, in place of the one before (a reload's new instance). */
  route(slug: string, channel: HttpChannel): void {
    this.routes.set(slug, channel);
  }

  /** `channel` answers no more; the last one to leave closes the server. */
  leave(slug: string, channel: HttpChannel): void {
    if (this.routes.get(slug) === channel) this.routes.delete(slug);
    if (this.routes.size === 0) this.close();
  }

  /** No more requests: requests under way finish (their endpoints answer them), the port is free at once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.server.stop();
  }

  private async take(request: Request, server: Server<undefined>): Promise<Response> {
    const address = server.requestIP(request)?.address ?? "unknown";
    const slug = new URL(request.url).pathname.replace(/^\/+|\/+$/g, "");
    const channel = isHttpSlug(slug) ? this.routes.get(slug) : undefined;
    if (!channel) return status(404, "Not found");
    if (request.method !== "POST") return status(405, "Use POST", { allow: "POST" });
    // The token is checked even for a throttled address: behind a router's proxy every caller has the router's
    // address, and strangers guessing must not lock the owner out. A long random token is what stops guessing;
    // the throttle only answers them with less and keeps the log quiet.
    if (!channel.authorized(request.headers)) {
      if (this.throttled(address)) return status(429);
      this.failed(address);
      this.log.error(`HTTP endpoint /${slug}: a request from ${address} without its token was refused`);
      return status(401);
    }
    // Bun closes a connection silent for its idle timeout, a request waiting for its bot too: one with the token
    // may wait as long as an endpoint ever does.
    server.timeout(request, HTTP_WAIT_MAX_S + 10);
    return channel.take(request);
  }

  private throttled(address: string): boolean {
    const entry = this.failures.get(address);
    if (!entry) return false;
    if (this.now() - entry.since < FAILURES.windowMs) return entry.count >= FAILURES.max;
    this.failures.delete(address);
    return false;
  }

  private failed(address: string): void {
    const entry = this.failures.get(address);
    if (entry && this.now() - entry.since < FAILURES.windowMs) entry.count++;
    else this.failures.set(address, { count: 1, since: this.now() });
    if (this.failures.size > FAILURES.addresses) this.failures.delete(this.failures.keys().next().value!);
  }
}

/**
 * An HTTP endpoint as a channel (beta): a request is a message from its one caller, in its bot's place; its answer
 * is what the bot posts in that place until its turn ends (the typing signal of the turn that took the message),
 * joined, or the reply text when it waits for nothing, the turn ends silent, or it takes too long. One request
 * waits at a time: another meanwhile gets the reply text at once (its message still goes to the bot). A post when
 * no request waits for it throws, so the bot learns it reached nobody. Nothing else of a chat is here: no
 * buttons (a notice with choices throws, so a card closes at once), no files, no reactions, no status posts, and no
 * deleting a message (a secret sent here stays with the caller).
 */
export class HttpChannel implements Channel {
  readonly inbox = "Requests";
  readonly retainsIncomingSecrets = true;
  readonly oneWay = true;
  private handler?: (message: InboundMessage) => Promise<string | void>;
  private waiter?: Waiter;
  /** Typing signals seen: a turn already going on when a request came is not its turn. */
  private readonly typed = new WeakSet<AbortSignal>();
  private mainPlace?: string;
  private replyText: string;
  private waitSeconds: number;
  private readonly sender: SenderRef;

  constructor(readonly listener: HttpListener, private readonly options: HttpEndpointOptions) {
    if (!isHttpSlug(options.slug)) throw new Error("an HTTP endpoint's path is lowercase letters, digits and -, starting with a letter");
    this.replyText = options.replyText;
    this.waitSeconds = options.waitSeconds;
    this.sender = `http.${options.slug}` as SenderRef;
    listener.route(options.slug, this);
  }

  /** Where requests go: the endpoint's bot's own place (undefined: it has none, and requests reach nobody). */
  setMainPlace(id: string | undefined): void {
    this.mainPlace = id;
  }

  /** What it answers, as the config says now: a reload changes it in place. */
  configure({ replyText, waitSeconds }: Pick<HttpEndpointOptions, "replyText" | "waitSeconds">): void {
    this.replyText = replyText;
    this.waitSeconds = waitSeconds;
  }

  /** The owner the config names by an endpoint's path is this endpoint's caller. */
  isSender(ref: SenderRef, id: string): boolean {
    return id === this.options.slug && ref === this.sender;
  }

  /** Whether the request carries the token, in the endpoint's header. */
  authorized(headers: Headers): boolean {
    const given = headers.get(this.options.authHeader) ?? "";
    const value = this.options.authHeader.toLowerCase() === "authorization" ? /^Bearer\s+(\S+)\s*$/i.exec(given)?.[1] ?? "" : given.trim();
    return same(value, this.options.token);
  }

  start(onMessage: (message: InboundMessage) => Promise<string | void>): void {
    this.handler = onMessage;
  }

  /** A request still waiting is answered at once, with what it has. */
  async stop(): Promise<void> {
    this.handler = undefined;
    this.waiter?.finish();
    this.listener.leave(this.options.slug, this);
  }

  /** An authorized request: its text goes to the bot as the caller's message; the answer, once there is one. */
  async take(request: Request): Promise<Response> {
    const handler = this.handler;
    if (!handler) return status(503, "Not ready");
    const body = await request.arrayBuffer().catch(() => undefined);
    if (!body) return status(400, "Unreadable request");
    if (body.byteLength > BODY_MAX) return status(413, "Too long");
    const text = textOf(new TextDecoder().decode(body), request.headers.get("content-type") ?? "");
    if (text === undefined) return status(400, 'Send {"text": "..."} as JSON, or plain text');
    if (!text) return status(400, "The text is empty");
    const json = (request.headers.get("accept") ?? "").includes("application/json");
    const message: InboundMessage = {
      kind: "text",
      // A fresh ref each time: a repeated one would be taken for a replay.
      ref: `http.${this.options.slug}.${randomUUID()}` as MessageRef,
      ...(this.mainPlace ? { place: this.mainPlace } : {}),
      from: { ref: this.sender, name: "HTTP caller" },
      external: {},
      text,
    };
    const deliver = () => handler(message).catch((error) => {
      this.options.log.error(`HTTP endpoint /${this.options.slug}: a request was not passed on (${(error as Error).message})`);
      throw error;
    });
    // Nothing to wait for: answered at once (no bot to answer at all, it goes to nobody and is logged so).
    if (this.waitSeconds === 0 || this.waiter || !this.mainPlace) {
      void deliver().catch(() => {});
      return this.respond([], json);
    }
    const { promise, resolve } = Promise.withResolvers<string[]>();
    const waiter: Waiter = {
      texts: [],
      finish: () => {
        if (this.waiter === waiter) this.waiter = undefined;
        clearTimeout(timer);
        resolve(waiter.texts);
      },
    };
    const timer = setTimeout(waiter.finish, this.waitSeconds * 1000);
    this.waiter = waiter;
    // A caller that hangs up is waited for no more: what the bot says next reaches nobody.
    request.signal.addEventListener("abort", waiter.finish, { once: true });
    void deliver().catch(waiter.finish);
    return this.respond(await promise, json);
  }

  private respond(texts: string[], json: boolean): Response {
    const answered = texts.length > 0;
    const reply = answered ? texts.join("\n\n") : this.replyText;
    if (json) return Response.json({ reply, answered }, { headers: { "cache-control": "no-store" } });
    return status(200, reply);
  }

  /** The turn that takes a waiting request's message starts: its end is the request's answer. */
  async typing(_place: Place, signal: AbortSignal): Promise<void> {
    if (this.typed.has(signal)) return;
    this.typed.add(signal);
    const waiter = this.waiter;
    if (!waiter || waiter.signal || signal.aborted) return;
    waiter.signal = signal;
    signal.addEventListener("abort", waiter.finish, { once: true });
  }

  async post(_place: Place, text: string, choices?: Choices): Promise<PostRef[]> {
    // Buttons nobody can press would wait for a press forever: the bot learns, and asks in words.
    if (choices?.length) throw new HouseholdError("an HTTP endpoint shows no buttons: ask in words, or send them in another channel");
    const waiter = this.waiter;
    if (!waiter?.signal || waiter.signal.aborted) throw new HouseholdError("no request waits on this HTTP endpoint now: this reply reached nobody (send it in another channel if it matters)");
    waiter.texts.push(text);
    return [this.ref()];
  }

  /** Household's words go into the answer of a request waiting; a card's choices cannot be shown, so it fails. */
  async notice(_place: Place, text: string, choices?: Choices, format?: "plain" | "html"): Promise<PostRef[]> {
    if (choices?.length) throw new HouseholdError("an HTTP endpoint shows no choices");
    this.waiter?.texts.push(format === "html" ? plainText(text) : text);
    return [this.ref()];
  }

  async postStatus(): Promise<PostRef> {
    return this.ref();
  }
  async editStatus(): Promise<void> {}
  async dropStatus(): Promise<void> {}
  async setChoices(): Promise<void> {}
  async resolve(): Promise<void> {}
  async delivered(): Promise<void> {}
  async react(): Promise<void> {}
  async retitle(): Promise<void> {}

  /** A handle on something it "posted": unique, so Household's records of the answers never collide. */
  private ref(): PostRef {
    return `http.${this.options.slug}.${randomUUID()}` as PostRef;
  }
}

/** A request's text: JSON's `text`, or the body itself; undefined when JSON was sent without a text in it. */
function textOf(body: string, contentType: string): string | undefined {
  if (!contentType.toLowerCase().includes("json")) return body.trim();
  try {
    const parsed: unknown = JSON.parse(body);
    const text = parsed && typeof parsed === "object" ? (parsed as { text?: unknown }).text : undefined;
    return typeof text === "string" ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}
