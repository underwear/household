import type { Cancel } from "../../plugin-api/index.ts";
import type { SlackApi } from "./api.ts";
import { isSlackError, SlackWebApi } from "./api.ts";
import type { SlackIdentity } from "./kind.ts";
import type { SlackPayload } from "./events.ts";
import type { SlackRuntime } from "./runtime.ts";
import { SlackAppTokenRefused, SlackSocketHostRefused, SlackSocketMode, SlackSocketUnavailable, type SocketClient } from "./socket.ts";
import type { SlackTransport } from "./transport.ts";
export type { SocketClient } from "./socket.ts";

export interface SlackChat { take(body: SlackPayload): Promise<void>; }
export interface SlackBotOptions {
  token: string; appToken: string;
  /** What the bot is given of Household: Slack through `ctx.net`, its records, its log and timers. */
  runtime: SlackRuntime;
  claimIdentity?(identity: string, bot: SlackBot): void;
  releaseIdentity?(bot: SlackBot): void;
  /** In place of the Web API and Socket Mode over the runtime's transport (a test's). */
  api?: SlackApi; socket?: () => SocketClient;
}

/**
 * A Socket Mode `slack_event` as the client hands it over (typed loosely, as Slack's SDK did): Slack's payload, an object
 * whose fields `take` reads as optional, and the acknowledgement. Undefined for anything else.
 */
function slackEvent(event: unknown): { body: SlackPayload; ack: () => Promise<unknown> } | undefined {
  if (typeof event !== "object" || event === null || !("body" in event) || !("ack" in event)) return undefined;
  const { body, ack } = event;
  if (typeof body !== "object" || body === null || Array.isArray(body) || typeof ack !== "function") return undefined;
  return { body, ack: async () => ack() };
}

/**
 * What the log and the channel's problem say while Slack can't be reached (the socket reconnecting, every 30 s at most):
 * why, as `ctx.net` said it, when it did (`reason`, a host and at most a code).
 */
const unreachable = (reason?: string) => `Slack can't be reached${reason ? ` (${reason})` : ""}; Household keeps reconnecting`;
/**
 * The same when the bot could not connect at all (from its start): the network, when `ctx.net` said why; else its tokens or
 * Socket Mode may be why.
 */
const notConnected = (reason?: string) => `Slack connection failed (${reason ?? "check the bot and app tokens, and that Socket Mode is on"}); Household tries again every 30 s`;
/** Why a call or the socket got no answer, as `ctx.net` said it (`SlackError.reason`, `SlackSocketUnavailable.reason`). */
const reasonOf = (error: unknown): string | undefined => (isSlackError(error) || error instanceof SlackSocketUnavailable ? error.reason : undefined);

