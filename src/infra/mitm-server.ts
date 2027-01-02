import type { CredentialRule, PetIdentity, Subject } from "../core/egress";
import { formatEndpoint, type Endpoint } from "../core/network-policy";
import { fillPlaceholder } from "../core/secrets";

/** Who is behind an intercepted tunnel (identified once, at its CONNECT) and where it goes. */
export interface InterceptSession {
  subject: Subject;
  pet: PetIdentity;
  source: string;
  target: Endpoint;
  /** The address screened by CONNECT; when present, upstream must never resolve the name again. */
  address?: string;
}

export interface RequestLogEntry {
  kind: "request";
  ts: string;
  subject: Subject;
  pet: string;
  source: string;
  method: string;
  /** host:port and path, without the query. */
  target: string;
  status: number;
  /** Whether a credential was filled in. */
  swapped: boolean;
  reason?: string;
}

export interface Interceptor {
  /** Local port of the TLS server that intercepted tunnels are piped into. */
  port: number;
  /** Binds the tunnel arriving from local port `localPort` to its session. Returns the unbind function. */
  track(localPort: number, session: InterceptSession): () => void;
  /** Default: close every tunnel; false: stop accepting while active response streams finish. */
  stop(force?: boolean): void | Promise<void>;
}

export interface InterceptorOptions {
  /** PEM leaf certificate and key for the intercepted hosts. */
  cert: string;
  key: string;
  /**
   * Asked on every request (a key that changes applies at once): what to fill in for the tunnel's pet on requests
   * to `target` (its key's rules), or why nothing (a pet without a key): the request is then refused, never sent.
   */
  credentials: (pet: PetIdentity, target: Endpoint) => CredentialRule[] | { refused: string };
  /** A secret's value; undefined when it is missing (the request is then refused, never sent with the placeholder). */
  readSecret: (name: string) => string | undefined;
  log: (entry: RequestLogEntry) => void;
  /** Extra CA to trust upstream; only tests need it. */
  upstreamCa?: string;
  /**
   * Tests only, beside `upstreamCa`: where a target's requests go instead (a local upstream standing in for a public
   * host, still named by the target for TLS and `host`). The host never sets it.
   */
  upstreamAt?: (target: Endpoint) => { address: string; port: number } | undefined;
  /**
   * Asked right before a request with the pet's key goes out: why it must not (the key's allowance is used up, say),
   * or undefined. A refusal answers 429 with when to try again, never reaches the host.
   */
  guard?: (pet: PetIdentity, target: Endpoint) => { reason: string; retryAfterMs?: number } | undefined;
  /** Told every answer's headers from `target` for the pet (what the host says of the key's allowance). */
  observe?: (pet: PetIdentity, target: Endpoint, headers: Headers) => void;
  /**
   * Asked of a managed credential's secret (`CredentialRule.managed`): a sign-in's key before its file is used, with
   * what the file holds (`value`; none: empty), whether that is its current token (`none` when not) and, with none,
   * whether one is coming; an owner's secret a credential source keeps, before its file is read at all, whether its
   * keeper has a value for it now (what it holds in memory wins over a file left behind). None given: one may be (503).
   */
  tokenComing?: (secret: string, signal: AbortSignal, binding?: string, value?: string) => TokenOutlook;
  /** The longest a request is held for a renewal under way (default 5 s). */
  holdMs?: number;
}

/**
 * Whether a managed key without a token now gets one again: `ended`, its sign-in ended (none comes until it is signed
 * in again), refused at once (403); else one may come: with `renewal` while one is under way (settling once it has its
 * outcome, or `signal` given to `tokenComing` aborts), the request is held until then, never past `holdMs`, then read
 * again; still none, 503 with when to try again. `none`: whoever keeps it has no value for it now, so a file of it the
 * gateway still finds (one whose deletion failed) is not used. `elsewhere` (with `ended`): an owner's secret whose source
 * gives no value for this host at all, refused with its own words. `ended: "source-off"`: a key whose source is off,
 * refused at once (403) with its own words; `"source-failed"`: one whose source's plugin (`label`) is not working and
 * holds no token for it any more (p6-design.md §4.8), likewise. `checking`: its renewed sign-in waits for a check (a
 * cut renewal's candidate, p68-design.md §3.6), what its 503 says (`TOKEN_CHECKING`) instead of a renewal under way.
 */
export type TokenOutlook = { ended: true | "source-off" | "source-failed"; label?: string; elsewhere?: true } | { moved: true; none?: never; renewal?: never; life?: never } | { renewal?: Promise<void>; none?: true; life?: string; checking?: true };

