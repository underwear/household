import type { Cancel } from "../../plugin-api/index.ts";
import { hostOf, netReason, slackCall, SLACK_API } from "./api.ts";
import type { SlackRuntime } from "./runtime.ts";
import { SOCKET_HOSTS, type SlackSocket, type SlackTransport } from "./transport.ts";

/**
 * A Socket Mode client as a SlackBot drives it: its events (`slack_event`; `error`; `connected`, with the host, at every
 * `hello`), a start and a stop.
 */
export interface SocketClient {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  start(): Promise<unknown>;
  disconnect(): Promise<unknown>;
  /** The host of the socket last opened, for the log: never its URL, whose ticket opens a socket. */
  readonly host?: string;
}

export interface SlackSocketModeOptions {
  appToken: string;
  /** Its transport (`ctx.net`), its timers (the activation's), and redaction of the tickets Slack hands out. */
  runtime: Pick<SlackRuntime, "transport" | "timeout" | "interval" | "mark">;
  /**
   * The Web API `apps.connections.open` is asked at (the real one unless given). Only with the real one are the socket
   * URLs it answers held to Slack's: `wss:` and a host under `slack.com`.
   */
  apiBase?: string;
  /** In place of the runtime's (a test's). */
  transport?: SlackTransport;
  /** As in Slack's SDK: a pong awaited this long, a ping every third of it, a reconnect after it times the failures in a row. */
  clientPingTimeoutMs?: number;
  /** A socket whose server pinged and then stopped is let go after this long. */
  serverPingTimeoutMs?: number;
  /** How long a close frame waits for the server's before the connection is cut. */
  closeTimeoutMs?: number;
  /** The most `apps.connections.open` may take. */
  timeoutMs?: number;
  /** How long a socket may take to open (the transport's 30 s unless given). */
  openTimeoutMs?: number;
  /** The longest wait before a reconnect, however many failures came in a row (30 s). */
  maxReconnectMs?: number;
}

/** What `slack_event` hands over: Slack's payload (`body`) and its acknowledgement, as `@slack/socket-mode` did. */
export interface SlackSocketEvent {
  ack(response?: Record<string, unknown> | string): Promise<void>;
  envelope_id?: unknown;
  type?: unknown;
  body?: unknown;
  retry_num?: unknown;
  retry_reason?: unknown;
  accepts_response_payload?: unknown;
}

/** Refusals of `apps.connections.open` no retry mends (the SDK's `UnrecoverableSocketModeStartError`). */
const FOR_GOOD = new Set(["not_authed", "invalid_auth", "account_inactive", "user_removed_from_team", "team_disabled"]);

/** Slack refused the app-level token for good (`code`, one of Slack's): only a new or fixed token mends it. */
export class SlackAppTokenRefused extends Error {
  constructor(readonly code: string) { super(`Slack refused the app-level token (${code})`); }
}
/**
 * Slack could not be asked for a socket (unreachable, timed out, or an HTTP error), or its socket could not be opened:
 * `reason`, why, as `ctx.net` said it (`netReason`: a host and at most a code, never the socket's URL), when it did.
 */
export class SlackSocketUnavailable extends Error {
  constructor(what: string, readonly reason?: string) { super(reason ? `${what} (${reason})` : what); }
}
/**
 * Slack handed out a socket URL on a host this plugin does not connect to (`host`: its name as a URL reads it, or
 * undefined when it has none worth saying): nothing was dialed. Never the URL, whose ticket opens a socket.
 */
export class SlackSocketHostRefused extends Error {
  constructor(readonly host: string | undefined) { super(`Slack handed out Socket Mode host ${host ?? "(an address that is no host name)"}, which this Household's Slack plugin doesn't connect to`); }
}

/** A socket URL's host name as it may be said: a plain DNS name, else undefined (never anything of its path or query). */
function sayableHost(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    return /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(host) ? host : undefined;
  } catch { return undefined; }
}

interface Connection {
  socket: SlackSocket;
  /** The client's generation it was opened in: one a stop ended is let go and heard no more. */
  generation: number;
  /** A close frame went out. */
  closing: boolean;
  /** The server's close came. */
  closed: boolean;
  /** Let go: its timers cleared, its events ignored. */
  done: boolean;
  /** Told once it is let go (a stop waiting for it). */
  gone: (() => void)[];
  lastPong?: number;
  pingTimer?: Cancel;
  serverPingTimer?: Cancel;
  closeTimer?: Cancel;
}

