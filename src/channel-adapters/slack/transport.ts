/**
 * How the Slack client reaches Slack: an https request and a WebSocket. Shaped as the plugin host's `ctx.net.fetch`
 * and `ctx.net.socket` (`PluginFetchInit`, `PluginSocketOptions`, `PluginSocket`), so that moving the client into a
 * plugin swaps this alone: a redirect comes back as the 3xx it is (`follow: 0`), `timeoutMs` bounds the whole
 * exchange, `maxBytes` the body as it is read (16 MiB unless said), `socket` resolves once the socket is open and
 * closes it (1009) on a message over `maxMessageBytes` (4 MiB unless said).
 *
 * The hosts the client contacts (for the plugin's `outbound.hosts`): `slack.com` (the Web API, Socket Mode's
 * `apps.connections.open`), `files.slack.com` (private file downloads, the upload URL Slack hands out), and the
 * WebSocket host `apps.connections.open` answers with (`wss-primary.slack.com`, `wss-backup.slack.com`).
 */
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

/** A WebSocket open to Slack: `PluginSocket`'s members, and the liveness ones a socket may offer besides. */
export interface SlackSocket {
  /** The subprotocol the server chose, or "". */
  readonly protocol: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: string | Uint8Array) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
  /**
   * Beyond `PluginSocket` today: a ping frame out, the peer's pings and pongs in, and cutting the connection without
   * waiting for the closing handshake. Without them the client checks no liveness and waits out a close.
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

const TIMEOUT_MS = 30_000;
const BODY_BYTES = 16 * 1024 * 1024;
const MESSAGE_BYTES = 4 * 1024 * 1024;
/** Statuses whose response carries no body. */
const NO_BODY = new Set([101, 204, 205, 304]);

/** `response` with its body read through a count: past `maxBytes`, the read fails. */
function capped(response: Response, maxBytes: number): Response {
  if (!response.body || NO_BODY.has(response.status)) return response;
  let read = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      read += chunk.byteLength;
      if (read > maxBytes) controller.error(new Error(`Slack's answer is larger than ${maxBytes} bytes`));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Bun's own `fetch` and `WebSocket`, unpinned (P4.3b moves the client onto `ctx.net`, which pins them). */
export function bunTransport(): SlackTransport {
  return {
    async fetch(url, init = {}) {
      const timeout = AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS);
      const response = await fetch(url, {
        method: init.method ?? "GET", headers: init.headers, body: init.body, redirect: "manual",
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
      return capped(response, init.maxBytes ?? BODY_BYTES);
    },
    socket(url, options = {}) {
      const ws = new WebSocket(url, options.protocols ?? []);
      ws.binaryType = "arraybuffer";
      const maxMessageBytes = options.maxMessageBytes ?? MESSAGE_BYTES;
      // Bun's WebSocket offers ping frames, their events and `terminate`; the DOM's type does not name them.
      const bun = ws as unknown as { ping(data: string): void; terminate(): void };
      return new Promise<SlackSocket>((resolve, reject) => {
        const timer = setTimeout(() => fail(), options.timeoutMs ?? TIMEOUT_MS);
        function settle() { clearTimeout(timer); ws.onopen = null; ws.onerror = null; ws.onclose = null; }
        // The URL carries Socket Mode's ticket: never in the error.
        function fail() { settle(); try { bun.terminate(); } catch { /* not open */ } reject(new Error("Slack's socket did not open")); }
        ws.onerror = fail;
        ws.onclose = fail;
        ws.onopen = () => {
          settle();
          resolve({
            get protocol() { return ws.protocol; },
            send: data => ws.send(data),
            close: (code, reason) => ws.close(code, reason),
            onMessage: listener => {
              ws.onmessage = (event: MessageEvent) => {
                const data = typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer);
                const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
                if (size > maxMessageBytes) { ws.close(1009, "message too big"); return; }
                listener(data);
              };
            },
            onClose: listener => { ws.onclose = (event: CloseEvent) => listener(event.code, event.reason); },
            ping: data => bun.ping(data),
            onPing: listener => ws.addEventListener("ping", () => listener()),
            onPong: listener => ws.addEventListener("pong", () => listener()),
            terminate: () => bun.terminate(),
          });
        };
      });
    },
  };
}