/** What a request on a managed key without a token now is told (503), fixed: it names no key, file or secret. */
export const TOKEN_UNAVAILABLE = "the key's sign-in has no token right now (it is being renewed); try again shortly";
/** What a request on a sign-in's key is told (503) while its renewed sign-in waits for a check, fixed: no key or file named. */
export const TOKEN_CHECKING = "the key's renewed sign-in is waiting for a check; try again later";
/**
 * What a request on a sign-in's key is told when the key's sign-in changed while it waited or came in (signed in again,
 * removed and added: another life, p68-design.md §3.7): 503, try again; never the successor's token for it.
 */
export const SIGNIN_CHANGED = "the key's sign-in changed while the request waited: try again";
/** What a request is told when the rule that filled its credential no longer allows it for this host (503: try again). */
export const CREDENTIAL_NO_LONGER_ALLOWED = "the request's credential is no longer allowed for this host: try again";
/** What one is told when the value it carried was replaced while it came in (503: try again with the new one). */
export const CREDENTIAL_REPLACED = "the request's credential was replaced while it came in: try again";
/** What one on a sign-in that ended is told (403), fixed. */
export const SIGNIN_ENDED = "the key's sign-in has ended: it gets no token until it is signed in again";
/** What one on a key whose credential source is off is told (403), fixed: it names no key, source or file. */
export const SIGNIN_SOURCE_OFF = "the key's sign-in comes from a credential source that is off: it gets no token until that source is on again";
/**
 * Where a key's sign-in comes from, as a 403 names it (p6-design.md §4.8): its plugin by the label the owner sees (a
 * bundled manifest's display name; plain words only), else "a credential source". Never a key, a source id or a file.
 */
const signinFrom = (label: string | undefined) =>
  label !== undefined && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(label) ? { noun: `plugin ${label}`, it: "that plugin" } : undefined;

/** What one on a key whose source is off is told (403): its plugin named when it is one (`SIGNIN_SOURCE_OFF` else). */
export const signinSourceOff = (label: string | undefined) => {
  const from = signinFrom(label);
  return from ? `the key's sign-in comes from ${from.noun}, which is off: it gets no token until ${from.it} is on again` : SIGNIN_SOURCE_OFF;
};

/** What one on a key whose source is not working is told (403), once what it held is gone (p6-design.md §4.8). */
export const signinSourceFailed = (label: string | undefined) => {
  const from = signinFrom(label);
  return from ? `the key's sign-in comes from ${from.noun}, which is not working: it gets no token until ${from.it} works again`
    : "the key's sign-in comes from a credential source that is not working: it gets no token until that source works again";
};
/**
 * What a request carrying the placeholder of an owner's secret a credential source keeps is told while the source has
 * no value for it (503), fixed: it names no secret, source or file.
 */
export const SOURCE_VALUE_UNAVAILABLE = "the secret's value from its source isn't here right now (it may be being renewed); try again shortly";
/** What one is told when its source isn't available: off, not working, or not this workspace's account (403), fixed. */
export const SOURCE_UNAVAILABLE = "the secret's source isn't available";
/** What one is told on a host the secret names that its source gives no values for (403), fixed: no secret, source or file. */
export const SOURCE_NOT_FOR_HOST = "the secret's source gives no value for this host";
/** When a client told so may try again, in seconds. */
export const TOKEN_RETRY_AFTER_S = 10;
const HOLD_MS = 5_000;

/** Why a request to upgrade its connection is refused, as logged (and told the client). */
export const WEBSOCKET_REFUSED = "WebSocket refused: the gateway fills keys per request and does not relay WebSockets";

// Hop-by-hop headers, plus accept-encoding: fetch negotiates compression itself and hands us decoded bodies,
// which is also why content-encoding and content-length must not be copied back.
const DROPPED_REQUEST_HEADERS = ["host", "connection", "proxy-connection", "proxy-authorization", "x-household-token", "keep-alive", "transfer-encoding", "accept-encoding"];
const DROPPED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding", "connection"];

/**
 * Terminates TLS for intercepted tunnels and replays each request to the real host with the tunnel's pet's
 * credentials in place of whatever credential headers it sent; fails closed: a request whose pet has none, whose
 * secret is missing, or that sent no credential header, is refused here (a sign-in's key between tokens with a 503
 * and when to try again, after holding it briefly while its renewal is under way; one whose sign-in ended, 403). An owner's secret is filled in only
 * where its placeholder stands (one a credential source keeps, between values, as a sign-in's key is: held, then 503;
 * its source not available, 403); the request goes to the tunnel's host whatever its Host header says.
 * Bodies stream back untouched (SSE included); a request to upgrade the connection (a WebSocket) is refused with
 * 426, so the client uses plain HTTP. It knows headers and secrets, not agents.
 * Keep-alive works (requests on one connection one after another); pipelined HTTP/1.1 is not supported.
 */
