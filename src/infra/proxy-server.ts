import net from "node:net";
import { decide, PET_TOKEN_HEADER, privateReason, type Identify, type PetIdentity, type Subject, type SubjectRule } from "../core/egress";
import { formatEndpoint, parseTarget, within, type Endpoint, type Reach } from "../core/network-policy";
import type { Interceptor, RequestLogEntry } from "./mitm-server";
import { ownAddresses, screenHost, systemResolve, type Resolve } from "./public-resolve";

export interface ConnectLogEntry {
  kind: "connect";
  ts: string;
  verdict: "ALLOW" | "DENY" | "FAIL";
  subject?: Subject;
  /** The pet calling, once identified. */
  pet?: string;
  source: string;
  method: string;
  target: string;
  /** The tunnel goes through the interceptor, which logs each request inside it. */
  intercepted?: boolean;
  /** A plain-HTTP request (amendment 8), sent on as it came: never intercepted. Its path is never logged. */
  plain?: true;
  /** The address the tunnel went to, for a host that may reach public addresses only (the one checked). */
  address?: string;
  reason?: string;
  /** A deny by the network policy (not an unknown caller, a revoked capability or the gateway's own fault). */
  policy?: true;
  /** The same deny came this many more times after the first was logged (at `since`), the last at `last`: one line. */
  repeated?: { count: number; since: string; last: string };
}

/** What the gateway tells of a connection or an intercepted request: an entry of the Household event log. */
export type ProxyLogEntry = ConnectLogEntry | RequestLogEntry;

export interface ProxyTimeouts {
  /** From accept to a complete request head. */
  headMs: number;
  /** For the upstream TCP connect. Established tunnels have no idle timeout: model streams are long-lived. */
  connectMs: number;
  /** How long an error response may linger before the socket is destroyed. */
  lingerMs: number;
}

export interface ProxyOptions {
  host: string;
  port: number;
  /** Read on every request, so a policy reload applies to the next one. */
  rules: () => SubjectRule[];
  /** Which pet calls (the gateway's one identity seam); asked once per CONNECT. None: refused. */
  identify: Identify;
  /**
   * The host can bind an accepted socket to its capability generation and revoke it later; told once the tunnel's
   * destination is settled: by name (`any`), or the one address checked (`pinned` to it).
   */
  identified?: (socket: net.Socket, pet: PetIdentity, target: Endpoint, opened: Reach) => void;
  /** Where tunnels to hosts whose requests get the caller's key are piped; absent when no subject has such hosts. */
  interceptor?: Interceptor;
  log: (entry: ConnectLogEntry) => void;
  timeouts?: Partial<ProxyTimeouts>;
  /** How a host that may reach public addresses only is resolved (once, before the connect); tests stub it. */
  resolve?: Resolve;
  /** This machine's addresses, never reached but by an exact entry the owner wrote; tests stub it. */
  ownAddresses?: () => string[];
  /** The most bytes of a plain-HTTP request's body (`PLAIN_MAX_BODY` unless a test says). */
  plainMaxBody?: number;
  /** The port a plain-HTTP request is sent on: 80, judged as 80 always; only a test points it at its own server. */
  plainPort?: number;
}

const DEFAULT_TIMEOUTS: ProxyTimeouts = { headMs: 10_000, connectMs: 10_000, lingerMs: 2_000 };
const MAX_HEAD_BYTES = 16 * 1024;
const ESTABLISHED = "HTTP/1.1 200 Connection Established\r\n\r\n";
/** The most of a plain-HTTP request's body the proxy passes on (amendment 8: bounded bodies). */
export const PLAIN_MAX_BODY = 8 * 1024 * 1024;
/**
 * The headers a plain-HTTP request never takes past the proxy: the caller's credentials for it, and the hop-by-hop
 * ones (RFC 9110 §7.6.1), besides whatever its `Connection` header names. Its `Host` is the target's, and it goes with
 * `Connection: close`: one request per connection.
 */
const HOP_BY_HOP = new Set(["proxy-authorization", "proxy-authenticate", "proxy-connection", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "host"]);

/**
 * What a refused caller is told: one fixed line per kind. Why (an address a name resolves to, a resolver's or a
 * connect's error) goes only to the log: a pet must not map the host's network by the answers it gets.
 */
