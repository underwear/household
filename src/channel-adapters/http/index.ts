import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Server } from "bun";
import type { Channel, Choices, InboundMessage, MessageRef, Place, PostRef, ReplyMode, SenderRef } from "../../core/channel";
import { HTTP_WAIT_MAX_S, isHttpSlug } from "./kind";
import { HouseholdError } from "../../core/errors";

export { http, httpEndpoint, httpTokenCheck, isHttpSlug, isHttpToken, HTTP_TOKEN_MIN, HTTP_WAIT_MAX_S } from "./kind";

/** The most a request may carry: dictated text, not files. */
const BODY_MAX = 16 * 1024;
/** Requests without the token an address may make in a window; after them it is refused until the window ends. */
const FAILURES = { max: 10, windowMs: 10 * 60_000, addresses: 1000 };
/**
 * Refusals are logged a moment after the first (`flushMs`), one write at a time; at most `backlog` wait to be
 * written, and those past it are counted, then said in one line once the rest are written.
 */
const REFUSALS = { flushMs: 20, backlog: 1000 };

interface Log {
  info(message: string): void;
  error(message: string): void;
  /** As `error`, written without holding up the serving loop (refusals). */
  errorAsync(message: string): Promise<void>;
}

/**
 * What an endpoint is: its path and token (a change is another endpoint), and what it answers (changed in place).
 * The endpoint keeps the token's digest only, never the token.
 */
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
  /** The request's message: only the turn that answers it is its answer. */
  ref: MessageRef;
  /** That turn, once its typing began: its posts are the answer, its end is the request's. */
  signal?: AbortSignal;
  texts: string[];
  finish(): void;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** An endpoint token's digest, hex: what tells two tokens apart (a reload's "is it the same endpoint"), not the token. */
export const httpTokenDigest = (token: string): string => digest(token).toString("hex");

/** What a request is checked against: the header its token comes in (lower case), and the token's digest. */
interface Credential {
  header: string;
  digest: Buffer;
}

/** What a request carries for an endpoint: its token, another one, or nothing in the endpoint's header. */
type TokenCheck = "right" | "wrong" | "missing";

/** A header's value as sent, and the digest of the token in it (`Authorization`: after `Bearer`). */
interface Sent {
  given: string;
  digest: Buffer;
}

function sentIn(headers: Headers, header: string): Sent {
  const given = headers.get(header)?.trim() ?? "";
  const value = header === "authorization" ? /^Bearer\s+(\S+)\s*$/i.exec(given)?.[1] ?? "" : given;
  return { given, digest: digest(value) };
}

/** Household's HTML notices as words: tags dropped, the few entities it writes turned back. */
const plainText = (html: string) =>
  html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

const status = (code: number, text?: string, headers: Record<string, string> = {}) =>
  new Response(text ?? null, { status: code, headers: { ...(text === undefined ? {} : { "content-type": "text/plain; charset=utf-8" }), "cache-control": "no-store", ...headers } });

/**
 * One server per listening address and port, shared by the endpoints there and routed by their paths. It binds when
 * it is made, so a port in use throws then (the channel is refused, saying why), and closes when its last endpoint
 * leaves. It turns away what is no endpoint's business before an endpoint sees it: a request without the token
 * (logged without what it carried), a path that is no endpoint's (answered the same, after the same work, so
 * endpoints are hard to find by probing), an address that keeps trying without one, and, with the token, another
 * method. Refusals are logged a moment later, together, off the request's path.
 */
export class HttpListener {
  private readonly routes = new Map<string, HttpChannel>();
  private readonly failures = new Map<string, { count: number; since: number }>();
  /** What a path that is no endpoint's is compared with: no request carries it. */
  private readonly decoy = digest(randomUUID());
  /** Every header the endpoints here take their tokens in, lower case, in a fixed order: each request reads them all. */
  private tokenHeaders: string[] = ["authorization"];
  private readonly server: Server<undefined>;
  /** Refusals waiting to be logged, how many found the backlog full, and whether a write is under way. */
  private refusals: string[] = [];
  private unlogged = 0;
  private flush?: ReturnType<typeof setTimeout>;
  private writing = false;
  closed = false;

