import type { PluginNet } from "../../plugin-api/index.ts";

/**
 * How the Slack client reaches Slack: an https request and a WebSocket, as the plugin host's `ctx.net.fetch` and
 * `ctx.net.socket` give them (`netTransport`): a redirect comes back as the 3xx it is (`follow: 0`), `timeoutMs` bounds
 * the whole exchange, `maxBytes` the body as it is read (16 MiB unless said), `socket` resolves once the socket is open
 * and closes it (1009) on a message over `maxMessageBytes` (4 MiB unless said).
 *
 * The hosts the client contacts (the plugin's `outbound.hosts`, exactly): `slack.com` (the Web API, Socket Mode's
 * `apps.connections.open`), `files.slack.com` (private file downloads, and the upload URL Slack hands out, which the
 * client takes only there), and the WebSocket hosts `apps.connections.open` answers with (`wss-primary.slack.com`,
 * `wss-backup.slack.com`).
 */
/**
 * The Socket Mode hosts the plugin connects to: those its manifest declares (QA saw Slack hand out these two alone). One
 * Slack hands out beyond them is refused before anything is dialed, and said as needing an update of Household.
 */
export const SOCKET_HOSTS: readonly string[] = ["wss-primary.slack.com", "wss-backup.slack.com"];

export interface SlackFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  signal?: AbortSignal;
  /** The most the whole exchange may take, its body read included (30 s unless said). */
  timeoutMs?: number;
  /** The most the body may be as it is read (16 MiB unless said): beyond, the read fails. */
  maxBytes?: number;
  /** `ctx.net`'s headers kept across origins on a followed redirect; the client follows none (`follow: 0`). */
  keepHeaders?: string[];
}

export interface SlackSocketOptions {
  protocols?: string[];
  /** How long it may take to open (30 s unless said). */
  timeoutMs?: number;
  /** The most one message may be (4 MiB unless said); a larger one closes the socket (1009). */
  maxMessageBytes?: number;
}

/** A WebSocket open to Slack: the members of `PluginSocket` the client uses. */
export interface SlackSocket {
  /** The subprotocol the server chose, or "". */
  readonly protocol: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: string | Uint8Array) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
  /**
   * A ping frame out, the peer's pings and pongs in, and cutting the connection without waiting for the closing handshake
   * (`ctx.net`'s sockets have them all). A socket without them (a test's) gets no liveness check and waits out a close.
   */
  ping?(data: string): void;
  onPing?(listener: () => void): void;
  onPong?(listener: () => void): void;
  terminate?(): void;
}

export interface SlackTransport {
  fetch(url: string | URL, init?: SlackFetchInit): Promise<Response>;
  socket(url: string, options?: SlackSocketOptions): Promise<SlackSocket>;
}

/**
 * The client's transport over the plugin's `ctx.net`: every request to a host the manifest declares, screened, pinned
 * and bounded by Household, never following a redirect (`follow: 0`, a 3xx given back); every socket a wss one to such
 * a host, with ping frames, their events and `terminate`.
 */
export function netTransport(net: Required<Pick<PluginNet, "fetch" | "socket">>): SlackTransport {
  return {
    fetch: (url, init = {}) => net.fetch(url, {
      method: init.method ?? "GET", follow: 0,
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      ...(init.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}),
      ...(init.maxBytes !== undefined ? { maxBytes: init.maxBytes } : {}),
      ...(init.keepHeaders ? { keepHeaders: init.keepHeaders } : {}),
    }),
    async socket(url, options = {}) {
      const socket = await net.socket(url, {
        ...(options.protocols ? { protocols: options.protocols } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxMessageBytes !== undefined ? { maxMessageBytes: options.maxMessageBytes } : {}),
      });
      return {
        get protocol() { return socket.protocol; },
        send: (data) => socket.send(data),
        close: (code, reason) => socket.close(code, reason),
        onMessage: (listener) => socket.onMessage(listener),
        onClose: (listener) => socket.onClose(listener),
        ping: (data) => socket.ping(data),
        onPing: (listener) => socket.onPing(() => listener()),
        onPong: (listener) => socket.onPong(() => listener()),
        terminate: () => socket.terminate(),
      };
    },
  };
}
