import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Cancel, Channel, Choices, InboundMessage, ListenOptions, MessageRef, Place, PluginConnection, PluginServer, PostRef, ReplyMode, SenderRef } from "../../plugin-api/index.ts";
import { HTTP_WAIT_MAX_S, isHttpSlug } from "./kind.ts";
import { REFUSAL_FOLDING, RefusalFolding, sourceOf, type RefusalLine } from "./refusals.ts";

/** The most a request may carry: dictated text, not files. */
const BODY_MAX = 16 * 1024;
/** Requests without the token an address may make in a window; after them it is refused until the window ends. */
const FAILURES = { max: 10, windowMs: 10 * 60_000, addresses: 1000 };
/**
 * Refusals are logged a moment after the first (`flushMs`), one write at a time, problem lines first: at most
 * `backlog` information lines and `problems` problem lines wait to be written, those past them are counted and said in
 * one line, ahead of the information waiting. Windows over are looked for every `sweepMs`; a listener closing waits
 * up to `drainMs` for what it still has to write. A source's repeats are folded (`RefusalFolding`, its options the
 * rest).
 */
const REFUSALS = { flushMs: 20, backlog: 1000, problems: 100, sweepMs: 60_000, drainMs: 2000, ...REFUSAL_FOLDING };

/** Where an endpoint's server writes what it refuses and what goes wrong (the plugin's log: the event log). */
export interface HttpLog {
  info(message: string): void;
  error(message: string): void;
  /** As `info` and `error`, written without holding up the serving loop (refusals). */
  infoAsync(message: string): Promise<void>;
  errorAsync(message: string): Promise<void>;
}

/**
 * What the endpoints run on, as the plugin's `ctx` and `lib` give it: a server on an address and port
 * (`ctx.net.listen`), timers (`ctx.timers`), a log, the owner's error and the outcome of a message kept queued. Each of
 * the plugin's refuses once it is turned off: what waits on a timer then does without one (`later`).
 */
export interface HttpRuntime {
  listen(bind: string, port: number, fetch: (request: Request, connection: PluginConnection) => Promise<Response>, options: ListenOptions): PluginServer;
  timers: { timeout(fn: () => void, ms: number): Cancel; interval(fn: () => void, ms: number): Cancel };
  log: HttpLog;
  /** An error whose words a bot or the owner reads as they are (`lib.userError`). */
  userError(message: string): Error;
  /** What a message handler answers for a message it keeps queued because its bot cannot run now (`lib.QUEUED_UNAVAILABLE`). */
  queuedUnavailable: string;
}

/** A timer, or none once the plugin is off (its timers refuse then): whoever waits on it does without. */
function later(timers: HttpRuntime["timers"], fn: () => void, ms: number): Cancel | undefined {
  try { return timers.timeout(fn, ms); } catch { return undefined; }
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
  /**
   * How long a request answered without waiting for a turn (`waitSeconds` 0, or one behind a waiting request) waits
   * for its message to be taken, to say whether its bot can run now (2 s unless given).
   */
  admissionMs?: number;
}

/** A request held for its bot's turn: the words it gets, and the turn they come from once it starts. */
interface Waiter {
  /** The request's message: only the turn that answers it is its answer. */
  ref: MessageRef;
  /** That turn, once its typing began: its posts are the answer, its end is the request's. */
  signal?: AbortSignal;
  texts: string[];
  /** Its bot cannot run now: the message is kept and queued, and the request is answered so at once. */
  unavailable?: true;
  finish(): void;
}

/** What a request whose bot cannot run now is answered: its message is kept, and reaches the bot once it can. */
const UNAVAILABLE_REPLY = "Queued: the bot can't run right now. Your message is kept, and reaches it once it can.";