  /** `idleSeconds`: how long a connection may sit silent before it is authorized (Bun's own default; tests shorten it). */
  constructor(readonly bindAddress: string, port: number, private readonly log: Log, private readonly now = Date.now, idleSeconds = 10, private readonly refusalLog = REFUSALS) {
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
    this.readHeaders();
  }

  /** `channel` answers no more; the last one to leave closes the server. */
  leave(slug: string, channel: HttpChannel): void {
    if (this.routes.get(slug) === channel) this.routes.delete(slug);
    this.readHeaders();
    if (this.routes.size === 0) this.close();
  }

  private readHeaders(): void {
    const names = [...new Set([...this.routes.values()].map((route) => route.credential.header))].sort();
    this.tokenHeaders = names.length > 0 ? names : ["authorization"];
  }

  /** No more requests: requests under way finish (their endpoints answer them), the port is free at once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.server.stop();
    this.logRefusals();
  }

  private async take(request: Request, server: Server<undefined>): Promise<Response> {
    const address = server.requestIP(request)?.address ?? "unknown";
    const slug = new URL(request.url).pathname.replace(/^\/+|\/+$/g, "");
    const channel = isHttpSlug(slug) ? this.routes.get(slug) : undefined;
    // A path that is no endpoint's is answered as a known one without its token, after the same work: probing
    // finds no endpoint's name. The token is checked even for a throttled address: behind a router's proxy every
    // caller has the router's address, and strangers guessing must not lock the owner out. A long random token is
    // what stops guessing; the throttle only answers them with less and keeps the log quiet.
    const token = this.check(request.headers, channel?.credential);
    if (!channel || token !== "right") {
      if (this.throttled(address)) return status(429);
      this.failed(address);
      this.refused(channel
        ? `HTTP endpoint /${slug}: a request from ${address} ${token === "missing" ? "without a token" : "with a wrong token"} was refused`
        : `HTTP endpoints on port ${this.port}: a request from ${address} to ${JSON.stringify(`/${slug.slice(0, 60)}`)} was refused: no such endpoint`);
      return status(401);
    }
    if (request.method !== "POST") return status(405, "Use POST", { allow: "POST" });
    // Bun closes a connection silent for its idle timeout, a request waiting for its bot too: one with the token
    // may wait as long as an endpoint ever does.
    server.timeout(request, HTTP_WAIT_MAX_S + 10);
    return channel.take(request);
  }

  /**
   * The same work for every request, whatever its path: every header any endpoint here uses is read and hashed, in
   * one order, and one digest of one size is compared in constant time with the endpoint's (none: with one no
   * request carries). Neither the token's length, how much of it is right, nor which endpoint (if any) the path
   * names shows in the time; a wrong token and none take the same.
   */
  private check(headers: Headers, credential: Credential | undefined): TokenCheck {
    const sent = new Map(this.tokenHeaders.map((name) => [name, sentIn(headers, name)]));
    const at = sent.get(credential?.header ?? this.tokenHeaders[0]!)!;
    const right = timingSafeEqual(at.digest, credential?.digest ?? this.decoy);
    return right && credential ? "right" : at.given ? "wrong" : "missing";
  }

  /** A refusal's line, logged with the others a moment later: writing it is no part of answering the request. */
  private refused(line: string): void {
    if (this.refusals.length < this.refusalLog.backlog) this.refusals.push(line);
    else this.unlogged++;
    if (!this.writing) this.flush ??= setTimeout(() => this.logRefusals(), this.refusalLog.flushMs);
  }

