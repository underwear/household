/**
 * How the Slack client reaches Slack: an https request and a WebSocket. Shaped as the plugin host's `ctx.net.fetch`
 * and `ctx.net.socket` (`PluginFetchInit`, `PluginSocket`), so that moving the client into a plugin swaps this alone:
 * a redirect comes back as the 3xx it is (`follow: 0`), `timeoutMs` bounds the whole exchange, and `socket` resolves
 * once the socket is open.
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
}

/** A WebSocket open to Slack: `PluginSocket`'s members, and the liveness ones a socket may offer besides. */
export interface SlackSocket {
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
  socket(url: string): Promise<SlackSocket>;
}

const TIMEOUT_MS = 30_000;

/** Bun's own `fetch` and `WebSocket`, unpinned (P4.3b moves the client onto `ctx.net`, which pins them). */
export function bunTransport(): SlackTransport {
  return {
    fetch(url, init = {}) {
      const timeout = AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS);
      return fetch(url, {
        method: init.method ?? "GET", headers: init.headers, body: init.body, redirect: "manual",
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
    },
    socket(url) {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      // Bun's WebSocket offers ping frames, their events and `terminate`; the DOM's type does not name them.
      const bun = ws as unknown as { ping(data: string): void; terminate(): void };
      return new Promise<SlackSocket>((resolve, reject) => {
        const timer = setTimeout(() => fail(), TIMEOUT_MS);
        function settle() { clearTimeout(timer); ws.onopen = null; ws.onerror = null; ws.onclose = null; }
        // The URL carries Socket Mode's ticket: never in the error.
        function fail() { settle(); try { bun.terminate(); } catch { /* not open */ } reject(new Error("Slack's socket did not open")); }
        ws.onerror = fail;
        ws.onclose = fail;
        ws.onopen = () => {
          settle();
          resolve({
            send: data => ws.send(data),
            close: (code, reason) => ws.close(code, reason),
            onMessage: listener => { ws.onmessage = (event: MessageEvent) => listener(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer)); },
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