const TOLD = {
  request: "only CONNECT host:port, or a plain http:// request to port 80, is accepted",
  body: "a plain-HTTP request's body must have a Content-Length within the limit",
  caller: "not a known bot",
  policy: "not allowed by the network policy",
  gateway: "the gateway cannot open this tunnel",
  unreachable: "cannot reach this host",
};

/**
 * HTTP CONNECT proxy. Parses the request, lets core `decide` judge it and logs every attempt once:
 * ALLOW (tunnel up), DENY (403) or FAIL (allowed, but no tunnel: 502), the reason in the log only. A tunnel to a
 * host whose requests get the caller's key goes to the interceptor instead of straight to the target.
 *
 * A plain `http://` request in absolute form to port 80 (amendment 8) is judged the same way, as `host:80`, and its
 * address screened the same way; it is then sent on as it is, never intercepted and never given a secret (a
 * placeholder in it stays a placeholder), without the caller's proxy credentials or hop-by-hop headers, its body
 * bounded by a Content-Length (`PLAIN_MAX_BODY`), one request per connection. Its path is never logged.
 */
export function startProxy(options: ProxyOptions): Promise<net.Server> {
  const timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
  // Half-open on both legs: a client may send its FIN and still wait for the reply.
  const server = net.createServer({ allowHalfOpen: true }, (client) => new Connection(client, options, timeouts));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve(server));
  });
}

