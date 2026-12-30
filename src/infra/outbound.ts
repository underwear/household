import { checkServerIdentity, type PeerCertificate } from "node:tls";

/*
 * The connection under a plugin's `ctx.net` (p4-design.md §2.2 step 4): one HTTP exchange or one WebSocket to an address
 * the rules screened, never to a name. The URL holds the address, so nothing resolves the name again (no rebinding
 * window); TLS is checked against the host through `serverName`, and the `host` header says it. No environment proxy
 * (Bun's `fetch` honours `HTTP(S)_PROXY` unless told `proxy: false`), no connection kept for another request
 * (`keepalive: false`), no redirect followed underneath (the rules re-check every hop). The MITM's pattern for upstream
 * calls (infra/mitm-server.ts). This is the seam tests replace (`DaemonDeps.outbound.dialer`), below every rule.
 *
 * No connection kept: Bun's `fetch` pools kept connections process-wide, by the address, the port, the name TLS checked
 * and its TLS options (measured on Bun 1.4.4: two names on one address get a connection each), never by plugin, and
 * Household can neither see nor empty that pool. So a kept connection would outlive its plugin's generation (a disable,
 * a reload) and serve another plugin's request; nothing here relies on a key Bun does not document. What a fresh
 * connection costs (a reset while it opens) is met by one retry instead (`DialFailure.unsent`, app/plugin-net.ts).
 */

/**
 * A request the dialer could not complete (no answer came). `unsent`: provably no byte of it was written, so it cannot
 * have taken effect. Over TLS: it failed before the server's certificate was checked, or the check refused the name.
 * Bun checks the certificate within the handshake (`checkServerIdentity`, which it calls on every connection: it resumes
 * no session), waits for that check to return, and writes the request only once the handshake is done and the check
 * passed (measured on Bun 1.4.4, held by test/app/plugin-net-retry.test.ts). Over plain http (a test origin): its
 * connection was refused. Anything else (a reset after the certificate passed, a close mid-answer) may have reached the
 * server; a code (ECONNREFUSED) never overrides a certificate that passed. `code`: the transport's own (ECONNRESET…),
 * when it gave one. Its message never holds the URL.
 */
export class DialFailure extends Error {
  constructor(readonly code: string | undefined, readonly unsent: boolean) {
    super(`the connection failed${code ? ` (${code})` : ""}${unsent ? " before the request was sent" : ""}`);
    this.name = "DialFailure";
  }
}

/** Whether a dial's failure provably sent nothing (`DialFailure.unsent`): any other error may have reached the server. */
export const unsentDial = (error: unknown): boolean => error instanceof DialFailure && error.unsent;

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
  /** The response, or a failure: a `DialFailure` saying whether nothing was sent, or the signal's reason once it aborted. */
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
    async fetch(target, request) {
      const headers = new Headers(request.headers);
      headers.set("host", target.authority);
      // Whether the handshake got as far as the certificate, and whether its name passed: until it has, nothing of the
      // request can have been written. The check itself is the standard one, against the name (Bun's own when none is
      // given, which this one replaces; the chain is Bun's still).
      let certified = false;
      let refusedName = false;
      const checked = target.scheme === "https" ? { tls: {
        serverName: target.serverName, ...(options.ca ? { ca: options.ca } : {}),
        checkServerIdentity: (_host: string, cert: PeerCertificate) => {
          certified = true;
          const refusal = checkServerIdentity(target.serverName, cert);
          if (refusal) refusedName = true;
          return refusal;
        },
      } } : {};
      try {
        return await fetch(`${target.scheme}://${urlHost(target.address)}:${target.port}${request.path}`, {
          method: request.method,
          headers,
          body: request.body,
          ...(request.body instanceof ReadableStream ? { duplex: "half" as const } : {}),
          redirect: "manual",
          keepalive: false,
          proxy: false,
          signal: request.signal,
          ...checked,
        });
      } catch (error) {
        if (request.signal.aborted) throw error;
        const code = (error as { code?: unknown } | null)?.code;
        const known = typeof code === "string" ? code : undefined;
        throw new DialFailure(known, target.scheme === "https" ? !certified || refusedName : known === "ECONNREFUSED");
      }
    },
    socket(target, path, protocols) {
      // Bun's WebSocket takes the address in the URL, the name in `tls.serverName` and the `host` header (checked by
      // its tests: the certificate is verified against the name), follows no redirect, and reads no proxy variable.
      const options: Bun.WebSocketOptions = { headers: { host: target.authority }, protocols: [...protocols], ...tls(target) };
      return new BunWebSocket(`${target.scheme === "https" ? "wss" : "ws"}://${urlHost(target.address)}:${target.port}${path}`, options);
    },
  };
}