  /**
   * The refusals waiting, written one at a time without holding up the serving loop, those that come meanwhile too;
   * once none waits, one line for those the full backlog left out.
   */
  private logRefusals(): void {
    clearTimeout(this.flush);
    this.flush = undefined;
    if (this.writing) return;
    this.writing = true;
    void (async () => {
      for (;;) {
        const line = this.refusals.shift();
        const left = line === undefined && this.unlogged > 0 ? this.unlogged : 0;
        if (line === undefined && left === 0) break;
        if (left > 0) this.unlogged = 0;
        // A log that cannot be written is no request's business.
        await this.log.errorAsync(line ?? `HTTP endpoints on port ${this.port}: ${left} refusals were not logged (log backlog)`).catch(() => {});
      }
      this.writing = false;
    })();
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
 * is what the bot posts in that place during the turn that answers that message (bound by the message's ref, from
 * its typing signal until it ends), joined (Household posts the turn's closing words, being one-way, when the bot
 * posted nothing anywhere), or the reply text when it waits for nothing, the turn ends silent, or it takes too long.
 * With no bot on it, a request is answered 503 at once. One request waits at a time: another meanwhile gets the
 * reply text at once (its message still goes to the bot). A post of any other turn, or when no request waits,
 * throws, so the bot learns it reached nobody. Nothing else of a chat is here: no buttons (a notice with choices
 * throws, so a card closes at once), no files, no reactions, no status posts, and no deleting a message (a secret
 * sent here stays with the caller).
 */
export class HttpChannel implements Channel {
  readonly inbox = "Requests";
  readonly retainsIncomingSecrets = true;
  readonly oneWay = true;
  private handler?: (message: InboundMessage) => Promise<string | void>;
  private waiter?: Waiter;
  /** What a request is checked against (`HttpListener`): the token's digest, never the token. */
  readonly credential: Credential;
  private readonly options: Omit<HttpEndpointOptions, "token">;
  private mainPlace?: string;
  private replyText: string;
  private waitSeconds: number;
  private readonly sender: SenderRef;

  constructor(readonly listener: HttpListener, { token, ...options }: HttpEndpointOptions) {
    if (!isHttpSlug(options.slug)) throw new Error("an HTTP endpoint's path is lowercase letters, digits and -, starting with a letter");
    this.options = options;
    this.replyText = options.replyText;
    this.waitSeconds = options.waitSeconds;
    this.sender = `http.${options.slug}` as SenderRef;
    this.credential = { header: options.authHeader.toLowerCase(), digest: digest(token) };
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
    // No bot on the endpoint: it goes to nobody (and is logged so), and the caller is told nothing was delivered.
    if (!this.mainPlace) {
      void deliver().catch(() => {});
      return status(503, "No bot is listening on this endpoint");
    }
    // Nothing to wait for: answered at once.
    if (this.waitSeconds === 0 || this.waiter) {
      void deliver().catch(() => {});
      return this.respond([], json);
    }
    const { promise, resolve } = Promise.withResolvers<string[]>();
    const waiter: Waiter = {
      ref: message.ref,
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

  /**
   * The turn that answers a waiting request's message starts: its end is the request's answer. Any other turn (one
   * going on when the request came, or a late one of an earlier request) is not.
   */
  async typing(_place: Place, signal: AbortSignal, answers?: readonly MessageRef[]): Promise<void> {
    const waiter = this.waiter;
    if (!waiter || waiter.signal || signal.aborted || !answers?.includes(waiter.ref)) return;
    waiter.signal = signal;
    signal.addEventListener("abort", waiter.finish, { once: true });
  }

  awaits(answers: readonly MessageRef[]): boolean {
    return this.answering(answers) !== undefined;
  }

  async post(_place: Place, text: string, choices?: Choices, _format?: ReplyMode, answers?: readonly MessageRef[]): Promise<PostRef[]> {
    // Buttons nobody can press would wait for a press forever: the bot learns, and asks in words.
    if (choices?.length) throw new HouseholdError("an HTTP endpoint shows no buttons: ask in words, or send them in another channel");
    const waiter = this.answering(answers ?? []);
    if (!waiter) throw new HouseholdError("no request waits on this HTTP endpoint for this turn: this reply reached nobody (send it in another channel if it matters)");
    waiter.texts.push(text);
    return [this.ref()];
  }

  /** The request waiting for the turn of `answers`, while that turn goes on. */
  private answering(answers: readonly MessageRef[]): Waiter | undefined {
    const waiter = this.waiter;
    return waiter?.signal && !waiter.signal.aborted && answers.includes(waiter.ref) ? waiter : undefined;
  }

  /**
   * Household's words about a request's message go into its answer while it waits (whether or not its turn began:
   * a message that failed to reach the bot never gets one); any other notice reaches no request. A card's choices
   * cannot be shown, so it fails.
   */
  async notice(_place: Place, text: string, choices?: Choices, format?: "plain" | "html", about?: readonly MessageRef[]): Promise<PostRef[]> {
    if (choices?.length) throw new HouseholdError("an HTTP endpoint shows no choices");
    const waiter = this.waiter;
    if (waiter && about?.includes(waiter.ref)) waiter.texts.push(format === "html" ? plainText(text) : text);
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
