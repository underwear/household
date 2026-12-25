import { slackCall, SLACK_API } from "./api";
import { bunTransport, type SlackSocket, type SlackTransport } from "./transport";

/** A Socket Mode client as a SlackBot drives it: its events (`slack_event`, `error`), a start and a stop. */
export interface SocketClient {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  start(): Promise<unknown>;
  disconnect(): Promise<unknown>;
  /** The host of the socket last opened, for the log: never its URL, whose ticket opens a socket. */
  readonly host?: string;
}

export interface SlackSocketModeOptions {
  appToken: string;
  /** The Web API `apps.connections.open` is asked at (the real one unless given). */
  apiBase?: string;
  transport?: SlackTransport;
  /** As in Slack's SDK: a pong awaited this long, a ping every third of it, a reconnect after it times the failures in a row. */
  clientPingTimeoutMs?: number;
  /** A socket whose server pinged and then stopped is let go after this long. */
  serverPingTimeoutMs?: number;
  /** How long a close frame waits for the server's before the connection is cut. */
  closeTimeoutMs?: number;
  /** The most `apps.connections.open` may take. */
  timeoutMs?: number;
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

class SocketModeRefused extends Error {}

interface Connection {
  socket: SlackSocket;
  /** A close frame went out. */
  closing: boolean;
  /** The server's close came. */
  closed: boolean;
  /** Let go: its timers cleared, its events ignored. */
  done: boolean;
  lastPong?: number;
  pingTimer?: ReturnType<typeof setInterval>;
  serverPingTimer?: ReturnType<typeof setTimeout>;
  closeTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Slack's Socket Mode on `fetch` and a WebSocket, with `@slack/socket-mode` 3.1's rules: `apps.connections.open` with
 * the app token, then its socket; `hello` starts it; every other envelope is handed over with its acknowledgement
 * (`{"envelope_id", "payload"}`); a `disconnect` envelope (`refresh_requested`, `warning`, …), a close, a socket that
 * cannot open, pongs that stop coming and a server's pings that stop all reconnect, after the ping timeout times the
 * failures in a row (at most 30 s). A refusal for good fails a start still waiting; while running, it is an `error`
 * and the client keeps retrying. Nothing is logged here, and no error carries the token or the socket's URL.
 */
export class SlackSocketMode implements SocketClient {
  private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  private readonly appToken: string;
  private readonly base: string;
  private readonly transport: SlackTransport;
  private readonly clientPingTimeoutMs: number;
  private readonly serverPingTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly timeoutMs: number;
  private readonly maxReconnectMs: number;
  private shuttingDown = false;
  private opening = false;
  private failures = 0;
  private connection?: Connection;
  /** A wait (before a reconnect, or the Retry-After of `apps.connections.open`) that a stop cuts short. */
  private delay?: { timer: ReturnType<typeof setTimeout>; resolve: () => void };
  private starts: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  private stops: (() => void)[] = [];
  private lastHost?: string;

  constructor(options: SlackSocketModeOptions) {
    if (!options.appToken) throw new Error("Socket Mode needs an app-level token");
    this.appToken = options.appToken;
    const base = options.apiBase ?? SLACK_API;
    this.base = base.endsWith("/") ? base : `${base}/`;
    this.transport = options.transport ?? bunTransport();
    this.clientPingTimeoutMs = options.clientPingTimeoutMs ?? 5_000;
    this.serverPingTimeoutMs = options.serverPingTimeoutMs ?? 30_000;
    this.closeTimeoutMs = options.closeTimeoutMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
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
    this.shuttingDown = false;
    const started = new Promise<void>((resolve, reject) => { this.starts.push({ resolve, reject }); });
    if (!this.connection && !this.opening && !this.delay) void this.open();
    return started;
  }

  /** Closes the socket (a close frame, then at most `closeTimeoutMs` for the server's) and stops reconnecting. */
  disconnect(): Promise<void> {
    this.shuttingDown = true;
    this.cutDelay();
    const connection = this.connection;
    if (!connection) { this.stopped(); return Promise.resolve(); }
    return new Promise<void>(resolve => { this.stops.push(resolve); this.drop(connection); });
  }

  private async open(): Promise<void> {
    this.opening = true;
    try {
      const url = await this.socketUrl();
      if (url === undefined || this.shuttingDown) return;
      let socket: SlackSocket;
      try { socket = await this.transport.socket(url); }
      catch {
        if (this.shuttingDown) return;
        this.emit("error", new Error("Slack's socket could not be opened"));
        this.reconnect();
        return;
      }
      if (this.shuttingDown) { socket.close(1000); return; }
      this.lastHost = hostOf(url);
      this.attach(socket);
    } catch (error) {
      if (this.shuttingDown) return;
      // A start still waiting fails, and its caller decides; a running client says so and keeps trying.
      if (this.starts.length) { this.settleStarts(error); return; }
      this.emit("error", error);
      this.reconnect();
    } finally { this.opening = false; }
  }