/** One socket per installed bot; no user token, public listener, or credentials inside a pet. */
export class SlackBot {
  readonly api: SlackApi;
  readonly runtime: SlackRuntime;
  readonly transport: SlackTransport;
  private readonly chats = new Map<string, SlackChat>();
  private socket?: SocketClient;
  private generation = 0;
  private retry?: Cancel;
  private identity?: Promise<SlackIdentity>;
  private queue = Promise.resolve();
  private readonly inFlight = new Set<string>();
  /** The Socket Mode hosts and upload hosts said in the log: each once (QA's list of the hosts Slack hands out). */
  private readonly socketHosts = new Set<string>();
  private readonly uploadHosts = new Set<string>();
  /** Why the socket cannot connect for good now (Slack refused the app-level token), in the owner's words. */
  private refused?: string;
  /**
   * Why the socket is down for now (Slack can't be reached, or the first connection failed), in the owner's words: said
   * once as it goes down, and again only once it is back (an outage tries again every 30 s at most: never a line each).
   */
  private down?: string;
  /**
   * What this outage has said in the log already (each why once: an outage whose reason alternates, a name that does not
   * resolve, then a time-out, is not a line every try); forgotten once a socket is up.
   */
  private readonly downSaid = new Set<string>();
  /**
   * Why the socket cannot connect until Household is updated: Slack hands out a Socket Mode host the plugin does not
   * connect to (never an outage); each such host said in the log once.
   */
  private unsupported?: string;
  private readonly unsupportedHosts = new Set<string>();
  constructor(readonly options: SlackBotOptions) {
    this.runtime = options.runtime;
    this.transport = options.runtime.transport;
    // Both tokens kept out of every line Household writes, by its app (the app token's public part, `xapp-1-A…`).
    const app = options.appToken.split("-").slice(0, 3).join("-");
    options.runtime.mark(`bot/${app}/token`, options.token);
    options.runtime.mark(`bot/${app}/app-token`, options.appToken);
    this.api = options.api ?? new SlackWebApi(options.token, options.runtime);
  }
  me(): Promise<SlackIdentity> {
    return this.identity ??= this.api.call<SlackIdentity>("auth.test").then(me => {
      if (!me.bot_id || !/^T[A-Z0-9]+$/.test(me.team_id)) throw new Error("Slack bot identity is invalid");
      if (this.chats.size) this.options.claimIdentity?.(`${me.team_id}:${me.bot_id}`, this);
      return me;
    }).catch(error => { this.identity = undefined; throw error; });
  }
  /** Why this bot's channels do not receive now: Slack refused its app-level token, or can't be reached. Undefined: they receive. */
  problem(): string | undefined { return this.refused ?? this.unsupported ?? this.down; }
  /** An upload's host, said in the log the first time it is seen. */
  uploadingTo(host: string): void {
    if (this.uploadHosts.has(host)) return;
    this.uploadHosts.add(host);
    this.runtime.log.info(`Slack file uploads go to ${host}`);
  }
  /** Slack refused the app-level token: said once for as long as it refuses with the same code. */
  private refusedBy(error: SlackAppTokenRefused): void {
    const problem = `Slack refused the app-level token (${error.code}): check it`;
    if (this.refused === problem) return;
    this.refused = problem;
    this.runtime.log.error(problem);
  }
  /** Slack handed out a Socket Mode host the plugin does not connect to: its host said once, the channel's problem until a socket is up. */
  private hostRefused(error: SlackSocketHostRefused): void {
    const host = error.host ?? "(an address that is no host name)";
    if (!this.unsupportedHosts.has(host)) { this.unsupportedHosts.add(host); this.runtime.log.error(error.message); }
    this.unsupported = `${error.message}: Household needs an update to connect (Slack itself answers); it keeps trying`;
  }
  /** The socket is down for now, for `problem`: said when that is new (not each try), the channel's problem until it is back. */
  private wentDown(problem: string): void {
    if (this.down === problem) return;
    this.down = problem;
    if (this.downSaid.has(problem)) return;
    this.downSaid.add(problem);
    this.runtime.log.error(problem);
  }
  /** A socket is up (on `host`, when the client says): a refusal or an outage is over, and a host not seen before is said. */
  private connected(host: string | undefined): void {
    if (this.refused) { this.refused = undefined; this.runtime.log.info("Slack accepts the app-level token again"); }
    if (this.down) { this.down = undefined; this.runtime.log.info("Slack is reachable again: Socket Mode connected"); }
    this.downSaid.clear();
    this.unsupported = undefined;
    if (host === undefined) return;
    if (this.socketHosts.has(host)) return;
    this.socketHosts.add(host);
    // The host alone (Slack hands out several), never the URL: its ticket opens a socket.
    this.runtime.log.info(`Slack Socket Mode connected to ${host}`);
  }
  add(chat: string, handler: SlackChat): void {
    this.chats.set(chat, handler);
    if (!this.socket && !this.retry) void this.connect();
  }
  async leave(chat: string, handler: SlackChat): Promise<void> {
    if (this.chats.get(chat) === handler) this.chats.delete(chat);
    if (this.chats.size) return;
    await this.halt();
    await this.queue;
    this.identity = undefined;
    this.refused = undefined;
    this.down = undefined;
    this.downSaid.clear();
    this.unsupported = undefined;
    this.options.releaseIdentity?.(this);
  }
  /** Its socket closed and no reconnect waiting: the plugin is turned off (or Household stops), or its last chat left. */
  async halt(): Promise<void> {
    this.generation++;
    this.retry?.(); this.retry = undefined;
    const socket = this.socket; this.socket = undefined;
    await socket?.disconnect();
  }
  private async connect(): Promise<void> {
    const generation = ++this.generation;
    const socket = this.options.socket?.() ?? new SlackSocketMode({ appToken: this.options.appToken, runtime: this.runtime });
    this.socket = socket;
    socket.on("slack_event", (event: unknown) => {
      const { body, ack } = slackEvent(event) ?? {};
      if (!body || !ack) { this.runtime.log.error("Slack event of an unknown shape ignored; no content logged"); return; }
      // Slack requires a fast acknowledgement. Core owns durable delivery after take().
      void ack().catch(() => this.runtime.log.error("Slack acknowledgement failed"));
      void this.take(body).catch(() => this.runtime.log.error("Slack event delivery failed; no message content logged"));
    });
    socket.on("error", (error: unknown) => {
      if (this.generation !== generation) return;
      if (error instanceof SlackAppTokenRefused) this.refusedBy(error);
      else if (error instanceof SlackSocketHostRefused) this.hostRefused(error);
      else this.wentDown(unreachable(reasonOf(error)));
    });
    socket.on("connected", (host: unknown) => { if (this.generation === generation) this.connected(typeof host === "string" ? host : undefined); });
    try {
      await this.me();
      if (this.generation !== generation || !this.chats.size) return;
      await socket.start();
      if (this.generation !== generation) { await socket.disconnect(); return; }
      // A client that says no `connected` (a test's) is said connected here, once.
      if (socket.host === undefined) { if (this.refused || this.down) this.connected(undefined); this.runtime.log.info("Slack Socket Mode connected"); }
      else this.connected(socket.host);
    } catch (error) {
      await socket.disconnect().catch(() => {});
      if (this.generation !== generation) return;
      this.socket = undefined;
      if (error instanceof SlackAppTokenRefused) this.refusedBy(error);
      else this.wentDown(notConnected(reasonOf(error)));
      if (this.chats.size) this.retry = this.runtime.timeout(() => { this.retry = undefined; void this.connect(); }, 30_000);
    }
  }
  /** Shared by the real socket and the local protocol test harness. No unconfigured chat is dispatched. */
  async take(body: SlackPayload): Promise<void> {
    const me = await this.me();
    const team = body.team_id ?? body.team?.id;
    if (team !== me.team_id) return;
    const channel = body.event?.channel ?? body.event?.item?.channel ?? body.channel?.id ?? body.container?.channel_id;
    if (!channel || !channel.startsWith("D")) return;
    const chat = this.chats.get(`${team}:${channel}`);
    if (!chat) return;
    if ((body.event?.message ?? body.event)?.user === me.user_id) return;
    const id = body.event_id ?? (body.type === "block_actions" ? `${body.user?.id}:${body.container?.message_ts ?? body.message?.ts}:${body.actions?.[0]?.action_ts}` : undefined);
    if (!id) return;
    const key = `slack.${team}.${me.bot_id}.seen`;
    const seen: string[] = JSON.parse(this.runtime.state.get(key) ?? "[]");
    if (seen.includes(id) || this.inFlight.has(id)) return;
    if (this.inFlight.size >= 200) throw new Error("Slack inbound queue is full");
    this.inFlight.add(id);
    const work = this.queue.then(async () => {
      if (this.chats.get(`${team}:${channel}`) !== chat) return;
      await chat.take(body);
      const latest: string[] = JSON.parse(this.runtime.state.get(key) ?? "[]");
      this.runtime.state.set(key, JSON.stringify([...latest, id].slice(-1000)));
    });
    this.queue = work.catch(() => {});
    try { await work; } finally { this.inFlight.delete(id); }
  }
}