class Connection {
  private readonly source: string;
  private head = Buffer.alloc(0);
  private readonly headTimer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly client: net.Socket,
    private readonly options: ProxyOptions,
    private readonly timeouts: ProxyTimeouts,
  ) {
    this.source = client.remoteAddress ?? "";
    client.on("error", () => client.destroy());
    client.on("data", this.onData);
    client.on("end", this.onEarlyEnd);
    // Absolute, not idle: a byte every few seconds must not keep a socket of the shared gateway forever.
    this.headTimer = setTimeout(() => {
      this.stopReadingHead();
      this.deny(`no complete request within ${timeouts.headMs} ms`, TOLD.request);
    }, timeouts.headMs);
    client.once("close", () => clearTimeout(this.headTimer));
  }

  private readonly onEarlyEnd = () => this.client.destroy(); // closed without sending a request

  private readonly onData = (chunk: Buffer) => {
    this.head = Buffer.concat([this.head, chunk]);
    const end = this.head.indexOf("\r\n\r\n");
    if (end === -1 && this.head.length <= MAX_HEAD_BYTES) return;
    this.stopReadingHead();
    if (end === -1) return this.deny(`request head larger than ${MAX_HEAD_BYTES} bytes`, TOLD.request);
    const [requestLine = "", ...headerLines] = this.head.subarray(0, end).toString("latin1").split("\r\n");
    const headers = new Map<string, string>();
    for (const line of headerLines) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
    }
    this.handle(requestLine, headers, this.head.subarray(end + 4), headerLines);
  };

  private stopReadingHead(): void {
    clearTimeout(this.headTimer);
    this.client.off("data", this.onData);
    this.client.off("end", this.onEarlyEnd);
    this.client.pause();
  }

  private handle(requestLine: string, headers: Map<string, string>, rest: Buffer, headerLines: string[]): void {
    const [method = "", target = "", version = ""] = requestLine.split(" ");
    const plain = method !== "CONNECT" ? plainRequest(method, target, version) : undefined;
    const endpoint = method === "CONNECT" ? parseTarget(target) : plain?.endpoint;
    if (!endpoint) {
      // A plain request's path is never logged: only its method, and its host when it names one.
      return this.deny("only TCP tunnels through CONNECT host:port, or plain http:// requests to port 80, are allowed by Household", TOLD.request, { method, target: method === "CONNECT" ? target : plainHost(target) });
    }
    const logged = plain ? formatEndpoint(endpoint) : target;
    // Who calls, once: the tunnel's every request is that pet's.
    const pet = this.options.identify({ source: this.source, header: (name) => headers.get(name.toLowerCase()) });
    if (!pet) {
      // No credentials at all is the first half of proxy authentication (git and libcurl send theirs only once asked):
      // asked for them, it is not logged as a refusal. Credentials that name no pet are.
      if (headers.has("proxy-authorization") || headers.has(PET_TOKEN_HEADER)) this.log("DENY", { method, target: logged, reason: `${this.source} is not a known bot` });
      // Git/libcurl negotiates proxy authentication: a 403 never prompts it to send its credentials.
      return this.reply("407 Proxy Authentication Required", TOLD.caller, 'Proxy-Authenticate: Basic realm="Household"\r\n');
    }
    const judged = this.judge(pet, endpoint, !!plain);
    if ("refused" in judged) return this.deny(judged.refused, judged.told, { method, target: logged, subject: judged.subject, pet: pet.pet });
    if (plain) {
      const malformed = plainHeadProblem(headerLines);
      if (malformed) return this.deny(malformed, TOLD.request, { method, target: logged, subject: judged.subject, pet: pet.pet });
      const body = plainBody(headers, this.options.plainMaxBody ?? PLAIN_MAX_BODY, headerLines);
      if ("refused" in body) return this.deny(body.refused, TOLD.body, { method, target: logged, subject: judged.subject, pet: pet.pet });
      // One request per connection: bytes past its body that came with it (a second request) are refused, not sent.
      if (rest.length > body.length) return this.deny("a plain-HTTP request with more after its body (a second request) is refused", TOLD.request, { method, target: logged, subject: judged.subject, pet: pet.pet });
      return void this.forward(plain, body.length, headerLines, pet, rest, judged, { method, target: logged, subject: judged.subject, pet: pet.pet });
    }
    void this.tunnel(endpoint, pet, rest, judged, { method, target, subject: judged.subject, pet: pet.pet });
  }

  /**
   * The pet's rules, as they are now, on `endpoint`: refused (why, and what it is told), or how to open the tunnel.
   * `plain`: a plain-HTTP request, never intercepted (no secret is ever filled in over plain HTTP).
   */
  private judge(pet: PetIdentity, endpoint: Endpoint, plain = false): Refused | Allowed {
    const decision = decide(this.options.rules(), pet, endpoint);
    if (decision.verdict === "deny") return { refused: decision.reason, told: TOLD.policy, subject: decision.subject };
    if (plain) return { subject: decision.subject, reach: decision.reach };
    const interceptor = decision.intercept ? this.options.interceptor : undefined;
    // The daemon keeps policy and leaf in step, so this means a broken gateway: refuse, don't half-work.
    if (decision.intercept && !interceptor) return { refused: "credential interception is not available on this gateway", told: TOLD.gateway, subject: decision.subject };
    return { subject: decision.subject, interceptor, reach: decision.reach };
  }

  /**
   * Opens the tunnel: to the interceptor or to the host by name (`any`: an exact entry the owner wrote), else to an
   * address checked for it (public; for a pinned grant one of its addresses), the CONNECT judged again once it has
   * resolved.
   */
  private async tunnel(endpoint: Endpoint, pet: PetIdentity, rest: Buffer, allowed: Allowed, request: Request): Promise<void> {
    let state: "connecting" | "open" | "done" = "connecting";
    let upstream: net.Socket | undefined;
    // Before any lookup: a client that leaves while its host resolves is logged once, and nothing is opened for it.
    this.client.once("close", () => {
      if (state === "connecting") this.log("FAIL", { ...request, reason: "client left before the tunnel was up" });
      state = "done";
      upstream?.destroy();
    });
    const placed = await this.place(endpoint, pet, allowed, request, false);
    if ((state as string) === "done") return; // the client left meanwhile (its close handler logged it)
    if ("failed" in placed) {
      state = "done";
      this.log("FAIL", { ...placed.request, reason: placed.failed });
      return this.reply("502 Bad Gateway", TOLD.unreachable);
    }
    if ("denied" in placed) {
      state = "done";
      return this.deny(placed.denied, placed.told, placed.request);
    }
    const { address, opened, interceptor } = placed;
    request = placed.request;
    this.options.identified?.(this.client, pet, endpoint, opened);
    if (this.client.destroyed) {
      state = "done";
      return this.log("DENY", { ...request, reason: "the caller's capability was revoked" });
    }
    const socket = interceptor
      ? net.connect({ host: "127.0.0.1", port: interceptor.port, allowHalfOpen: true })
      // A name with IPv6 and IPv4 addresses: each is tried in turn (Linux answers IPv6 first, which may not route).
      : net.connect({ host: address, port: endpoint.port, allowHalfOpen: true, autoSelectFamily: true });
    upstream = socket;
    socket.setTimeout(this.timeouts.connectMs, () => socket.destroy(new Error(`no connection within ${this.timeouts.connectMs} ms`)));
    socket.on("error", (error) => {
      if (state !== "connecting") return; // a broken tunnel is torn down by the close handlers
      state = "done";
      this.log("FAIL", { ...request, reason: `cannot reach ${formatEndpoint(endpoint)}: ${error.message}` });
      this.reply("502 Bad Gateway", TOLD.unreachable);
    });
    socket.once("connect", () => {
      state = "open";
      socket.setTimeout(0);
      if (interceptor) {
        // Before any client byte flows, so the interceptor knows the session by the time a request arrives.
        const session = { subject: request.subject, pet, source: this.source, target: endpoint, ...(opened === "any" ? {} : { address }) };
        socket.once("close", interceptor.track(socket.localPort!, session));
      }
      const connected = opened === "any" ? undefined : address;
      this.log("ALLOW", { ...request, intercepted: interceptor ? true : undefined, ...(connected ? { address: connected } : {}) });
      socket.once("close", () => this.client.destroy());
      this.client.write(ESTABLISHED);
      if (rest.length > 0) socket.write(rest);
      // pipe() forwards each FIN as end(); each socket closes once both of its directions have ended.
      this.client.pipe(socket);
      socket.pipe(this.client);
    });
  }

  /**
   * Where an allowed request goes: the host by name (`any`: an exact entry the owner wrote), else an address checked for
   * it (public; for a pinned grant one of its addresses), judged again once it has resolved (a reload meanwhile
   * applies). Refused (why, what the caller is told) or failed (no address).
   */
  private async place(endpoint: Endpoint, pet: PetIdentity, allowed: Allowed, request: Request, plain: boolean): Promise<Placed | { failed: string; request: Request } | { denied: string; told: string; request: LogFields }> {
    if (allowed.reach === "any") return { address: endpoint.host, opened: "any", interceptor: allowed.interceptor, request };
    // A pinned grant connects only to its own addresses, checked again as DNS answers would be. Those the owner
    // approved may be on the local network; they are still never this machine's own.
    const { reach } = allowed;
    const pinned = typeof reach === "object";
    const resolve = pinned ? async () => reach.pinned : this.options.resolve ?? systemResolve;
    const screened = await screenHost(endpoint.host, resolve, this.options.ownAddresses ?? ownAddresses, this.timeouts.connectMs, pinned);
    if ("failed" in screened) return { failed: screened.failed, request };
    if ("private" in screened) return { denied: privateReason(endpoint, request.subject, screened.private), told: TOLD.policy, request };
    // A reload while the host resolved applies: the rules as they are now judge the address it would go to.
    const opened: Reach = { pinned: [screened.address] };
    const again = this.judge(pet, endpoint, plain);
    if ("refused" in again) return { denied: again.refused, told: again.told, request: { ...request, subject: again.subject } };
    if (!within(opened, again.reach)) return { denied: `host ${formatEndpoint(endpoint)} may no longer reach ${screened.address}`, told: TOLD.policy, request: { ...request, subject: again.subject } };
    return { address: screened.address, opened, interceptor: again.interceptor, request: { ...request, subject: again.subject } };
  }

  /**
   * Sends a plain-HTTP request on (amendment 8), to where `place` says, as it came but in origin form, with the target's
   * `Host`, `Connection: close`, and none of `HOP_BY_HOP` (nor what its `Connection` names): never to the interceptor,
   * so nothing in it is ever replaced. Its body, `length` bytes, follows; anything after it is not sent. The answer is
   * passed back as it comes, and the connection closes after it.
   */
  private async forward(plain: PlainRequest, length: number, headerLines: readonly string[], pet: PetIdentity, rest: Buffer, allowed: Allowed, request: Request): Promise<void> {
    let state: "connecting" | "open" | "done" = "connecting";
    let upstream: net.Socket | undefined;
    this.client.once("close", () => {
      if (state === "connecting") this.log("FAIL", { ...request, reason: "client left before the request was sent" });
      state = "done";
      upstream?.destroy();
    });
    const placed = await this.place(plain.endpoint, pet, allowed, request, true);
    if ((state as string) === "done") return;
    if ("failed" in placed) {
      state = "done";
      this.log("FAIL", { ...placed.request, reason: placed.failed });
      return this.reply("502 Bad Gateway", TOLD.unreachable);
    }
    if ("denied" in placed) {
      state = "done";
      return this.deny(placed.denied, placed.told, placed.request);
    }
    request = placed.request;
    this.options.identified?.(this.client, pet, plain.endpoint, placed.opened);
    if (this.client.destroyed) {
      state = "done";
      return this.log("DENY", { ...request, reason: "the caller's capability was revoked" });
    }
    const socket = net.connect({ host: placed.address, port: this.options.plainPort ?? 80, allowHalfOpen: true, autoSelectFamily: true });
    upstream = socket;
    socket.setTimeout(this.timeouts.connectMs, () => socket.destroy(new Error(`no connection within ${this.timeouts.connectMs} ms`)));
    socket.on("error", (error) => {
      if (state !== "connecting") return;
      state = "done";
      this.log("FAIL", { ...request, reason: `cannot reach ${formatEndpoint(plain.endpoint)}: ${error.message}` });
      this.reply("502 Bad Gateway", TOLD.unreachable);
    });
    socket.once("connect", () => {
      state = "open";
      socket.setTimeout(0);
      const connected = placed.opened === "any" ? undefined : placed.address;
      this.log("ALLOW", { ...request, plain: true, ...(connected ? { address: connected } : {}) });
      // The request's side: exactly its body, what came with the head, then the rest as it comes, never past `length`.
      // Once it is whole, or the caller's side ended before it was (an upload cut short), or the origin's answer ended
      // first (a final answer before the body: a 417 to `Expect: 100-continue`, a 400), the upstream's write side ends
      // and whatever else the caller sends is read and dropped.
      let left = length, requestDone = false;
      const finishRequest = () => {
        if (requestDone) return;
        requestDone = true;
        socket.end();
        this.client.off("data", send);
        this.client.on("data", () => {});
        this.client.resume();
      };
      const send = (chunk: Buffer) => {
        if (left <= 0) return;
        const part = chunk.subarray(0, left);
        left -= part.length;
        socket.write(part);
        if (left <= 0) finishRequest();
      };
      // The answer's side: passed back as it comes. Once the origin's side has ended (one answer per connection:
      // `Connection: close`), everything of it read was written on; the caller's side is ended after it, and both legs
      // are let go a moment later (a half-open leg on either side never holds them).
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        finishRequest();
        this.client.end();
        setTimeout(() => { this.client.destroy(); socket.destroy(); }, this.timeouts.lingerMs).unref?.();
      };
      socket.once("end", release);
      socket.once("close", release);
      this.client.once("close", () => socket.destroy());
      // The caller's side ending before its body was whole: the upload is cut, the origin told so; its answer still comes.
      this.client.once("end", () => { if (!requestDone) finishRequest(); });
      socket.write(plainHead(plain, headerLines));
      if (left === 0) finishRequest();
      else { send(rest); if (left > 0) { this.client.on("data", send); this.client.resume(); } }
      socket.pipe(this.client, { end: false });
    });
  }

  /** Logs why, and tells the caller only `told`. */
  private deny(reason: string, told: string, fields: LogFields = {}): void {
    this.log("DENY", { ...fields, reason, ...(told === TOLD.policy ? { policy: true as const } : {}) });
    this.reply("403 Forbidden", told);
  }

  /** Sends an error response, then closes for good: a client that never sends its FIN cannot hold the socket. */
  private reply(status: string, told: string, headers = ""): void {
    const body = `Household: ${told}\n`;
    this.client.resume(); // discard whatever else the client sends, so its FIN is seen
    this.client.end(
      `HTTP/1.1 ${status}\r\n${headers}Content-Type: text/plain; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    setTimeout(() => this.client.destroy(), this.timeouts.lingerMs);
  }

  private log(verdict: ConnectLogEntry["verdict"], fields: LogFields & { reason?: string; intercepted?: boolean; address?: string; policy?: true; plain?: true }): void {
    const { method = "", target = "", ...rest } = fields;
    this.options.log({ kind: "connect", ts: new Date().toISOString(), verdict, source: this.source, method, target, ...rest });
  }
}

/** How a CONNECT that is allowed is opened. */
interface Allowed {
  subject: Subject;
  interceptor?: Interceptor;
  reach: Reach;
}

/** A CONNECT refused: why (logged) and what the caller is told. */
interface Refused {
  refused: string;
  told: string;
  subject?: Subject;
}

type Request = { method: string; target: string; subject: Subject; pet: string };

/** Where an allowed request goes (`Connection.place`): the address, how far it was opened, and the interceptor if any. */
interface Placed { address: string; opened: Reach; interceptor?: Interceptor; request: Request }

/** A plain-HTTP request in absolute form, as it is sent on: its method, the target `host:80`, `Host`, path and version. */
interface PlainRequest { method: string; endpoint: Endpoint; host: string; path: string; version: string }

/**
 * `method target version` as a plain-HTTP request to port 80 (`http://host[:80][/path][?query]`, no credentials in it,
 * no fragment sent on), or undefined for anything else (another scheme or port, an origin-form or malformed target).
 */
export function plainRequest(method: string, target: string, version: string): PlainRequest | undefined {
  if (!/^[A-Z]{1,16}$/.test(method) || method === "CONNECT" || (version !== "HTTP/1.1" && version !== "HTTP/1.0")) return undefined;
  if (!/^http:\/\//i.test(target) || /[\x00-\x20\x7f]/.test(target)) return undefined;
  const after = target.slice(7);
  const cut = after.search(/[/?#]/);
  const authority = cut === -1 ? after : after.slice(0, cut);
  if (!authority || authority.includes("@")) return undefined;
  let url: URL;
  try { url = new URL(`http://${authority}/`); } catch { return undefined; }
  if (url.port !== "" && url.port !== "80") return undefined;
  if (/:\d*$/.test(authority) && !/:(80)?$/.test(authority)) return undefined;
  const endpoint = parseTarget(`${url.hostname}:80`);
  if (!endpoint) return undefined;
  const tail = (cut === -1 ? "" : after.slice(cut)).replace(/#.*$/, "");
  const path = tail === "" ? "/" : tail.startsWith("?") ? `/${tail}` : tail;
  return { method, endpoint, host: url.host, path, version };
}

/** The host a refused plain request named, for its log line (never its path, nor any userinfo before an `@`); empty when it names none. */
function plainHost(target: string): string {
  const authority = /^https?:\/\/([^/?#\s]+)/i.exec(target)?.[1] ?? "";
  return authority.slice(authority.lastIndexOf("@") + 1);
}

/**
 * Why a plain-HTTP request's header lines can't be sent on as they are, or undefined: one holding a bare CR or LF (it
 * would carry headers past the stripping), a folded line (obs-fold), or a line with no field name.
 */
function plainHeadProblem(headerLines: readonly string[]): string | undefined {
  for (const line of headerLines) {
    if (/[\r\n]/.test(line)) return "a plain-HTTP request with a bare CR or LF in its header is refused";
    if (/^[ \t]/.test(line)) return "a plain-HTTP request with a folded header line is refused";
    if (line.indexOf(":") <= 0) return "a plain-HTTP request with a header line that is no field is refused";
  }
  return undefined;
}

/**
 * A plain-HTTP request's body length: none, or one Content-Length within `max`; any Transfer-Encoding is refused, and
 * so is more than one Content-Length line (`headerLines`), equal or not.
 */
function plainBody(headers: ReadonlyMap<string, string>, max: number, headerLines: readonly string[]): { length: number } | { refused: string } {
  if (headers.has("transfer-encoding")) return { refused: "a plain-HTTP request with a Transfer-Encoding (a body of unknown length) is refused" };
  if (headerLines.filter((line) => line.slice(0, line.indexOf(":")).trim().toLowerCase() === "content-length").length > 1) return { refused: "a plain-HTTP request with more than one Content-Length is refused" };
  const given = headers.get("content-length");
  if (given === undefined) return { length: 0 };
  if (!/^\d{1,15}$/.test(given)) return { refused: "a plain-HTTP request with a malformed Content-Length is refused" };
  const length = Number(given);
  return length > max ? { refused: `a plain-HTTP request's body of ${length} bytes is over the ${max} allowed` } : { length };
}

/** The request head sent on: origin form, the target's `Host`, `Connection: close`, none of `HOP_BY_HOP` or what `Connection` names. */
function plainHead(plain: PlainRequest, headerLines: readonly string[]): string {
  const named = new Set<string>();
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === "connection") for (const token of line.slice(colon + 1).split(",")) named.add(token.trim().toLowerCase());
  }
  const kept = headerLines.filter((line) => {
    const colon = line.indexOf(":");
    if (colon <= 0) return false;
    const name = line.slice(0, colon).trim().toLowerCase();
    return !HOP_BY_HOP.has(name) && name !== PET_TOKEN_HEADER && !named.has(name);
  });
  return [`${plain.method} ${plain.path} ${plain.version}`, `Host: ${plain.host}`, ...kept, "Connection: close", "", ""].join("\r\n");
}

interface LogFields {
  method?: string;
  target?: string;
  subject?: Subject;
  pet?: string;
}