/**
 * Slack's Socket Mode on `fetch` and a WebSocket, with `@slack/socket-mode` 3.1's rules: `apps.connections.open` with
 * the app token, then its socket; `hello` starts it; every other envelope is handed over with its acknowledgement
 * (`{"envelope_id", "payload"}`); a `disconnect` envelope (`refresh_requested`, `warning`, …), a close, a socket that
 * cannot open, pongs that stop coming and a server's pings that stop all reconnect, after the ping timeout times the
 * failures in a row (at most 30 s). A refusal for good fails a start still waiting; while running, it is an `error`
 * and the client keeps retrying. Nothing is logged here, and no error carries the token or the socket's URL.
 *
 * Each stop begins a new generation: whatever the stopped one still had under way (a call, a wait, a socket opening)
 * checks it after every wait and ends there, so a start right after a stop is the only one that opens a socket.
 */
export class SlackSocketMode implements SocketClient {
  private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  private readonly appToken: string;
  private readonly base: string;
  /** Whether the socket URLs must be Slack's (the real Web API is asked). */
  private readonly slackOnly: boolean;
  private readonly transport: SlackTransport;
  private readonly runtime: SlackSocketModeOptions["runtime"];
  private readonly clientPingTimeoutMs: number;
  private readonly serverPingTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly timeoutMs: number;
  private readonly openTimeoutMs?: number;
  private readonly maxReconnectMs: number;
  private generation = 0;
  private running = false;
  /** The generation an open is under way for, if one is. */
  private opening?: number;
  private failures = 0;
  private connection?: Connection;
  /** A wait (before a reconnect, or the Retry-After of `apps.connections.open`) that a stop cuts short. */
  private delay?: { cancel?: Cancel; resolve: () => void };
  private starts: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  private lastHost?: string;

  constructor(options: SlackSocketModeOptions) {
    if (!options.appToken) throw new Error("Socket Mode needs an app-level token");
    this.appToken = options.appToken;
    const base = options.apiBase ?? SLACK_API;
    this.base = base.endsWith("/") ? base : `${base}/`;
    this.slackOnly = options.apiBase === undefined;
    this.runtime = options.runtime;
    this.transport = options.transport ?? options.runtime.transport;
    this.clientPingTimeoutMs = options.clientPingTimeoutMs ?? 5_000;
    this.serverPingTimeoutMs = options.serverPingTimeoutMs ?? 30_000;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    if (options.openTimeoutMs !== undefined) this.openTimeoutMs = options.openTimeoutMs;
    this.maxReconnectMs = options.maxReconnectMs ?? 30_000;
  }

