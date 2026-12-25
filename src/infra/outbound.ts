/*
 * The connection under a plugin's `ctx.net` (p4-design.md §2.2 step 4): one HTTP exchange or one WebSocket to an address
 * the rules screened, never to a name. The URL holds the address, so nothing resolves the name again (no rebinding
 * window); TLS is checked against the host through `serverName`, and the `host` header says it. No environment proxy
 * (Bun's `fetch` honours `HTTP(S)_PROXY` unless told `proxy: false`), no connection kept for another request
 * (`keepalive: false`), no redirect followed underneath (the rules re-check every hop). The MITM's pattern for upstream
 * calls (infra/mitm-server.ts). This is the seam tests replace (`DaemonDeps.outbound.dialer`), below every rule.
 */

/** Where one connection goes: the screened address and port, the name TLS is checked against, and the `host` header. */
export interface PinnedTarget {
  /** An IP address, as screened (or a local test server's, for a host `HOUSEHOLD_OUTBOUND_ORIGINS` names). */
  address: string;
  port: number;
  /** "http" only for a local test server `HOUSEHOLD_OUTBOUND_ORIGINS` names. */
  scheme: "https" | "http";
  /** The canonical host: what the certificate must be for. */
  serverName: string;
  /** The `host` header: the host, with its port when not 443. */
  authority: string;
}

/** One request as the dialer sends it: everything the rules decided. */
export interface DialRequest {
  method: string;
  /** The path and the query. */
  path: string;
  headers: Headers;
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null;
  signal: AbortSignal;
}

/** What opens connections for `ctx.net`: one HTTP exchange, or one WebSocket, each on a connection of its own. */
export interface OutboundDialer {
  fetch(target: PinnedTarget, request: DialRequest): Promise<Response>;
  socket(target: PinnedTarget, path: string, protocols: readonly string[]): WebSocket;
}

/** Bun's WebSocket constructor with its options: the DOM library's type (tsconfig's `lib`) hides that overload. */
const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;

/** An address as a URL holds it: an IPv6 one bracketed. */
const urlHost = (address: string) => (address.includes(":") ? `[${address}]` : address);

/**
 * The production dialer. `ca` replaces the system's roots (tests' own CA only: production never gives one).
 */
export function pinnedDialer(options: { ca?: string } = {}): OutboundDialer {
  const tls = (target: PinnedTarget) => (target.scheme === "https" ? { tls: { serverName: target.serverName, ...(options.ca ? { ca: options.ca } : {}) } } : {});
  return {
    fetch(target, request) {
      const headers = new Headers(request.headers);
      headers.set("host", target.authority);
      return fetch(`${target.scheme}://${urlHost(target.address)}:${target.port}${request.path}`, {
        method: request.method,
        headers,
        body: request.body,
        ...(request.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
        redirect: "manual",
        keepalive: false,
        proxy: false,
        signal: request.signal,
        ...tls(target),
      });
    },
    socket(target, path, protocols) {
      // Bun's WebSocket takes the address in the URL, the name in `tls.serverName` and the `host` header (checked by
      // its tests: the certificate is verified against the name), follows no redirect, and reads no proxy variable.
      const options: Bun.WebSocketOptions = { headers: { host: target.authority }, protocols: [...protocols], ...tls(target) };
      return new BunWebSocket(`${target.scheme === "https" ? "wss" : "ws"}://${urlHost(target.address)}:${target.port}${path}`, options);
    },
  };
}