  /** `apps.connections.open`'s socket URL, asked again after a passing refusal; undefined once stopping. */
  private async socketUrl(): Promise<string | undefined> {
    for (;;) {
      const outcome = await slackCall(this.transport, this.base, this.appToken, "apps.connections.open", {}, this.timeoutMs);
      if (this.shuttingDown) return undefined;
      if (outcome.kind === "ok" && typeof outcome.data.url === "string" && outcome.data.url) {
        this.failures = 0;
        return outcome.data.url;
      }
      if (outcome.kind === "refused" && typeof outcome.error === "string" && FOR_GOOD.has(outcome.error)) throw new SocketModeRefused(`Slack refused Socket Mode: ${outcome.error}`);
      if (outcome.kind === "http" || outcome.kind === "request") throw new SocketModeRefused("Slack could not be asked for a Socket Mode connection");
      // As the SDK paused its queue for a 429's Retry-After before it tried again.
      if (outcome.kind === "rate-limited" && outcome.retryAfter !== undefined) await this.wait(outcome.retryAfter * 1000);
      if (this.shuttingDown) return undefined;
      await this.wait(this.backoff());
      if (this.shuttingDown) return undefined;
    }
  }

  private backoff(): number {
    this.failures += 1;
    return Math.min(this.maxReconnectMs, this.clientPingTimeoutMs * this.failures);
  }
  private wait(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.delay = undefined; resolve(); }, ms);
      this.delay = { timer, resolve };
    });
  }
  private cutDelay(): void {
    const delay = this.delay;
    if (!delay) return;
    this.delay = undefined;
    clearTimeout(delay.timer);
    delay.resolve();
  }
  private reconnect(): void {
    if (this.shuttingDown || this.delay) return;
    void this.wait(this.backoff()).then(() => { if (!this.shuttingDown) void this.open(); });
  }

  private attach(socket: SlackSocket): void {
    const connection: Connection = { socket, closing: false, closed: false, done: false };
    this.connection = connection;
    socket.onMessage(data => this.message(connection, data));
    socket.onClose(() => { connection.closed = true; this.drop(connection); });
    socket.onPong?.(() => { connection.lastPong = Date.now(); });
    socket.onPing?.(() => this.serverPinged(connection));
    this.pingSlack(connection);
  }

  private message(connection: Connection, data: string | Uint8Array): void {
    if (connection.done || typeof data !== "string") return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const envelope = parsed as Record<string, unknown>;
    if (envelope.type === "hello") { this.settleStarts(); return; }
    if (envelope.type === "disconnect") { this.drop(connection); return; }
    const event: SlackSocketEvent = {
      ack: async (response = {}) => this.send(envelope.envelope_id, response),
      envelope_id: envelope.envelope_id, type: envelope.type, body: envelope.payload,
      retry_num: envelope.retry_attempt, retry_reason: envelope.retry_reason, accepts_response_payload: envelope.accepts_response_payload,
    };
    this.emit("slack_event", event);
  }

  /** An acknowledgement, on the socket open now. */
  private send(id: unknown, response: Record<string, unknown> | string): void {
    const connection = this.connection;
    if (!connection || connection.done || connection.closing || connection.closed) throw new Error("Slack's socket is not open");
    connection.socket.send(JSON.stringify({ envelope_id: id, payload: { ...(typeof response === "string" ? { text: response } : response) } }));
  }

  /** Pings every third of the ping timeout; more than three unanswered, or a pong older than the timeout, lets it go. */
  private pingSlack(connection: Connection): void {
    const socket = connection.socket;
    if (!socket.ping) return;
    let unanswered = 0;
    connection.pingTimer = setInterval(() => {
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
    clearTimeout(connection.serverPingTimer);
    connection.serverPingTimer = setTimeout(() => this.drop(connection), this.serverPingTimeoutMs);
  }

  /** A close frame, unless one went or came already: then the connection is let go at once. */
  private drop(connection: Connection): void {
    if (connection.done) return;
    if (connection.closed || connection.closing) { this.letGo(connection); return; }
    connection.closing = true;
    connection.closeTimer = setTimeout(() => this.letGo(connection), this.closeTimeoutMs);
    try { connection.socket.close(1000); } catch { this.letGo(connection); }
  }
  private letGo(connection: Connection): void {
    if (connection.done) return;
    connection.done = true;
    clearInterval(connection.pingTimer);
    clearTimeout(connection.serverPingTimer);
    clearTimeout(connection.closeTimer);
    if (!connection.closed) { try { connection.socket.terminate?.(); } catch { /* already gone */ } }
    if (this.connection !== connection) return;
    this.connection = undefined;
    if (!this.shuttingDown) this.reconnect();
    else this.stopped();
  }

  private stopped(): void {
    for (const resolve of this.stops.splice(0)) resolve();
    this.settleStarts(new Error("Slack Socket Mode stopped"));
  }
  private settleStarts(error?: unknown): void {
    for (const start of this.starts.splice(0)) {
      if (error === undefined) start.resolve(); else start.reject(error);
    }
  }
}

function hostOf(url: string): string | undefined {
  try { return new URL(url).hostname; } catch { return undefined; }
}