  get host(): string | undefined { return this.lastHost; }

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]);
    return this;
  }
  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  /** Resolves at the first `hello`, from this socket or one reconnected to; rejects on a refusal for good, or a stop. */
  start(): Promise<void> {
    this.running = true;
    const started = new Promise<void>((resolve, reject) => { this.starts.push({ resolve, reject }); });
    const generation = this.generation;
    if (this.opening !== generation && this.connection?.generation !== generation && !this.delay) void this.open(generation);
    return started;
  }

  /**
   * Ends this generation: a start still waiting fails, a wait is cut short, and the socket is closed (a close frame, then
   * at most `closeTimeoutMs` for the server's); resolves once it is let go.
   */
  disconnect(): Promise<void> {
    this.generation++;
    this.running = false;
    this.cutDelay();
    this.settleStarts(new Error("Slack Socket Mode stopped"));
    const connection = this.connection;
    if (!connection || connection.done) return Promise.resolve();
    return new Promise<void>(resolve => { connection.gone.push(resolve); this.drop(connection); });
  }

  private current(generation: number): boolean { return this.running && generation === this.generation; }

  private async open(generation: number): Promise<void> {
    this.opening = generation;
    try {
      const url = await this.socketUrl(generation);
      if (url === undefined || !this.current(generation)) return;
      let socket: SlackSocket;
      try { socket = await this.transport.socket(url, this.openTimeoutMs === undefined ? {} : { timeoutMs: this.openTimeoutMs }); }
      catch (error) {
        if (!this.current(generation)) return;
        this.emit("error", new SlackSocketUnavailable("Slack's socket could not be opened", netReason(error, hostOf(url))));
        this.reconnect(generation);
        return;
      }
      if (!this.current(generation)) { socket.close(1000); return; }
      this.lastHost = new URL(url).hostname;
      this.attach(socket, generation);
    } catch (error) {
      if (!this.current(generation)) return;
      // A start still waiting fails, and its caller decides; a running client says so and keeps trying.
      if (this.starts.length) { this.settleStarts(error); return; }
      this.emit("error", error);
      this.reconnect(generation);
    } finally { if (this.opening === generation) this.opening = undefined; }
  }

  /** `apps.connections.open`'s socket URL, asked again after a passing refusal; undefined once its generation ended. */
  private async socketUrl(generation: number): Promise<string | undefined> {
    for (;;) {
      const outcome = await slackCall(this.transport, this.base, this.appToken, "apps.connections.open", {}, this.timeoutMs);
      if (!this.current(generation)) return undefined;
      if (outcome.kind === "ok" && typeof outcome.data.url === "string" && outcome.data.url) {
        this.marked(outcome.data.url);
        if (this.slacks(outcome.data.url)) { this.failures = 0; return outcome.data.url; }
        // Never the URL itself, only its host: its ticket opens a socket. Asked again: Slack may hand out a host it takes.
        this.emit("error", new SlackSocketHostRefused(sayableHost(outcome.data.url)));
      }
      if (outcome.kind === "refused" && typeof outcome.error === "string" && FOR_GOOD.has(outcome.error)) throw new SlackAppTokenRefused(outcome.error);
      if (outcome.kind === "http" || outcome.kind === "request") throw new SlackSocketUnavailable("Slack could not be asked for a Socket Mode connection", outcome.kind === "request" ? outcome.reason : undefined);
      // As the SDK paused its queue for a 429's Retry-After before it tried again.
      if (outcome.kind === "rate-limited" && outcome.retryAfter !== undefined) await this.wait(outcome.retryAfter * 1000);
      if (!this.current(generation)) return undefined;
      await this.wait(this.backoff());
      if (!this.current(generation)) return undefined;
    }
  }

  /**
   * Whether a socket URL may be opened: any, against a Web API of the caller's; else wss on one of the Socket Mode hosts
   * the plugin declares (`SOCKET_HOSTS`), the only ones `ctx.net` would connect to.
   */
  private slacks(url: string): boolean {
    if (!this.slackOnly) return true;
    try {
      const { protocol, hostname, username, password, port } = new URL(url);
      return protocol === "wss:" && !username && !password && !port && SOCKET_HOSTS.includes(hostname);
    } catch { return false; }
  }

  /** The socket URL's ticket (and the URL), kept out of every line Household writes: a ticket opens a socket. */
  private marked(url: string): void {
    // By its app (the app token's public part, `xapp-1-A…`): each app's latest ticket in its own slot.
    const app = this.appToken.split("-").slice(0, 3).join("-");
    this.runtime.mark(`socket-mode/${app}/url`, url);
    try {
      const ticket = new URL(url).searchParams.get("ticket");
      if (ticket) this.runtime.mark(`socket-mode/${app}/ticket`, ticket);
    } catch { /* not a URL: the socket's open refuses it */ }
  }

  private backoff(): number {
    this.failures += 1;
    return Math.min(this.maxReconnectMs, this.clientPingTimeoutMs * this.failures);
  }
  /** Waits `ms` on the activation's timers; once it has ended no timer is set, and the wait ends at once (its generation checked next). */
  private wait(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const delay: { cancel?: Cancel; resolve: () => void } = { resolve };
      this.delay = delay;
      const cancel = this.runtime.timeout(() => { if (this.delay === delay) this.delay = undefined; resolve(); }, ms);
      if (cancel === undefined) { if (this.delay === delay) this.delay = undefined; resolve(); return; }
      delay.cancel = cancel;
    });
  }
  private cutDelay(): void {
    const delay = this.delay;
    if (!delay) return;
    this.delay = undefined;
    delay.cancel?.();
    delay.resolve();
  }
  private reconnect(generation: number): void {
    if (!this.current(generation) || this.delay) return;
    void this.wait(this.backoff()).then(() => { if (this.current(generation)) void this.open(generation); });
  }

  private attach(socket: SlackSocket, generation: number): void {
    const connection: Connection = { socket, generation, closing: false, closed: false, done: false, gone: [] };
    this.connection = connection;
    socket.onMessage(data => this.message(connection, data));
    socket.onClose(() => { connection.closed = true; this.drop(connection); });
    socket.onPong?.(() => { connection.lastPong = Date.now(); });
    socket.onPing?.(() => this.serverPinged(connection));
    this.pingSlack(connection);
  }

  private message(connection: Connection, data: string | Uint8Array): void {
    if (connection.done || !this.current(connection.generation) || typeof data !== "string") return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const envelope = parsed as Record<string, unknown>;
    if (envelope.type === "hello") {
      if (this.lastHost) this.emit("connected", this.lastHost);
      this.settleStarts();
      return;
    }
    if (envelope.type === "disconnect") { this.drop(connection); return; }
    const event: SlackSocketEvent = {
      ack: async (response = {}) => this.send(envelope.envelope_id, response),
      envelope_id: envelope.envelope_id, type: envelope.type, body: envelope.payload,
      retry_num: envelope.retry_attempt, retry_reason: envelope.retry_reason, accepts_response_payload: envelope.accepts_response_payload,
    };
    this.emit("slack_event", event);
  }

  /** An acknowledgement, on the socket open now: none while it closes. */
  private send(id: unknown, response: Record<string, unknown> | string): void {
    const connection = this.connection;
    if (!connection || connection.done || connection.closing || connection.closed || !this.current(connection.generation)) throw new Error("Slack's socket is not open");
    connection.socket.send(JSON.stringify({ envelope_id: id, payload: { ...(typeof response === "string" ? { text: response } : response) } }));
  }

  /** Pings every third of the ping timeout; more than three unanswered, or a pong older than the timeout, lets it go. */
  private pingSlack(connection: Connection): void {
    const socket = connection.socket;
    if (!socket.ping) return;
    let unanswered = 0;
    connection.pingTimer = this.runtime.interval(() => {
      const now = Date.now();
      try {
        socket.ping!(`Ping from client (${now})`);
        unanswered = connection.lastPong === undefined ? unanswered + 1 : 0;
      } catch { this.drop(connection); return; }
      const dead = connection.lastPong === undefined ? unanswered > 3 : now - connection.lastPong > this.clientPingTimeoutMs;
      if (dead) this.drop(connection);
    }, this.clientPingTimeoutMs / 3);
  }
  private serverPinged(connection: Connection): void {
    if (connection.done) return;
    connection.serverPingTimer?.();
    connection.serverPingTimer = this.runtime.timeout(() => this.drop(connection), this.serverPingTimeoutMs);
  }

  /** A close frame, unless one went or came already: then the connection is let go at once. */
  private drop(connection: Connection): void {
    if (connection.done) return;
    if (connection.closed || connection.closing) { this.letGo(connection); return; }
    connection.closing = true;
    connection.closeTimer = this.runtime.timeout(() => this.letGo(connection), this.closeTimeoutMs);
    // No timer once the activation has ended: nothing waits for the server's close then.
    if (connection.closeTimer === undefined) { try { connection.socket.close(1000); } catch { /* already gone */ } this.letGo(connection); return; }
    try { connection.socket.close(1000); } catch { this.letGo(connection); }
  }
  private letGo(connection: Connection): void {
    if (connection.done) return;
    connection.done = true;
    connection.pingTimer?.();
    connection.serverPingTimer?.();
    connection.closeTimer?.();
    if (!connection.closed) { try { connection.socket.terminate?.(); } catch { /* already gone */ } }
    for (const resolve of connection.gone.splice(0)) resolve();
    if (this.connection !== connection) return;
    this.connection = undefined;
    this.reconnect(connection.generation);
  }

  private settleStarts(error?: unknown): void {
    for (const start of this.starts.splice(0)) {
      if (error === undefined) start.resolve(); else start.reject(error);
    }
  }
}