const digest = (value: string) => createHash("sha256").update(value).digest();
/** A short fingerprint of a path, to tell paths apart in the log without writing them. */
const pathDigest = (path: string) => `#${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;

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
 * method. Refusals are logged a moment later, together, off the request's path: as information, an address's repeats
 * folded, and one problem line for an address that keeps on (`RefusalFolding`).
 */
export class HttpListener {
  private readonly routes = new Map<string, HttpChannel>();
  private readonly failures = new Map<string, { count: number; since: number }>();
  /** What a path that is no endpoint's is compared with: no request carries it. */
  private readonly decoy = digest(randomUUID());
  /** Every header the endpoints here take their tokens in, lower case, in a fixed order: each request reads them all. */
  private tokenHeaders: string[] = ["authorization"];
  private readonly server: PluginServer;
  /** Lines waiting to be logged, problems apart, how many of each found their backlog full, and the write under way. */
  private refusals: string[] = [];
  private problems: string[] = [];
  private unlogged = 0;
  private unloggedProblems = 0;
  /** When the backlog last left refusals out as a problem line: one such line per window, the rest information. */
  private backlogProblemAt?: number;
  private flush?: Cancel;
  private writer?: Promise<void>;
  private readonly folding: RefusalFolding;
  private readonly sweep: Cancel;
  /** The port it listens on, kept: lines said once the server has stopped still name it. */
  private readonly boundPort: number;
  closed = false;

  /** `idleSeconds`: how long a connection may sit silent before it is authorized (Bun's own default; tests shorten it). */
  constructor(readonly bindAddress: string, port: number, readonly runtime: HttpRuntime, private readonly now = Date.now, idleSeconds = 10, private readonly refusalLog = REFUSALS) {
    this.server = runtime.listen(bindAddress, port, (request, connection) => this.take(request, connection), { maxBodyBytes: BODY_MAX, idleSeconds });
    this.boundPort = this.server.port;
    const at = `HTTP endpoints on port ${this.boundPort}`;
    const within = `within ${Math.round(refusalLog.windowMs / 60_000)} min`;
    this.folding = new RefusalFolding((line) => this.refused(line), {
      alarm: (source, count) => `${at}: ${count} requests from ${source} were refused ${within} (no such endpoint, or no or a wrong token): someone may be probing for endpoints or guessing a token`,
      spread: (count) => `${at}: ${count} requests were refused ${within}, from however many addresses: someone may be probing for endpoints or guessing a token`,
      others: (count, sources, span) => `${at}: ${count} more requests from ${sources} other addresses (too many to count one by one) were refused ${span}`,
    }, now, refusalLog);
    this.sweep = runtime.timers.interval(() => this.folding.expire(), refusalLog.sweepMs);
  }

  private get log(): HttpLog {
    return this.runtime.log;
  }

  get port(): number {
    return this.boundPort;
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

  /** `channel` answers no more; the last one to leave closes the server (and waits for its log, as `close`). */
  async leave(slug: string, channel: HttpChannel): Promise<void> {
    if (this.routes.get(slug) === channel) this.routes.delete(slug);
    this.readHeaders();
    if (this.routes.size === 0) await this.close();
  }

  private readHeaders(): void {
    const names = [...new Set([...this.routes.values()].map((route) => route.credential.header))].sort();
    this.tokenHeaders = names.length > 0 ? names : ["authorization"];
  }

  /**
   * The plugin is turned off (or Household stops): closed at once, and every line still waiting (the counts not said
   * yet among them) handed to the log now, while it still writes, instead of one at a time. The log writes them in
   * order; nothing here waits for it.
   */
  closeNow(): void {
    // Shut without starting the one-at-a-time writer: its first line would be written a moment later, past the log.
    this.shut();
    this.flush?.();
    this.flush = undefined;
    for (let next = this.nextLine(); next; next = this.nextLine()) {
      const line = next;
      try { void (line.level === "error" ? this.log.errorAsync(line.text) : this.log.infoAsync(line.text)).catch(() => {}); } catch { /* the log is closed already */ }
    }
  }

  /**
   * No more requests: requests under way finish (their endpoints answer them), the port is free at once. The counts
   * not said yet are said, and it resolves once everything is written, or after `drainMs` at most (a stuck log does
   * not hold up a shutdown).
   */
  close(): Promise<void> {
    if (this.shut()) this.logRefusals();
    const writer = this.writer;
    if (!writer) return Promise.resolve();
    let cancel: Cancel | undefined;
    const late = new Promise<void>((resolve) => {
      cancel = later(this.runtime.timers, resolve, this.refusalLog.drainMs);
      if (!cancel) resolve(); // the plugin is off: nothing to wait for that could still be written
    });
    return Promise.race([writer, late]).finally(() => cancel?.());
  }

  /** No more requests, the port free, the counts not said yet queued to be said; false when it was closed already. */
  private shut(): boolean {
    if (this.closed) return false;
    this.closed = true;
    void this.server.stop();
    this.sweep();
    this.folding.stop();
    return true;
  }

  private async take(request: Request, connection: PluginConnection): Promise<Response> {
    // Counted by its source: an IPv6 address by its /64.
    const source = sourceOf(connection.address);
    const slug = new URL(request.url).pathname.replace(/^\/+|\/+$/g, "");
    const channel = isHttpSlug(slug) ? this.routes.get(slug) : undefined;
    // A path that is no endpoint's is answered as a known one without its token, after the same work: probing
    // finds no endpoint's name. The token is checked even for a throttled address: behind a router's proxy every
    // caller has the router's address, and strangers guessing must not lock the owner out. A long random token is
    // what stops guessing; the throttle only answers them with less and keeps the log quiet.
    const token = this.check(request.headers, channel?.credential);
    if (!channel || token !== "right") {
      // A throttled request is refused too: it counts towards the address's problem line.
      const throttled = this.throttled(source);
      if (!throttled) this.failed(source);
      // Once closed, nothing more is counted: its counts are said already.
      if (!this.closed) this.refusedFor(source, slug, channel, token);
      return status(throttled ? 429 : 401);
    }
    if (request.method !== "POST") return status(405, "Use POST", { allow: "POST" });
    // Bun closes a connection silent for its idle timeout, a request waiting for its bot too: one with the token
    // may wait as long as an endpoint ever does.
    connection.keepOpen(HTTP_WAIT_MAX_S + 10);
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

  /**
   * A refusal for the folding. An unknown path is said by its length and a short digest, never as sent: it may carry
   * what a caller meant as a token (a misplaced query, a path pasted whole).
   */
  private refusedFor(source: string, slug: string, channel: HttpChannel | undefined, token: TokenCheck): void {
    if (channel) {
      const carried = token === "missing" ? "without a token" : "with a wrong token";
      this.folding.refused({ source, reason: `/${slug} ${token}`, text: `HTTP endpoint /${slug}: a request from ${source} ${carried} was refused`,
        more: (count, span) => `HTTP endpoint /${slug}: ${count} more requests from ${source} ${carried} were refused ${span}` });
      return;
    }
    const at = `HTTP endpoints on port ${this.boundPort}`;
    const path = `/${slug}`;
    this.folding.refused({ source, reason: "no such endpoint", text: `${at}: a request from ${source} to a path of ${path.length} characters (${pathDigest(path)}) was refused: no such endpoint`,
      more: (count, span) => `${at}: ${count} more requests from ${source} to paths that are no endpoint's were refused ${span}` });
  }

  /**
   * A line about refusals, logged with the others a moment later: writing it is no part of answering the request.
   * Problem lines and information wait apart, each up to its bound; those past it are counted.
   */
  private refused(line: RefusalLine): void {
    const [queue, bound] = line.level === "error" ? [this.problems, this.refusalLog.problems] : [this.refusals, this.refusalLog.backlog];
    if (queue.length < bound) queue.push(line.text);
    else if (line.level === "error") this.unloggedProblems++;
    else this.unlogged++;
    if (!this.writer) this.flush ??= later(this.runtime.timers, () => this.logRefusals(), this.refusalLog.flushMs);
  }

  /**
   * The lines waiting, written one at a time without holding up the serving loop, those that come meanwhile too:
   * problems first, then the line for those a full backlog left out (`backlogLine`), then information.
   */
  private logRefusals(): void {
    this.flush?.();
    this.flush = undefined;
    if (this.writer) return;
    this.writer = (async () => {
      for (;;) {
        const next = this.nextLine();
        if (!next) break;
        // A log that cannot be written (the plugin off) is no request's business.
        await Promise.resolve().then(() => (next.level === "error" ? this.log.errorAsync(next.text) : this.log.infoAsync(next.text))).catch(() => {});
      }
      this.writer = undefined;
    })();
  }

  private nextLine(): RefusalLine | undefined {
    const problem = this.problems.shift();
    if (problem !== undefined) return { level: "error", text: problem };
    if (this.unlogged > 0 || this.unloggedProblems > 0) return this.backlogLine();
    const info = this.refusals.shift();
    return info === undefined ? undefined : { level: "info", text: info };
  }

  /**
   * The lines a full backlog left out: a flood, from however many addresses, so a problem line, once per window
   * (`windowMs`); more within it are information.
   */
  private backlogLine(): RefusalLine {
    const now = this.now();
    const problem = this.backlogProblemAt === undefined || now - this.backlogProblemAt >= this.refusalLog.windowMs;
    if (problem) this.backlogProblemAt = now;
    const [left, problems] = [this.unlogged, this.unloggedProblems];
    [this.unlogged, this.unloggedProblems] = [0, 0];
    return { level: problem ? "error" : "info", text: `HTTP endpoints on port ${this.boundPort}: ${left} refusals were not logged (log backlog)${problems ? `, nor ${problems} problem lines` : ""}` };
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

  /** The plugin is turned off: a request still waiting is answered at once, with what it has (its listener closes). */
  answerNow(): void {
    this.waiter?.finish();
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

  /** A request still waiting is answered at once, with what it has; the last endpoint waits for the listener's log. */
  async stop(): Promise<void> {
    this.handler = undefined;
    this.waiter?.finish();
    await this.listener.leave(this.options.slug, this);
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
    const { runtime } = this.listener;
    const deliver = () => handler(message).catch((error) => {
      try { runtime.log.error(`HTTP endpoint /${this.options.slug}: a request was not passed on (${(error as Error).message})`); } catch { /* the plugin is off */ }
      throw error;
    });
    // No bot on the endpoint: it goes to nobody (and is logged so), and the caller is told nothing was delivered.
    if (!this.mainPlace) {
      void deliver().catch(() => {});
      return status(503, "No bot is listening on this endpoint");
    }
    // Nothing to wait for: answered once its message is taken (a moment, at most `admissionMs`), with the reply text,
    // or, its bot unable to run now, that it is queued.
    if (this.waitSeconds === 0 || this.waiter) {
      const delivering = deliver();
      delivering.catch(() => {});
      return (await this.admitted(delivering)) === runtime.queuedUnavailable ? this.queuedUnavailable(json) : this.respond([], json);
    }
    const { promise, resolve } = Promise.withResolvers<string[]>();
    let cancel: Cancel | undefined;
    const waiter: Waiter = {
      ref: message.ref,
      texts: [],
      finish: () => {
        if (this.waiter === waiter) this.waiter = undefined;
        cancel?.();
        resolve(waiter.texts);
      },
    };
    this.waiter = waiter;
    cancel = later(runtime.timers, waiter.finish, this.waitSeconds * 1000);
    // The plugin turned off meanwhile: no turn is waited for, the request is answered with the reply text.
    if (!cancel) waiter.finish();
    // A caller that hangs up is waited for no more: what the bot says next reaches nobody.
    request.signal.addEventListener("abort", waiter.finish, { once: true });
    void deliver().then((outcome) => {
      if (outcome !== runtime.queuedUnavailable) return;
      waiter.unavailable = true;
      waiter.finish();
    }, waiter.finish);
    const texts = await promise;
    return waiter.unavailable ? this.queuedUnavailable(json) : this.respond(texts, json);
  }

  /** What the handler made of a message, waited for at most `admissionMs`: undefined if it failed or takes longer. */
  private async admitted(delivering: Promise<string | void>): Promise<string | void> {
    let cancel: Cancel | undefined;
    const late = new Promise<undefined>((resolve) => {
      cancel = later(this.listener.runtime.timers, () => resolve(undefined), this.options.admissionMs ?? 2000);
      if (!cancel) resolve(undefined); // the plugin is off: not waited for
    });
    try {
      return await Promise.race([delivering.catch(() => undefined), late]);
    } finally {
      cancel?.();
    }
  }

  /** Its bot cannot run now: the message is kept and queued (never why). */
  private queuedUnavailable(json: boolean): Response {
    if (json) return Response.json({ reply: UNAVAILABLE_REPLY, answered: false, queued: true, unavailable: true }, { status: 202, headers: { "cache-control": "no-store" } });
    return status(202, UNAVAILABLE_REPLY);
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
    if (choices?.length) throw this.listener.runtime.userError("an HTTP endpoint shows no buttons: ask in words, or send them in another channel");
    const waiter = this.answering(answers ?? []);
    if (!waiter) throw this.listener.runtime.userError("no request waits on this HTTP endpoint for this turn: this reply reached nobody (send it in another channel if it matters)");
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
    if (choices?.length) throw this.listener.runtime.userError("an HTTP endpoint shows no choices");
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