export function startInterceptor(options: InterceptorOptions): Interceptor {
  const sessions = new Map<number, InterceptSession>();
  /**
   * Waits for `renewals` to settle, or for `hold` to be called off, never past the request's one hold bound (`budget`: set
   * at its first hold, shared by every hold of the request, a key's and a secret's alike: round 1, GPT M6); calls it off after.
   */
  const held = async (renewals: Promise<void>[], hold: AbortController, budget: { until?: number }) => {
    // A monotonic clock: a wall-clock step never lengthens the bound (r2 M7).
    budget.until ??= performance.now() + (options.holdMs ?? HOLD_MS);
    const timer = setTimeout(() => hold.abort(), Math.max(0, budget.until - performance.now()));
    try { await Promise.race([Promise.all(renewals), new Promise<void>((done) => hold.signal.addEventListener("abort", () => done(), { once: true }))]); }
    finally { clearTimeout(timer); hold.abort(); }
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // the default 10 s would cut long model streams
    development: false, // development mode answers errors with an HTML page full of internals
    tls: { cert: options.cert, key: options.key },
    error: () => new Response("Household gateway: internal error\n", { status: 500 }),
    async fetch(request, server) {
      const session = sessions.get(server.requestIP(request)?.port ?? -1);
      if (!session) return new Response("unknown tunnel\n", { status: 421 });
      const url = new URL(request.url);
      let swapped = false;
      /** The request's one hold bound, whatever it waits for (`held`). */
      const budget: { until?: number } = {};
      /** Whether the pet's key (not an owner's secret) goes on this request: what the meter is about. */
      let keyed = false;
      const log = (status: number, reason?: string) =>
        options.log({
          kind: "request",
          ts: new Date().toISOString(),
          subject: session.subject,
          pet: session.pet.pet,
          source: session.source,
          method: request.method,
          target: `${formatEndpoint(session.target)}${url.pathname}`,
          status,
          swapped,
          reason,
        });

      const refuse = (reason: string, status = 403, headers: Record<string, string> = {}) => {
        log(status, reason);
        return new Response(`Household gateway: ${reason}\n`, { status, headers });
      };
      // One request and its answer at a time: what is checked (the key, its allowance) and logged is per request,
      // and an upgraded connection (a WebSocket) would carry any number of them past that. Replayed, the upgrade's
      // 101 came back with nothing behind it, and the client retried before falling back to HTTP; told 426 at once
      // (with the protocol to use, as a 426 must), it uses HTTPS through the gateway from the start.
      if (request.headers.has("upgrade")) return refuse(WEBSOCKET_REFUSED, 426, { upgrade: "HTTP/1.1", connection: "Upgrade" });
      let upstream: Response;
      try {
        const found = options.credentials(session.pet, session.target);
        if ("refused" in found) return refuse(found.refused);
        const keys = found.filter((credential) => credential.match === undefined);
        const owned = found.filter((credential) => credential.match !== undefined);
        const headers = new Headers(request.headers);
        for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name);
        const endedWords = (said: readonly TokenOutlook[]) => {
          const failed = said.find((outlook) => "ended" in outlook && outlook.ended === "source-failed");
          if (failed) return signinSourceFailed("label" in failed ? failed.label : undefined);
          const off = said.find((outlook) => "ended" in outlook && outlook.ended === "source-off");
          return off ? signinSourceOff("label" in off ? off.label : undefined) : SIGNIN_ENDED;
        };
        /**
         * Every value this request is about to carry, each the exact value put into its header with the rule it was put
         * in by: asked again right before it goes (a body read in between), never filled again.
         */
        const filledIn: { key: boolean; rule: CredentialRule; value: string }[] = [];
        /** The life each stored sign-in's key was first vetted under (p68-design.md §3.7): a request stays bound to it. */
        const intended = new Map<CredentialRule, string>();
        if (keys.length > 0) {
          const read = () => keys.map((credential) => ({ credential, secret: options.readSecret(credential.secret) }));
          let secrets = read();
          const missing = () => secrets.filter(({ secret }) => secret === undefined).map(({ credential }) => credential);
          if (missing().some((credential) => !credential.managed)) return refuse("the caller's key is not available on the gateway");
          /**
           * Whoever keeps each managed key is asked before its file is used, with what the file holds: a copy that is not
           * its current token (one run out or withdrawn that a write could not correct) is as none (`none`); its source
           * off, or its sign-in ended, is refused at once (403), never told to try again.
           */
          const vet = (signal: AbortSignal) => {
            const said = secrets.filter(({ credential }) => credential.managed).map(({ credential, secret }) => ({ credential, outlook: options.tokenComing?.(credential.secret, signal, intended.get(credential), secret) ?? {} }));
            secrets = secrets.map((entry) => (said.some(({ credential, outlook }) => credential === entry.credential && "none" in outlook && outlook.none) ? { ...entry, secret: undefined } : entry));
            return said;
          };
          const hold = new AbortController();
          const first = vet(hold.signal);
          if (first.some(({ outlook }) => "ended" in outlook)) { hold.abort(); return refuse(endedWords(first.map(({ outlook }) => outlook))); }
          // Each stored sign-in's key bound to the life it has now: what the hold, and the check before it goes, hold it to.
          for (const { credential, outlook } of first) if ("life" in outlook && outlook.life !== undefined) intended.set(credential, outlook.life);
          if (missing().length > 0) {
            // A sign-in between tokens: held while its renewal is under way (bounded), then tried once more. Still none:
            // 503 with when to try again (it may be back in a moment), never anything sent without it.
            const lacking = missing();
            let latest = first;
            const renewals = first.flatMap(({ credential, outlook }) => (lacking.includes(credential) && "renewal" in outlook && outlook.renewal ? [outlook.renewal] : []));
            if (renewals.length > 0) {
              await held(renewals, hold, budget);
              secrets = read();
              // Asked again after the hold (without waiting): a source turned off, or a sign-in that ended, meanwhile is
              // refused; a copy that is not current is as none, never a token that came late from elsewhere.
              const settled = new AbortController();
              settled.abort();
              const after = vet(settled.signal);
              if (after.some(({ outlook }) => "ended" in outlook)) return refuse(endedWords(after.map(({ outlook }) => outlook)));
              // Its sign-in changed while it waited (signed in again, removed and added): tried again, never the successor's token.
              if (after.some(({ outlook }) => "moved" in outlook)) return refuse(SIGNIN_CHANGED, 503, { "retry-after": String(TOKEN_RETRY_AFTER_S) });
              latest = after;
            }
            hold.abort();
            const still = missing();
            // A renewed sign-in waiting for its check is said so, never "being renewed" (m2).
            const checking = still.length > 0 && latest.some(({ credential, outlook }) => still.includes(credential) && "checking" in outlook && outlook.checking === true);
            if (still.length > 0) return refuse(checking ? TOKEN_CHECKING : TOKEN_UNAVAILABLE, 503, { "retry-after": String(TOKEN_RETRY_AFTER_S) });
          }
          hold.abort();
          // Every credential header of the host goes; exactly the pet's key's is set. None sent: nothing to replace.
          const strip = [...new Set(keys.flatMap((credential) => [credential.header, ...credential.strip]))];
          if (!strip.some((name) => request.headers.has(name))) return refuse("the request carries no credential to replace");
          for (const name of strip) headers.delete(name);
          for (const { credential, secret } of secrets) {
            headers.set(credential.header, `${credential.prefix}${secret}`);
            if (secret !== undefined) filledIn.push({ key: true, rule: credential, value: secret });
          }
          swapped = true;
          keyed = true;
        }
        // An owner's secret: its value only where its own placeholder stands; anything else passes untouched.
        for (const credential of owned) {
          const sent = request.headers.get(credential.header);
          // Its placeholder not carried: the header passes untouched, whatever the gateway has of the secret.
          if (sent === null || !credential.match || fillPlaceholder(sent, credential.match, "") === undefined) continue;
          let value: string | undefined;
          if (!credential.managed) {
            value = options.readSecret(credential.secret);
            if (value === undefined) return refuse("the secret is not available on the gateway");
          } else {
            // One a credential source keeps: its keeper is asked first, so a value it withdrew (its source off, failed,
            // not this workspace's) is never read from a file left behind: 403 at once. Between values: held while a new
            // one is under way (bounded), then asked and read once more; still none, 503 with when to try again. Never
            // sent with the placeholder, never with anything else in its place.
            const hold = new AbortController();
            const outlook = options.tokenComing?.(credential.secret, hold.signal, credential.binding) ?? {};
            const ended = (said: TokenOutlook) => refuse("elsewhere" in said && said.elsewhere ? SOURCE_NOT_FOR_HOST : SOURCE_UNAVAILABLE);
            if ("ended" in outlook) { hold.abort(); return ended(outlook); }
            value = outlook.none ? undefined : options.readSecret(credential.secret);
            if (value === undefined && outlook.renewal) {
              await held([outlook.renewal], hold, budget);
              const after = options.tokenComing?.(credential.secret, hold.signal, credential.binding) ?? {};
              if ("ended" in after) return ended(after);
              value = after.none ? undefined : options.readSecret(credential.secret);
            }
            hold.abort();
            if (value === undefined) return refuse(SOURCE_VALUE_UNAVAILABLE, 503, { "retry-after": String(TOKEN_RETRY_AFTER_S) });
          }
          const filled = fillPlaceholder(sent, credential.match, value);
          if (filled === undefined) continue;
          filledIn.push({ key: false, rule: credential, value });
          headers.set(credential.header, filled);
          swapped = true;
        }
        if (keyed) {
          const held = options.guard?.(session.pet, session.target);
          if (held) return refuse(held.reason, 429, { "retry-after": String(Math.max(1, Math.ceil((held.retryAfterMs ?? 60_000) / 1000))) });
        }
        // The body first (it may take a while), then every value this request carries asked once more, right before it
        // goes, as it was put in: its rule still the bot's for this host, and the value in its header still the current
        // one (a managed one's keeper asked too). Anything else (a host the secret no longer names, a value renewed,
        // replaced, withdrawn or run out meanwhile) is 503: tried again, the request gets the rules and values as they are
        // then. Never filled again late.
        const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
        if (filledIn.length > 0) {
          const now = new AbortController();
          now.abort();
          const later = (reason: string) => refuse(reason, 503, { "retry-after": String(TOKEN_RETRY_AFTER_S) });
          const unavailable = (key: boolean) => later(key ? TOKEN_UNAVAILABLE : SOURCE_VALUE_UNAVAILABLE);
          const rules = options.credentials(session.pet, session.target);
          const same = (a: CredentialRule, b: CredentialRule) => a.secret === b.secret && a.header === b.header && a.prefix === b.prefix && a.match === b.match && a.binding === b.binding && a.managed === b.managed;
          for (const used of filledIn) {
            if ("refused" in rules || !rules.some((rule) => same(rule, used.rule))) return later(CREDENTIAL_NO_LONGER_ALLOWED);
            if (!used.rule.managed) {
              if (options.readSecret(used.rule.secret) !== used.value) return later(CREDENTIAL_REPLACED);
              continue;
            }
            if (used.key) {
              const said = options.tokenComing?.(used.rule.secret, now.signal, intended.get(used.rule), used.value) ?? {};
              if ("ended" in said) return refuse(endedWords([said]));
              if ("moved" in said) return later(SIGNIN_CHANGED);
              // A renewed sign-in waiting for its check is said so here too (after ended and a changed life, m2).
              if (said.none || options.readSecret(used.rule.secret) !== used.value) return "checking" in said && said.checking === true ? later(TOKEN_CHECKING) : unavailable(true);
              continue;
            }
            const said = options.tokenComing?.(used.rule.secret, now.signal, used.rule.binding) ?? {};
            if ("ended" in said) return refuse("elsewhere" in said && said.elsewhere ? SOURCE_NOT_FOR_HOST : SOURCE_UNAVAILABLE);
            if (said.none || options.readSecret(used.rule.secret) !== used.value) return unavailable(false);
          }
        }
        const standIn = options.upstreamAt?.(session.target);
        const address = standIn?.address ?? session.address;
        const upstreamHost = address?.includes(":") ? `[${address}]` : address ?? session.target.host;
        if (address) headers.set("host", formatEndpoint(session.target));
        upstream = await fetch(`https://${upstreamHost}:${standIn?.port ?? session.target.port}${url.pathname}${url.search}`, {
          method: request.method,
          headers,
          body,
          redirect: "manual",
          signal: request.signal, // the pet hung up (Esc mid-stream): stop the upstream request too
          tls: { ...(options.upstreamCa ? { ca: options.upstreamCa } : {}), ...(address ? { serverName: session.target.host } : {}) },
        });
      } catch (error) {
        // The message may come from header handling; it goes to our log, never to the pet.
        log(502, (error as Error).message);
        return new Response("Household gateway: upstream request failed\n", { status: 502 });
      }
      log(upstream.status);
      if (keyed) {
        try { options.observe?.(session.pet, session.target, upstream.headers); } catch { /* a meter's error never touches the answer */ }
      }
      const responseHeaders = new Headers(upstream.headers);
      for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
      return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
    },
  });
  return {
    port: server.port!,
    track(localPort, session) {
      sessions.set(localPort, session);
      // The port may already belong to a newer tunnel by the time this one's close event fires.
      return () => {
        if (sessions.get(localPort) === session) sessions.delete(localPort);
      };
    },
    stop: (force = true) => server.stop(force),
  };
}
